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
// 注入式 IDE 的 NODE_OPTIONS=--require=<shim> 会同步阻塞 Pi SDK 模块加载，
// 导致会话宿主 init 不回包（表现为「Pi Runtime 未启动」）。门禁必须隔离它。
delete env.NODE_OPTIONS;
const run = `slash-${Date.now()}`;
const userData = path.join(os.tmpdir(), `cortex-${run}-ud`);
const workspace = path.join(os.tmpdir(), `cortex-${run}-ws`);

/**
 * 让本轮停在「执行中」，插话才有东西可插。
 *
 * ⚠️ 不能按请求计数猜哪次是主消息：启动期会有 self-review / 标题等旁路
 * 请求，实测在真正发消息前就已经有 4 条。曾经用它判定第一个请求 hold，
 * 结果主消息直接跑完，后面整组插话断言全是假红/假绿。
 * 改由 /__control 在按下 Enter 之前显式指定「下一次请求挂住」。
 */
const requests = [];
let holdNext = false;
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    if (req.url === "/__control") {
      try { holdNext = JSON.parse(body || "{}").hold !== false; } catch { holdNext = true; }
      res.writeHead(200); res.end("ok"); return;
    }
    requests.push(body);
    const hold = holdNext;
    holdNext = false;
    const delta = hold
      ? {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: `call_hold_${requests.length}`,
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
const setHold = () => fetch(`http://127.0.0.1:${stubPort}/__control`, {
  method: "POST", body: JSON.stringify({ hold: true }),
});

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
    /* 登录门要求四项齐全；缺这两项会停在「连接模型」页，拿不到输入框 */
    CEREBRO_LLM_MODEL: "stub-model",
    CEREBRO_LLM_PROVIDER_ID: "openai",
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
  /**
   * 用一个**一定不存在**的命令名。
   *
   * 以前写死 /login，但技能是环境相关的：本机装了 baoyu-url-to-markdown
   * 之类的技能后，/login 可能被识别成合法技能命令，断言就变成假红。
   * 这里带一段随机后缀，任何技能都不可能命中。
   */
  const unknownCmd = `/cortex-gate-unknown-${Date.now().toString(36)}`;
  await ta.fill(unknownCmd);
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
  check("不认识的命令留在输入框", (await ta.inputValue()) === unknownCmd, await ta.inputValue());
  check("不认识的命令没有进对话", afterReject === before);

  const idleSteer = await page.evaluate(() => window.cerebro.steer("这句不该插进去"));
  check("空闲直接插话被主进程拒绝", idleSteer?.ok === false, JSON.stringify(idleSteer));
  const conv = page.locator(".conversation");
  const convCount = await conv.count();
  check("空闲插话没有进对话", convCount === 0 || (await conv.first().innerText()) === before, `count=${convCount}`);

  const trusted = await page.evaluate(() => window.cerebro.setTrust("full"));
  check("测试会话切到完全信任", trusted?.ok === true, JSON.stringify(trusted));

  await setHold();
  await ta.fill("请执行一条慢命令");
  await page.locator("textarea").last().press("Enter");
  const streaming = await page.waitForFunction(
    () => document.querySelector(".send-button.stop") != null,
    null,
    { timeout: 15000 },
  ).then(() => true).catch(() => false);
  check("桩网关让本轮停在执行中", streaming);

  const reqCountBeforeSteer = requests.length;
  await ta.fill("插话标记 STEER-MARKER");
  await page.locator("textarea").last().press("Enter");
  const steered = await page.locator(".toast").filter({ hasText: "已插入本轮" })
    .waitFor({ timeout: 5000 }).then(() => true).catch(() => false);
  check("执行中发送走插话", steered);
  check("插话后输入框已清空", (await ta.inputValue()) === "");

  /* P0：发出去的这句话必须一直看得见，而不是只剩一条会消失的 toast */
  const queueVisible = await page.locator(".queue-panel").filter({ hasText: "STEER-MARKER" })
    .waitFor({ timeout: 4000 }).then(() => true).catch(() => false);
  check("插话内容立即可见（队列项带原文）", queueVisible);
  check("队列注明等待送达时机",
    (await page.locator(".queue-panel").innerText().catch(() => "")).includes("待送达"));

  /**
   * 不能用 document.body.innerText 判断「到达」：队列面板里就有这句原文，
   * 条件瞬间为真，测出来是假绿/假红。真正的不变量是「插话文本出现在按下
   * Enter 之后的新请求体里」。Node 侧轮询带硬超时和明确进展判定。
   */
  const deadline = Date.now() + 25000;
  let sawMarker = false;
  while (Date.now() < deadline && !sawMarker) {
    sawMarker = requests.slice(reqCountBeforeSteer).some((body) => body.includes("STEER-MARKER"));
    if (!sawMarker) await new Promise((r) => setTimeout(r, 250));
  }
  check("插话进入下一次模型请求（不是只留在界面上）", sawMarker,
    `新增请求 ${requests.length - reqCountBeforeSteer} 条`);

  /* P1：真正送达后由事件流画用户气泡，待送达项同步收口 */
  const bubble = await page.locator(".message.user").filter({ hasText: "STEER-MARKER" })
    .waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
  check("确认送达后消息流出现用户气泡", bubble);
  const bubbleHtml = await page.locator(".message.user").filter({ hasText: "STEER-MARKER" })
    .first().evaluate((el) => el.outerHTML.slice(0, 360)).catch(() => "");
  check("用户气泡带插话送达标记", (await page.locator(".steer-note").count()) > 0,
    bubbleHtml);
  const queueGone = await page.waitForFunction(
    () => !(document.querySelector(".queue-panel")?.innerText ?? "").includes("STEER-MARKER"),
    null, { timeout: 10000 },
  ).then(() => true).catch(() => false);
  check("送达后待送达项被收口", queueGone);

  await ta.fill("/thinking minimal");
  await ta.press("Enter");
  await page.waitForFunction(
    () => (document.querySelector(".toast")?.textContent ?? "").includes("思考档位"),
    null,
    { timeout: 8000 },
  ).catch(() => null);
  const levelToast = await page.locator(".toast").textContent().catch(() => "");
  const level = await page.evaluate(() => window.cerebro?.thinkingLevel?.() ?? null);
  check("/thinking 有成功提示", (levelToast ?? "").includes("本会话思考档位"), levelToast ?? "");
  /**
   * SDK 会按当前模型的可用档位 clamp：桩模型请求 minimal 实际落到 low。
   * 回执若回显请求值，用户以为切了档、读回来却是另一个值 —— 典型的
   * 「界面说了不算」。`setThinkingLevel` 改为读回 session 生效值后，
   * 这里守「toast 与读回值一致」，比原来断言「一定是 minimal」更实。
   */
  const allowedLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  check("思考档位读回是 SDK 合法档位", allowedLevels.includes(level), String(level));
  check("回执显示实际生效档位（不是请求值）",
    level !== null && (levelToast ?? "").includes(String(level)),
    `toast=${levelToast} level=${level}`);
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
