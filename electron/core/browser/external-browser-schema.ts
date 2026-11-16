/**
 * cortex_chrome 工具 schema —— 外部浏览器，和 cortex_browser 分开。
 *
 * 分工写在每条 description 里，避免模型把两套工具当同一个浏览器：
 *   · cortex_browser_* 操作应用内面板（用户能在侧栏看到，登录态是面板自己的）。
 *   · cortex_chrome_* 操作应用外的 Chrome/Edge 窗口（专用 profile，或用户
 *     已开调试端口的实例）。看不到侧栏里的 tab，也读不到侧栏的 cookie。
 */

import { z } from "zod";

const targetId = z.string().min(1).max(128);
const url = z.string().min(1).max(2048);
const selector = z.string().min(1).max(500);

function chromeTool<T extends z.ZodTypeAny>(def: { name: string; description: string; shape: T }) {
  return { name: def.name, description: def.description, schema: def.shape };
}

/** 与内置浏览器同一问题：zod 的 `{ def }` 不能当工具参数发给模型。 */
export function chromeToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  if (json.type !== "object" || !json.properties || typeof json.properties !== "object") {
    throw new Error("外部浏览器工具参数必须是带 properties 的 JSON Schema");
  }
  return json;
}

export const CHROME_TOOL_DEFINITIONS = [
  chromeTool({
    name: "status",
    description:
      "External browser only (not the in-app cortex_browser panel). Report whether a dedicated Chrome window is launched or a user debugging port is attached.",
    shape: z.object({}),
  }),
  chromeTool({
    name: "launch",
    description:
      "Open a visible Chrome/Edge window with a Cortex-owned profile, separate from the user's daily browser and from the in-app browser panel. Does not touch existing Chrome windows.",
    shape: z.object({}),
  }),
  chromeTool({
    name: "attach",
    description:
      "Attach to a Chrome the user already started with --remote-debugging-port on 127.0.0.1. Use this only when the task must see that user's existing tabs. Never launch into their daily profile.",
    shape: z.object({ port: z.number().int().min(1).max(65535) }),
  }),
  chromeTool({
    name: "detach",
    description:
      "Disconnect Cortex from the external browser. A window Cortex launched is closed; a user-attached browser is left running.",
    shape: z.object({}),
  }),
  chromeTool({
    name: "list_pages",
    description: "List pages in the external browser. These are not in-app cortex_browser tabs.",
    shape: z.object({}),
  }),
  chromeTool({
    name: "open",
    description: "Open an http(s) URL in a new page of the external browser. Launch or attach first.",
    shape: z.object({ url }),
  }),
  chromeTool({
    name: "navigate",
    description: "Navigate an existing external-browser page to an http(s) URL and return its text.",
    shape: z.object({ targetId, url }),
  }),
  chromeTool({
    name: "snapshot",
    description: "Read visible text from an external-browser page. Prefer this over screenshot.",
    shape: z.object({ targetId }),
  }),
  chromeTool({
    name: "click",
    description: "Click one element in the external browser by CSS selector. Does not affect the in-app panel.",
    shape: z.object({ targetId, selector }),
  }),
  chromeTool({
    name: "type",
    description:
      "Type into a non-secret field in the external browser. Password and one-time-code fields are refused; ask the user to type those in the visible window.",
    shape: z.object({ targetId, selector, text: z.string().min(1).max(8000) }),
  }),
  chromeTool({
    name: "press",
    description: "Press Enter, Tab, Escape, Backspace, or a single character in the external browser.",
    shape: z.object({ targetId, key: z.string().min(1).max(16) }),
  }),
  chromeTool({
    name: "scroll",
    description: "Scroll an external-browser page. Positive deltaY scrolls down.",
    shape: z.object({ targetId, deltaY: z.number().int().min(-30_000).max(30_000) }),
  }),
  chromeTool({
    name: "evaluate",
    description:
      "Read a JavaScript expression from the external page. Read-only: no calls, no assignment. Use cortex_browser_evaluate for richer in-app inspection.",
    shape: z.object({ targetId, expression: z.string().min(1).max(4000) }),
  }),
  chromeTool({
    name: "screenshot",
    description:
      "Capture the visible external-browser page as JPEG. Use when text is not enough. This is not the in-app panel screenshot.",
    shape: z.object({ targetId }),
  }),
] as const;

export const CHROME_TOOL_NAMES = CHROME_TOOL_DEFINITIONS.map((tool) => tool.name);

export type ChromeToolCall = {
  [K in (typeof CHROME_TOOL_DEFINITIONS)[number] as K["name"]]: {
    tool: K["name"];
    args: z.infer<K["schema"]>;
  };
}[(typeof CHROME_TOOL_DEFINITIONS)[number]["name"]];

export function parseChromeToolCall(tool: string, value: unknown): ChromeToolCall {
  const definition = CHROME_TOOL_DEFINITIONS.find((item) => item.name === tool);
  if (!definition) throw new Error(`Unknown external browser tool: ${tool}`);
  return { tool, args: definition.schema.parse(value ?? {}) } as ChromeToolCall;
}
