/**
 * 压缩阈值可配置 —— 门禁。
 *
 * ## 为什么要专门守这条
 *
 * 压缩阈值是**两层**共用的一个数：SDK 的 `shouldCompact()`
 * （window - reserveTokens）与我们的 L2 主动压缩（有效窗口 × 百分比）。
 * 这两层任一处算错，症状都不是报错，而是行为悄悄变差：
 *
 *   · 阈值算大了 → 撞溢出，一轮对话直接失败；
 *   · 阈值算小了 → 每轮都压，细节被摘要啃光，但界面一切正常；
 *   · 0 被当成"每 0% 就压" → 无限压缩，比不压更糟。
 *
 * 三种都不会抛异常，所以只能靠断言把它钉住。
 *
 * ## 断言的四类不变式
 *
 *   A. **默认路径零漂移**：不给 pct 时，128k 精确等于 SDK 默认值。
 *      这条最重要 —— 现有的每一步行为都不许因为"加了配置项"而变。
 *   B. **用户意图优先**：给了 pct 就按 pct 算触发点，误差不超过 1 token。
 *   C. **0 的语义两层一致**：`context-budget.normalizeUserPct` 与
 *      `proactive-compact.normalizeThresholdPct` 在 0/负数/超界/NaN 上
 *      必须返回同一个值。两处各写一份是刻意重复，就得靠门禁防漂移。
 *   D. **接线真的接上了**：源码里四处 `planCompactionSettings` 调用都
 *      传了 `this.compactionPctSetting`，而不是只在定义处加了个形参。
 *      这类"加了参数没人传"只能读源码断言。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/* ── esbuild 打包真源码（与 verify-lease-integration 同一套办法） ── */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-compact-pct-"));
const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}
function bundle(entry, outName) {
  const out = path.join(tmpDir, outName);
  execFileSync(
    esbuildBin,
    [path.resolve(entry), "--format=esm", "--platform=node", `--outfile=${out}`, "--bundle"],
    { stdio: "pipe" },
  );
  return pathToFileURL(out).href;
}

const budget = await import(bundle("electron/core/context-budget.ts", "budget.mjs"));
const proactive = await import(bundle("electron/core/proactive-compact.ts", "proactive.mjs"));

const {
  planCompactionSettings,
  compactionTriggerTokens,
  reserveForPct,
  normalizeUserPct,
  DEFAULT_RESERVE_TOKENS,
  DEFAULT_KEEP_RECENT_TOKENS,
} = budget;
const { normalizeThresholdPct, DEFAULT_COMPACT_THRESHOLD_PCT } = proactive;

/* ══════════════════════════════════════════════════════════
 * A. 默认路径零漂移
 * ══════════════════════════════════════════════════════════ */
console.log("── A. 不给 pct 时与原有行为完全一致 ──");

{
  const p = planCompactionSettings(128_000);
  check("128k 精确等于 SDK 默认 reserve", p.reserveTokens === DEFAULT_RESERVE_TOKENS, `实际 ${p.reserveTokens}`);
  check("128k 精确等于 SDK 默认 keepRecent", p.keepRecentTokens === DEFAULT_KEEP_RECENT_TOKENS, `实际 ${p.keepRecentTokens}`);
  check("128k 标记为未由用户设定", p.pctUserSet === false);
  check("128k 的旧断言（触发点 111616）仍成立", compactionTriggerTokens(p) === 111_616, `实际 ${compactionTriggerTokens(p)}`);
}
{
  /* 小窗口必须仍有非负触发点（历史事故：16k 窗口算出 -384） */
  for (const w of [16_000, 32_000, 4_096, 128_000, 200_000, 1_000_000]) {
    const p = planCompactionSettings(w);
    const trig = compactionTriggerTokens(p);
    check(`窗口 ${w} 触发点为正`, trig > 0 && Number.isFinite(trig), `实际 ${trig}`);
  }
}
{
  /* 窗口未知：保持 SDK 默认，不猜 */
  const p = planCompactionSettings(0);
  check("窗口未知时保留 SDK 默认 reserve", p.reserveTokens === DEFAULT_RESERVE_TOKENS);
  check("窗口未知时触发点为 Infinity（永不触发）", compactionTriggerTokens(p) === Number.POSITIVE_INFINITY);
}
{
  /* 空 tuning 等价于不传 */
  const a = planCompactionSettings(128_000);
  const b = planCompactionSettings(128_000, true, {});
  check("空 tuning 与不传逐字段一致", JSON.stringify(a) === JSON.stringify(b));
}

