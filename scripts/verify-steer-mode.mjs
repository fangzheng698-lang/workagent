/**
 * 「执行中追加消息」两种模式的真窗口门禁（P1）。
 *
 * 只靠源码断言不够：设置存进去了，ChatPage 也可能压根没读它，或者
 * 切页重挂载后把模式丢了。这里走完整 UI 链路：
 *   设置·外观 开关 → 落盘 → 切回对话 → 执行中发送看分流 → 逐条撤销
 *   → 本轮结束后自动发出 → 开关可逆。
 *
 * ⚠️ 不能直接用 window.cerebro.saveSettings() 改模式：它只走 IPC 写盘，
 * 不经过 usePiRuntime.saveSettings，`rt.settings` 镜像不会更新，测出来的
 * 「没生效」是测试手法问题。必须点设置页那个 .switch。
 *
 * 桩网关用 /__control 显式指定「下一次请求挂住」，不按请求计数猜
 * （启动期 self-review 等旁路请求会让计数漂移）。重型窗口门禁，串行跑。
 */
import { _electron as electron } from "playwright";
import * as fs from "node:fs";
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
 * 挂哪一次请求，按**请求体里的主消息标记**判定，而不是「下一个到达的」。
 * 实测踩过：切页新建会话后，setHold() 与主消息之间会插进记忆管理员等
 * 旁路请求，把「下一次挂住」消耗掉，主消息拿到普通回复、本轮秒结束，
 * 后面整组排队断言全成了假红。带 marker 判定的挂起不会被旁路带偏。
 */
let holdMarker = null;
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    if (req.url === "/__control") {
      try {
        const p = JSON.parse(body || "{}");
        holdMarker = p.hold === false ? null : String(p.marker ?? "");
      } catch { holdMarker = null; }
      res.writeHead(200); res.end("ok"); return;
    }
    requests.push(body);
    const hold = holdMarker !== null && holdMarker !== "" && body.includes(holdMarker);
    if (hold) holdMarker = null;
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
  method: "POST", body: JSON.stringify({ hold: true, marker }),
});

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
// 注入式 IDE 的 NODE_OPTIONS=--require=<shim> 会同步阻塞 Pi SDK 模块加载，
// 导致会话宿主 init 不回包（表现为「Pi Runtime 未启动」）。门禁必须隔离它。
delete env.NODE_OPTIONS;
const run = `steer-mode-${Date.now()}`;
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
    /* 登录门要求四项齐全，否则停在「连接模型」页 */
    CEREBRO_LLM_MODEL: "stub-model",
    CEREBRO_LLM_PROVIDER_ID: "openai",
  },
  timeout: 120000,
});

/** 打开设置窗·外观，找到「执行中追加消息」那一行。设置不再占主窗口。 */
const openModeRow = async (page) => {
  await page.locator('[data-nav="settings"]').click();
  const settings = await app.waitForEvent("window", { timeout: 8000 }).catch(() => null)
    ?? app.windows().find((w) => w !== page);
  if (!settings) throw new Error("设置窗口没有打开");
  await settings.locator(".settings-menu button").filter({ hasText: "外观" }).click();
  const row = settings.locator(".setting-row").filter({ hasText: "执行中追加消息" });
  await row.locator(".switch").waitFor({ timeout: 12000 });
  return row.locator(".switch");
};

/**
 * 等代理真能应答（跨进程调用 crosstalk 成功）才算就绪。
 *
 * 只看 UI 文案或 snapshot 字段会提前放行：宿主播化后 snapshot 会先返回
 * 一个骨架、toast 又是异步消失的，此时发的消息会被吞掉（toast 变「启动中」），
 * 整组排队断言就全成了假红。
 */
