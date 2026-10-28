/**
 * 多 Agent 实时进度门禁 —— 验证"中间过程可见"。
 *
 * ## 要防的是什么
 *
 * worker 跑在独立 session 里，中间过程天然不可见。加进度通道时最容易
 * 出的问题不是"没做"，而是**做了但用户看不见**：
 *   · 事件发出了，前端没订阅 → 静默丢弃（本项目已踩过 `as never` 那次）
 *   · 事件订阅了，块没渲染 → 数据有、界面没有
 *   · 块渲染了，但一直折叠着 → 用户还是看不到在动
 *
 * 所以这里既验事件流（主进程），也验 DOM（真实窗口）。
 */
import * as os from "node:os";
import * as path from "node:path";
import { _electron as electron } from "playwright";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `agp-${Date.now()}`;
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: `agp-${Date.now()}`,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");

/* 从页面里收集所有 agent-progress 事件（通过 onEvent 旁路监听）。 */
await page.evaluate(() => {
  window.__agpEvents = [];
  const orig = window.cerebro?.onEvent;
  if (orig) {
    /* 再挂一个监听器不会影响 runtime 自身的订阅（Pi 支持多监听）。 */
    window.cerebro.onEvent((e) => {
      if (e && e.type === "agent-progress") window.__agpEvents.push(e);
    });
  }
});

let ready = false;
{
  const rd = Date.now() + 75_000;
  let retried = 0;
  while (Date.now() < rd) {
    /**
     * 用 snapshot.ready 而不是 workspace ——
     * workspace 是算出来的，start() 跑一半就有值，那时发多 Agent 请求
     * 会报"模型运行时未就绪"（实测偶发）。
     */
    ready = await page.evaluate(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      return Boolean(snap?.ready);
    }).catch(() => false);
    if (ready) break;
    if (retried < 2 && (rd - Date.now()) < 60_000 - retried * 20_000) {
      retried += 1;
      await page.evaluate(() => void window.cerebro?.start?.({})).catch(() => {});
    }
    await page.waitForTimeout(2000);
  }
}
if (!ready) {
  console.log("⏭️  runtime 75s 未就绪 —— 跳过（不假红）");
  await app.close();
  /**
 * 跳过 = 未验证，不能算通过。
 *
 * 这里原本是 process.exit(0)（"不假红"）。后果是：跑批与 CI 会把
 * "窗口没起来、一项都没真验"记成 ✅ PASS，与"全部断言通过"完全无法区分。
 * 这正是本仓库反复出现的假绿。改用 exit 2（与断言失败的 1 区分），
 * 跑批会单独统计为"未验证"，且仍然算不通过。
 */
process.exit(2);
}

/* ── 跑一次真实多 Agent（pipeline，2 段以内够验进度） ── */
console.log("\n真实模型跑一次 pipeline，期间采样进度…");
const callPromise = page.evaluate(async () => {
  return window.cerebro.multiAgent({
    goal: "用一句话回答：为什么日志要分级？",
    topology: "pipeline",
    budgetMs: 150_000,
  });
}).catch((e) => ({ error: String(e).slice(0, 200) }));

/** 运行期间轮询采样：进度事件数、agent-run 块、是否展开。 */
let maxEvents = 0;
let sawRunBlock = false;
let sawExpandedWithWorkers = false;
let sawWorkerStep = false;
{
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    const s = await page.evaluate(() => {
      const evs = window.__agpEvents ?? [];
      const run = document.querySelector(".agent-run");
      const rows = document.querySelectorAll(".agent-worker");
      const steps = document.querySelectorAll(".agent-worker-step");
      return {
        events: evs.length,
        kinds: [...new Set(evs.map((e) => e.kind))],
        hasRun: Boolean(run),
        runLive: run?.classList.contains("live") ?? false,
        workers: rows.length,
        steps: steps.length,
        head: (run?.querySelector(".agent-run-head")?.innerText || "").replace(/\n/g, " "),
      };
    }).catch(() => null);
    if (s) {
      maxEvents = Math.max(maxEvents, s.events);
      if (s.hasRun) sawRunBlock = true;
      if (s.runLive && s.workers > 0) sawExpandedWithWorkers = true;
      if (s.steps > 0) sawWorkerStep = true;
    }
    /* 结果返回后仍要多采一会儿（最后几个事件可能紧随其后）。 */
    const done = await Promise.race([
      callPromise.then(() => true),
      new Promise((r) => setTimeout(() => r(false), 0)),
    ]);
    if (done) break;
    await page.waitForTimeout(600);
  }
}

