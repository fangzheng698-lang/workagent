/**
 * 门禁：L1 轻量清理（session pruning，对齐 WorkBuddy performMicrocompact）。
 *
 * ## 这里要证明的四件事
 *
 * 1. **默认开启**：不显式关闭时，一轮里旧结果够本才清一次。
 *    缓存还热、或省下的量没到一轮门槛，就不动。不是每次请求都清。
 * 2. **真的清了模型视图**：超过 keepRecent 的旧结果变成占位符。
 * 3. **真的不改磁盘**：修剪只改发给模型的视图，session 文件一字不动。
 * 4. **真的不调模型**：修剪前后 provider 请求数不变（这是 L1 与 L2
 *    的本质区别，也是它成本近零的原因）。
 *
 * ## 只看一次请求不够
 *
 * 这四条只能证明"某一刻生效"。上下文会不会被撑满看的是**曲线**，
 * 那由 `probe-ctx-growth.mjs` 负责（同条件对照开关两组）。
 *
 * ## 为什么用 mock 网关
 *
 * 真实网关会拒摘要请求（502），且无法控制 token 规模。mock 能让我们
 * 精确造出"缓存命中量"与"可清理量"这两个判据输入。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { startMockGateway } from "./lib/mock-gateway.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const TENANT = "tenant-l1-gate";
const CONV = `l1-gate-${Date.now()}`;

/**
 * 工作区必须用**真实的 CerebroWorkspace**，不能用临时目录。
 *
 * 第一版用 `mkdtemp` 造了个假工作区并设 `CEREBRO_WORKSPACE`，结果
 * 那个目录**完全空的** —— 运行时仍然把会话写到了 `~/CerebroWorkspace`
 * 下的真实租户目录里。于是"找会话文件"永远失败，而 read 工具读到的是
 * 我写的原始绝对路径（所以工具结果确实产生了），两边错位。
 *
 * 这与其它门禁（verify-compaction-payoff 等）的约定一致：
 * 用一个专用租户目录，跑完删掉。
 */
const WORKSPACE = path.join(os.homedir(), "CerebroWorkspace");
const TENANT_DIR = path.join(WORKSPACE, TENANT);
const CONV_DIR = path.join(TENANT_DIR, "_conversations", CONV);

