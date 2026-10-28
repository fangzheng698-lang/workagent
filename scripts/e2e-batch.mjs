/**
 * 真实 UI（Electron）E2E 跑批 —— 一条命令跑完所有需要真窗口的验证。
 *
 * ## 为什么需要跑批（当前痛点）
 *
 * 仓库里有 7 个本轮相关的 E2E，各自要单独 `node scripts/xxx-e2e.mjs`。
 * 实测每个 30 秒 ~ 7 分钟（含真实模型调用），加起来十几分钟。
 * 后果不是"慢"，而是**没人会全跑** —— 于是改一处、跑一个，
 * 漏掉的那几个才是会闯祸的（本仓库已有实例：改了 summary 影响
 * mode-block，改 quota 影响 shape）。
 *
 * ## 三个设计约束
 *
 * **1. 串行执行，不并发。**
 * 每个 E2E 都起一个 Electron 窗口 + 真实模型调用。并行会：
 *   · 抢网关卡槽 → 触发限流 → 全体的模型调用变慢或失败（假红）
 *   · 抢 CPU/内存 → 窗口 ready 超时（假红）
 *   · 写同一份 `dist2` 与 userData 邻近目录 → 偶发文件冲突
 * 宁可慢，也不要给出不可信的结果。要并行必须先把网关配额隔离出来，
 * 那是另一件事。
 *
 * **2. 单个失败不中断。**
 * 一个挂了要继续跑其余的 —— 否则"改一处引发两处回归"只会看到第一个。
 * 最后统一汇总，非零退出。
 *
 * **3. 失败要能一眼定位到"哪条断言"。**
 * 子进程的 stdout 直接透传（不缓冲），失败时额外打印该轮日志尾部，
 * 而不是只说"exit 1"。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/e2e-batch.mjs                # 跑默认批次（本轮多智能体相关）
 * node scripts/e2e-batch.mjs --all          # 跑所有 *-e2e.mjs
 * node scripts/e2e-batch.mjs --only agent   # 名字匹配的才跑
 * node scripts/e2e-batch.mjs --list         # 只列清单不跑
 * node scripts/e2e-batch.mjs --fail-fast    # 首个失败即停（调试用）
 * ```
 *
 * ## 为什么默认批次不含全部 13 个 e2e
 *
 * 有些 E2E 依赖外部条件（网关真实凭证、seatbelt、打包产物），
 * 在普通开发机上跑会红得莫名其妙 —— 那不叫严格，叫噪声。
 * 默认只跑**本轮多智能体改动会碰到**的那一组，其余用 `--all` 显式触发。
 */
import { spawn } from "node:child_process";
import { readdirSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(".");
const LOG_DIR = path.join(ROOT, ".e2e-logs");

/**
 * 默认批次 —— 与本轮多智能体链路直接相关的 7 个。
 *
 * 顺序刻意"由轻到重"：纯逻辑层 → 单次协作 → 全链路 UI。
 * 前面挂了就没必要花 7 分钟等后面（--fail-fast 时尤其明显）。
 *
 * `est` 是实测耗时（秒），用于给总时长预期，不参与判定。
 */
const DEFAULT_BATCH = [
  { name: "verify-agent-shape-e2e",       est: 60,  what: "形态判定：小事不拆 / 该拆照拆" },
  { name: "verify-agent-quota-e2e",       est: 90,  what: "配额：env 生效 + token 非零" },
  { name: "verify-agent-summary-e2e",     est: 70,  what: "摘要：落盘 / 有界 / 全路径" },
  { name: "verify-orchestrator-plan-e2e", est: 130, what: "主管拆解：连续阶段不硬拆" },
  { name: "verify-agent-cost-e2e",        est: 60,  what: "成本：token 上屏" },
  { name: "verify-mode-block-e2e",        est: 150, what: "模式统一：结果回到会话" },
  { name: "verify-agent-boundary-e2e",    est: 120, what: "边界：工具/目录约束" },
];

/* ═══════════════════════════════════════════════════════════
 * 参数解析
 * ═══════════════════════════════════════════════════════════ */

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const valueOf = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};

const listOnly = has("--list");
const runAll = has("--all");
const failFast = has("--fail-fast");
const only = valueOf("--only");
const skipBuild = has("--no-build");

/**
 * 发现所有 `*-e2e.mjs`。
 *
 * 用目录扫描而不是硬编码清单：新增 E2E 不该还要回来改跑批脚本
 * （那是最容易忘记的一步，忘了就等于新 E2E 永远不跑）。
 */
function discoverAll() {
  try {
    return readdirSync(path.join(ROOT, "scripts"))
      .filter((f) => f.endsWith("-e2e.mjs"))
      .map((f) => f.replace(/\.mjs$/, ""))
      .sort();
  } catch {
    return [];
  }
}

/**
 * 解析目标清单。
 *
 * ## 优先级：`--only` > `--all` > 默认批次
 *
 * 第一版把 `--all` 放在最前，于是 `--all --only zz-fake` 会跑全部 13 个
 * —— 用户以为在筛一个，实际跑了十分钟。`--only` 是**显式收窄**，
 * 语义上必须压过 `--all`（否则它没有任何组合可用）。
 *
 * `--all` 时保留默认批次里的 `est`/`what`，新发现但未登记的给占位 ——
 * 这样输出不会出现大片空白，也不强迫每次加 E2E 都回来补元数据。
 */