const result = await callPromise;
check("多 Agent 调用成功返回", !result?.error && result?.ok !== undefined, result?.error ?? `ok=${result?.ok}`);
check("收到了 agent-progress 事件（主进程真的在推）", maxEvents > 0, `${maxEvents} 条`);
check("出现过 agent-run 块（前端真的渲染了）", sawRunBlock);
check(
  "运行中有 worker 且块是展开的（用户真能看到在动）",
  sawExpandedWithWorkers,
  sawExpandedWithWorkers ? "" : "全程没捕捉到「运行中且展开」",
);

/* ── 结束后：块保留但折叠，结论块单独存在 ── */
await page.waitForTimeout(3000);
const final = await page.evaluate(() => {
  const run = document.querySelector(".agent-run");
  const notice = document.querySelector(".compaction-note");
  return {
    hasRun: Boolean(run),
    /* 折叠判定：明细容器不在 DOM 里 */
    rowsVisible: Boolean(document.querySelector(".agent-run-rows")),
    hasNotice: Boolean(notice),
    /** 折叠态下**数不到** worker —— 这是折叠的正确表现，不是缺陷。 */
    workersWhileFolded: document.querySelectorAll(".agent-worker").length,
    head: (run?.querySelector(".agent-run-head")?.innerText || "").replace(/\n/g, " "),
  };
});

check("结束后进度块仍在（可回看）", final.hasRun, final.head);
check("结束后自动折叠（结论优先，过程不占屏）", !final.rowsVisible, final.rowsVisible ? "仍展开" : "已折叠");
check("结论块与进度块并存（结论不被过程淹没）", final.hasNotice && final.hasRun);
check(
  "折叠态下 worker 明细不占 DOM（省渲染）",
  final.workersWhileFolded === 0,
  `${final.workersWhileFolded} 个`,
);

/* 手动展开仍可用，且展开后**真的**有 worker 与步骤 */
await page.evaluate(() => document.querySelector(".agent-run-head")?.click());
await page.waitForTimeout(600);
const reopened = await page.evaluate(() => ({
  rows: Boolean(document.querySelector(".agent-run-rows")),
  workers: document.querySelectorAll(".agent-worker").length,
  workerIds: [...document.querySelectorAll(".agent-worker b")].map((b) => (b.textContent || "").trim()),
  steps: document.querySelectorAll(".agent-worker-step").length,
}));

check("手动点开能重新展开（自动折叠不是单向锁死）", reopened.rows);
/**
 * ⚠️ 这里必须断言 **> 0**，不能写 `>= 0` ——
 * 那是个恒真空断言（曾经这么写过，门禁全绿但界面其实是空的）。
 */
check(
  "展开后能看到 worker 明细（数量 > 0）",
  reopened.workers > 0,
  `${reopened.workers} 个：${reopened.workerIds.join(",")}`,
);
check(
  "worker id 是真实编号（worker-1/2/3，不是固定的 worker）",
  reopened.workerIds.length > 0 && reopened.workerIds.every((id) => /^worker-\d+$/.test(id)),
  reopened.workerIds.join(","),
);
/**
 * 工具步骤：只在 worker 真的调工具时才出现。
 *
 * 纯问答任务（"一句话回答…"）不会调工具，steps 为 0 是**正确的**。
 * 所以这里不硬要求 > 0，而是断言"如果收到过 tool 事件，就必须能看到步骤"——
 * 那才是"事件到了但界面没画"的真缺陷。
 */
const toolEventCount = await page.evaluate(
  () => (window.__agpEvents ?? []).filter((e) => e.kind === "tool").length,
);
check(
  "收到过 tool 事件时必须有对应步骤渲染（防「数据有、界面没画」）",
  toolEventCount === 0 || reopened.steps > 0,
  `tool 事件 ${toolEventCount} 条 / 步骤 ${reopened.steps} 个`,
);

await app.close();
console.log("");
console.log(fails === 0 ? "多 Agent 实时进度门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