/* ══════════════════════════════════════════════════════════
 * B. 用户意图优先
 * ══════════════════════════════════════════════════════════ */
console.log("── B. 用户设定的百分比真的决定触发点 ──");

for (const pct of [50, 70, 80, 90, 95]) {
  const w = 128_000;
  const p = planCompactionSettings(w, true, { pct });
  const trig = compactionTriggerTokens(p);
  const want = Math.ceil((w * pct) / 100);
  check(`${pct}% 触发点落在 ${want}`, Math.abs(trig - want) <= 1, `实际 ${trig}`);
  check(`${pct}% 标记为用户设定`, p.pctUserSet === true);
}
{
  /* 用户设定优先于默认比例法：80% 与默认的 87% 必须不同 */
  const auto = planCompactionSettings(128_000);
  const user = planCompactionSettings(128_000, true, { pct: 80 });
  check("80% 与默认触发点不同（说明真的走了用户路径）",
    compactionTriggerTokens(user) !== compactionTriggerTokens(auto),
    `user=${compactionTriggerTokens(user)} auto=${compactionTriggerTokens(auto)}`);
}
{
  /* pct=0 关闭自动压缩，且触发点是 Infinity 而不是 0 */
  const p = planCompactionSettings(128_000, true, { pct: 0 });
  check("pct=0 不进入用户路径（0 视为未设）", p.pctUserSet === false);
  const off = planCompactionSettings(128_000, false, { pct: 80 });
  check("enabled=false 时触发点为 Infinity", compactionTriggerTokens(off) === Number.POSITIVE_INFINITY);
}
{
  /* 超界值必须被夹住，不能算出负 reserve */
  for (const raw of [-5, 0, 1, 100, 101, 999, NaN, Infinity]) {
    const r = reserveForPct(128_000, raw);
    if (raw <= 0 || !Number.isFinite(raw)) {
      check(`reserveForPct(${raw}) 返回 null（不可用）`, r === null, `实际 ${r}`);
    } else {
      check(`reserveForPct(${raw}) 非负且小于窗口`, typeof r === "number" && r >= 0 && r < 128_000, `实际 ${r}`);
    }
  }
}

/* ══════════════════════════════════════════════════════════
 * C. 两处归一函数语义一致（刻意重复就得防漂移）
 * ══════════════════════════════════════════════════════════ */
console.log("── C. 0 的语义在两层之间一致 ──");

{
  /*
   * 干净的数值（有限、非 NaN）必须**逐值相等**。
   * NaN/null/undefined 是"用户没给"，两层的表示法不同（budget 用 0 表示未设、
   * proactive 直接返回默认 80），所以它们不能逐值比，而要断言
   * **最终生效的触发点相同** —— 那才是用户能观察到的行为。
   */
  const numeric = [0, -1, -100, 0.4, 1, 50, 80, 100, 101, 1000];
  for (const v of numeric) {
    const a = normalizeUserPct(v);
    const b = normalizeThresholdPct(v);
    check(`normalize(${v}) 两层逐值相等`, a === b, `budget=${a} proactive=${b}`);
  }
  check("0 在两层都表示关闭（不被抬到 1）",
    normalizeUserPct(0) === 0 && normalizeThresholdPct(0) === 0);

  /*
   * 脏值必须落回"干净的默认行为"：既不能关闭压缩（那会让上下文爆掉），
   * 也不能变成每轮都压。
   *
   * 注意这里**不能断言两层触发点相同** —— 默认情况下 L2 是 80%、
   * SDK 兜底是 87.2%，这是刻意设计的（见 context-budget 路径 2 的注释）：
   * L2 早压、SDK 兜底。所以脏值只要求"各层都与**自己不传 pct** 时一致"。
   */
  const W = 128_000;
  for (const dirty of [NaN, null, undefined]) {
    const got = planCompactionSettings(W, true, { pct: dirty });
    const clean = planCompactionSettings(W);
    check(`脏值 ${String(dirty)} 与不传 pct 完全等价`,
      got.reserveTokens === clean.reserveTokens
      && got.keepRecentTokens === clean.keepRecentTokens
      && got.pctUserSet === false,
      `got=${got.reserveTokens}/${got.keepRecentTokens} clean=${clean.reserveTokens}/${clean.keepRecentTokens}`);
    const sdk = compactionTriggerTokens(got);
    check(`脏值 ${String(dirty)} 不关闭压缩`, Number.isFinite(sdk) && sdk < W, `sdk=${sdk}`);
  }
}
{
  /* L2 的触发点与 SDK 层的触发点在同一个 pct 下应当接近
     （L2 用的是"有效窗口"，扣掉输出预算后略小于原始窗口，所以允许 5% 误差） */
  const w = 128_000;
  const p = planCompactionSettings(w, true, { pct: 80 });
  const sdkTrig = compactionTriggerTokens(p);
  const l2Trig = proactive.compactTriggerAt(w, 80);
  check("同一 pct 下两层触发点接近（误差 ≤5% 窗口）",
    Math.abs(sdkTrig - l2Trig) <= w * 0.05, `sdk=${sdkTrig} l2=${l2Trig}`);
}

