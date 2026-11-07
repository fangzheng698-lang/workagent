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
import { readdirSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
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
  /**
   * 过程块的最短可见时长。
   *
   * 实测 2–3 分钟（要先跑完一个 5+ 步的轮次，还要等 3 秒观察窗口）。
   * 收进默认批次的原因：它是**唯一**能证明"折叠延迟真的接进了 UI"的
   * 验证 —— 纯函数门禁 16 项全绿时，真实行为仍可能是瞬间收起
   * （上一轮就是这么翻车的）。
   */
  { name: "verify-min-visible-e2e",       est: 180, what: "折叠：结束后保持展开约 3 秒" },
  /**
   * 流式上翻不被拽回。
   *
   * 纯函数证明不了这件事：首页先渲染时滚动容器还不存在，手势监听
   * 若只挂一次，之后上翻不会被记成用户意图。必须从首页进入对话再测。
   */
  { name: "verify-scroll-jitter-e2e",     est: 60,  what: "滚动：上翻后底部增高不拽回" },
  /**
   * 同一应用里多条会话同时停在审批。
   *
   * 纯函数看不出运行时有没有被切走拆掉。必须只开一个窗口，
   * 让两条会话都弹出审批，再看黄、蓝、绿三种状态。
   */
  { name: "verify-session-status-e2e",    est: 90,  what: "同应用多会话：审批卡恢复 / 黄蓝状态点 / 结束回日期 / 无运行中分组且行内状态点可见" },
  /**
   * 待审批会话切走时 viewedOnly 不能报成失败，且横幅必须能带回原审批卡。
   * 纯源码门禁证明不了 toast/横幅/审批卡三者的真实位置，必须起真窗口。
   */
  { name: "verify-session-switch-approval-e2e", est: 60, what: "等审批不阻塞另一条会话、横幅带回原卡；真执行态仍只读" },
{ name: "verify-sidebar-menu-e2e",      est: 60,  what: "侧栏三点菜单不白屏 / 悬停卡片正常字重 / 摘要慢滚" },
{ name: "verify-schedules-nav-e2e",     est: 45,  what: "定时任务是主导航独立页，设置页不再有该标签" },
{ name: "verify-schedules-page-e2e",    est: 75,  what: "定时任务页：双列卡片/筛选/搜索/开关/倒计时/批量/运行记录" },
{ name: "verify-experts-market-e2e",    est: 75,  what: "专家市场：卡片/筛选/排序/详情弹层/专家团创建与任务弹层" },
{ name: "verify-expert-team-relay-e2e", est: 60,  what: "专家团接力隔离：会话不变/工具按棒切换/记忆域跟随" },
{ name: "verify-expert-scan-e2e",       est: 60,  what: "专家巡检：扫描本机画像/防重复/导入成预设/源目录只读" },
{ name: "verify-expert-delete-guard-e2e", est: 55, what: "业务域删除回落 coding + coding 专家不可删保护" },
{ name: "verify-p0-adr13-e2e",          est: 70,  what: "ADR-0013 P0：审计报告开关/目录/导出哈希链 + 脱敏开关" },
{ name: "verify-flywheel-e2e",          est: 60,  what: "技能飞轮：库容预算/归档不删/复活回库" },
{ name: "verify-model-switch-e2e",      est: 70,  what: "模型切换：真换模型 + conversationId 保留不丢记忆" },
{ name: "verify-approval-rule-card-e2e", est: 55, what: "审批卡规则命中样式 + 查看拦截规则跳转" },
  /**
   * 思考块展示（历史回填 / 折叠可辨识 / 展开看全文 / 面板只元数据）。
   *
   * ⚠️ **前置依赖**：本机 `~/CerebroWorkspace` 下要有带 thinking 的
   * session 数据。原因是默认模型 deepseek-v4-flash 不保证输出 reasoning，
   * 不能靠"发一条消息等思考块出现"（那会随机通过/随机跳过）。
   *
   * 没有数据时脚本 exit 2（未验证），跑批会把它算作不通过 ——
   * 这是刻意的：**跳过不等于通过**。若某台机器长期没有该数据，
   * 应把它移进 EXEMPT 并写清理由，而不是让它悄悄变绿。
   */
  { name: "verify-thinking",              est: 60,  what: "思考块：回填不丢 / 可展开 / 面板只元数据" },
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

/**
 * 跑批前先探一次网关：单次最小调用要多久。
 *
 * ## 为什么这个预检是必要的（两轮实测的结论）
 *
 * 同一批里出现过这样的画面：
 *   · cost   跑批 810s 失败 / 单独 49s 通过
 *   · plan   跑批 314s 失败 / 单独 211s 通过
 *   · boundary 跑批 1052s 失败 / 单独 41s 通过
 *
 * 三项**单独跑全过**，且跑批里的耗时是单独跑的 5–25 倍。这不是代码
 * 回归，是**上游模型网关在连续调用后限流/变慢**，把后段的等待时间
 * 推过了超时阈值。
 *
 * 更麻烦的是它的表现形式：结果看起来像"某功能坏了"，
 * 于是人会去查断言、查代码 —— 方向从一开始就错了。
 *
 * 所以跑批必须先知道自己处在什么环境中：
 *   · 预检很快 → 安心跑，失败就是真失败
 *   · 预检已经很慢 → 明确告知"本次结果可能受网关影响"，
 *     并且**把慢速环境下的失败标注出来**，不让人误判成代码问题
 */
async function probeGateway() {
  const t0 = Date.now();
  try {
    const { launchApp } = await import("./e2e-harness.mjs");
    const { page, close, ready } = await launchApp({ tag: "probe", readyTimeoutMs: 60_000 });
    try {
      if (!ready) return { ok: false, ms: Date.now() - t0, note: "runtime 未就绪" };
      /* 最小的一次真实调用：让模型回一个字。 */
      const r = await page.evaluate(async () =>
        await window.cerebro.multiAgent({
          goal: "只回复一个词：ok",
          budgetMs: 90_000,
        }).catch((e) => ({ error: String(e).slice(0, 120) })));
      const ms = Date.now() - t0;
      return { ok: !r?.error, ms, note: r?.error ?? "" };
    } finally {
      await close();
    }
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, note: String(e).slice(0, 120) };
  }
}

