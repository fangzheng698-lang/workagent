/**
 * 对话框斜杠命令的真窗口门禁。
 *
 * 纯函数绿不够：ChatPage 可以不调用它，用户照样把 /login 发给模型。
 * 这里只断言不依赖模型输出的事实：
 *   · 补全能列出 /thinking 的七个档位
 *   · 不认识的命令留在输入框，对话里不出现这条用户消息
 *   · 空闲时插话被主进程拒绝，对话里不出现这条用户消息
 *   · 空闲时 /thinking 能改当前会话档位，且不落进用户设置
 */
import { _electron as electron } from "playwright";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `slash-${Date.now()}`;
const userData = path.join(os.tmpdir(), `cortex-${run}-ud`);
const workspace = path.join(os.tmpdir(), `cortex-${run}-ws`);

/**
 * 第一轮先回一个 bash sleep，第二轮再收尾。
 * 这样窗口会真正停在「执行中」，插话才有东西可插。
 */
const requests = [];
let completions = 0;
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    requests.push(body);
    completions += 1;
    const hold = completions === 1;
    const delta = hold
      ? {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "call_hold",
            type: "function",
            function: { name: "bash", arguments: JSON.stringify({ command: "node -e 'setTimeout(()=>{}, 5000)'" }) },
          }],
        }
      : { role: "assistant", content: "收到插话" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: null }],
    })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: hold ? "tool_calls" : "stop" }],
    })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
const stubPort = stub.address().port;

const app = await electron.launch({
  executablePath: BIN,
  args: [
    path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox",
  ],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: run,
    CEREBRO_USER_DATA: userData,
    CEREBRO_WORKSPACE_HOST: workspace,
    CEREBRO_LLM_BASE_URL: `http://127.0.0.1:${stubPort}/v1`,
    CEREBRO_LLM_API_KEY: "mock-key",
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => document.querySelector("textarea"), null, { timeout: 30000 });

  const ready = await page.waitForFunction(() => {
    const t = document.querySelector(".toast")?.textContent ?? "";
    return !t.includes("启动中") && !t.includes("未就绪");
  }, null, { timeout: 45000 }).then(() => true).catch(() => false);
  check("运行时在 45 秒内离开启动中", ready);
  const idle = await page.waitForFunction(
    () => document.querySelector(".send-button.stop") == null,
    null,
    { timeout: 20000 },
  ).then(() => true).catch(() => false);
  check("发送前会话是空闲的", idle);

  const ta = page.locator("textarea").last();

  await ta.fill("/");
  await page.waitForTimeout(200);
  const hints = await page.locator(".suggest-row").allTextContents();
  const joined = hints.join("\n");
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    check(`补全含 /thinking ${level}`, joined.includes(`thinking ${level}`));
  }
  check("补全仍含 /compact", joined.includes("compact"));

  const before = await page.locator(".conversation").first().innerText().catch(() => "");
  await ta.fill("/login");
  await page.locator("textarea").last().press("Enter");
  const rejectToast = page.locator(".toast").filter({ hasText: "不认识" });
  const rejectSeen = await rejectToast.waitFor({ timeout: 4000 }).then(() => true).catch(() => false);
  check("不认识的命令有提示", rejectSeen);
  const debugReject = await page.evaluate(() => ({
    toast: document.querySelector(".toast")?.textContent ?? "",
    input: document.querySelector("textarea")?.value ?? "",
    streaming: document.querySelector(".send-button.stop") != null,
    user: document.querySelector(".conversation")?.innerText?.slice(0, 240) ?? "",
  }));
  const afterReject = await page.locator(".conversation").first().innerText().catch(() => "");
  check("不认识的命令留在输入框", (await ta.inputValue()) === "/login", await ta.inputValue());
  check("不认识的命令没有进对话", afterReject === before);

  const idleSteer = await page.evaluate(() => window.cerebro.steer("这句不该插进去"));
  check("空闲直接插话被主进程拒绝", idleSteer?.ok === false, JSON.stringify(idleSteer));
  const conv = page.locator(".conversation");
  const convCount = await conv.count();
  check("空闲插话没有进对话", convCount === 0 || (await conv.first().innerText()) === before, `count=${convCount}`);

  const trusted = await page.evaluate(() => window.cerebro.setTrust("full"));
  check("测试会话切到完全信任", trusted?.ok === true, JSON.stringify(trusted));

  await ta.fill("请执行一条慢命令");
  await page.locator("textarea").last().press("Enter");
  const streaming = await page.waitForFunction(
    () => document.querySelector(".send-button.stop") != null,
    null,
    { timeout: 15000 },
  ).then(() => true).catch(() => false);
  check("桩网关让本轮停在执行中", streaming);

  await ta.fill("插话标记 STEER-MARKER");
  await page.locator("textarea").last().press("Enter");
  const steered = await page.locator(".toast").filter({ hasText: "已插入当前这一轮" })
    .waitFor({ timeout: 5000 }).then(() => true).catch(() => false);
  check("执行中发送走插话", steered);
  check("插话后输入框已清空", (await ta.inputValue()) === "");

  const arrived = await page.waitForFunction(() => {
    const body = document.body.innerText;
    return body.includes("STEER-MARKER") || document.querySelector(".send-button.stop") == null;
  }, null, { timeout: 20000 }).then(() => true).catch(() => false);
  const sawMarker = requests.some((body) => body.includes("STEER-MARKER"));
  check("插话在本轮结束前到达模型", arrived && sawMarker, `requests=${requests.length} stop=${await page.locator(".send-button.stop").count()}`);

  await ta.fill("/thinking minimal");
  await ta.press("Enter");
  await page.waitForFunction(
    () => (document.querySelector(".toast")?.textContent ?? "").includes("思考档位"),
    null,
    { timeout: 8000 },
  ).catch(() => null);
  const levelToast = await page.locator(".toast").textContent().catch(() => "");
  const level = await page.evaluate(() => window.cerebro?.thinkingLevel?.() ?? null);
  check("/thinking 有成功提示", (levelToast ?? "").includes("minimal"), levelToast ?? "");
  check("当前会话档位已是 minimal", level === "minimal", String(level));
  check("/thinking 清空了输入框", (await ta.inputValue()) === "");

  const settingsPath = path.join(userData, "cerebro-settings.json");
  const settings = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf-8") : "";
  check("思考档位没有写进用户设置", !settings.includes("minimal"));
} finally {
  await app.close().catch(() => {});
  await new Promise((resolve) => stub.close(resolve));
}

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n斜杠窗口门禁通过");