async function waitReady(page, label) {
  for (let i = 0; i < 60; i += 1) {
    const lvl = await page.evaluate(
      () => window.cerebro?.thinkingLevel?.().catch?.(() => null) ?? null,
    ).catch(() => null);
    if (lvl) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.log(`  [warn] ${label}：代理 60s 内未应答`);
  return false;
}

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => document.querySelector("textarea"), null, { timeout: 30000 });
  await waitReady(page, "首屏");

  /* ── 1. 设置页：从「插话」切到「排队」，并确认落盘 ── */
  const sw = await openModeRow(page);
  const before = await sw.innerText();
  check("设置项默认是插话", before.includes("插话"), before);
  await sw.click();
  const switched = await page.waitForFunction(() => {
    const row = [...document.querySelectorAll(".setting-row")]
      .find((el) => el.textContent?.includes("执行中追加消息"));
    return row?.querySelector(".switch")?.textContent?.includes("排队") ?? false;
  }, null, { timeout: 8000 }).then(() => true).catch(() => false);
  check("开关切到排队", switched, await sw.innerText().catch(() => ""));

  const settingsPath = path.join(userData, "cerebro-settings.json");
  const saved = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf-8") : "";
  check("选择写进设置文件（重启后仍生效）", /"steerMode"\s*:\s*"queue"/.test(saved),
    saved.slice(0, 160));

  /* 切回对话页（这个导航会开一条新会话），信任级别要重新给一次 */
  await page.locator('[data-nav="chat"]').click();
  await page.waitForFunction(() => document.querySelector("textarea"), null, { timeout: 15000 });
  /* 不切信任：切信任会重建 runtime，重建窗口里发的消息会被吞掉。 */
  await waitReady(page, "切回对话页");
  const persisted = await page.evaluate(async () => {
    const s = await window.cerebro.settings();
    return s?.ui?.steerMode ?? null;
  });
  check("切回对话页后模式仍是排队", persisted === "queue", String(persisted));
  const ta = page.locator("textarea").last();

  /* ── 2. 执行中发送：应走排队，而不是 SDK steer ── */
  await setHold("排队模式的主消息");
  await ta.fill("排队模式的主消息");
  await ta.press("Enter");
  const streaming = await page.locator(".send-button.stop")
    .waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
  check("桩网关把本轮停在执行中", streaming);
  await page.waitForTimeout(700);
  const holdState = await page.evaluate(() => ({
    stop: !!document.querySelector(".send-button.stop"),
    bodyTail: document.body.innerText.slice(-320),
  }));
  check("主轮工具确实挂住（稍后仍在执行中）", holdState.stop,
    `reqs=${requests.length} body=${holdState.bodyTail.slice(-180)}`);

  const reqAtQueue = requests.length;
  await ta.fill("排队标记 QUEUE-MARKER");
  await ta.press("Enter");
  await page.waitForTimeout(400);
  const dom = await page.evaluate(() => ({
    inputs: [...document.querySelectorAll("textarea")].map((t) => t.value),
    toasts: [...document.querySelectorAll(".toast")].map((t) => t.textContent),
    queuePanel: document.querySelector(".queue-panel")?.innerText ?? null,
    qpList: document.querySelector(".qp-list")?.innerText ?? null,
    stop: !!document.querySelector(".send-button.stop"),
  }));
  const panelText = await page.locator(".queue-panel").innerText().catch(() => "");
  check("队列头部显示排队中 · 本轮结束后自动发出",
    panelText.includes("排队中") && !panelText.includes("待送达"),
    JSON.stringify(dom).slice(0, 400));
  const queueRowText = await page.locator(".qp-list li").filter({ hasText: "QUEUE-MARKER" })
    .innerText({ timeout: 4000 }).catch(() => "");
  check("队列项状态是「排队」不是「插话」",
    queueRowText.includes("排队") && !queueRowText.includes("插话"), queueRowText.slice(0, 160));
  const toastText = await page.locator(".toast").allTextContents().then((a) => a.join(" | "));
  check("没有出现插话 toast", !toastText.includes("已插入本轮"), toastText.slice(0, 160));
  check("发送后输入框已清空", (await ta.inputValue()) === "");

  /* 排队项不该被 SDK 的 queue_update 收口：tool 还没跑完时它必须还在 */
  await page.waitForTimeout(900);
  check("本轮执行中排队项一直可见",
    (await page.locator(".queue-panel").innerText().catch(() => "")).includes("QUEUE-MARKER"));

  /* ── 3. 逐条撤销 ── */
  await ta.fill("撤销标记 CANCEL-MARKER");
  await ta.press("Enter");
  const cancelRow = page.locator(".qp-list li").filter({ hasText: "CANCEL-MARKER" });
  const cancelVisible = await cancelRow.waitFor({ timeout: 5000 }).then(() => true).catch(() => false);
  check("第二条排队项可见", cancelVisible);
  check("排队项有逐条撤销按钮", (await cancelRow.locator(".qp-del").count()) === 1);
  if (cancelVisible) await cancelRow.locator(".qp-del").click();
  check("撤销后该项从队列消失",
    !(await page.locator(".qp-list").innerText().catch(() => "")).includes("CANCEL-MARKER"));

  /* ── 4. 本轮结束后自动发出，撤销的那条不许发 ── */
  await page.waitForFunction(
    () => document.querySelector(".send-button.stop") == null,
    null, { timeout: 30000 },
  ).catch(() => null);
  const deadline = Date.now() + 20000;
  let autoSent = false;
  while (Date.now() < deadline && !autoSent) {
    autoSent = requests.slice(reqAtQueue).some((b) => b.includes("QUEUE-MARKER"));
    if (!autoSent) await new Promise((r) => setTimeout(r, 250));
  }
  check("本轮结束后排队项自动发出", autoSent,
    `新增请求 ${requests.length - reqAtQueue} 条`);
  check("被撤销的排队项没有发出",
    !requests.slice(reqAtQueue).some((b) => b.includes("CANCEL-MARKER")));
  check("排队消息没有冒充插话送达气泡", (await page.locator(".steer-note").count()) === 0);

  /* ── 5. 设置可逆 ── */
  const sw2 = await openModeRow(page);
  await sw2.click();
  const reverted = await page.waitForFunction(() => {
    const row = [...document.querySelectorAll(".setting-row")]
      .find((el) => el.textContent?.includes("执行中追加消息"));
    return row?.querySelector(".switch")?.textContent?.includes("插话") ?? false;
  }, null, { timeout: 8000 }).then(() => true).catch(() => false);
  check("开关可以切回插话", reverted, await sw2.innerText().catch(() => ""));
} finally {
  await app.close().catch(() => {});
  await new Promise((resolve) => stub.close(resolve));
}

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n执行中追加消息两种模式端到端门禁通过");