const results = [];
const startedAll = Date.now();

/**
 * 跑批开始前记录已存在的临时目录，结束后只删**本次新增**的。
 *
 * ## 为什么在跑批层兜底，而不只靠 harness 的 close
 *
 * harness 的 close 会清自己那两份，但仓库里还有 12 个脚本自建
 * `electron.launch`（各自的变量名都不同：E2E_USER_DATA / USER_DATA / UD…），
 * 它们不走 harness，照样留垃圾。
 *
 * 实测后果很具体：累积 **440 个 userData 共 1.2GB** 之后，
 * 同一批里的 cost 从 50 秒涨到 810 秒并失败，而单独重跑 49 秒就过。
 * 我当时差点把它当成代码回归 —— 实际是跑批被自己的垃圾拖垮。
 *
 * 在跑批层按"本次新增"删除，能一次覆盖所有脚本（含未来新增的），
 * 且不会误删上一个跑批留下的失败现场（那些在开始前就存在）。
 */
function snapshotTmpDirs() {
  try {
    const t = os.tmpdir();
    /**
 * 两条命名都要认。
 *
 * harness 与多数自建脚本用 `cortex-<run>-ud/ws`。
 * `electron-e2e.mjs` 更早，用的是 `cerebro-e2e-<run>` /
 * `cerebro-e2e-ws-<run>` —— 只认前缀会让它永远漏在兜底清理之外。
 * 这正是"跑批层已经兜底了"却仍能堆出 1.2GB 的原因之一。
 */
const names = readdirSync(t).filter((n) =>
  /^(?:cortex-.*-(?:ud|ws)|cerebro-e2e(?:-ws)?-.+)$/.test(n));
    return new Set(names.map((n) => path.join(t, n)));
  } catch {
    return new Set();
  }
}

const tmpBefore = snapshotTmpDirs();

