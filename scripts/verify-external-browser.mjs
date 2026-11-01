/**
 * verify-external-browser —— 外部浏览器与内嵌浏览器的分工门禁。
 *
 * 锁什么：
 *   1. 工具名前缀不撞车：cortex_chrome_* vs cortex_browser_*；
 *   2. 只读表达式守门：比较可以，赋值和调用不行；
 *   3. 导航只许 http/https，CDP 只许回环；
 *   4. 源码接线：sessionTools 同时挂两套，退出时关掉自己拉起的窗口；
 *   5. CEREBRO_CHROME_LIVE=1 且不在执行沙箱里时，真实拉起专用 profile，
 *      点按钮、读文本、截图，再关掉。沙箱会让 Chrome 起不来，默认跳过。
 */

import { build } from "esbuild";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";
import http from "node:http";

const tmp = mkdtempSync(path.join(tmpdir(), "verify-ext-browser-"));
const out = path.join(tmp, "external.mjs");
const outSchema = path.join(tmp, "schema.mjs");
const outEmbedded = path.join(tmp, "embedded.mjs");
await build({
  entryPoints: ["electron/cerebro/browser/external-browser.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "silent",
});
await build({
  entryPoints: ["electron/cerebro/browser/external-browser-schema.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: outSchema,
  logLevel: "silent",
});
await build({
  entryPoints: ["electron/cerebro/browser/browser-schema.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: outEmbedded,
  logLevel: "silent",
});
const ext = await import(`file://${out}`);
const chrome = await import(`file://${outSchema}`);
const embedded = await import(`file://${outEmbedded}`);

const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

test("两套工具名不重叠，描述写明不是同一个浏览器", () => {
  const chromeNames = chrome.CHROME_TOOL_NAMES.map((name) => `cortex_chrome_${name}`);
  const embeddedNames = embedded.BROWSER_TOOL_NAMES.map((name) => `cortex_browser_${name}`);
  const overlap = chromeNames.filter((name) => embeddedNames.includes(name));
  assert.deepEqual(overlap, []);
  assert.ok(chromeNames.includes("cortex_chrome_launch"));
  assert.ok(chromeNames.includes("cortex_chrome_screenshot"));
  assert.ok(!chromeNames.includes("cortex_chrome_submit_secret"), "外部浏览器不做密码填充");
  const open = chrome.CHROME_TOOL_DEFINITIONS.find((tool) => tool.name === "launch");
  assert.match(open.description, /in-app|panel|daily/i);
  const embeddedOpen = embedded.BROWSER_TOOL_DEFINITIONS.find((tool) => tool.name === "open");
  assert.match(embeddedOpen.description, /cortex_chrome/);
});

test("只读表达式：比较放行，赋值和调用拒绝", () => {
  assert.equal(ext.isReadOnlyExpression("document.title"), true);
  assert.equal(ext.isReadOnlyExpression("location.href === 'https://example.com/'"), true);
  assert.equal(ext.isReadOnlyExpression("document.body.innerText.length > 0"), true);
  assert.equal(ext.isReadOnlyExpression("document.title = 'x'"), false);
  assert.equal(ext.isReadOnlyExpression("document.querySelector('#a')"), false);
  assert.equal(ext.isReadOnlyExpression("fetch('https://evil')"), false);
  assert.equal(ext.isReadOnlyExpression(""), false);
});

test("导航与端点：只许 http(s) 和回环", () => {
  assert.equal(ext.isAllowedExternalUrl("https://example.com/path"), true);
  assert.equal(ext.isAllowedExternalUrl("http://127.0.0.1:9/"), true);
  assert.equal(ext.isAllowedExternalUrl("file:///etc/passwd"), false);
  assert.equal(ext.isAllowedExternalUrl("javascript:alert(1)"), false);
  assert.equal(ext.isAllowedExternalUrl("chrome://settings"), false);
  assert.equal(ext.isLoopbackHost("127.0.0.1"), true);
  assert.equal(ext.isLoopbackHost("::1"), true);
  assert.equal(ext.isLoopbackHost("localhost"), true);
  assert.equal(ext.isLoopbackHost("example.com"), false);
  assert.equal(ext.isLoopbackHost("8.8.8.8"), false);
});

test("源码接线：两套工具都进会话，退出只关自己拉起的窗口", () => {
  const runtime = strip(readFileSync("electron/pi-runtime.ts", "utf8"));
  const main = strip(readFileSync("electron/main.ts", "utf8"));
  const bridge = strip(readFileSync("electron/cerebro/browser/browser-tool-bridge.ts", "utf8"));
  assert.match(runtime, /externalBrowserToolsFor\(rt\)/);
  assert.match(runtime, /browserToolsFor\(rt\)/);
  assert.match(runtime, /CEREBRO_CHROME_TOOLS === "0"/);
  assert.match(main, /shutdownExternalBrowser\(\)/);
  assert.match(bridge, /内置浏览器/);
});

test("浏览器工具在常驻名单里，套预设时不会被摘掉", async () => {
  const install = strip(readFileSync("electron/cerebro/capability-install.ts", "utf8"));
  const runtime = strip(readFileSync("electron/pi-runtime.ts", "utf8"));
  assert.match(install, /"cortex_chrome_launch"/);
  assert.match(install, /"cortex_chrome_screenshot"/);
  assert.match(install, /"cortex_browser_open"/);
  assert.match(install, /"cortex_browser_screenshot"/);
  assert.match(runtime, /withBrowserTools\(toolNames, known\)/);

  const outInstall = path.join(tmp, "install.mjs");
  await build({
    entryPoints: ["electron/cerebro/capability-install.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: outInstall,
    logLevel: "silent",
  });
  const mod = await import(`file://${outInstall}`);
  const available = [
    "read", "bash",
    "cortex_browser_open", "cortex_browser_screenshot",
    "cortex_chrome_attach", "cortex_chrome_screenshot",
  ];
  const resident = mod.residentToolNames(available);
  assert.ok(resident.includes("cortex_chrome_attach"));
  assert.ok(resident.includes("cortex_browser_open"));
  const afterPreset = mod.withBrowserTools(["read", "bash", "not-a-tool"], available);
  assert.deepEqual(afterPreset, [
    "read", "bash",
    "cortex_browser_open", "cortex_browser_screenshot",
    "cortex_chrome_attach", "cortex_chrome_screenshot",
  ]);
  assert.deepEqual(
    mod.withBrowserTools(["read"], ["read"]),
    ["read"],
    "未注册的浏览器工具不能凭空补上",
  );
});

test("未知外部工具拒绝，密码字段不在 schema 里", () => {
  assert.equal(chrome.parseChromeToolCall("open", { url: "https://example.com" }).tool, "open");
  assert.throws(() => chrome.parseChromeToolCall("submit_secret", {}), /Unknown external browser tool/);
  assert.throws(() => chrome.parseChromeToolCall("open", { url: "" }));
});

test("本机 Chrome 可被专用 profile 驱动：打开、点击、截图、关闭", { timeout: 40_000 }, async (t) => {
  if (process.env.CEREBRO_CHROME_LIVE !== "1") {
    t.skip("实机 CDP 需 CEREBRO_CHROME_LIVE=1（沙箱里 Chrome 起不来）");
    return;
  }
  if (!ext.findBrowserBinary()) {
    t.skip("本机没有 Chrome/Edge，跳过实机 CDP");
    return;
  }
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>ext-fixture</title><body>
      <p id="marker">external-browser-marker</p>
      <button id="go" onclick="document.getElementById('marker').textContent='external-browser-clicked'">点我</button>
      <input id="pw" type="password" />
    </body>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const root = mkdtempSync(path.join(tmpdir(), "cortex-ext-browser-live-"));
  const browser = new ext.ExternalBrowser(root);
  try {
    const launched = await browser.launch();
    assert.equal(launched.mode, "launched");
    assert.ok(launched.profile?.includes("external-profile"), launched.profile);
    assert.equal(launched.profile?.includes("/Google/Chrome"), false);
    const page = await browser.open(`http://127.0.0.1:${port}/`);
    const shot = await browser.screenshot(page.targetId);
    assert.equal(shot.mime, "image/jpeg");
    assert.ok(shot.imageBase64.length > 100);
    const before = await browser.snapshot(page.targetId);
    assert.match(before.text, /external-browser-marker/);
    await browser.click(page.targetId, "#go");
    const after = await browser.snapshot(page.targetId);
    assert.match(after.text, /external-browser-clicked/);
    const read = await browser.evaluate(page.targetId, "document.title");
    assert.equal(read.value, "ext-fixture");
    await assert.rejects(() => browser.evaluate(page.targetId, "document.title = 'owned'"));
    await assert.rejects(
      () => browser.type(page.targetId, "#pw", "secret"),
      /password or one-time-code/,
    );
  } finally {
    browser.shutdown();
    await new Promise((resolve) => server.close(resolve));
    // Chrome profile 文件多，安全删除门会拦 rmdir。门禁不清理它。
  }
});
