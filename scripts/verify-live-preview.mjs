/**
 * 右侧本地预览门禁。
 *
 * 守的是「生成中的本机页面可以在右侧持续看，关掉回到对话」，
 * 不是再做一个浏览器：
 *   1. 只接受回环地址，且必须带端口
 *   2. 外网、局域网、file、带账号的地址一律拒绝
 *   3. 同一段文本里后出现的地址覆盖先出现的
 *   4. 预览真的接进了右侧面板，关掉只关预览
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
  try { fn(); console.log(`✅ ${label}`); }
  catch (e) { console.log(`❌ ${label}\n   ${e.message}`); fails++; }
};

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) { console.log("❌ 找不到 esbuild"); process.exit(1); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-preview-"));
const out = path.join(tmp, "live-preview.mjs");
execFileSync(esbuildBin, [
  path.resolve("src/live-preview.ts"),
  "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
], { stdio: "pipe" });
const { loopbackPreviewUrl, extractPreviewUrl, previewLabel, preferPageUrl } =
  await import(pathToFileURL(out).href);

check("★ 127.0.0.1 带端口可通过", () => {
  assert.equal(loopbackPreviewUrl("http://127.0.0.1:8087/"), "http://127.0.0.1:8087/");
});
check("★ localhost 带路径可通过", () => {
  const url = loopbackPreviewUrl("http://localhost:9090/dashboard");
  assert.equal(url, "http://localhost:9090/dashboard");
});
check("★ 外网地址拒绝", () => {
  assert.equal(loopbackPreviewUrl("https://example.com/"), null);
});
check("★ 局域网地址拒绝", () => {
  assert.equal(loopbackPreviewUrl("http://192.168.1.8:8087/"), null);
});
check("★ 不带端口的回环地址拒绝（避免打到别的默认服务）", () => {
  assert.equal(loopbackPreviewUrl("http://127.0.0.1/"), null);
});
check("★ 带账号的地址拒绝", () => {
  assert.equal(loopbackPreviewUrl("http://user:pass@127.0.0.1:8087/"), null);
});
check("★ file 协议拒绝", () => {
  assert.equal(loopbackPreviewUrl("file:///Users/qz/Desktop/beelzebub/index.html"), null);
});
check("★ 句末标点不会被吃进地址", () => {
  assert.equal(loopbackPreviewUrl("http://127.0.0.1:8087/。"), "http://127.0.0.1:8087/");
});
check("★ 文本里后出现的地址覆盖前面的", () => {
  const text = "先看 http://127.0.0.1:9090/ 再切到 http://127.0.0.1:8087/login";
  assert.equal(extractPreviewUrl(text), "http://127.0.0.1:8087/login");
});
check("★ 接口地址改看同端口页面", () => {
  assert.equal(
    extractPreviewUrl("http://127.0.0.1:9090/api/system"),
    "http://127.0.0.1:9090/",
  );
});
check("★ 没有地址时返回空", () => {
  assert.equal(extractPreviewUrl("手机银行登录页已写好"), null);
});
check("★ 短标签去掉协议", () => {
  assert.equal(previewLabel("http://127.0.0.1:8087/login"), "127.0.0.1:8087/login");
});

const filesOut = path.join(tmp, "session-files.mjs");
execFileSync(esbuildBin, [
  path.resolve("src/session-files.ts"),
  "--format=esm", "--platform=node", "--bundle", `--outfile=${filesOut}`,
], { stdio: "pipe" });
const { relativeToWorkspace, touchedPaths } = await import(pathToFileURL(filesOut).href);
check("★ 绝对路径收成会话内相对路径", () => {
  assert.equal(relativeToWorkspace("/tmp/ws/web/index.html", "/tmp/ws"), "web/index.html");
});
check("★ 会话外路径不进右侧列表", () => {
  assert.equal(relativeToWorkspace("/etc/passwd", "/tmp/ws"), null);
});
check("★ 只把写工具里的路径标为本轮", () => {
  const paths = touchedPaths([
    { tool: "read", arg: JSON.stringify({ path: "README.md" }) },
    { tool: "write", arg: JSON.stringify({ path: "/tmp/ws/web/index.html" }) },
  ], "/tmp/ws");
  assert.deepEqual(paths, ["web/index.html"]);
  assert.deepEqual(touchedPaths([
    { tool: "write", arg: "已写入 web/index.html" },
  ], "/tmp/ws"), ["web/index.html"]);
});

const app = fs.readFileSync("src/App.tsx", "utf8");
const panel = fs.readFileSync("src/LivePreview.tsx", "utf8");
check("★ 右侧有预览 tab，且只在有地址时出现", () => {
  assert.match(app, /previewUrl &&/);
  assert.match(app, /预览/);
});
check("★ 对话产出在对话信息下，智能体产出在专家信息下", () => {
  const panels = fs.readFileSync("src/InspectorPanels.tsx", "utf8");
  assert.match(panels, /本次对话产出/);
  assert.match(panels, /智能体产出/);
  assert.match(panels, /owner="conversation"/);
  assert.match(panels, /owner="agent"/);
});
check("★ 关掉预览回到对话信息，不关右侧栏", () => {
  assert.match(app, /setInspectorTab\("conv"\)/);
  assert.doesNotMatch(app, /onClose=\{\(\) => \{[^}]*setInspectorOpen\(false\)/);
});
check("★ 预览页用沙箱 iframe，不允许顶层跳出", () => {
  assert.match(panel, /sandbox="allow-forms allow-scripts allow-same-origin"/);
  assert.doesNotMatch(panel, /allow-top-navigation/);
  assert.doesNotMatch(panel, /allow-popups/);
  assert.match(panel, /<iframe/);
});
check("★ 页面暂时打不开时有等待态，不白屏", () => {
  assert.match(panel, /页面还没起来/);
});
check("★ 页面打不开时保留截图兜底", () => {
  assert.match(panel, /previewShot/);
  assert.equal(typeof preferPageUrl, "function");
});

console.log(fails ? `\n${fails} 项失败` : "\n本地预览门禁通过");
process.exit(fails ? 1 : 0);
