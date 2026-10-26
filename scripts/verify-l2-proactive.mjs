/**
 * 门禁：L2 阈值主动压缩（真跑 Electron，不只看函数）。
 *
 * ## 要证明的四件事
 *
 * 1. **阈值抬到 100% 后不压** —— 证明触发点真的按配置走，不是写死的小数字。
 * 2. **降到 1%（配合小窗口）后真的压一次** —— 证明整条链路（取值 → 判定 →
 *    compact → 历史被摘要替换）通着，而不是只有一个永远返回 false 的判断。
 * 3. **压完不立刻再压** —— 冷却 + "无实质新内容"保护都生效，否则会无限压缩。
 * 4. **判定理由可读** —— 每次判定都留下 tokens / triggerAt / reason。
 *
 * ## 为什么必须真跑
 *
 * 单测只能证明纯函数的真值表。历史上最容易出现的是"函数对、接线错"：
 * opts 没传进去、钩子没注册、`getContextUsage` 返回 0 导致永不触发 ——
 * 这三类都只在真实运行时暴露。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { startMockGateway } from "./lib/mock-gateway.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const TENANT = "tenant-l2-gate";
const CONV = `l2-gate-${Date.now()}`;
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

const gw = await startMockGateway({ toolRounds: 2, repeatReads: true });
console.log(`mock 网关：${gw.baseUrl}\n`);

fs.rmSync(TENANT_DIR, { recursive: true, force: true });
fs.mkdirSync(CONV_DIR, { recursive: true });
const BIG_FILE = path.join(CONV_DIR, "big.txt");
fs.writeFileSync(BIG_FILE, "BIG-CONTENT-LINE\n".repeat(2_500), "utf-8");

const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "cerebro-l2-ud-"));
const env = { ...process.env };
env.CEREBRO_USER_DATA = USER_DATA;
env.CEREBRO_TENANT_ID = TENANT;
env.CEREBRO_CONVERSATION_ID = CONV;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_LLM_BASE_URL = gw.baseUrl;
env.CEREBRO_LLM_API_KEY = "mock-key";
delete env.ELECTRON_RUN_AS_NODE;

const bin = path.resolve(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const app = await electron.launch({ executablePath: bin, args: [ROOT], cwd: ROOT, env, timeout: 120_000 });

const compactEvents = [];
try {
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await win.waitForTimeout(1_500);

  win.on?.("console", () => {});
  await win.evaluate(() => {
    window.__l2events = [];
    const off = window.cerebro.onEvent?.((e) => {
      if (e?.type === "compaction") window.__l2events.push(e);
    });
    return typeof off;
  }).catch(() => {});

  const started = await win.evaluate(
    ({ tenant, conv }) => window.cerebro.start({ tenantId: tenant, conversationId: conv, trust: "partial" }),
    { tenant: TENANT, conv: CONV },
  );
  await win.waitForTimeout(2_000);
  check("会话启动成功", started?.ok !== false, JSON.stringify(started)?.slice(0, 160));

  const info0 = await win.evaluate(() => window.cerebro.proactiveCompactInfo());
  check("L2 状态可读（接口通）", typeof info0?.thresholdPct === "number", JSON.stringify(info0)?.slice(0, 200));
  check("缺省阈值是 80%（对齐 WorkBuddy）", info0?.thresholdPct === 80, String(info0?.thresholdPct));

  /* ── 1. 阈值 100%：不该压 ── */
  await win.evaluate(() => window.cerebro.setProactiveCompact({ pct: 100 }));
  for (let i = 0; i < 2; i += 1) {
    await win.evaluate(
      ({ p, n }) => window.cerebro.prompt(`第 ${n} 轮：用 read 读取 ${p}，只回一个字：好`),
      { p: BIG_FILE, n: i + 1 },
    );
    await win.waitForTimeout(4_500);
  }
  const at100 = await win.evaluate(() => window.cerebro.proactiveCompactInfo());
  check(
    "阈值 100% 时不压缩（触发点真的按配置走）",
    at100?.last?.compacted !== true,
    JSON.stringify(at100?.last)?.slice(0, 240),
  );
  check(
    "判定留下可读理由与触发点",
    typeof at100?.last?.reason === "string" && at100.last.reason.length > 0 && at100.last.triggerAt > 0,
    `${at100?.last?.reason} (triggerAt=${at100?.last?.triggerAt})`,
  );
  console.log(`   ⓘ 100% 判定：${at100?.last?.reason}`);

  /* ── 2. 降到 1%：应该压一次 ── */
  const low = await win.evaluate(() => window.cerebro.setProactiveCompact({ pct: 1 }));
  check("阈值可下调到 1%", low?.pct === 1, JSON.stringify(low)?.slice(0, 160));

  await win.evaluate(
    ({ p }) => window.cerebro.prompt(`再来一轮：用 read 读取 ${p}，只回一个字：好`),
    { p: BIG_FILE },
  );
  /* 压缩要调模型写摘要，给足时间 */
  await win.waitForTimeout(12_000);

  const afterLow = await win.evaluate(() => window.cerebro.proactiveCompactInfo());
  check(
    "阈值 1% 时真的触发了压缩（不是只有函数，接线也通）",
    afterLow?.last?.compacted === true,
    JSON.stringify(afterLow?.last)?.slice(0, 260),
  );
  check(
    "压缩后记录了完成时间",
    typeof afterLow?.lastCompactAt === "string" && afterLow.lastCompactAt.length > 0,
    String(afterLow?.lastCompactAt),
  );
  console.log(`   ⓘ 1% 判定：${afterLow?.last?.reason}`);

  /* ── 3. 紧接一轮：冷却/退化保护应拦住 ── */
  await win.evaluate(
    ({ p }) => window.cerebro.prompt(`紧接着一轮：读 ${p}，只回「好」`),
    { p: BIG_FILE },
  );
  await win.waitForTimeout(5_000);
  const afterAgain = await win.evaluate(() => window.cerebro.proactiveCompactInfo());
  check(
    "压缩后不立刻再压（冷却 / 无实质新内容保护生效）",
    afterAgain?.last?.compacted === false,
    JSON.stringify(afterAgain?.last)?.slice(0, 260),
  );
  console.log(`   ⓘ 紧接着那轮的判定：${afterAgain?.last?.reason}`);

  const events = await win.evaluate(() => window.__l2events ?? []);
  compactEvents.push(...events);
  const ended = events.filter((e) => e.phase === "end");
  check(
    "界面上收到了压缩事件（用户看得见，不是黑箱）",
    ended.length > 0,
    `compaction 事件 ${events.length} 条，end ${ended.length} 条`,
  );

  /* ── 4. 设置落盘 ── */
  const settingsFile = path.join(USER_DATA, "cerebro-settings.json");
  let onDisk = null;
  try {
    onDisk = JSON.parse(fs.readFileSync(settingsFile, "utf-8"));
  } catch {
    onDisk = null;
  }
  check(
    "阈值写进了 cerebro-settings.json（重启后不丢）",
    typeof onDisk?.proactiveCompactPct === "number",
    onDisk ? `proactiveCompactPct=${onDisk.proactiveCompactPct}` : `读不到 ${settingsFile}`,
  );

  /* ── 4b. 缓存过期降档：调回默认 80%，闲置久 → 降到 50% ── */
  /**
   * 这一条守的是"降档真的接线了"。
   *
   * 之前的实现里 `msSinceLastResponse` 取的是 `lastUsageSnapshot.at`，
   * 而那个值在 agent_end（L2 判定之前）刚刷新 —— 间隔恒为 0，
   * 降档那条支路写了但永远不会走到。所以必须在真实运行时验证。
   *
   * 注意：上一段刚压过一次，30s 冷却还在。这里先等过冷却，
   * 否则测到的是"冷却中"而不是降档，那是假绿。
   */
  await win.evaluate(() => window.cerebro.setProactiveCompact({ pct: 80 }));
  console.log("   ⓘ 等待冷却窗口过去（30s）…");
  await win.waitForTimeout(31_000);

  /**
   * 等完冷却必须**主动再判一次**才有新记录。
   * 只等不判，读到的仍是上一条「冷却中」—— 那是旧状态，会误判成"没降档"。
   */
  await win.evaluate(
    ({ p }) => window.cerebro.prompt(`热缓存验证：读 ${p}，只回「好」`),
    { p: BIG_FILE },
  );
  await win.waitForTimeout(6_500);

  const warm = await win.evaluate(() => window.cerebro.proactiveCompactInfo());
  check(
    "刚活动过（缓存应当有效）时仍是 80%，不降档",
    (warm?.last?.effectivePct ?? 0) === 80,
    `effectivePct=${warm?.last?.effectivePct} reason=${warm?.last?.reason}`,
  );
  console.log(`   ⓘ 热缓存判定：${warm?.last?.reason}`);

  /**
   * 伪造长闲置：通过**正规接口**告诉运行时"这轮是刚从 2 小时闲置回来"，
   * 它会当场判一次 L2（不等下一轮，因为 prompt 会覆写这个值）。
   *
   * 不 sleep 一小时（那是假等待），也不读内部字段（那是调试后门）。
   */
  const forged = await win.evaluate(() => window.cerebro.setProactiveIdle({ ms: 2 * 60 * 60 * 1000 }));
  if (forged?.ok) {
    const cooled = await win.evaluate(() => window.cerebro.proactiveCompactInfo());
    check(
      "闲置超过 1 小时后降档到 50%（缓存过期不再省，提前压）",
      cooled?.last?.effectivePct === 50,
      `effectivePct=${cooled?.last?.effectivePct} reason=${cooled?.last?.reason}`,
    );
    console.log(`   ⓘ 冷缓存判定：${cooled?.last?.reason}`);
    await win.evaluate(() => window.cerebro.setProactiveIdle({ ms: null }));
  } else {
    check("可以注入闲置时长（降档可验证）", false, JSON.stringify(forged));
  }

  /* ── 5. 历史确实被摘要替换（不是只报了个状态） ── */
  const realTenant = started?.tenantId ?? TENANT;
  const realConv = started?.conversationId ?? CONV;
  const base = path.join(WORKSPACE, realTenant, "_conversations", realConv, ".cerebro", "sessions");
  const sess = fs.existsSync(base) ? fs.readdirSync(base).find((f) => f.endsWith(".jsonl")) : null;
  if (sess) {
    const raw = fs.readFileSync(path.join(base, sess), "utf-8");
    const hasSummary = /summary|摘要|Goal|Progress/.test(raw);
    check("磁盘上出现了摘要条目（压缩真的发生并落盘）", hasSummary, "找不到摘要痕迹");
  } else {
    console.log("   ⓘ 找不到会话文件，跳过摘要落盘检查");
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
}
console.log(`${failures.length} 项失败：`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(1);
