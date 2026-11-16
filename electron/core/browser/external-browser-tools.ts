/**
 * cortex_chrome_* 工具桥。
 *
 * 和 cortex_browser_* 的边界由工具名前缀钉死，描述里再写一次：
 * 本桥只调 ExternalBrowser，不拿 BrowserHost，不碰应用内侧栏。
 *
 * launch / attach / navigate / click / type 默认先过审批。只读的
 * status / list_pages / snapshot / screenshot / evaluate 不弹卡。
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ExternalBrowser } from "./external-browser.js";
import { CHROME_TOOL_DEFINITIONS, chromeToolJsonSchema, parseChromeToolCall, type ChromeToolCall } from "./external-browser-schema.js";

const READ_ONLY = new Set(["status", "list_pages", "snapshot", "screenshot", "evaluate"]);

export type ExternalBrowserToolHooks = {
  browser: ExternalBrowser;
  approve: (action: string) => Promise<boolean>;
};

async function dispatch(browser: ExternalBrowser, call: ChromeToolCall): Promise<unknown> {
  const args = call.args as Record<string, unknown>;
  switch (call.tool) {
    case "status":
      return browser.statusWithPages();
    case "launch":
      return browser.launch();
    case "attach":
      return browser.attach(Number(args.port));
    case "detach":
      return browser.detach();
    case "list_pages":
      return { pages: await browser.listPages() };
    case "open":
      return browser.open(String(args.url));
    case "navigate":
      return browser.navigate(String(args.targetId), String(args.url));
    case "snapshot":
      return browser.snapshot(String(args.targetId));
    case "click":
      return browser.click(String(args.targetId), String(args.selector));
    case "type":
      return browser.type(String(args.targetId), String(args.selector), String(args.text));
    case "press":
      return browser.press(String(args.targetId), String(args.key));
    case "scroll":
      return browser.scroll(String(args.targetId), Number(args.deltaY));
    case "evaluate":
      return browser.evaluate(String(args.targetId), String(args.expression));
    case "screenshot":
      return browser.screenshot(String(args.targetId));
    default:
      throw new Error(`Unhandled external browser tool: ${call.tool}`);
  }
}

export function buildExternalBrowserTools(hooks: ExternalBrowserToolHooks): ToolDefinition[] {
  return CHROME_TOOL_DEFINITIONS.map((definition) => ({
    name: `cortex_chrome_${definition.name}`,
    label: `外部浏览器 · ${definition.name}`,
    description: definition.description,
    exposure: "direct" as const,
    defaultActive: true,
    annotations: {
      readOnlyHint: READ_ONLY.has(definition.name),
      openWorldHint: true,
    },
    parameters: chromeToolJsonSchema(definition.schema) as unknown as ToolDefinition["parameters"],
    execute: async (_id: string, params: unknown) => {
      try {
        const call = parseChromeToolCall(definition.name, params);
        if (!READ_ONLY.has(definition.name)) {
          const allowed = await hooks.approve(`${definition.name} ${summarize(call)}`);
          if (!allowed) {
            return {
              content: [{ type: "text" as const, text: "外部浏览器操作未获批准。" }],
              details: { tool: definition.name, denied: true },
            };
          }
        }
        const result = await dispatch(hooks.browser, call);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 1) }],
          details: { tool: definition.name, surface: "external-browser" },
        };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: `External browser failed: ${(error as Error).message}` }],
          details: { tool: definition.name, error: true, surface: "external-browser" },
        };
      }
    },
  }) as ToolDefinition);
}

function summarize(call: ChromeToolCall): string {
  const args = call.args as Record<string, unknown>;
  if (typeof args.url === "string") return args.url;
  if (typeof args.port === "number") return `port ${args.port}`;
  if (typeof args.selector === "string") return args.selector;
  if (typeof args.targetId === "string") return args.targetId;
  return "";
}
