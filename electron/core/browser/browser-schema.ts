/**
 * cortex_browser 工具 schema —— 12 个 agent 浏览器工具的参数定义。
 *
 * ## 规格（ADR-0011 §2）
 *
 * schema 参照 OpenBot browser-tools.ts 的字段设计自写（zod v4）。
 * 与 OpenBot 的差异：无 Vault/secret/录制/上传系列（P3 再议）；
 * request_takeover 的 reason 枚举一期只有 sign-in-blocked。
 *
 * ## 定位模型：四种 target，ref 优先
 *
 * snapshot 返回带 revision 的元素 ref（`<revision>:<frameId>:<backendNodeId>`）。
 * agent 应优先用 ref 点击/输入；role/text/css 是 snapshot 后页面微变时的
 * 容错路径（revision 不匹配 target 时按 kind 重新解析）；point 只在
 * canvas/可视化场景由 screenshot 配合使用，一期不开放。
 */

import { z } from "zod";

/** 输入上限集中定义（与 INPUT_LIMITS 语义对齐，Cortex 自己的口径）。 */
export const BROWSER_INPUT_LIMITS = {
  url: 2048,
  identifier: 128,
  actionText: 8192,
  expression: 64_000,
  waitText: 2000,
  coordinate: 100_000,
  jsValueBytes: 64 * 1024,
} as const;

export const BROWSER_TAKEOVER_REASONS = ["sign-in-blocked", "captcha", "payment-confirmation"] as const;
export type BrowserTakeoverReason = (typeof BROWSER_TAKEOVER_REASONS)[number];

const identifier = z.string().min(1).max(BROWSER_INPUT_LIMITS.identifier);
const requiredString = (max: number) =>
  z.string().min(1).max(max).refine((v) => v.trim().length > 0);
const timeout = z.number().int().min(0).max(30_000).optional();

/** 元素定位：ref（snapshot 给出，带 revision 防陈旧）或语义/选择器容错路径。 */
export const browserTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ref"), ref: identifier, revision: z.number().int().nonnegative() }),
  z.object({
    kind: z.literal("role"),
    role: requiredString(64),
    name: requiredString(500).optional(),
    exact: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("text"), text: requiredString(500), exact: z.boolean().optional() }),
  z.object({ kind: z.literal("css"), selector: requiredString(2000) }),
]);
export type BrowserTarget = z.infer<typeof browserTargetSchema>;

const tabId = identifier;
const modifiers = z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).max(4).optional();

function browserTool<T extends z.ZodTypeAny>(def: { name: string; description: string; shape: T }) {
  return { name: def.name, description: def.description, schema: def.shape };
}

/**
 * 给模型看的参数必须是 JSON Schema（properties / required）。
 *
 * zod 对象的 JSON 形态是 `{ def, type }`。网关按 JSON Schema 读时看不到
 * 字段，模型就会发 `{}`。open 因此丢 url，snapshot 丢 tabId，侧栏打不开。
 * 校验仍用原来的 zod；这里只改声明。
 */
export function browserToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  if (json.type !== "object" || !json.properties || typeof json.properties !== "object") {
    throw new Error("浏览器工具参数必须是带 properties 的 JSON Schema");
  }
  return json;
}

