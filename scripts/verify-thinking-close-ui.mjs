/**
 * 思考段收口的真窗口门禁。
 *
 * 源码门禁只能证明 closeOpenThinking 被调用。用户看到的是标题：
 * 上一段必须变成「思考过程」，只有最新一段还能写「正在思考」。
 * 事件从主进程发 pi:event，和运行时订阅同一条通道。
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
const RUN_ID = `thinkclose-${Date.now()}`;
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
await page.setViewportSize({ width: 1280, height: 800 });
await page.fill(".composer textarea", "thinking-close probe");
await page.locator(".send-button").click();
await page.waitForSelector(".conversation-page .conversation", { timeout: 30000 });

const send = async (payload) => {
  await app.evaluate(({ BrowserWindow }, event) => {
    const win = BrowserWindow.getAllWindows()[0];
    win?.webContents.send("pi:event", event);
  }, payload);
};

const titles = () => page.evaluate(() =>
  [...document.querySelectorAll(".process-block")].map((el) => ({
    live: el.classList.contains("live"),
    done: el.classList.contains("done"),
    title: [...el.querySelectorAll(".process-head span")]
      .map((s) => s.textContent ?? "")
      .find((t) => t.trim()) ?? "",
  })),
);

await send({ type: "thinking", delta: "先核对上一段为什么还写着正在思考" });
await page.waitForSelector(".process-block.live", { timeout: 5000 });
const streaming = await titles();
check("流式中只有一段，标题是正在思考", streaming.length === 1 && streaming[0].live && streaming[0].title.startsWith("正在思考"), JSON.stringify(streaming));

await send({ type: "text", delta: "上一段到这里结束。" });
await page.waitForFunction(() => {
  const el = document.querySelector(".process-block");
  const title = [...el.querySelectorAll(".process-head span")].map((s) => s.textContent ?? "").find((t) => t.trim()) ?? "";
  return el?.classList.contains("done") && title.startsWith("思考过程");
}, null, { timeout: 5000 }).catch(() => null);
const afterText = await titles();
check("正文到来后上一段收成思考过程", afterText.length === 1 && afterText[0].done && afterText[0].title.startsWith("思考过程"), JSON.stringify(afterText));

await send({ type: "thinking", delta: "再看工具会不会把新段拼回去" });
await page.waitForFunction(() => document.querySelectorAll(".process-block").length === 2, null, { timeout: 5000 }).catch(() => null);
const two = await titles();
check(
  "新思考段独立，且只有它还在思考",
  two.length === 2 && two[0].done && two[0].title.startsWith("思考过程") && two[1].live && two[1].title.startsWith("正在思考"),
  JSON.stringify(two),
);

await send({ type: "tool-start", callId: "probe-1", tool: "read", arg: "package.json" });
await page.waitForFunction(() => {
  const blocks = [...document.querySelectorAll(".process-block")];
  return blocks.length === 2 && blocks.every((el) => el.classList.contains("done"));
}, null, { timeout: 5000 }).catch(() => null);
const afterTool = await titles();
check(
  "工具开始后两段都不再显示正在思考",
  afterTool.length === 2 && afterTool.every((b) => b.done && b.title.startsWith("思考过程") && !b.title.includes("正在思考")),
  JSON.stringify(afterTool),
);

await app.close();
if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n思考段真窗口门禁通过");
