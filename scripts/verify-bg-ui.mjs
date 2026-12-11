/**
 * 后台任务 UI 门禁（真实窗口）。
 *
 * ## 为什么必须验 UI 而不只验管理器
 *
 * 管理器 11 项门禁已证明"进程能起、能杀、会落盘"。但那个能力用户
 * **看不见** —— 没有胶囊就等于没有这个功能（本项目有过教训：
 * IPC 92 条数据但面板显示 0 步）。
 *
 * 所以这里验三件事：
 *   1. 无任务时**完全不渲染**（常驻空胶囊是噪声）
 *   2. 起任务后胶囊出现且文案正确
 *   3. 点开能看到命令、状态、能取消
 */
import { _electron as electron } from "playwright";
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
const run = `bgui-${Date.now()}`;
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: `bgtask-${Date.now()}`,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
    /**
     * 隔离 userData 里没有模型凭据，窗口会卡在「连接模型」引导页，
     * ChatPage（胶囊的挂载点）根本不渲染 —— 2026-12-11 假红 11 项的根因。
     * 哪怕是无效凭据也能让主界面挂载起来（本门禁不依赖模型真实回复）。
     */
    CEREBRO_LLM_BASE_URL: "http://127.0.0.1:9/v1",
    CEREBRO_LLM_API_KEY: "e2e-invalid-key",
    CEREBRO_LLM_MODEL: "e2e-no-model",
    CEREBRO_LLM_PROVIDER_ID: "e2e",
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");

/** 等 runtime 就绪（快时 3s，慢时 60s+，网关限流时段会拖）。 */
let ready = false;
{
  const rd = Date.now() + 60_000;
  let retried = 0;
  while (Date.now() < rd) {
    ready = await page.evaluate(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      return Boolean(snap?.workspace);
    }).catch(() => false);
    if (ready) break;
    if (retried < 2 && (rd - Date.now()) < 45_000 - retried * 15_000) {
      retried += 1;
      await page.evaluate(() => void window.cerebro?.start?.({})).catch(() => {});
    }
    await page.waitForTimeout(2000);
  }
}
if (!ready) {
  console.log("⏭️  runtime 60s 未就绪 —— 跳过 UI 验证（不假红）");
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

/* ── ① 无任务时不渲染胶囊 ── */
const before = await page.evaluate(() => document.querySelectorAll(".bg-tasks").length);
check("没有任务时完全不渲染胶囊（不留空占位）", before === 0, `找到 ${before} 个`);

/* ── ② 起一个真实后台任务 ── */
const started = await page.evaluate(async () => {
  const r = await window.cerebro.bgStart("sh -c 'for i in $(seq 1 300); do echo step-$i; sleep 0.5; done'");
  return r;
});
check("通过 IPC 真的启动了后台任务", started?.ok === true, started?.ok ? started.task?.id : started?.error);

/* 等胶囊出现（轮询） */
let capsule = null;
{
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    capsule = await page.evaluate(() => {
      const el = document.querySelector(".bg-capsule");
      if (!el) return null;
      return {
        text: (el.innerText || "").replace(/\n/g, " ").trim(),
        live: el.classList.contains("live"),
        /* 胶囊必须极小 —— 常驻区域不能撑高输入区 */
        height: Math.round(el.getBoundingClientRect().height),
      };
    }).catch(() => null);
    if (capsule) break;
    await page.waitForTimeout(600);
  }
}

check("运行中的胶囊出现在输入框左下", Boolean(capsule), capsule?.text ?? "未出现");
check("胶囊文案说明「N 个后台任务运行中」", /1 个后台任务运行中/.test(capsule?.text ?? ""), capsule?.text ?? "");
check("运行中状态有 live 标记（配色区分）", capsule?.live === true);
check("胶囊高度足够小（不撑高输入区）", (capsule?.height ?? 999) <= 34, `高 ${capsule?.height}px`);

/* ── ③ 展开详情 ── */
await page.evaluate(() => {
  const btn = document.querySelector(".bg-capsule");
  btn?.click();
});
await page.waitForTimeout(600);

const pop = await page.evaluate(() => {
  const el = document.querySelector(".bg-pop");
  if (!el) return null;
  return {
    rows: el.querySelectorAll(".bg-row").length,
    cmd: (el.querySelector(".bg-cmd")?.innerText || "").trim(),
    status: (el.querySelector(".bg-status")?.innerText || "").trim(),
    hasCancel: Boolean(el.querySelector(".bg-cancel")),
    hasProgressBar: Boolean(el.querySelector(".bg-progress, progress")),
  };
});

check("点开后有任务详情", Boolean(pop) && pop.rows >= 1, `${pop?.rows ?? 0} 行`);
check("详情里显示真实命令（用户要能核对跑的是什么）", /seq 1 300/.test(pop?.cmd ?? ""), pop?.cmd?.slice(0, 50) ?? "");
check("详情里有状态文案", /运行中/.test(pop?.status ?? ""), pop?.status ?? "");
check("运行中的任务提供取消按钮", pop?.hasCancel === true);
check("不画假的进度条（shell 没有可靠进度来源）", pop?.hasProgressBar === false);

/* ── ④ 取消真的生效 ── */
await page.evaluate(() => {
  document.querySelector(".bg-cancel")?.click();
});
let cancelled = false;
{
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const st = await page.evaluate(async () => {
      const list = await window.cerebro.bgList();
      const t = list.find((x) => x.status === "cancelled" || x.status === "failed");
      return t ? t.status : null;
    }).catch(() => null);
    if (st) { cancelled = true; break; }
    await page.waitForTimeout(700);
  }
}
check("点取消后任务真的被终止", cancelled);

/* ── ⑤ 任务结束后胶囊仍在（可回看），但不再显示"运行中" ── */
await page.waitForTimeout(3000);
const after = await page.evaluate(() => {
  const el = document.querySelector(".bg-capsule");
  return el ? { text: (el.innerText || "").replace(/\n/g, " ").trim(), live: el.classList.contains("live") } : null;
});
check(
  "任务结束后胶囊改为显示历史条数（不再谎报运行中）",
  Boolean(after) && !/运行中/.test(after.text) && !after.live,
  after?.text ?? "胶囊消失",
);

await app.close();
console.log("");
console.log(fails === 0 ? "后台任务 UI 门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
