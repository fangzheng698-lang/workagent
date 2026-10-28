/**
 * 边界修复的真实链路**探针**（⚠️ 不是回归门禁）。
 *
 * ## 为什么它不能当门禁 —— 实测证据
 *
 * 2026-10-28 对构建产物做变异（把 `boundary: normalizeBoundary(b)` 改回
 * `boundary: {}`，即复原缺陷），本脚本**仍然全绿**：
 *
 *   ✅ 拓扑是 supervisor / ✅ 无「只读边界」拒绝 / ✅ 两个文件都落盘 549B、559B
 *
 * 原因不是缺陷不存在，而是这条链路**能不能触发缺陷取决于模型输出**：
 * `checkAcceptanceFeasible` 的 wantWrite 靠正则匹配 acceptance 里的
 * 「文件/生成/写入/落盘」等词。模型这次把验收写成
 * 「out/reason-a.md 里写下三句话」—— 不含命中词 → wantWrite=false
 * → 直接判可行 → 缺陷未被触发。
 *
 * 所以「凡是验收要求产出文件的子任务 100% 判不可执行」这个说法
 * **是错的**，正确表述是：**只有当 acceptance 命中写入类关键词时才触发**。
 * 缺陷依然真实（单测 `verify-agent-boundary.mjs` 连 5/11 失败可证），
 * 只是它的触发条件不可由测试控制。
 *
 * ## 那为什么还留着它
 *
 * 它证明的是另一件有价值的事：**修复没有剪掉 Pi 的写盘能力**。
 * worker 在真实模型下真的生成了两个非空文件 —— 这是"能力优先"
 * 的正面证据，也是任何"加治理"改动最容易破坏的东西。
 *
 * 它失败时说明链路真断了；它通过时**不能**说明缺陷已修。
 * 缺陷的回归防护在 `verify-agent-boundary.mjs`（纯逻辑 + 执行层，
 * 已做双变异验证）。
 *
 * ## 判据
 *
 *   A. 拓扑确实 supervisor（否则没进目标路径）
 *   B. 没有「子任务不可执行」的硬失败
 *   C. worker 真的写出了非空文件（能力未被误剪）
 *
 * C 依赖模型配合，缺失时只告警不判红 —— 假红比漏报更浪费人。
 */
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { _electron as electron } from "playwright";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};
const warn = (label, extra = "") => console.log(`⚠️  ${label}${extra ? `  ${extra}` : ""}`);

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `bd-${Date.now()}`;
const wsHost = path.join(os.tmpdir(), `cortex-${run}-ws`);

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: `bd-${Date.now()}`,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: wsHost,
  },
  timeout: 120000,
});
const page = await app.firstWindow();
/**
 * `waitForLoadState` 默认 30 秒超时，跑批时（前面刚退出一堆 Electron，
 * 系统负载高）实测会超时 —— 跑批第 7 项就是这样挂的，报
 * `page.waitForLoadState: Timeout 30000ms exceeded`。
 *
 * 放大到 90 秒，并且**不让它成为致命错误**：页面即使慢，下面的
 * runtime 就绪轮询本来就在等真实的就绪信号。加载态只是最早的提示，
 * 把它当成硬门槛会让"慢"变成"失败"。
 */
await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});

/* 等 runtime 就绪（与既有 e2e 同一口径，不就绪则 SKIP 不假红）。 */
let ready = false;
{
  const rd = Date.now() + 75_000;
  while (Date.now() < rd) {
    ready = await page.evaluate(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      /* workspace 说明目录建好，runtimeReady 说明模型真的能跑 —— 两个都要。 */
      return Boolean(snap?.workspace) && snap?.runtimeReady !== false;
    }).catch(() => false);
    if (ready) break;
    await page.waitForTimeout(2000);
  }
}
if (!ready) {
  /* 未就绪 = 未验证 = 失败。exit 2 让跑批能单独统计，不再混进 PASS。 */
  console.error("⏭️  runtime 75s 未就绪 —— 未验证（exit 2，不算通过）");
  await app.close();
  process.exit(2);
}

