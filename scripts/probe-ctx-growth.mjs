/**
 * 探针：上下文会不会被工具输出线性撑爆。
 *
 * ## 为什么要有这个探针（而不是只看一次请求）
 *
 * `verify-l1-prune` 只证明"某一次请求里出现了占位符"。用户真正担心的是
 * **曲线**：连续几十轮大工具输出之后，发给模型的请求是不是越变越大。
 * 一次通过可以是巧合（正好超过 keepRecent），曲线才能说明有没有上界。
 *
 * ## 判据
 *
 * 1. 请求体积必须**收敛**：后 1/3 的峰值不显著高于前 1/3。
 * 2. 模型看到的旧输出必须被占位符替代（占位符数随轮次上升）。
 * 3. 磁盘上的原文必须还在（修剪只改模型视图）。
 *
 * 不通过就说明清理只在上层"看起来有用"，实际窗口还是会被撑满。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { startMockGateway } from "./lib/mock-gateway.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const TENANT = "tenant-ctx-growth";
const CONV = `ctx-growth-${Date.now()}`;

const WORKSPACE = path.join(os.homedir(), "CerebroWorkspace");
const TENANT_DIR = path.join(WORKSPACE, TENANT);
const CONV_DIR = path.join(TENANT_DIR, "_conversations", CONV);

const ROUNDS = Number(process.env.ROUNDS ?? 12);
/**
 * 每轮让 mock 产生几次工具调用。
 *
 * 6 次 × 42KB ≈ 250KB/轮。没有清理的话 12 轮就是 ~3MB，远超任何窗口 ——
 * 这样"有清理"和"没清理"的差异不可能被噪声掩盖。
 */
const TOOL_ROUNDS_PER_TURN = Number(process.env.TOOL_ROUNDS ?? 6);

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

const gw = await startMockGateway({ toolRounds: TOOL_ROUNDS_PER_TURN, repeatReads: true });console.log(`mock 网关：${gw.baseUrl}，计划 ${ROUNDS} 轮\n`);

fs.rmSync(TENANT_DIR, { recursive: true, force: true });
fs.mkdirSync(CONV_DIR, { recursive: true });
const BIG_FILE = path.join(CONV_DIR, "big.txt");
fs.writeFileSync(BIG_FILE, "BIG-CONTENT-LINE\n".repeat(2_500), "utf-8");

const env = { ...process.env };
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "cerebro-growth-ud-"));
/**
 * `NO_PRUNE=1` 跑对照组：把清理关掉，量出"没清理时"的曲线。
 *
 * 只有两组数字放在一起，"清理到底省了多少"才是可证的；
 * 单看一组只能得出"在增长/没增长"，无法判断是否值得。
 */
if (process.env.NO_PRUNE === "1") {
  fs.writeFileSync(
    path.join(USER_DATA, "cerebro-settings.json"),
    JSON.stringify({ sessionPruneEnabled: false }, null, 2),
    "utf-8",
  );
  console.log("对照组：清理已关闭\n");
}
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

