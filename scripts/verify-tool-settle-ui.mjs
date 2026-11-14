/**
 * 真实渲染层验证：审批拒绝后「正在执行」必须收敛。
 *
 * 复现截图那条链路，分两阶段守住一对相反的不变量：
 *   A 审批卡还挂着等人点 → 工具行**应该**显示「正在执行」（不能提前收敛）
 *   B 拒绝 / 超时落地、答案写完 → 工具行必须变成「已拦截」，
 *     不转圈、不新增第二张卡片、整轮不再是「正在处理」
 *
 * 用真实 Electron 窗口 + `pi:event` 注入，和 quiet-transcript 门禁同款。
 * 属重型门禁，必须串行跑（`npm run verify:tool-settle-ui`）。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `settle-${Date.now()}`;
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [
    path.resolve("."),
    "--enable-logging",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-dev-shm-usage",
    "--no-sandbox",
  ],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`),
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForSelector(".composer textarea", { timeout: 30000 });
await page.setViewportSize({ width: 1100, height: 800 });
await page.fill(".composer textarea", "tool settle probe");
await page.locator(".send-button").click();
await page.waitForSelector(".conversation-page .conversation", { timeout: 30000 });

const send = async (payload) => {
  await app.evaluate(({ BrowserWindow }, event) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send("pi:event", event);
  }, payload);
};

const CMD = "pip install pymupdf";
const REASON = "审批超时（180s 无人确认），为保证安全已拒绝执行 bash。";

const snapshot = () => page.evaluate(() => {
  const lines = [...document.querySelectorAll(".tool-line")].map((el) => ({
    cls: el.className || "",
    text: (el.innerText || "").replace(/\s+/g, " ").slice(0, 160),
  }));
  return {
    lines,
    running: document.querySelectorAll(".tool-line.running").length,
    blocked: document.querySelectorAll(".tool-line.blocked").length,
    spinners: document.querySelectorAll(".tool-line .spin").length,
    tpLabels: [...document.querySelectorAll(".tp-label")].map((el) => (el.textContent || "").trim()),
    body: (document.body.innerText || "").replace(/\s+/g, " "),
  };
});

/* ---- A：审批未决，running 是真实的，不许提前收敛 ---- */
await send({ type: "tool-start", callId: "deny-1", tool: "bash", arg: CMD });
await send({
  type: "approval-request",
  id: "ap-1",
  tool: "bash",
  target: CMD,
  timeoutMs: 180000,
  issuedAt: Date.now(),
});
await page.waitForSelector(".tool-line.running", { timeout: 8000 }).catch(() => null);
const pending = await snapshot();
check("审批未决时工具行确实是「正在执行」", pending.running === 1 && pending.lines.some((l) => l.text.includes("正在执行")), JSON.stringify(pending.lines));

/* ---- B：拒绝 / 超时落地，答案写完，agent 彻底停下 ---- */
await send({ type: "approval-resolved", id: "ap-1", allowed: false, scope: "once" });
await send({ type: "shell-blocked", tool: "bash", command: CMD, reason: REASON });
await send({ type: "text", delta: "这一步被卡住了：装包必须你点「允许本次」。" });
await send({ type: "turn-end" });
await send({ type: "settled", aborted: false });

await page.waitForFunction(
  () => !document.querySelector(".tool-line.running") && document.querySelector(".tool-line.blocked"),
  null,
  { timeout: 8000 },
).catch(() => null);
const done = await snapshot();

check("拒绝落地后不再有「正在执行」", done.running === 0 && !done.lines.some((l) => l.text.includes("正在执行")), JSON.stringify(done.lines));
check("工具行收敛成「已拦截」且原因可读", done.blocked === 1 && done.lines[0]?.text.includes("已拦截") && done.body.includes("审批超时"), done.lines[0]?.text ?? "无工具行");
check("一次调用只留一张工具卡片（不新增第二张）", done.lines.length === 1, `count=${done.lines.length}`);
check("工具行不再转圈", done.spinners === 0, `spinners=${done.spinners}`);
check("整轮不再标成「正在处理 / 正在思考」", !done.tpLabels.some((t) => t.includes("正在处理") || t.includes("正在思考")), done.tpLabels.join(",") || "无轮次标题");
check("答案正文与拒绝留痕都在", done.body.includes("这一步被卡住了") && done.body.includes("已拒绝执行"));

await app.close();
if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n工具块终态收敛 UI 门禁通过");