const workspace = await page.evaluate(async () => {
  const snap = await window.cerebro?.snapshot?.().catch(() => null);
  return snap?.workspace ?? "";
});
console.log(`会话工作区：${workspace}`);

/**
 * 目标刻意写成"两件彼此独立、各自要落一个文件"。
 * 这样：① 主管该拆成 2 个子任务；② 每个验收都要求产物，
 * 必然触发 `checkAcceptanceFeasible` —— 旧代码在这里全军覆没。
 */
const goal =
  "分别完成两件事，每件都要把结果写成文件：\n" +
  "(1) 在 out/reason-a.md 里写下「为什么索引能加速查询」的三句话答案；\n" +
  "(2) 在 out/reason-b.md 里写下「为什么必须做限流」的三句话答案。\n" +
  "两个文件都必须真实生成，不要只在回复里贴内容。";

console.log("\n真实模型跑 supervisor（多子任务 + 强制产出文件）…");
const t0 = Date.now();
const result = await page.evaluate(async (g) => {
  return await window.cerebro.multiAgent({
    goal: g,
    topology: "supervisor",
    budgetMs: 300_000,
    workerCount: 2,
  }).catch((e) => ({ error: String(e).slice(0, 300) }));
}, goal);
const elapsed = Date.now() - t0;

check("调用返回（没抛异常）", !result?.error, result?.error ?? "");
if (result?.error) {
  await app.close();
  process.exit(1);
}

/* ── A. 拓扑确实进了目标路径 ── */
check("拓扑是 supervisor（已进目标路径）", result.topology === "supervisor", result.topology ?? "-");

/* ── B. 没有硬失败（注意：此项在旧缺陷下也可能通过，见文件头说明） ── */
const infeasible = (result.details ?? []).filter((d) => /子任务不可执行|阶段不可执行/.test(d.error ?? ""));
check("没有「子任务不可执行」的硬失败", infeasible.length === 0, infeasible.map((d) => d.error?.slice(0, 80)).join(" | "));

check("返回了 details", (result.details ?? []).length > 0, `${result.details?.length ?? 0} 项`);

/* ── C. 能力没被误剪：worker 真的写出了文件（软判据） ── */
const outDir = path.join(workspace, "out");
let files = [];
try {
  files = fs.existsSync(outDir) ? fs.readdirSync(outDir) : [];
} catch { /* 目录不可读按空处理 */ }

if (files.length > 0) {
  check("worker 真的产出了文件（能力未被误剪）", true, files.join(", "));
  for (const f of files.slice(0, 2)) {
    const p = path.join(outDir, f);
    const size = fs.statSync(p).size;
    check(`产物非空：${f}`, size > 0, `${size} B`);
  }
} else {
  warn(
    "未在 out/ 下看到产物（模型可能选择在回复里给内容而非落盘）",
    "—— 该项为软判据，不判红",
  );
}

console.log(`\nsummary: ${(result.summary ?? "").replace(/\n/g, " ").slice(0, 200)}`);
console.log(`耗时 ${(elapsed / 1000).toFixed(1)}s`);
await app.close();
/**
 * 关窗口后清掉本次的临时目录。
 *
 * 脚本自建 launch（没走 e2e-harness），所以清理也得自己做。
 * 实测不清会累积：这类目录含完整 Electron userData，单个几十 MB，
 * 累积上百个之后会拖慢后续 E2E 并造成假红。
 *
 * 失败时保留工作区 —— 断言失败最需要看产物到底生成了没有。
 */
try {
  fs.rmSync(path.join(os.tmpdir(), `cortex-${run}-ud`), { recursive: true, force: true });
  if (fails === 0) fs.rmSync(wsHost, { recursive: true, force: true });
  else console.log(`   ↪ 失败现场已保留：${wsHost}`);
} catch { /* 清理失败不影响结论 */ }
console.log("");
console.log(fails === 0 ? "边界真实链路验证通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