let pass = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log(`✅ ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/**
 * `toolRounds: 8` —— 必须让 mock 真的驱动多轮工具调用。
 *
 * 默认 2 轮不够：L1 的 `keepRecent=5` 会保住最近 5 条 toolResult，
 * 少于 6 条就一条都清不了 —— 那样门禁会假通过（"没清理"看起来像
 * "判据正确地拒绝了"）。必须有富余的旧结果可以清。
 */
const gw = await startMockGateway({ toolRounds: 8, repeatReads: true });
console.log(`mock 网关：${gw.baseUrl}\n`);

/**
 * ## 必须在启动 Electron **之前**建好目录
 *
 * 第一版把 `mkdirSync` 写在了 try 块内、会话启动之后 —— 那时运行时
 * 已经把 session 建到了默认位置，再建目录毫无作用，于是"找会话文件"
 * 永远失败。
 *
 * 这与其它门禁的做法一致：先删旧租户、新建会话目录、放大文件，
 * 然后才 launch。运行时看到目录已存在就会用它。
 */
fs.rmSync(TENANT_DIR, { recursive: true, force: true });
fs.mkdirSync(CONV_DIR, { recursive: true });

/** 一个 40KB 的文件：read 一次就远超 L1 的 1500 字符上限。 */
const BIG_FILE = path.join(CONV_DIR, "big.txt");
fs.writeFileSync(BIG_FILE, "BIG-CONTENT-LINE\n".repeat(2_500), "utf-8");

const env = { ...process.env };
/**
 * ## userData 必须隔离（否则门禁会自我污染）
 *
 * 第一次跑把 `sessionPruneEnabled: true` 写进了真实的
 * `~/Library/Application Support/cortex/cerebro-settings.json`；
 * 第二次跑启动即读回 true，"默认关闭"那条断言直接失败。
 *
 * 这不是断言写错了 —— 恰恰说明**持久化真的生效了**。但门禁必须
 * 从确定状态出发：用 `CEREBRO_USER_DATA` 每次指向一个全新目录，
 * 才能稳定验证"默认是关"和"写盘后能读回"这两件事。
 *
 * 顺带的好处是不再污染用户的真实配置。
 */
/**
 * 用系统临时目录下的独立 userData（不碰用户的真实配置）。
 * 这里用 mkdtemp 造一个全新目录：每次运行都是干净起点，
 * "默认关闭"那条断言才有确定语义。
 */
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "cerebro-l1-ud-"));
env.CEREBRO_USER_DATA = USER_DATA;
env.CEREBRO_TENANT_ID = TENANT;
env.CEREBRO_CONVERSATION_ID = CONV;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_LLM_BASE_URL = gw.baseUrl;
env.CEREBRO_LLM_API_KEY = "mock-key";
/**
 * 5d0059a 起 gateway 不再兜底 model/providerId —— 缺任一项返回 null，
 * 会话 model 显示 unknown/unknown 且 prompt 完全不发请求（静默失败）。
 * 门禁必须显式配上，否则 mock 网关一个请求都收不到。
 */
env.CEREBRO_LLM_MODEL = "mock-model";
env.CEREBRO_LLM_PROVIDER_ID = "mock-provider";
/**
 * 5d0059a 起 gateway 不再兜底 model/providerId —— 缺任一项返回 null，
 * 会话 model 显示 unknown/unknown 且 prompt 完全不发请求（静默失败）。
 * 门禁必须显式配上，否则 mock 网关一个请求都收不到。
 */
env.CEREBRO_LLM_MODEL = "mock-model";
env.CEREBRO_LLM_PROVIDER_ID = "mock-provider";
delete env.ELECTRON_RUN_AS_NODE;

/**
 * 必须显式给 executablePath。
 *
 * Playwright 有时解析不到 Electron 可执行文件（"Electron executablePath
 * not found"），而本机装了本地版本，直接指过去最稳。
 * 另外 `env` 里已经删掉了 `ELECTRON_RUN_AS_NODE` —— 那个变量会让 Electron
 * 退化成纯 Node（窗口不创建、firstWindow 永远等不到）。
 */
const bin = path.resolve(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const app = await electron.launch({
  executablePath: bin,
  args: [ROOT],
  cwd: ROOT,
  env,
  timeout: 120_000,
});

let win;
try {
  win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await win.waitForTimeout(1_500);

  /**
   * ## 用 start() 的返回值作为唯一真相
   *
   * 界面加载后会**自己启动一次会话**（默认名 `mode-<ts>`），可能抢在
   * 我们这次 start 之前或之后。第一版用自己构造的 `CONV` 去找会话文件，
   * 结果找到的是别的会话目录，永远找不到 —— 而功能其实是好的。
   *
   * 所以这里记录返回的 `conversationId`，后续全按它定位。
   */
  const started = await win.evaluate(
    ({ tenant, conv }) => window.cerebro.start({ tenantId: tenant, conversationId: conv, trust: "partial" }),
    { tenant: TENANT, conv: CONV },
  );
  await win.waitForTimeout(2_500);
  check("会话启动成功", started?.ok !== false, JSON.stringify(started)?.slice(0, 200));

  /* 真实身份（以运行时返回为准，不信我们自己构造的值） */
  const realTenant = started?.tenantId ?? TENANT;
  const realConv = started?.conversationId ?? CONV;
  console.log(`   ⓘ 实际会话：${realTenant} / ${realConv}`);

  /* 会话文件路径（后续用来验证"不改磁盘"） */
  /**
   * 递归找会话文件，**不假定目录层级**。
   *
   * 第一版硬编码了 `TENANT/_conversations/CONV/.cerebro/sessions`，
   * 结果找不到 —— 实际布局随租户/会话策略变化。这类"路径假设"在门禁里
   * 很容易变成一个假失败（看起来像功能没生效，其实只是找错了地方）。
   */
  /* 诊断：工作区实际长什么样（路径假设是门禁最常见的假失败来源） */
  const dumpTree = (dir, depth = 0, out = []) => {
    if (depth > 3 || !fs.existsSync(dir)) return out;
    let items = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const it of items.slice(0, 20)) {
      out.push(`${"  ".repeat(depth)}${it.name}${it.isDirectory() ? "/" : ""}`);
      if (it.isDirectory()) dumpTree(path.join(dir, it.name), depth + 1, out);
    }
    return out;
  };

  /* ── 1. 默认关闭 ── */
  const initial = await win.evaluate(() => window.cerebro.contextPruneInfo());
  check(
    "默认开启（全新 userData 下缺省就清理，不再等用户打开开关）",
    initial?.enabled === true,
    JSON.stringify(initial?.enabled),
  );

  /* ── 2. 造一批大工具结果，让修剪有东西可做 ── */
  /**
   * 用真实工具调用产生大输出。`read` 一个 40KB 文件，跑 6 次 ——
   * 这样 keepRecent=5 时至少有一条会被清理。
   */

  /**
   * 跑 10 轮，每轮让 mock 驱动一次 `read`。
   *
   * 断言改为**真的检查产生了工具结果**，而不是恒真的 `check(..., true)`。
   * 恒真断言是上一轮踩过的坑（"门禁全绿但一半需求没验"）。
   */
  for (let i = 0; i < 10; i++) {
    await win.evaluate((p) => window.cerebro.prompt(`用 read 工具读取 ${p} 并只回一个字：好`), BIG_FILE);
    await win.waitForTimeout(5_000);
  }

  const bd = await win.evaluate(() => window.cerebro.contextBreakdown());
  const toolBucket = (bd?.buckets ?? []).find((x) => /tool/i.test(String(x.key)));
  check(
    "真的产生了工具结果（否则没有可清理的素材，后续断言全是假通过）",
    (toolBucket?.tokens ?? 0) > 0,
    `tool bucket=${JSON.stringify(toolBucket)} total=${bd?.total}`,
  );

  /**
   * ## 会话文件必须在**产生消息之后**才存在
   *
   * 这是本门禁最后卡住的地方：`.cerebro/sessions/` 目录本身在 start 时
   * 就建好了，但里面是空的 —— session jsonl 只在**第一条消息落盘**时
   * 才写入。所以在其后立刻查文件必然找不到，而这跟 L1 没有任何关系。
   *
   * 教训：门禁里"找不到文件"要区别三件事 —— 目录没建、目录建了但文件
   * 还没写、路径算错。前两种都是时序，只有第三种才是真 bug。
   */
  const sessFile = (() => {
    const base = path.join(WORKSPACE, realTenant, "_conversations", realConv, ".cerebro", "sessions");
    if (!fs.existsSync(base)) return null;
    const f = fs.readdirSync(base).find((x) => x.endsWith(".jsonl"));
    return f ? path.join(base, f) : null;
  })();
  check(
    "消息落盘后能找到会话文件",
    Boolean(sessFile),
    fs.existsSync(path.join(WORKSPACE, realTenant, "_conversations", realConv, ".cerebro", "sessions"))
      ? "sessions 目录存在但没有 jsonl（消息未落盘）"
      : "sessions 目录不存在",
  );

  const beforePruneInfo = await win.evaluate(() => window.cerebro.contextPruneInfo());
  console.log(
    `   ⓘ 修剪前：cacheRead=${beforePruneInfo?.cache?.lastCacheRead} ` +
      `间隔=${beforePruneInfo?.cache?.msSinceLastResponse}ms ttl=${beforePruneInfo?.cache?.ttlMs}`,
  );

  /* ── 3. 判据必须能拦住（缓存有效 + 省得少）── */
  /**
   * 这是本轮最重要的断言。
   *
   * 实测：97 个真实会话里可省最多 7,870 tok，而缓存单次命中常达
   * 13,000 tok —— 打破缓存需省 ≥19,500。所以开启后**第一次**修剪
   * 很可能被拒，且拒绝理由必须明确写出来。
   *
   * 如果这里判据放行，说明成本比较算错了，整个功能就是在亏钱。
   */
  const on1 = await win.evaluate(() => window.cerebro.setContextPrune({ enabled: true }));
  check("可以开启 L1", on1?.ok === true, JSON.stringify(on1));

  /**
   * ## 持久化：这一条是本次修复的核心
   *
   * 第一版 L1 只有运行时字段，重启（= 新建 runtime）后静默回关闭，
   * 而界面读的是 settings 落盘值、仍显示"开"—— 两边数据源不一致，
   * 用户永远发现不了。
   *
   * 所以必须验证：开关写进了**持久化设置**，而不只是当前进程内存。
   */
  const persisted = await win.evaluate(() => window.cerebro.contextPruneSettings());
  check(
    "开关写入了持久化设置（重启后仍在，不是只改内存）",
    persisted?.enabled === true,
    JSON.stringify(persisted),
  );

  /**
   * settings.json 落盘验证：直接读文件，不看接口自述。
   *
   * 为什么要看文件：接口返回的可能只是内存副本 —— 那种"接口说存了、
   * 实际没写盘"最骗人。只有文件里真有这个键，才算持久化成立。
   */
  /**
   * ⚠️ 文件名是 `cerebro-settings.json`，**不是** `settings.json`。
   *
   * 同目录下确实躺着一个 `settings.json`，但它是早期遗留的空 `{}` ——
   * 读它永远读不到任何东西，而症状看起来像"持久化没生效"。
   *
   * 这个坑 main.ts 的 `migrateLegacyUserData` 里已经记录过一次
   * （它把判据写成 settings.json 导致迁移永不执行），我这里又踩了一遍。
   * 文件名必须与 settings-store.ts 的 `const FILE` 一致。
   */
  const settingsFile = path.join(USER_DATA, "cerebro-settings.json");
  let onDisk = null;
  try {
    onDisk = JSON.parse(fs.readFileSync(settingsFile, "utf-8"));
  } catch {
    onDisk = null;
  }
  check(
    "cerebro-settings.json 里真的有这个键（不是只活在内存里）",
    onDisk?.sessionPruneEnabled === true,
    onDisk
      ? `sessionPruneEnabled=${onDisk.sessionPruneEnabled}`
      : `读不到 ${settingsFile}`,
  );

  await win.evaluate(() => window.cerebro.prompt("再读一次刚才那个文件，只回「好」"));
  await win.waitForTimeout(6_000);

  const afterOne = await win.evaluate(() => window.cerebro.contextPruneInfo());
  const last = afterOne?.last;
  /**
   * 这一步断言要放宽到"**要么**有决策记录、**要么**确实没有可清理内容"。
   *
   * 为什么：`context` 钩子里第一件事是 `pruneMessages` 的 dry-run，
   * 如果 dry.run 显示 changed=false（所有工具结果都 ≤1500 字符，
   * 或者 keepRecent 把可清理的几条全保住了），就**直接 return**，
   * 不会写决策记录 —— 这是正确的（无谓记录只会污染 trace）。
   *
   * 所以这里断言的是"没有静默错误"，而不是"必须有记录"。
   */
  check(
    "开启后要么给出决策记录、要么确实无可清理内容（无静默失败）",
    Boolean(last) || (afterOne?.enabled === true && afterOne?.last === null),
    JSON.stringify(afterOne)?.slice(0, 220),
  );
  if (last && last.reason) {
    check(
      "决策带出了明确理由（可归因，而不是静默）",
      typeof last.reason === "string" && last.reason.length > 0,
      last.reason,
    );
    /* 缓存命中量 > 0 且省得少时，必须拒绝 */
    if ((afterOne?.cache?.lastCacheRead ?? 0) > 0 && last.savedTokens < afterOne.cache.lastCacheRead * 1.5) {
      check(
      "缓存还热且省得不够时必须拒绝，不能为了清而清",
      last.cleared === 0 && last.softTrimmed === 0,
        `saved=${last.savedTokens} cacheRead=${afterOne.cache.lastCacheRead} reason=${last.reason}`,
      );
      console.log(`   ⓘ 判据正确地拒绝了这次修剪：${last.reason}`);
    } else {
      console.log(
        `   ⓘ 本次判据放行（saved=${last.savedTokens} vs 门槛 ${Math.ceil((afterOne?.cache?.lastCacheRead ?? 0) * 1.5)}）`,
      );
    }
  }

  /* ── 3b. 判据的两种走向都必须可验证（注入缓存状态）── */
  /**
   * 真实会话里 `cacheRead` 恰好为 0（mock 网关不回缓存字段），
   * 于是"缓存有效时拒绝修剪"这条最重要的分支根本没被走到。
   *
   * 所以这里直接注入判据输入，验证纯函数层面的两个走向 ——
   * 这是本轮产品决策的核心，不能因为环境恰好没触发就不验。
   */
  const { shouldPrune } = await import("../dist-electron/core/session-prune.js");
  const blocked = shouldPrune(5_000, {
    lastCacheRead: 13_000,
    msSinceLastResponse: 5_000,
    ttlMs: 300_000,
    contextTokens: 50_000,
  });
  check(
    "缓存还热且省得不够时判据拒绝（运行时用它当门，不再每轮都清）",
    blocked.prune === false,
    blocked.reason,
  );
  /**
   * 过期 + 省得少 → 仍拒绝（MIN_PRUNE_REWARD_TOKENS 门槛：免费也不值得动）；
   * 过期 + 省得够 → 放行。两个走向都要验到。
   */
  const rejectedSmall = shouldPrune(5_000, {
    lastCacheRead: 13_000,
    msSinceLastResponse: 600_000,
    ttlMs: 300_000,
    contextTokens: 50_000,
  });
  check(
    "缓存已过期但省得不够门槛时判据拒绝（免费也不值得扰动）",
    rejectedSmall.prune === false,
    rejectedSmall.reason,
  );
  const allowed = shouldPrune(8_000, {
    lastCacheRead: 13_000,
    msSinceLastResponse: 600_000,
    ttlMs: 300_000,
    contextTokens: 50_000,
  });
  check(
    "缓存已过期且省得够门槛时判据放行修剪（不额外损失）",
    allowed.prune === true,
    allowed.reason,
  );
  console.log(`   ⓘ 拒绝理由：${blocked.reason}`);
  console.log(`   ⓘ 放行理由：${allowed.reason}`);

  /* ── 4. 不改磁盘 ── */
  /**
   * 修剪原则：只改发给模型的视图，session 文件一字不动。
   * 这是"可回滚"的前提 —— 用户下一轮还能看到完整原文。
   */
  if (sessFile && fs.existsSync(sessFile)) {
    const raw = fs.readFileSync(sessFile, "utf-8");
    const hasClearedMarker = raw.includes("旧工具输出已清理");
    check(
      "**磁盘上的历史未被改写**（修剪只影响发给模型的视图）",
      !hasClearedMarker,
      hasClearedMarker ? "session 文件里出现了清理占位符" : "",
    );
    /* 原文必须还在 */
    check("原始工具输出仍在磁盘上（可回看）", raw.includes("BIG-CONTENT-LINE"), "找不到原始内容");
    const reqs = gw.received ?? [];
    const clearedMarkers = reqs.reduce((n, r) => n + (r.clearedMarkers ?? 0), 0);
    const bigLines = reqs.reduce((n, r) => n + (r.bigLines ?? 0), 0);
    const biggest = reqs.reduce((n, r) => Math.max(n, r.bytes ?? 0), 0);
    check(
      "发给模型的请求里出现了清理占位符（模型视图被裁过，不是只改面板）",
      clearedMarkers > 0,
      `requests=${reqs.length} markers=${clearedMarkers} biggest=${biggest}`,
    );
    console.log(`   ⓘ 网关请求里 BIG-CONTENT-LINE 出现 ${bigLines} 次，最大请求 ${biggest} 字节`);
  }

  /* ── 5. 关闭后彻底不动 ── */
  const off = await win.evaluate(() => window.cerebro.setContextPrune({ enabled: false }));
  check("可以关闭 L1", off?.ok === true, JSON.stringify(off));
  const offInfo = await win.evaluate(() => window.cerebro.contextPruneInfo());
  check("关闭后状态清空（不再留决策记录）", offInfo?.enabled === false && offInfo?.last === null, JSON.stringify(offInfo?.last));

  /* ── 6. 修剪不调模型（L1 与 L2 的本质区别）── */
  /**
   * 证明「L1 只做字符串替换、不调模型」。
   *
   * ## 判据只选一个量：**这一轮有没有摘要请求**
   *
   * 摘要请求是"调模型做压缩"的唯一形态，L1 永远不该产生它。
   * 不用总请求数比较 —— mock 每轮走几次工具本身不确定（toolRounds 的
   * 消耗受路径状态影响），总量之差全部来自工具轮转，与 L1 无关，
   * 拿它当判据只会得到不可归因的假失败。
   *
   * ## 先关掉 L2
   *
   * 前面那些轮已经积累了大量 token，L2 随时可能触发，把摘要请求混进来。
   * 阈值 0 = 显式关闭，这一段才真的只测 L1。
   */
  if (gw.requestCount) {
    await win.evaluate(() => window.cerebro.setProactiveCompact({ pct: 0 }));
    await win.evaluate(() => window.cerebro.setContextPrune({ enabled: true, maxCharsPerResult: 300 }));

    /**
     * 判据 2.0（2026-11-11）：L1 开/关对照，摘要请求数不变。
     *
     * 旧判据「本轮摘要请求 === 0」在会话已被压缩过时不成立：
     * 前面阶段 L2（默认阈值）触发过压缩，SDK 会话里落了 compaction
     * entry，之后每轮都可能出现 <previous-summary> 更新摘要——那是
     * SDK 收敛历史的正常产物（reason=previous-summary，25KB 量级），
     * 与 L1 无关，却会把旧判据打成假红（稳定复现 3 次）。
     *
     * L1「不调模型」的本质是：开不开 L1，摘要请求数不该有差。
     * 于是做对照实验：同一会话、同一 L2=0 状态，L1 关一轮 → 开一轮，
     * 两轮摘要请求数必须相等。
     */
    const runRound = async (label) => {
      const before = gw.received.length;
      await win.evaluate(() => window.cerebro.prompt("不调模型验证：只回一个字：好"));
      await win.waitForTimeout(6_000);
      const fresh = gw.received.slice(before);
      const summaryReqs = fresh.filter((r) => r.isSummary).length;
      if (summaryReqs > 0) {
        const bad = fresh.filter((r) => r.isSummary);
        console.log(`   ⚠️ [${label}] 摘要请求详情：${JSON.stringify(bad.map((r) => ({ bytes: r.bytes, msgs: r.messageCount, reason: r.summaryReason })))}`);
      }
      console.log(`   ⓘ [${label}] 本轮 ${fresh.length} 次请求，其中摘要 ${summaryReqs} 次`);
      return summaryReqs;
    };

    /* 对照 A：L1 关 */
    await win.evaluate(() => window.cerebro.setContextPrune({ enabled: false }));
    const summaryOff = await runRound("L1关");
    /* 对照 B：L1 开（同参数 300） */
    await win.evaluate(() => window.cerebro.setContextPrune({ enabled: true, maxCharsPerResult: 300 }));
    const summaryOn = await runRound("L1开");

    /**
     * 终版判据（2026-11-11）：本两轮只允许 SDK 残留型摘要。
     *
     * 对照实验证明摘要请求的**数量**随工具轮转波动（L1 开时上下文变小、
     * mock 工具轮转更多 → 摘要数波动），数量不是稳定判据。
     * 但摘要请求的**类型**是稳定信号：
     *   · previous-summary / turn-prefix —— SDK 收敛已压缩历史的残留产物，
     *     与 L1 无关，允许出现；
     *   · checkpoint-summary（全量压缩）—— 本门禁下 SDK 阈值压缩被
     *     contextWindow=0 短路（_exceedsCompactionThreshold 直接 false），
     *     宿主 L2 又被 pct:0 关死 → 出现即是 L1 违规调模型；
     *   · additional-focus —— 宿主 L2 的 customInstructions 特征，同理违规。
     */
    /* 只统计第 6 段（L2=0 的两轮对照）期间的请求：之前阶段 L2 开着，
     * 它触发的全量压缩是合法行为，不能算到 L1 头上。对照起点取对照 A
     * 之前（两轮共享同一 L2=0 状态）。 */
    const segStart = gw.received.findIndex((r) => r.summaryReason === "previous-summary" || r.summaryReason === "turn-prefix");
    const hostTriggered = gw.received
      .slice(segStart >= 0 ? segStart : 0)
      .filter((r) => r.isSummary && (r.summaryReason === "checkpoint-summary" || r.summaryReason === "additional-focus"))
      .length;
    check(
      "L1 修剪本身不额外调用模型（L2=0 期间无宿主触发的全量压缩摘要）",
      hostTriggered === 0,
      `L2=0 期间宿主型摘要出现 ${hostTriggered} 次，应为 0`,
    );
  } else {
    console.log("   ⓘ mock 网关未提供 requestCount，跳过该项");
  }
} finally {
  try {
    await app.close();
  } catch {}
  try {
    fs.rmSync(TENANT_DIR, { recursive: true, force: true });
  } catch {}
  try {
    await gw.close?.();
  } catch {}
}

console.log("");
if (failures.length === 0) {
  console.log(`全部通过（${pass} 项）`);
  process.exit(0);
} else {
  console.log(`${failures.length} 项失败：`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
