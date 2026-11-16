/**
 * cortex_browser 工具桥 —— 把 BrowserHost 的能力暴露为 agent 工具。
 *
 * ## 接线方式
 *
 * 与 memory_search / task_list 同模式（ADR-0003 门禁模板）：
 * BROWSER_TOOL_DEFINITIONS 的 zod schema → parseBrowserToolCall 校验
 * → BrowserHost 对应方法 → 结果序列化为工具输出。
 *
 * ## 快照体积控制
 *
 * snapshot 是每个动作的返回值，直接决定上下文消耗。text/elements 全量
 * 序列化后超 128KB 预算时截断 elements（文本优先保住 —— ref 可以重取，
 * 页面读不懂就全废）。
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BrowserHost, type BrowserToolContext } from "./browser-host.js";
import { BROWSER_TOOL_DEFINITIONS, browserToolJsonSchema, parseBrowserToolCall, type BrowserToolCall } from "./browser-schema.js";

const MAX_TOOL_OUTPUT_BYTES = 128 * 1024;

export type BrowserToolHooks = {
  /**
   * 主进程里是真宿主。会话进程拿不到窗口，改走 call。
   * 两者只填一个。
   */
  host?: BrowserHost;
  call?: (tool: string, ctx: BrowserToolContext, args: unknown) => Promise<unknown>;
  /** 当前会话上下文（threadId 隔离 tab 可见性）。 */
  context: () => BrowserToolContext;
  /**
   * submit_secret 的完成回调：由 UI 弹卡收集 secret 并批准后调用。
   * agent 侧只拿到 { status }，secret 值永远不经过 agent 上下文。
   * 未提供该钩子时 submit_secret 返回 takeover 提示。
   */
  submitSecret?: (req: {
    tabId: string;
    method: string;
    origin: string;
    targets: Array<Record<string, unknown>>;
    submission: "on_input" | "enter" | "click";
    submitTarget?: Record<string, unknown>;
  }) => Promise<{ status: "filled" | "denied" | "failed"; error?: string }>;
};

function truncateSnapshotJson(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= MAX_TOOL_OUTPUT_BYTES) return text;
  // 超 128KB：优先丢 elements 尾部（文本先保住）
  try {
    const parsed = JSON.parse(text) as { elements?: unknown[]; truncated?: boolean };
    if (Array.isArray(parsed.elements) && parsed.elements.length > 20) {
      parsed.elements = parsed.elements.slice(0, 20);
      parsed.truncated = true;
      const shrunk = JSON.stringify(parsed);
      if (Buffer.byteLength(shrunk, "utf8") <= MAX_TOOL_OUTPUT_BYTES) return shrunk;
    }
  } catch {
    /* fallthrough */
  }
  return `${text.slice(0, MAX_TOOL_OUTPUT_BYTES)}…(truncated)`;
}

