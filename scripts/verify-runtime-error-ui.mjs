/**
 * 真窗口：网关 402 必须在对话里变成一条能照着做的提示。
 *
 * 用独立 userData / workspace，不碰用户正在跑的 App；网关指到本机一个
 * 不存在的端口，所以探针不会发真实模型请求、也不消耗额度。
 * 事件从主进程发 pi:event，和运行时订阅的是同一条通道。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const RUN_ID = `runtime-error-${Date.now()}`;
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  args: [
    path.resolve("."),
    "--enable-logging",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-dev-shm-usage",
    "--no-sandbox",
  ],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`),
    /* 杜绝真实请求：这个端口没有服务，任何模型调用都会立刻失败。 */
    CEREBRO_LLM_BASE_URL: "http://127.0.0.1:9/v1",
    CEREBRO_LLM_API_KEY: "e2e-invalid-key",
    CEREBRO_LLM_MODEL: "e2e-no-model",
    CEREBRO_LLM_PROVIDER_ID: "e2e",
  },
  timeout: 120_000,
});

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForSelector(".composer textarea", { timeout: 30_000 });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.fill(".composer textarea", "402 提示探针");
  await page.locator(".send-button").click();
  await page.waitForSelector(".conversation-page .conversation", { timeout: 30_000 });

  const send = (payload) => app.evaluate(({ BrowserWindow }, event) => {
    const win = BrowserWindow.getAllWindows()[0];
    win?.webContents.send("pi:event", event);
  }, payload);

  const bodyText = () => page.locator("body").innerText();
  const before = await bodyText();

  await send({
    type: "error",
    message: 'HTTP 402 {"error":{"message":"成员余额不足","type":"permission_error"}}',
  });
  await page.waitForTimeout(700);
  const after = await bodyText();

  check("402 错误事件画出额度提示", after.includes("额度不足") && !before.includes("额度不足"));
  check("提示带可操作指引", after.includes("测试连通"));
  check("提示带充值 / 换 Key 建议", after.includes("充值") || after.includes("API Key"));
  check("错误块标题仍是运行时错误", after.includes("运行时错误"));

  /* 第二类错误：401 不能被误写成额度问题。 */
  await send({ type: "error", message: "401 Unauthorized: invalid_api_key" });
  await page.waitForTimeout(700);
  const auth = await bodyText();
  check("401 归类为 Key 无效", auth.includes("API Key 无效"));

  /* 普通内部错误要保留原文，不能被吞成一句空话。 */
  await send({ type: "error", message: "某个没见过的内部错误" });
  await page.waitForTimeout(700);
  const plain = await bodyText();
  check("未知错误保留原文", plain.includes("某个没见过的内部错误"));
} finally {
  await app.close();
}

process.exit(fails ? 1 : 0);
