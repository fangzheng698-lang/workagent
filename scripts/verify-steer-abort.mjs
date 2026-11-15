/**
 * 真实窗口端到端：插话被停止 / 撤回时不得幽灵生效。
 *
 * 断言三件只有真跑起来才看得见的事：
 *  · 停止本轮 → SDK steering 队列一起清空，原文回填输入框，队列项消失；
 *  · 之后下一轮的请求体里不许再出现那句插话（否则就是幽灵消息）；
 *  · 只撤回插话、不停当前轮时，同样回填并消失，且不画"已送达"气泡。
 *
 * 桩网关用 /__control 显式控制"下一次请求要不要拖住"，不按请求计数猜
 * （self-review 等旁路请求会让计数漂移）。此门禁是重型窗口门禁，须串行跑。
 */
import { _electron as electron } from "playwright";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const requests = [];
/**
 * 按请求体里的主消息 marker 判定「该挂住哪一轮」。
 *
 * 不能用「下一个请求挂住」：启动期记忆管理员等旁路请求会抢走那次机会，
 * 主消息落到普通回复、本轮秒结束，停止按钮根本不会出现（整组断言假红）。
 */
let holdMarker = "ABORT-HOLD-ROOT";
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    if (req.url === "/__control") {
      try {
        const ctl = JSON.parse(body || "{}");
        if (typeof ctl.marker === "string") holdMarker = ctl.marker;
      } catch { /* 保持原 marker */ }
      res.writeHead(200); res.end("ok"); return;
    }
    requests.push(body);
    const hold = body.includes(holdMarker);
    const delta = hold
      ? {
          role: "assistant",
          tool_calls: [{
            index: 0, id: `call_hold_${requests.length}`, type: "function",
            function: {
              name: "bash",
              arguments: JSON.stringify({ command: "node -e 'setTimeout(()=>{}, 8000)'" }),
            },
          }],
        }
      : { role: "assistant", content: "桩回复" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: hold ? "tool_calls" : "stop" }],
    })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