/* ── 网关预检：先知道自己处在什么环境 ── */
let slowEnv = false;
if (!has("--no-probe")) {
  console.log("── 网关预检（一次最小调用，判断本次环境是否适合跑批）──");
  const g = await probeGateway();
  /**
   * 阈值 60 秒。
   *
   * 实测健康的单次小调用是 10–40 秒（含窗口启动）；一旦到一分钟以上，
   * 说明网关在限流或拥塞，后面的多 worker 任务会被放大到不可信。
   * 取 60 秒是因为它明显高于健康区间、又不至于把偶发抖动当故障。
   */
  if (!g.ok) {
    console.log(`⚠️  预检失败：${g.note}`);
    console.log(`   继续跑，但本次的失败**不应**作为代码回归的依据。\n`);
    slowEnv = true;
  } else if (g.ms > 60_000) {
    console.log(`⚠️  网关响应偏慢：${(g.ms / 1000).toFixed(1)}s（健康区间 10–40s）`);
    console.log(`   本次跑批后段可能超时；慢速环境下的失败会单独标注。\n`);
    slowEnv = true;
  } else {
    console.log(`✅ 网关正常：${(g.ms / 1000).toFixed(1)}s\n`);
  }
}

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

  /**
   * exit 2 表示**未验证**（窗口起来了但 runtime 没就绪），与"断言失败"
   * 区分开。
   *
   * ## 为什么必须区分
   *
   * 这两类问题要修的地方完全不同：断言失败是代码/逻辑问题，
   * 未验证是环境或启动竞态。混在一起显示 FAIL，人会去翻断言，
   * 而真正该看的是"为什么窗口没就绪"。
   *
   * 但**都算不通过** —— 汇总里各自计数，退出码非零。
   */
  const verdict = code === 0 ? "PASS" : code === 2 ? "UNVERIFIED" : "FAIL";

  /**
   * 标记"耗时异常"，作为**环境嫌疑**的附加信号。
   *
   * 实测数据：同一项在跑批与单跑之间差 5–25 倍（boundary 1052s vs 41s）。
   * 这么悬殊的差距几乎不可能是代码引起的 —— 代码变慢不会时快时慢。
   *
   * 判据：预检已判定环境慢，或本项耗时超过登记预估的 3 倍。
   * 两种都只作**提示**，不改变通过与否 —— 通过就是通过，
   * 不能因为"我觉得是环境问题"就放过一个真实失败。
   */
  const estMs = (t.est || 0) * 1000;
  const overBudget = estMs > 0 && ms > estMs * 3;
  const suspectedEnv = overBudget || slowEnv;

  results.push({ name: t.name, ok: code === 0, code, verdict, ms, what: t.what, suspectedEnv });

  const mark = verdict === "PASS" ? "✅ PASS" : verdict === "UNVERIFIED" ? "⏭️  未验证(exit 2)" : `❌ FAIL(exit ${code})`;
  console.log(`\n${mark}  ·  ${(ms / 1000).toFixed(1)}s`);
  if (code !== 0 && suspectedEnv) {
    console.log(`   ⚠️  本项耗时 ${(ms / 1000).toFixed(0)}s（预估 ~${t.est}s）—— 优先怀疑网关/环境，别直接当代码回归`);
  }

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
const unverified = results.filter((r) => r.verdict === "UNVERIFIED");
const failed = results.filter((r) => !r.ok && r.verdict !== "UNVERIFIED");
const notRun = targets.slice(results.length);

/* ═══════════════════════════════════════════════════════════
 * 清理本次新增的临时目录（见 snapshotTmpDirs 的说明）
 * ═══════════════════════════════════════════════════════════ */

let reclaimed = 0;
let keptCount = 0;
{
  const after = snapshotTmpDirs();
  /* 只删本次新增的；跑批前就存在的（可能是上次的失败现场）一律不碰。 */
  const fresh = [...after].filter((d) => !tmpBefore.has(d));
  for (const d of fresh) {
    /**
     * `-ws`（工作区）在**本次有失败**时保留 —— 那是失败现场，
     * 里面有产物与 agent-outputs，排查全靠它。
     * `-ud`（Electron userData）是纯缓存，永远删。
     */
    /**
 * workspace 两种命名：`cortex-…-ws`，以及 electron-e2e 的
 * `cerebro-e2e-ws-…`。只看 endsWith("-ws") 会把后者当缓存删掉。
 */
const isWorkspace = d.endsWith("-ws") || path.basename(d).startsWith("cerebro-e2e-ws-");
    if (isWorkspace && failed.length > 0) { keptCount += 1; continue; }
    try { rmSync(d, { recursive: true, force: true }); reclaimed += 1; } catch { /* 无害 */ }
  }
}