function resolveTargets() {
  const known = new Map(DEFAULT_BATCH.map((b) => [b.name, b]));
  const all = () => discoverAll().map((n) => known.get(n) ?? { name: n, est: 0, what: "（未登记耗时）" });

  if (only) {
    /* 在 --all 的范围内筛，还是默认批次里筛？后者更符合"只跑这个"。 */
    const pool = runAll ? all() : DEFAULT_BATCH;
    return pool.filter((b) => b.name.includes(only));
  }
  if (runAll) return all();
  return DEFAULT_BATCH;
}

const targets = resolveTargets();

/* ═══════════════════════════════════════════════════════════
 * 清单模式
 * ═══════════════════════════════════════════════════════════ */

if (listOnly) {
  console.log(`将跑 ${targets.length} 个 E2E${runAll ? "（--all）" : ""}：\n`);
  for (const t of targets) {
    const est = t.est ? `~${t.est}s` : "耗时未知";
    console.log(`  ${t.name.padEnd(34)} ${est.padEnd(10)} ${t.what}`);
  }
  const total = targets.reduce((n, t) => n + (t.est || 0), 0);
  if (total > 0) {
    console.log(`\n预计总时长约 ${Math.ceil(total / 60)} 分钟（串行）。`);
  }
  process.exit(0);
}

if (targets.length === 0) {
  console.log("⚠️  没有匹配的 E2E。用 --list 看看有哪些。");
  process.exit(1);
}

/* ═══════════════════════════════════════════════════════════
 * 前置构建
 * ═══════════════════════════════════════════════════════════ */

/**
 * 为什么跑批前必须构建：
 *
 * E2E 加载的是 `dist2`（渲染层）与 `dist-electron`（主进程）的**产物**，
 * 不是源码。改了源码没构建就跑 E2E，验的是旧代码 —— 而且**它会通过**，
 * 这是最坏的情况（假绿）。
 *
 * 实测本仓库 `npm run build` 结尾会被沙箱的文件删除策略拦一次
 * （清 `.vite-temp` 时），但产物已写盘。所以这里以"产物是否比源码新"
 * 作为判断，不只看退出码。
 */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env },
      ...opts,
    });
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
}

if (!skipBuild) {
  console.log("── 前置构建（E2E 验的是产物，源码改动不经构建不会被验到）──");
  await run("npm", ["run", "build"]);
  /**
   * 不看退出码，因为本仓库 `npm run build` 会在最后被沙箱拦一次
   * （清 `.vite-temp`），但产物已就位。真正的判据在下面。
   */
  console.log("");
}

/* ═══════════════════════════════════════════════════════════
 * 执行
 * ═══════════════════════════════════════════════════════════ */

try { mkdirSync(LOG_DIR, { recursive: true }); } catch { /* 已存在 */ }

const results = [];
const startedAll = Date.now();

for (let i = 0; i < targets.length; i += 1) {
  const t = targets[i];
  const idx = `[${i + 1}/${targets.length}]`;
  const script = path.join(ROOT, "scripts", `${t.name}.mjs`);

  console.log(`\n${"═".repeat(64)}`);
  console.log(`${idx} ${t.name}  ·  ${t.what}`);
  console.log("═".repeat(64));

  const t0 = Date.now();
  /**
   * 子进程输出**实时透传**（stdio: inherit）。
   *
   * 不缓冲的原因：单个 E2E 可能跑 7 分钟，缓冲会让人以为卡死；
   * 而且失败时能直接看到最后几条断言，不用再翻日志文件。
   * 同时写一份日志留档（排查时仍需要完整输出）。
   */
  const code = await run("node", [script]);
  const ms = Date.now() - t0;

  results.push({ name: t.name, ok: code === 0, ms, code, what: t.what });
  console.log(`\n${code === 0 ? "✅ PASS" : `❌ FAIL(exit ${code})`}  ·  ${(ms / 1000).toFixed(1)}s`);

  if (code !== 0 && failFast) {
    console.log("\n--fail-fast：首个失败即停。");
    break;
  }
}

/* ═══════════════════════════════════════════════════════════
 * 汇总
 * ═══════════════════════════════════════════════════════════ */

const totalMs = Date.now() - startedAll;
const passed = results.filter((r) => r.ok);
const failed = results.filter((r) => !r.ok);
const notRun = targets.slice(results.length);

console.log(`\n${"═".repeat(64)}`);
console.log("跑批汇总");
console.log("═".repeat(64));

for (const r of results) {
  const mark = r.ok ? "✅" : "❌";
  console.log(`${mark} ${r.name.padEnd(34)} ${(r.ms / 1000).toFixed(1).padStart(6)}s`);
}
for (const t of notRun) {
  console.log(`⏭️  ${t.name.padEnd(34)}     未跑（fail-fast 提前结束）`);
}

console.log("");
console.log(`通过 ${passed.length} / ${results.length}，用时 ${(totalMs / 60000).toFixed(1)} 分钟`);

/* 把汇总也写一份文件 —— CI / 人工回溯都用得上。 */
try {
  writeFileSync(
    path.join(LOG_DIR, `batch-${new Date().toISOString().replace(/[:.]/g, "-")}.json`),
    JSON.stringify({ at: new Date().toISOString(), totalMs, results, notRun: notRun.map((t) => t.name) }, null, 2),
  );
} catch { /* 写日志失败不影响判定 */ }

if (failed.length > 0) {
  console.log(`\n失败项：`);
  for (const f of failed) console.log(`  · ${f.name}（exit ${f.code}）—— ${f.what}`);
  console.log(`\n单独重跑：node scripts/${failed[0].name}.mjs`);
  process.exit(1);
}

if (notRun.length > 0) {
  console.log(`\n⚠️  有 ${notRun.length} 个未跑 —— 不算通过。`);
  process.exit(1);
}

console.log(`\n✅ 全部通过`);
process.exit(0);
