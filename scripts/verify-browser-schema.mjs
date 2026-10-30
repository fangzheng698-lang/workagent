/**
 * verify-browser-schema —— 浏览器工具 schema 与安全策略纯逻辑门禁。
 *
 * ## 锁什么（ADR-0011 §2/§6）
 *
 *   1. 12+1 工具全部可解析，未知工具拒绝；
 *   2. target 四种判型 + ref/revision 必配对；
 *   3. URL 白名单：file:/javascript: 拒，http/https/about:blank 过；
 *   4. 权限白名单：只开 clipboard-sanitized-write，读剪贴板永拒；
 *   5. UA 剥离 + Google 域例外；
 *   6. 持久化 URL 剥 OAuth 凭据；
 *   7. 分区命名规则。
 *
 * 纯逻辑门禁：esbuild 打包真跑（AGENTS.md §7 模板）。
 */

import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "verify-browser-"));
const outSchema = path.join(tmp, "schema.mjs");
const outPolicy = path.join(tmp, "policy.mjs");
await build({ entryPoints: ["electron/cerebro/browser/browser-schema.ts"], bundle: true, format: "esm", platform: "node", outfile: outSchema, logLevel: "silent" });
await build({ entryPoints: ["electron/cerebro/browser/browser-policy.ts"], bundle: true, format: "esm", platform: "node", outfile: outPolicy, logLevel: "silent" });
const schema = await import(`file://${outSchema}`);
const policy = await import(`file://${outPolicy}`);

test("19 个工具定义齐全，未知工具拒绝", () => {
  assert.deepEqual(
    [...schema.BROWSER_TOOL_NAMES].sort(),
    ["click", "close_tab", "evaluate", "fill_fields", "list_tabs", "navigate", "open", "press", "recording_start",
     "recording_stop", "request_takeover", "screenshot", "scroll", "select_option", "set_environment",
     "snapshot", "submit_secret", "type", "wait_for"].sort(),
  );
  // open 可解析
  const open = schema.parseBrowserToolCall("open", { url: "https://example.com" });
  assert.equal(open.tool, "open");
  assert.equal(open.args.url, "https://example.com");
  // 未知工具
  assert.throws(() => schema.parseBrowserToolCall("steal_password", {}), /Unknown browser tool/);
});

test("target 四种判型；ref 必须带 revision", () => {
  assert.equal(schema.parseBrowserToolCall("click", { tabId: "t", target: { kind: "ref", ref: "3:main:7", revision: 3 } }).args.target.kind, "ref");
  assert.equal(schema.parseBrowserToolCall("click", { tabId: "t", target: { kind: "css", selector: "#btn" } }).args.target.kind, "css");
  // ref 缺 revision 拒绝
  assert.throws(() => schema.parseBrowserToolCall("click", { tabId: "t", target: { kind: "ref", ref: "3:main:7" } }));
  // point 一期不开放
  assert.throws(() => schema.parseBrowserToolCall("click", { tabId: "t", target: { kind: "point", x: 1, y: 2 } }));
});

test("URL 白名单：file/javascript 拒，http/https/about:blank 过", () => {
  assert.equal(policy.isAllowedMainUrl("https://example.com"), true);
  assert.equal(policy.isAllowedMainUrl("http://localhost:3000"), true);
  assert.equal(policy.isAllowedMainUrl("about:blank"), true);
  assert.equal(policy.isAllowedMainUrl("file:///etc/passwd"), false);
  assert.equal(policy.isAllowedMainUrl("javascript:alert(1)"), false);
  assert.equal(policy.isAllowedMainUrl("chrome-devtools://devtools"), false);
  assert.equal(policy.isAllowedMainUrl("not a url"), false);
  // 归一化：无协议自动补 https，非 http(s) 协议拒绝
  assert.equal(policy.normalizeBrowserUrl("example.com"), "https://example.com/");
  assert.throws(() => policy.normalizeBrowserUrl("file:///etc/passwd"), /browserUrlProtocol/);
});

test("权限白名单：只开 clipboard-sanitized-write", () => {
  assert.equal(policy.isAllowedBrowserPermission("clipboard-sanitized-write"), true);
  assert.equal(policy.isAllowedBrowserPermission("clipboard-read"), false);
  assert.equal(policy.isAllowedBrowserPermission("geolocation"), false);
  assert.equal(policy.isAllowedBrowserPermission("notifications"), false);
  assert.equal(policy.isAllowedBrowserPermission("media"), false);
});

test("UA 剥离 + Google 域例外", () => {
  const ua = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Electron/40.0 Cortex/0.1";
  const clean = policy.sessionBrowserUserAgent(ua);
  assert.ok(!clean.includes("Electron/"), "Electron 标记应剥离");
  assert.ok(!clean.includes("Cortex/"), "Cortex 标记应剥离");
  assert.ok(clean.includes("Chrome/120.0"), "Chromium 版本保留");
  // Google 例外：accounts.google.com 保留 Electron 标记
  const google = policy.browserRequestUserAgent("https://accounts.google.com/signin", ua, "40.10.6");
  assert.ok(google.includes("Electron/40.10.6"), "Google 域保留 Electron 标记");
  const other = policy.browserRequestUserAgent("https://example.com", ua, "40.10.6");
  assert.ok(!other.includes("Electron/"), "其他域不保留");
});

test("持久化 URL 剥 OAuth 凭据", () => {
  const withCode = policy.persistentBrowserUrl("https://app.example.com/cb?code=abc&state=xyz&keep=1#access_token=tok");
  assert.ok(!withCode.includes("code=abc"), "code 应剥掉");
  assert.ok(!withCode.includes("state=xyz"), "state 应剥掉");
  assert.ok(!withCode.includes("access_token"), "fragment token 应剥掉");
  assert.ok(withCode.includes("keep=1"), "普通参数保留");
  // 非 http(s) 落到 about:blank
  assert.equal(policy.persistentBrowserUrl("file:///x"), "about:blank");
});

test("分区命名：共享 + agent 独立（SHA-256 前 32 位）", () => {
  assert.equal(policy.SHARED_BROWSER_PARTITION, "persist:cortex-browser");
  const p1 = policy.agentBrowserPartition("agent-a");
  const p2 = policy.agentBrowserPartition("agent-b");
  assert.ok(p1.startsWith("persist:cortex-browser-agent-"));
  assert.equal(p1.length, "persist:cortex-browser-agent-".length + 32);
  assert.notEqual(p1, p2, "不同 agent 分区不同");
  assert.equal(p1, policy.agentBrowserPartition("agent-a"), "同 agent 分区稳定");
});

test("下载文件名清洗", () => {
  // 路径分隔符替换为 _：坏名字保留证据且不可穿越
  assert.equal(policy.sanitizeDownloadName("../../etc/passwd"), "_.._etc_passwd");
  assert.ok(!policy.sanitizeDownloadName("../../etc/passwd").includes("/"), "不含路径分隔符");
  assert.equal(policy.sanitizeDownloadName("report.pdf"), "report.pdf");
  assert.ok(policy.sanitizeDownloadName("").length > 0, "空名有兜底");
});

rmSync(tmp, { recursive: true, force: true });
console.log("\n全部通过");