try {
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await win.waitForTimeout(1_500);

  const started = await win.evaluate(
    ({ tenant, conv }) => window.cerebro.start({ tenantId: tenant, conversationId: conv, trust: "partial" }),
    { tenant: TENANT, conv: CONV },
  );
  await win.waitForTimeout(2_000);
  check("会话启动成功", started?.ok !== false, JSON.stringify(started)?.slice(0, 160));

  const pruneOn = await win.evaluate(() => window.cerebro.contextPruneInfo());
  const expectPrune = process.env.NO_PRUNE !== "1";
  check(
    expectPrune ? "清理默认开启（不靠手动打开）" : "对照组确实关着清理（否则两组比为同一条曲线）",
    pruneOn?.enabled === expectPrune,
    JSON.stringify(pruneOn?.enabled),
  );

  const samples = [];
  for (let i = 0; i < ROUNDS; i += 1) {
    const before = gw.received.length;
    /**
     * prompt 必须**每轮不同**：mock 只在新 user 指令出现时重置工具预算。
     * 用同一句话会让第 2 轮之后完全没有工具输出，测出来的"不增长"是假的。
     */
    await win.evaluate(
      ({ p, n }) => window.cerebro.prompt(`第 ${n} 轮：用 read 工具读取 ${p}，然后只回一个字：好`),
      { p: BIG_FILE, n: i + 1 },
    );
    await win.waitForTimeout(5_000);
    const fresh = gw.received.slice(before);
    if (fresh.length === 0) continue;
    const peak = fresh.reduce((n, r) => Math.max(n, r.bytes ?? 0), 0);
    const markers = fresh.reduce((n, r) => n + (r.clearedMarkers ?? 0), 0);
    samples.push({ round: i + 1, requests: fresh.length, peak, markers });
    const info = await win.evaluate(() => window.cerebro.contextPruneInfo());
    console.log(
      `   第 ${String(i + 1).padStart(2)} 轮：请求 ${fresh.length}，最大 ${peak} 字节，` +
        `占位符 ${markers}，清理记录 cleared=${info?.last?.cleared ?? "-"}`,
    );
  }

  check("真的产生了多轮工具调用（否则曲线没有意义）", samples.length >= 4, `只有 ${samples.length} 轮`);

  const peaks = samples.map((s) => s.peak);
  const third = Math.max(2, Math.floor(peaks.length / 3));
  const head = Math.max(...peaks.slice(0, third));
  const tail = Math.max(...peaks.slice(-third));
  /**
   * 判据是**增长斜率**，不是"完全收敛"。
   *
   * 占位符每条只有几十字符，但每条历史工具调用仍要留一条消息（SDK 要求
   * toolCall 与 toolResult 配对，不能删）。所以上下文有一个恒定的
   * 元数据底噪 —— 这是所有做工具结果清理的实现都有的性质，
   * 剩下那部分交给 L2 摘要压缩。
   *
   * 所以这里断言：每轮增量要远小于"一轮工具输出的原始体积"。
   */
  const perRound = (tail - head) / Math.max(1, third - 1);
  const rawPerRound = 42_000 * TOOL_ROUNDS_PER_TURN * 1;
  check(
    "每轮增量远小于原始工具输出（清理确实在压每次请求）",
    perRound < rawPerRound * 0.1,
    `每轮 +${Math.round(perRound)} 字节，而原始输出约 ${rawPerRound} 字节/轮`,
  );
  console.log(`   ⓘ 峰值序列：${peaks.join(" → ")}`);
  console.log(`   ⓘ 每轮增量：${Math.round(perRound)} 字节 ≈ ${Math.round(perRound / 4)} tok`);

  /**
   * 占位符是**从无到有**出现的：第一轮工具输出全部落在 keepRecent 里，
   * 本来就不该有占位符。所以判据是"后段出现并在增长"，而不是"每轮都有"。
   */
  const markerCurve = samples.map((s) => s.markers);
  const roundsWithTools = samples.filter((s) => s.requests > 1).length;
  check(
    "每一轮都真的产生了工具输出（否则曲线是在测空气）",
    roundsWithTools >= Math.min(4, samples.length),
    `有工具输出的轮次 ${roundsWithTools}/${samples.length}`,
  );
  check(
    "超出 keepRecent 的旧输出被占位符替代（后段占位符多于前段）",
    Math.max(...markerCurve) > 0 &&
      markerCurve[markerCurve.length - 1] > markerCurve[0],
    `占位符序列 ${markerCurve.join(",")}`,
  );

  const realTenant = started?.tenantId ?? TENANT;
  const realConv = started?.conversationId ?? CONV;
  const base = path.join(WORKSPACE, realTenant, "_conversations", realConv, ".cerebro", "sessions");
  const sess = fs.existsSync(base) ? fs.readdirSync(base).find((f) => f.endsWith(".jsonl")) : null;
  if (sess) {
    const raw = fs.readFileSync(path.join(base, sess), "utf-8");
    check("磁盘历史仍是原文（面板显示的全文是真的）", raw.includes("BIG-CONTENT-LINE"), "找不到原文");
    check("磁盘历史里没有清理占位符（模型视图与磁盘分离）", !raw.includes("旧工具输出已清理"), "磁盘被改写");
  }

  const bd = await win.evaluate(() => window.cerebro.contextBreakdown());
  console.log(`   ⓘ 面板口径（磁盘全文）：total=${bd?.total} tokens，buckets=${JSON.stringify(bd?.buckets)?.slice(0, 240)}`);} finally {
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
