/**
 * 内置浏览器回程接线。
 *
 * 会话进程没有窗口，以前因此不注册 cortex_browser_*。
 * 模型只能看见外部 Chrome。这里只查接线，不起 Electron。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const host = strip(read("electron/session-host.ts"));
const bridge = strip(read("electron/host-seatbelt.ts"));
const runtime = strip(read("electron/pi-runtime.ts"));
const proxy = strip(read("electron/runtime-proxy.ts"));
const tools = strip(read("electron/core/browser/browser-tool-bridge.ts"));

test("会话宿主把浏览器操作交回主进程", () => {
  assert.match(host, /bindHostBrowser\(requestBrowser\)/);
  assert.match(host, /t:\s*"browser"/);
  assert.match(host, /case "browser-result"/);
  assert.match(bridge, /export function requestHostBrowser/);
});

test("没有本地宿主时仍注册工具，调用走回程", () => {
  assert.match(runtime, /hostBrowserAvailable\(\)/);
  assert.match(runtime, /requestHostBrowser\(tool, ctx, args\)/);
  assert.doesNotMatch(
    runtime.slice(runtime.indexOf("function browserToolsFor"), runtime.indexOf("function externalBrowserToolsFor")),
    /if \(!host\) return \[\];/,
  );
});

test("主进程代理执行回程并回包", () => {
  assert.match(proxy, /case "browser"/);
  assert.match(proxy, /runInAppBrowserTool/);
  assert.match(proxy, /t:\s*"browser-result"/);
  assert.match(runtime, /export async function runInAppBrowserTool/);
  assert.match(runtime, /case "click"/);
});

test("恢复旧会话时重写开场工具名单，兼容不认中途 toolsAdded 的网关", () => {
  assert.match(runtime, /rebaseRestoredToolFile/);
  assert.match(runtime, /getCurrentTools/);
  assert.match(runtime, /this\.rebaseRestoredToolFile\(sessionFile, startupTools\)/);
});

test("浏览器工具参数是 JSON Schema，不是 zod 的 def", () => {
  const schema = strip(read("electron/core/browser/browser-schema.ts"));
  const bridge = strip(read("electron/core/browser/browser-tool-bridge.ts"));
  const chrome = strip(read("electron/core/browser/external-browser-tools.ts"));
  assert.match(schema, /export function browserToolJsonSchema/);
  assert.match(schema, /z\.toJSONSchema/);
  assert.match(bridge, /browserToolJsonSchema\(definition\.schema\)/);
  assert.doesNotMatch(bridge, /parameters: definition\.schema as unknown/);
  assert.match(chrome, /chromeToolJsonSchema\(definition\.schema\)/);
});

test("agent 打开内置标签时通知侧栏，不只地址栏 IPC 才发", () => {
  const main = strip(read("electron/main.ts"));
  assert.match(runtime, /notifyBrowserShown/);
  assert.match(runtime, /export function bindBrowserShown/);
  assert.match(main, /bindBrowserShown/);
  assert.match(main, /function showInAppBrowser/);
  const openCase = runtime.slice(runtime.indexOf('case "open"'), runtime.indexOf('case "list_tabs"'));
  assert.match(openCase, /notifyBrowserShown/);
});

test("密码填充不经回程，避免密码卡留在错误进程", () => {
  assert.match(tools, /submit_secret/);
  assert.match(tools, /request_takeover/);
  assert.match(runtime, /case "submit_secret"/);
});