const port = stub.address().port;
const setHold = (marker) => fetch(`http://127.0.0.1:${port}/__control`, {
  method: "POST", body: JSON.stringify({ marker }),
});

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
// 注入式 IDE 的 NODE_OPTIONS=--require=<shim> 会同步阻塞 Pi SDK 模块加载，
// 导致会话宿主 init 不回包（表现为「Pi Runtime 未启动」）。门禁必须隔离它。
delete env.NODE_OPTIONS;
const run = `steer-abort-${Date.now()}`;
const userData = path.join(os.tmpdir(), `cortex-${run}-ud`);
const workspace = path.join(os.tmpdir(), `cortex-${run}-ws`);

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
    CEREBRO_LLM_BASE_URL: `http://127.0.0.1:${port}/v1`,
    CEREBRO_LLM_API_KEY: "mock-key",
    /* 登录门要求四项齐全，否则停在配置页 */
    CEREBRO_LLM_MODEL: "stub-model",
    CEREBRO_LLM_PROVIDER_ID: "openai",
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => document.querySelector("textarea"), null, { timeout: 30000 });
  /**
   * 必须等 runtime 真的就绪再发消息。
   *
   * 旧判据「没有启动中 toast」在 toast 还没出现时就立刻通过了，
   * 此时 pi:start 尚未完成，首条消息被吞掉、桩收不到主消息，
   * 后面「停住 → 插话 → 停止」整组断言全假红。
   */
  /**
   * 就绪判据要**同时**满足两件事：
   *   1. snapshot 里 runtimeReady 为真（运行时真的建好了）
   *   2. 界面不再显示「启动中 / 未就绪」toast（否则消息会被吞掉）
   * 只看 snapshot 不够：未就绪时它也可能返回对象。
   */
  /**
   * 就绪判据以**代理真能应答**为准，不看 UI 文案也不看 snapshot 字段。
   *
   * 宿主化之后 snapshot 可能先返回一个 runtimeReady=false 的骨架，而 UI
   * 的「启动中」toast 又是异步消失的；只盯它们会提前放行、把首条消息吞掉。
   * 直接问 thinkingLevel（一次真实的跨进程调用）最可靠。
   */
  let readyOk = false;
  for (let i = 0; i < 60; i += 1) {
    const lvl = await page.evaluate(
      () => window.cerebro?.thinkingLevel?.().catch?.(() => null) ?? null,
    ).catch(() => null);
    if (lvl) { readyOk = true; break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!readyOk) console.log("  [warn] 代理 60s 内未应答，继续执行（后续断言会给出证据）");
  /**
   * 不调 setTrust。
   *
   * 本门禁验的是「插话撤回」，与信任级别无关；而切信任会重建 runtime，
   * 重建窗口里发的消息会被吞掉（toast 变「启动中」），整组断言变假红。
   * 用默认信任即可，工具面差异由 chat-ux 门禁覆盖。
   */
  const ta = page.locator("textarea").last();

  /* ── 场景 1：插话后立刻停止 ── */
  await setHold("慢命令挂起点");
  await ta.fill("慢命令挂起点");
  await ta.press("Enter");
  const streaming1 = await page.locator(".send-button.stop")
    .waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
  check("桩网关把本轮停在执行中", streaming1);

  await ta.fill("停轮插话 ABORT-MARKER");
  await ta.press("Enter");
  const queued1 = await page.locator(".queue-panel").filter({ hasText: "ABORT-MARKER" })
    .waitFor({ timeout: 5000 }).then(() => true).catch(() => false);
  check("停止前插话内容可见", queued1);

  const reqCountAtStop = requests.length;
  await page.locator(".send-button.stop").click();
  /**
   * 按「可点的中止按钮消失」判定，而不是「类名消失」。
   *
   * ChatPage 在 `mode === "agents" && agentsBusy && !streaming` 时渲染的是
   * `<span class="send-button stop" title="多 Agent 执行中，当前不能中途停止">`
   * ——类名与中止按钮完全一样，但它是 span、点不动。ADR-0017 后每会话独立
   * 宿主，"多 Agent 执行中"指示更常驻，只用 querySelector 判 null 会永远等不到。
   */
  const stopped = await page.waitForFunction(
    () => [...document.querySelectorAll(".send-button.stop")]
      .every((el) => el.tagName !== "BUTTON"),
    null, { timeout: 15000 },
  ).then(() => true).catch(() => false);
  check("停止按钮真的停下了本轮", stopped);

  const inputAfterStop = await ta.inputValue();
  check("被撤回的插话原文回填输入框", inputAfterStop.includes("ABORT-MARKER"), inputAfterStop);
  const queueGone1 = await page.waitForFunction(
    () => !document.querySelector(".queue-panel")?.textContent?.includes("ABORT-MARKER"),
    null, { timeout: 5000 },
  ).then(() => true).catch(() => false);
  const queueText = await page.locator(".queue-panel").innerText().catch(() => "");
  check("撤回后队列项消失（不再显示待送达/已撤回）", queueGone1 && !queueText.includes("ABORT-MARKER"), queueText);
  const errorNotes = await page.locator(".error-note").allTextContents();
  check("撤回后对话流不留插话未送达提示",
    !errorNotes.some((t) => t.includes("ABORT-MARKER") || t.includes("插话未送达")),
    JSON.stringify(errorNotes));
  const bubbleAfterStop = await page.locator(".message.user")
    .filter({ hasText: "ABORT-MARKER" }).count();
  check("未送达的插话不画用户气泡", bubbleAfterStop === 0);

  /* 停止之后再开一轮：那句话不许偷偷跟着进模型 */
  await setHold();
  await ta.fill("停止之后的新一轮");
  await ta.press("Enter");
  await page.waitForFunction(
    () => document.querySelector(".send-button.stop") == null,
    null, { timeout: 20000 },
  ).catch(() => null);
  const laterBodies = requests.slice(reqCountAtStop).join("\n");
  check("下一轮请求里没有幽灵插话", !laterBodies.includes("ABORT-MARKER"),
    `新增请求 ${requests.length - reqCountAtStop} 条`);

  /* ── 场景 2：只撤回插话，不停当前轮 ── */
  await setHold();
  await setHold("慢命令挂起点二");
  await ta.fill("慢命令挂起点二");
  await ta.press("Enter");
  const streaming2 = await page.locator(".send-button.stop")
    .waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
  check("第二轮重新停在执行中", streaming2);

  await ta.fill("撤回插话 CLEAR-MARKER");
  await ta.press("Enter");
  const queued2 = await page.locator(".queue-panel").filter({ hasText: "CLEAR-MARKER" })
    .waitFor({ timeout: 5000 }).then(() => true).catch(() => false);
  check("撤回前插话内容可见", queued2);

  await page.locator(".qp-clear").click();
  /**
   * click() 只等 DOM 事件，clearSteer() 是 IPC 往返 + React 重绘；
   * 立刻读 textarea 会读到旧值。等真实结果落地再断言，超时仍判失败。
   */
  const restoredSeen = await page.waitForFunction(
    () => (document.querySelector("textarea")?.value ?? "").includes("CLEAR-MARKER"),
    null, { timeout: 8000 },
  ).then(() => true).catch(() => false);
  const inputAfterClear = await ta.inputValue();
  check("撤回后原文回填输入框", restoredSeen && inputAfterClear.includes("CLEAR-MARKER"), inputAfterClear);
  const queueGone2 = await page.waitForFunction(
    () => !document.querySelector(".queue-panel")?.textContent?.includes("CLEAR-MARKER"),
    null, { timeout: 5000 },
  ).then(() => true).catch(() => false);
  const panelAfterClear = await page.locator(".queue-panel").innerText().catch(() => "");
  check("撤回后该项从队列消失（不再占对话框）",
    queueGone2 && !panelAfterClear.includes("CLEAR-MARKER"), panelAfterClear);
  const notesAfterClear = await page.locator(".error-note").allTextContents();
  check("撤回后对话流不留插话未送达提示",
    !notesAfterClear.some((t) => t.includes("CLEAR-MARKER") || t.includes("插话未送达")),
    JSON.stringify(notesAfterClear));
  check("撤回插话没有停止当前轮", await page.locator(".send-button.stop").count() === 1);
  check("撤回的插话没有被画成已送达气泡",
    (await page.locator(".message.user").filter({ hasText: "CLEAR-MARKER" }).count()) === 0);

  await page.locator(".send-button.stop").click().catch(() => null);
} finally {
  await app.close().catch(() => {});
  await new Promise((resolve) => stub.close(resolve));
}

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n插话停止/撤回端到端门禁通过");