/* ══════════════════════════════════════════════════════════
 * D. 接线断言（源码级）
 * ══════════════════════════════════════════════════════════ */
console.log("── D. 运行时三处调用都真的传了用户设定 ──");

{
  const src = fs.readFileSync(path.resolve("electron/pi-runtime.ts"), "utf-8");
  /*
   * 数调用点不能靠正则跨行截断（多层括号会切错）。改为按行扫：
   * 每一处以 `planCompactionSettings(` 开头的调用，向下看 3 行内必须出现
   * `compactionPctSetting`。3 行足够覆盖当前的换行风格，又不至于跨到
   * 下一个无关的调用上去。
   */
  const lines = src.split("\n");
  const sites = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes("planCompactionSettings(")) continue;
    /* 跳过导入与定义 */
    if (/^\s*import|export function/.test(lines[i])) continue;
    sites.push({ lineNo: i + 1, text: lines.slice(i, i + 4).join("\n") });
  }
  check("pi-runtime 里正好 4 处调用（建会话 ×2 + 展示 ×2）", sites.length === 4,
    `实际 ${sites.length}：${sites.map((s) => s.lineNo).join(",")}`);
  const unwired = sites.filter((s) => !s.text.includes("this.compactionPctSetting"));
  check("每一处调用都传了 compactionPctSetting", unwired.length === 0,
    `漏传的行：${unwired.map((s) => s.lineNo).join(",")}`);

  const store = fs.readFileSync(path.resolve("electron/core/settings-store.ts"), "utf-8");
  check("settings-store 定义了 proactiveCompactPct", store.includes("proactiveCompactPct?: number"));
  check("默认值是 80（对齐 WorkBuddy）", /proactiveCompactPct:\s*80/.test(store));

  const main = fs.readFileSync(path.resolve("electron/main.ts"), "utf-8");
  check("main 把该值透传给 runtime", main.includes("proactiveCompactPct: settings.proactiveCompactPct"));
  check("main 有热更入口（cerebro:context:proactive）", main.includes("cerebro:context:proactive"));
}

/* ══════════════════════════════════════════════════════════
 * E. 默认双层顺序：L2 先、SDK 兜底后
 * ══════════════════════════════════════════════════════════ */
console.log("── E. 未设 pct 时的双层顺序是有意的 ──");

{
  const W = 128_000;
  const sdkTrig = compactionTriggerTokens(planCompactionSettings(W));
  const l2Trig = proactive.compactTriggerAt(W, DEFAULT_COMPACT_THRESHOLD_PCT);
  check("默认 L2(80%) 早于 SDK 兜底(87.2%)", l2Trig < sdkTrig, `l2=${l2Trig} sdk=${sdkTrig}`);
  check("SDK 兜底晚于 L2（留出失败余量）", sdkTrig - l2Trig >= W * 0.05, `gap=${sdkTrig - l2Trig}`);

  /* 用户设了之后，两层必须收敛到同一个数（不留隐形第二触发点） */
  const userSdk = compactionTriggerTokens(planCompactionSettings(W, true, { pct: 70 }));
  const userL2 = proactive.compactTriggerAt(W, 70);
  check("用户设定后两层收敛（误差 ≤1% 窗口）",
    Math.abs(userSdk - userL2) <= W * 0.01, `sdk=${userSdk} l2=${userL2}`);
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
