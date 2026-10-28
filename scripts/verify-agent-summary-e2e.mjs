/**
 * 摘要化真实链路验证 —— 证明「多 Agent 回传的是有界摘要，全文已落盘」。
 *
 * ## 为什么需要真实链路
 *
 * 纯逻辑门禁（`verify-agent-summary`）只能证明函数行为。
 * 但这条链路有两个真实风险，只有跑起来才看得见：
 *
 *   1. **接线是否真的生效** —— `buildSummaryText` 写好了却没人调用，
 *      是这类改动的典型失败（写了个模块，忘了接）。
 *   2. **落盘是否真的发生** —— 目录不可写、路径算错、并行覆盖，
 *      都只在真实运行时暴露。
 *
 * ## 判据（可机械判定）
 *
 *   A. 回传的 details.output 明显小于原始产出（有界）
 *   B. `.cerebro/agent-outputs/<traceId>/` 下真有文件
 *   C. 落盘文件包含完整内容（不是也被截断了）
 *   D. 对话里出现「全文：」路径（用户能查）
 *
 * ⚠️ 这不是回归门禁：它依赖真实模型产出够长才会触发压缩。
 * 若模型输出本身就短，A 会自然满足而无法区分"压缩生效"与"本来就短"，
 * 所以 A 只做"不超上限"的断言。压缩行为本身由纯逻辑门禁锁定。
 */
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { _electron as electron } from "playwright";
import { cleanupOwnedDirs } from "./e2e-harness.mjs";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/** 与 summarize.ts 的 SUMMARY_BUDGET_CHARS 对齐（单条上限）。 */
const SINGLE_BUDGET = 1200;

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `sm-${Date.now()}`;
const userData = path.join(os.tmpdir(), `cortex-${run}-ud`);
const wsHost = path.join(os.tmpdir(), `cortex-${run}-ws`);
const finish = async (code) => {
  await app.close().catch(() => {});
  cleanupOwnedDirs({ userData, workspace: wsHost, passed: code === 0, runId: run });
  process.exit(code);
};

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: `sm-${Date.now()}`,
    CEREBRO_USER_DATA: userData,
    CEREBRO_WORKSPACE_HOST: wsHost,
  },
  timeout: 120000,
});
const page = await app.firstWindow();
/* 默认 30s 在跑批负载下会超时；加载态只作提示，不设为硬门槛。 */
await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});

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
  await finish(2);
}

const workspace = await page.evaluate(async () =>
  (await window.cerebro?.snapshot?.().catch(() => null))?.workspace ?? "");
console.log(`会话工作区：${workspace}`);

/**
 * 目标刻意要求"写详细内容" —— 让 worker 输出自然变长，
 * 这样摘要压缩才有作用面。
 */
const goal =
  "分别完成两件事，每件都要写详细内容后落成文件：\n" +
  "(1) 在 out/explain-a.md 里详细解释「为什么数据库索引能加速查询」，至少五段，覆盖 B+ 树结构、逻辑读与物理读的区别、回表代价、最左前缀、索引失效场景；\n" +
  "(2) 在 out/explain-b.md 里详细解释「为什么分布式系统必须做限流」，至少五段，覆盖雪崩、重试风暴、队列积压、熔断与限流的分工、令牌桶与漏桶的取舍。\n" +
  "两个文件都必须真实生成。";

console.log("\n真实模型跑 supervisor（要求长产出，以便触发摘要）…");
const t0 = Date.now();
const result = await page.evaluate(async (g) =>
  await window.cerebro.multiAgent({ goal: g, topology: "supervisor", budgetMs: 420_000, workerCount: 2 })
    .catch((e) => ({ error: String(e).slice(0, 300) })), goal);
const elapsed = Date.now() - t0;

check("调用返回（没抛异常）", !result?.error, result?.error ?? "");
if (result?.error) { await finish(1); }

check("返回了 details", (result.details ?? []).length > 0, `${result.details?.length ?? 0} 项`);

/* ── A. 回传有界 ── */
const outputs = (result.details ?? []).map((d) => d.output ?? "");
const maxLen = Math.max(0, ...outputs.map((o) => o.length));
check(
  "回传单条不超过摘要预算（有界）",
  maxLen <= SINGLE_BUDGET + 200,
  `最长 ${maxLen} 字符（预算 ${SINGLE_BUDGET}，允许尾注余量）`,
);

/* ── B/C. 全文落盘且完整 ── */
const outRoot = path.join(workspace, ".cerebro", "agent-outputs");
let dirs = [];
try {
  dirs = fs.existsSync(outRoot) ? fs.readdirSync(outRoot) : [];
} catch { /* 不可读按空处理 */ }

check("已创建 agent-outputs 目录（全文落盘入口）", dirs.length > 0, dirs.join(", ") || "无");

let savedFiles = [];
let savedTotal = 0;
for (const d of dirs) {
  const p = path.join(outRoot, d);
  try {
    for (const f of fs.readdirSync(p)) {
      const fp = path.join(p, f);
      const size = fs.statSync(fp).size;
      savedFiles.push({ name: f, size, path: fp });
      savedTotal += size;
    }
  } catch { /* 忽略不可读目录 */ }
}

check("落盘文件存在", savedFiles.length > 0,
  savedFiles.map((f) => `${f.name}(${f.size}B)`).join(", ") || "无");

/* 落盘应是完整内容 —— 它必须比回传的摘要长（否则压缩没意义）。 */
const longestSaved = Math.max(0, ...savedFiles.map((f) => f.size));
check(
  "落盘内容比回传摘要更长（原文未被截断）",
  longestSaved > maxLen,
  `落盘最长 ${longestSaved}B vs 回传最长 ${maxLen} 字符`,
);

/* ── D. 对话里给出全文路径 ── */
const noticeText = await page.evaluate(() => {
  const conv = document.querySelector(".conversation");
  return conv?.innerText ?? "";
});
check(
  "对话里给出全文路径（用户可查细节）",
  /全文[:：]/.test(noticeText) || /agent-outputs/.test(noticeText),
  /agent-outputs/.test(noticeText) ? "出现 agent-outputs" : "未出现全文路径",
);

/* ── 产物是否真生成（能力未被误剪） ── */
const produced = fs.existsSync(path.join(workspace, "out"))
  ? fs.readdirSync(path.join(workspace, "out")) : [];
check("worker 真实产出了业务文件", produced.length > 0, produced.join(", ") || "无");

console.log(`\nsummary: ${(result.summary ?? "").replace(/\n/g, " ").slice(0, 160)}`);
console.log(`耗时 ${(elapsed / 1000).toFixed(1)}s`);
console.log("");
console.log(fails === 0 ? "摘要化真实链路验证通过" : `${fails} 项失败`);
await finish(fails === 0 ? 0 : 1);