async function dispatch(hooks: BrowserToolHooks, ctx: BrowserToolContext, call: BrowserToolCall): Promise<unknown> {
  if (!hooks.host) {
    if (!hooks.call) throw new Error("内置浏览器没接上");
    if (call.tool === "submit_secret") {
      throw new Error("密码填充还不能从会话进程发起。用 request_takeover 让用户在侧栏里填。");
    }
    return hooks.call(call.tool, ctx, call.args);
  }
  const host = hooks.host;
  const a = call.args as Record<string, unknown>;
  switch (call.tool) {
    case "open":
      return host.openTab(String(a.url), ctx);
    case "list_tabs":
      return { tabs: host.listTabs(ctx) };
    case "close_tab":
      return host.closeTab(String(a.tabId));
    case "snapshot":
      return host.snapshot(String(a.tabId), ctx);
    case "navigate":
      return host.navigate(String(a.tabId), ctx, {
        ...(a.url !== undefined ? { url: String(a.url) } : {}),
        ...(a.direction !== undefined ? { direction: a.direction as "back" | "forward" | "reload" } : {}),
        ...(a.timeoutMs !== undefined ? { timeoutMs: Number(a.timeoutMs) } : {}),
      });
    case "click":
      return host.act(String(a.tabId), ctx, { type: "click", args: { target: a.target } });
    case "type":
      return host.act(String(a.tabId), ctx, { type: "type", args: { target: a.target, text: a.text } });
    case "press":
      return host.act(String(a.tabId), ctx, {
        type: "press",
        args: { key: a.key, ...(a.modifiers !== undefined ? { modifiers: a.modifiers } : {}) },
      });
    case "scroll":
      return host.act(String(a.tabId), ctx, { type: "scroll", args: { deltaY: a.deltaY } });
    case "select_option":
      return host.act(String(a.tabId), ctx, { type: "select_option", args: { target: a.target, value: a.value } });
    case "wait_for":
      return host.waitFor(String(a.tabId), ctx, {
        ...(a.text !== undefined ? { text: String(a.text) } : {}),
        ...(a.url !== undefined ? { url: String(a.url) } : {}),
        ...(a.state !== undefined ? { state: a.state as "load" | "domcontentloaded" | "dom-quiet" } : {}),
        ...(a.timeoutMs !== undefined ? { timeoutMs: Number(a.timeoutMs) } : {}),
      });
    case "evaluate":
      return { value: await host.evaluate(String(a.tabId), ctx, String(a.expression)) };
    case "screenshot": {
      const png = await host.screenshot(String(a.tabId), ctx);
      return { imageBase64: png.toString("base64"), mime: "image/jpeg" };
    }
    case "fill_fields": {
      const result = await host.fillFields(String(a.tabId), ctx, {
        fields: (a.fields as Array<{ ref: string; text: string }>) ?? [],
        revision: Number(a.revision ?? 0),
        ...(a.timeoutMs !== undefined ? { timeoutMs: Number(a.timeoutMs) } : {}),
      });
      return result;
    }
    case "set_environment": {
      await host.setEnvironment(String(a.tabId), ctx, {
        ...(a.preset !== undefined ? { preset: a.preset as "fill" | "desktop" | "tablet" | "mobile" | "custom" } : {}),
        ...(a.width !== undefined ? { width: Number(a.width) } : {}),
        ...(a.height !== undefined ? { height: Number(a.height) } : {}),
        ...(a.deviceScaleFactor !== undefined ? { deviceScaleFactor: Number(a.deviceScaleFactor) } : {}),
        ...(a.colorScheme !== undefined ? { colorScheme: a.colorScheme as "light" | "dark" | "system" } : {}),
        ...(a.reducedMotion !== undefined ? { reducedMotion: Boolean(a.reducedMotion) } : {}),
      });
      return { ok: true, note: "environment applied. Take a fresh snapshot if layout-dependent refs are stale." };
    }
    case "recording_start":
      return host.recordingStart(String(a.tabId), ctx);
    case "recording_stop": {
      const artifact = await host.recordingStop(String(a.tabId), ctx);
      return { artifact };
    }
    case "submit_secret": {
      if (!hooks.submitSecret) {
        return {
          status: "failed",
          error: "Secret fill needs the desktop UI. Use request_takeover.",
        };
      }
      // origin 在钩子里校验（host 侧），这里只做转发
      const result = await hooks.submitSecret({
        tabId: String(a.tabId),
        method: String(a.method ?? "password"),
        origin: "", // 由 host 从 tab 现查，agent 传的不作数
        targets: (a.targets as Array<Record<string, unknown>>) ?? [],
        submission: (a.submission as "on_input" | "enter" | "click") ?? "click",
        ...(a.submitTarget !== undefined ? { submitTarget: a.submitTarget as Record<string, unknown> } : {}),
      });
      return result;
    }
    case "request_takeover":
      host.setTakeover(String(a.tabId), true);
      return {
        status: "takeover-requested",
        message:
          "用户已收到接管请求，正在浏览器面板中操作。此期间你的浏览器工具会被拒绝；用户释放后重新 snapshot 再继续。",
      };
    default:
      throw new Error(`Unhandled browser tool: ${call.tool}`);
  }
}

export function buildBrowserTools(hooks: BrowserToolHooks): ToolDefinition[] {
  return BROWSER_TOOL_DEFINITIONS.map((definition) => ({
    name: `cortex_browser_${definition.name}`,
    label: `内置浏览器 · ${definition.name}`,
    description: definition.description,
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: definition.name === "snapshot" || definition.name === "list_tabs", openWorldHint: true },
    parameters: browserToolJsonSchema(definition.schema) as unknown as ToolDefinition["parameters"],
    execute: async (_id: string, params: unknown) => {
      const ctx = hooks.context();
      try {
        const call = parseBrowserToolCall(definition.name, params);
        const result = await dispatch(hooks, ctx, call);
        const text = truncateSnapshotJson(JSON.stringify(result, null, 1) ?? "null");
        return {
          content: [{ type: "text" as const, text }],
          details: { tool: definition.name },
        };
      } catch (e) {
        return {
          content: [{ type: "text" as const, text: `Browser tool failed: ${(e as Error).message}` }],
          details: { tool: definition.name, error: true },
        };
      }
    },
  }) as ToolDefinition);
}