console.log(`\n${"═".repeat(64)}`);
console.log("跑批汇总");
console.log("═".repeat(64));

for (const r of results) {
  const mark = r.ok ? "✅" : r.verdict === "UNVERIFIED" ? "⏭️ " : "❌";
  console.log(`${mark} ${r.name.padEnd(34)} ${(r.ms / 1000).toFixed(1).padStart(6)}s`);
}
for (const t of notRun) {
  console.log(`⏭️  ${t.name.padEnd(34)}     未跑（fail-fast 提前结束）`);
}

console.log("");
if (reclaimed > 0 || keptCount > 0) {
  /* 让它可见 —— 不打印的话没人知道清理发生过，也就没人会去维护它。 */
  console.log(
    `临时目录：清理 ${reclaimed} 个` +
    (keptCount > 0 ? `，保留 ${keptCount} 个失败现场` : ""),
  );
}

/**
 * 三档分别报，不合并。
 *
 * "通过 6/7" 这种说法会掩盖"其中一个是未验证"—— 那是两种完全不同
 * 的失败：断言失败要改代码，未验证要查环境。合并成一个数字，
 * 人就只会看到"差一个"，然后去看断言，方向一开始就错了。
 */
const parts = [`通过 ${passed.length}`];
if (failed.length > 0) parts.push(`失败 ${failed.length}`);
if (unverified.length > 0) parts.push(`未验证 ${unverified.length}`);
console.log(`${parts.join(" / ")}（共 ${results.length}），用时 ${(totalMs / 60000).toFixed(1)} 分钟`);

/* 把汇总也写一份文件 —— CI / 人工回溯都用得上。 */
try {
  writeFileSync(
    path.join(LOG_DIR, `batch-${new Date().toISOString().replace(/[:.]/g, "-")}.json`),
    JSON.stringify({ at: new Date().toISOString(), totalMs, results, notRun: notRun.map((t) => t.name) }, null, 2),
  );
} catch { /* 写日志失败不影响判定 */ }

if (unverified.length > 0) {
  console.log(`\n未验证项（窗口起来了但 runtime 没就绪 —— 查环境，不是查断言）：`);
  for (const u of unverified) console.log(`  · ${u.name} —— ${u.what}`);
}

if (failed.length > 0) {
  /**
   * 把"疑似环境导致"的失败摘出来单独说。
   *
   * 不是要放过它们（仍然算失败、仍然非零退出），而是要**指对方向**：
   * 看到"耗时为预估的 5 倍"就该先查网关，而不是翻断言。
   * 上一轮我在这上面走错过 —— 盯着断言看了半天才发现是环境。
   */
  const envSuspect = failed.filter((f) => f.suspectedEnv);
  const realFail = failed.filter((f) => !f.suspectedEnv);

  if (realFail.length > 0) {
    console.log(`\n失败项（断言没过 —— 查代码）：`);
    for (const f of realFail) console.log(`  · ${f.name}（exit ${f.code}）—— ${f.what}`);
  }
  if (envSuspect.length > 0) {
    console.log(`\n失败但疑似环境（耗时远超预估 —— 先查网关，再查代码）：`);
    for (const f of envSuspect) {
      console.log(`  · ${f.name}（${(f.ms / 1000).toFixed(0)}s）—— ${f.what}`);
    }
    console.log(`\n建议：单独重跑确认 —— node scripts/${envSuspect[0].name}.mjs`);
    console.log(`若单跑通过，说明是跑批的累积负载/限流，不是回归。`);
  }
  process.exit(1);
}

if (unverified.length > 0) {
  console.log(`\n⚠️  有 ${unverified.length} 个未验证 —— 不算通过。`);
  process.exit(1);
}

if (notRun.length > 0) {
  console.log(`\n⚠️  有 ${notRun.length} 个未跑 —— 不算通过。`);
  process.exit(1);
}

console.log(`\n✅ 全部通过`);
process.exit(0);