/** 第一期 12 + takeover 工具（ADR-0011 §2）。顺序即建议的使用顺序。 */
export const BROWSER_TOOL_DEFINITIONS = [
  browserTool({
    name: "open",
    description:
      "In-app browser panel only (cortex_browser, not cortex_chrome). Open an HTTP(S) URL in a new tab of the panel's persistent profile. The user sees this tab in the side panel. Sign-in state is kept across turns and restarts. To drive an external Chrome window, use cortex_chrome_launch instead.",
    shape: z.object({ url: requiredString(BROWSER_INPUT_LIMITS.url) }),
  }),
  browserTool({
    name: "list_tabs",
    description:
      "List browser tabs of this conversation, including popup openerTabId. After a sign-in click, check for a new tab, snapshot it, and continue there. When it closes, return to the opener and verify.",
    shape: z.object({}),
  }),
  browserTool({
    name: "close_tab",
    description: "Close a browser tab and release its CDP session. Idempotent on unknown ids.",
    shape: z.object({ tabId }),
  }),
  browserTool({
    name: "snapshot",
    description:
      "Read the current page: viewport-first text plus actionable elements with revision-bound refs. Output is bounded; truncated is true when more was left out. Scroll or wait_for to read more.",
    shape: z.object({ tabId }),
  }),
  browserTool({
    name: "navigate",
    description:
      "Navigate to an HTTP(S) URL, go back/forward, or reload, wait for the page to settle, and return a fresh snapshot.",
    shape: z.object({
      tabId,
      url: requiredString(BROWSER_INPUT_LIMITS.url).optional(),
      direction: z.enum(["back", "forward", "reload"]).optional(),
      timeoutMs: timeout,
    }),
  }),
  browserTool({
    name: "click",
    description: "Click an element from a fresh snapshot ref (or role/text/css fallback).",
    shape: z.object({ tabId, target: browserTargetSchema, timeoutMs: timeout }),
  }),
  browserTool({
    name: "type",
    description: "Type text into an element. Does not submit; press Enter or click the submit control yourself.",
    shape: z.object({
      tabId,
      target: browserTargetSchema,
      text: requiredString(BROWSER_INPUT_LIMITS.actionText),
      timeoutMs: timeout,
    }),
  }),
  browserTool({
    name: "press",
    description: "Press a key (e.g. Enter, Tab, Escape) with optional modifiers, on the focused element.",
    shape: z.object({ tabId, key: requiredString(32), modifiers, timeoutMs: timeout }),
  }),
  browserTool({
    name: "scroll",
    description: "Scroll the page. Positive deltaY scrolls down.",
    shape: z.object({ tabId, deltaY: z.number().int().min(-30_000).max(30_000), timeoutMs: timeout }),
  }),
  browserTool({
    name: "select_option",
    description: "Select an option by its visible label or value in a <select> element.",
    shape: z.object({
      tabId,
      target: browserTargetSchema,
      value: requiredString(500),
      timeoutMs: timeout,
    }),
  }),
  browserTool({
    name: "wait_for",
    description:
      "Wait for text, a URL, or a load state, then return a fresh snapshot. Use after clicks that trigger navigation or async content.",
    shape: z.object({
      tabId,
      text: requiredString(BROWSER_INPUT_LIMITS.waitText).optional(),
      url: requiredString(BROWSER_INPUT_LIMITS.url).optional(),
      state: z.enum(["load", "domcontentloaded", "dom-quiet"]).optional(),
      timeoutMs: timeout,
    }),
  }),
  browserTool({
    name: "evaluate",
    description:
      "Evaluate JavaScript in the page context for inspection the semantic snapshot cannot express (read computed values, check state). Returns a JSON-serializable value up to 64 KB. Prefer snapshot and semantic actions; never use evaluate to fill credentials.",
    shape: z.object({ tabId, expression: requiredString(BROWSER_INPUT_LIMITS.expression) }),
  }),
  browserTool({
    name: "screenshot",
    description:
      "Capture the visible page as an image. Use when the snapshot reports hasVisualSurface (canvas/video) or semantics are not enough.",
    shape: z.object({ tabId }),
  }),
  browserTool({
    name: "fill_fields",
    description:
      "Fill 1-16 main-frame native text inputs or textareas from one fresh snapshot revision. No submit, no Enter, no click, no navigation. Refuses password/one-time-code/payment fields — those use submit_secret or request_takeover. Each field is verified after input; result has confirmed indices and failed/uncertain indexes only.",
    shape: z.object({
      tabId,
      revision: z.number().int().nonnegative().describe("The snapshot revision the refs came from."),
      fields: z
        .array(z.object({ ref: identifier, text: z.string().max(BROWSER_INPUT_LIMITS.actionText) }))
        .min(1)
        .max(16)
        .describe("All refs from the same fresh snapshot. Combined literal text up to 16 KiB."),
      timeoutMs: timeout,
    }),
  }),
  browserTool({
    name: "submit_secret",
    description:
      "Request a secret fill for the active authentication step found in a fresh page snapshot. Identify password, email/SMS code, or authenticator-app code from the page before calling. The user authorizes one fill-and-submit to the shown HTTPS origin via an approval card; you never see or pass the secret value. Use request_takeover for CAPTCHA, passkeys, or payment confirmation instead.",
    shape: z.object({
      tabId,
      method: z
        .enum(["password", "otp", "authenticator"])
        .describe("password for an account password; otp for a numeric email/SMS code; authenticator for an authenticator-app code."),
      targets: z
        .array(browserTargetSchema)
        .min(1)
        .max(12)
        .describe("Active step only: one password/whole-code field, or all single-digit fields in entry order. Use fresh snapshot refs."),
      digits: z.number().int().min(0).max(12).default(6).describe("Code length from page instructions (4-12); omit or 0 for passwords."),
      submission: z.enum(["click", "enter", "on_input"]).describe("click with submitTarget preferred; enter only for Enter-submitted forms; on_input ONLY fills."),
      submitTarget: browserTargetSchema.optional().describe("Required with click: the Continue/Verify/Sign in button from the same fresh snapshot."),
    }),
  }),
  browserTool({
    name: "set_environment",
    description:
      "Set a memory-bounded viewport, color scheme, and reduced-motion emulation without changing browser identity or user agent. Use to test responsive layouts or dark mode.",
    shape: z.object({
      tabId,
      preset: z.enum(["fill", "desktop", "tablet", "mobile", "custom"]).optional(),
      width: z.number().int().min(320).max(100_000).optional(),
      height: z.number().int().min(240).max(100_000).optional(),
      deviceScaleFactor: z.number().min(0.5).max(4).optional(),
      colorScheme: z.enum(["light", "dark", "system"]).optional(),
      reducedMotion: z.boolean().optional(),
    }),
  }),
  browserTool({
    name: "recording_start",
    description:
      "Start a sandboxed video-only WebM recording of a tab. Stops automatically after 5 minutes or 100 MB.",
    shape: z.object({ tabId }),
  }),
  browserTool({
    name: "recording_stop",
    description: "Stop a tab recording and return the saved Downloads path and artifact metadata.",
    shape: z.object({ tabId }),
  }),
  browserTool({
    name: "request_takeover",
    description:
      "Ask the user to take over the tab: CAPTCHA, passkeys, payment confirmation such as 3-D Secure, or a sign-in the browser cannot complete. While the user holds the tab your tools are refused until they release it.",
    shape: z.object({
      tabId,
      reason: z.enum(BROWSER_TAKEOVER_REASONS).optional(),
      note: z.string().max(500).optional(),
    }),
  }),
] as const;

export const BROWSER_TOOL_NAMES = BROWSER_TOOL_DEFINITIONS.map((d) => d.name);
export type CortexBrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

export type BrowserToolCall = {
  [K in (typeof BROWSER_TOOL_DEFINITIONS)[number] as K["name"]]: {
    tool: K["name"];
    args: z.infer<K["schema"]>;
  };
}[(typeof BROWSER_TOOL_DEFINITIONS)[number]["name"]];

/** 解析一次工具调用。未知工具或参数不合法都抛出，由调用方转成工具错误结果。 */
export function parseBrowserToolCall(tool: string, value: unknown): BrowserToolCall {
  const definition = BROWSER_TOOL_DEFINITIONS.find((c) => c.name === tool);
  if (!definition) throw new Error(`Unknown browser tool: ${tool}`);
  return { tool, args: definition.schema.parse(value ?? {}) } as BrowserToolCall;
}

/** 给 agent 能力清单用的 JSON Schema 形状（zod → JSON Schema 由运行时转换或直接内联描述）。 */
export function browserToolCatalog(): Array<{ name: string; description: string }> {
  return BROWSER_TOOL_DEFINITIONS.map(({ name, description }) => ({ name, description }));
}
