/**
 * live-demo —— 真实操作 Cortex 内置浏览器给用户看。
 *
 * 流程：接管已运行的 app（remote-debugging-port 模式下由 e2e 基建启动），
 * 点 Globe 按钮 → 面板挂载 → 地址栏输入 URL → 回车 → 等页面加载 → 截图。
 * 每一步截图到 /tmp/cortex-live-*.png，全程真实 UI 操作。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const DUMP = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-live-"));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_USER_DATA = DUMP;
env.CEREBRO_TENANT_ID = "tenant-live-demo";
env.CEREBRO_CONVERSATION_ID = `live-${Date.now()}`;

const app = await electron.launch({
  executablePath: path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  args: [path.resolve("."), "--no-sandbox", "--disable-gpu"],
  env,
  timeout: 90_000,
});
const win = await app.firstWindow({ timeout: 60_000 });
await win.waitForSelector("button", { timeout: 45_000 }).catch(() => undefined);
await win.waitForTimeout(7000);

const shot = (n) => win.screenshot({ path: `/tmp/cortex-live-${n}.png`, timeout: 8000, animations: "disabled", caret: "hide" }).catch((e) => console.log(`shot ${n} skipped: ${e.message.split("\n")[0]}`));

console.log("① 应用已启动，欢迎页");
await shot("1-home");

/* ── ② 点 Globe 打开浏览器面板 ── */
const globe = win.locator("button[title='内置浏览器']");
console.log(`② Globe 按钮 × ${await globe.count()}，点击`);
await globe.first().click();
await win.waitForTimeout(1200);
await shot("2-panel-open");
console.log("② 面板已挂载");

/* ── ③ 地址栏输入 URL 并回车（在当前会话打开 example.com） ── */
const addr = win.locator("#browser-address");
console.log(`③ 地址栏 × ${await addr.count()}`);
await addr.first().click();
await addr.first().fill("https://example.com");
await addr.first().press("Enter");
console.log("③ 已回车，等待页面加载");
await win.waitForTimeout(5000);
await shot("3-page-loaded");

/* ── ④ 验证 tab 状态经 IPC 回来 ── */
const state = await win.evaluate(() => window.cerebro.browserState("__live__"));
console.log(`④ tabs=${state?.tabs?.length ?? 0} active=${state?.active?.url ?? "none"}`);
await win.waitForTimeout(1000);
await shot("4-final");

/* ── ⑤ agent 侧真实链路：snapshot（经面板同一条 host 路径） ──
   面板展示是 native WebContentsView；Playwright 截图不含 native 层，
   所以同时用 CDP 抓 native view 的内容证明页面真的加载了。 */
try {
  const session = await win.context().newCDPSession(win);
  const targets = await session.send("Target.getTargets");
  const pageTargets = targets.targetInfos.filter((t) => t.type === "page" && t.url.includes("example.com"));
  console.log(`⑤ native view targets: ${pageTargets.map((t) => t.url).join(", ") || "(none)"}`);
} catch (e) {
  console.log(`⑤ CDP target check skipped: ${e.message}`);
}

await app.close().catch(() => {});
fs.rmSync(DUMP, { recursive: true, force: true });
console.log("\n演示完成。截图：/tmp/cortex-live-*.png");
