/**
 * 过程区默认只留一行。
 *
 * 截图里的乱，是思考摘要、长命令和「还有 N 行」叠在正式答复上。
 * 这里注入同一条事件链，量折叠后的高度：思考和工具都不能把正文摊开。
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
const RUN_ID = `quiet-${Date.now()}`;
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
await page.fill(".composer textarea", "quiet transcript probe");
await page.locator(".send-button").click();
await page.waitForSelector(".conversation-page .conversation", { timeout: 30000 });

const send = async (payload) => {
  await app.evaluate(({ BrowserWindow }, event) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send("pi:event", event);
  }, payload);
};

const longThink = ["先想清楚迁移步骤。", "路径要改到会话目录。", "写完再核对。", "不要把计划重复写进正文。"].join("\n");
const longCmd = [
  "cd /Users/qz/CerebroWorkspace/tenant-east-gov/_conversations/task-1",
  "&& mkdir -p bid && cp -r /tmp/bid/build.py bid/",
  "&& grep -n OUT bid/build.py",
].join(" ");

await send({ type: "thinking", delta: longThink });
await send({ type: "text", delta: "迁移已经完成。接下来写正文。" });
await send({ type: "tool-start", callId: "quiet-1", tool: "bash", arg: longCmd });
await send({
  type: "tool-end",
  callId: "quiet-1",
  tool: "bash",
  ok: true,
  result: "ok\n".repeat(8).trim(),
});
await send({ type: "turn-end" });

await page.waitForFunction(() => {
  const block = document.querySelector(".process-block.done");
  const tool = document.querySelector(".tool-line");
  return block && tool;
}, null, { timeout: 8000 }).catch(() => null);

const quiet = await page.evaluate(() => {
  const block = document.querySelector(".process-block.done");
  const tool = document.querySelector(".tool-line");
  const arg = tool?.querySelector(".tool-line-arg");
  return {
    thinkH: Math.round(block?.getBoundingClientRect().height ?? 0),
    thinkText: block?.querySelector(".process-head span")?.textContent ?? "",
    body: !!block?.querySelector(".process-body"),
    more: !!document.querySelector(".process-more"),
    toolH: Math.round(tool?.getBoundingClientRect().height ?? 0),
    arg: arg?.textContent ?? "",
    argLines: (arg?.innerText ?? "").split("\n").length,
  };
});
console.log(JSON.stringify(quiet));
check("完成后思考只剩一行标题", quiet.thinkH > 0 && quiet.thinkH <= 36 && quiet.thinkText.startsWith("思考过程") && !quiet.body, JSON.stringify(quiet));
check("不再出现还有 N 行", quiet.more === false);
check("工具行不换行铺命令", quiet.toolH > 0 && quiet.toolH <= 36 && quiet.argLines === 1 && quiet.arg.includes("…"), `h=${quiet.toolH} arg=${quiet.arg}`);

if (quiet.thinkH > 0) {
  await page.locator(".process-block.done .process-head").click();
  const opened = await page.evaluate(() => {
    const body = document.querySelector(".process-block .process-body");
    return { shown: !!body, len: body?.textContent?.length ?? 0 };
  });
  check("点开仍能看到思考全文", opened.shown && opened.len > 20, JSON.stringify(opened));
}

await app.close();
if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n过程区清爽门禁通过");
