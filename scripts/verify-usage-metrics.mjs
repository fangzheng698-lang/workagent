/**
 * 用量指标门禁 —— 缓存命中率 / 会话累计 / 成本估算的口径验证。
 *
 * ## 守的规则
 *
 * 1. **口径正确**：输入侧 = input + cacheRead + cacheWrite（DSH inputTotal
 *    同款）；命中率 = cacheRead / 输入侧。文章里"缓存命中 96%"就是这个数。
 * 2. **null 与 0 不混用**（agent-cost.ts 硬规则）：无分母 → 命中率 null，
 *    不显示"0%"（会被误读为缓存失效）；无单价 → 成本 null，不编数字。
 * 3. **provider 成本优先**：session usage 已带 cost.total（权威值）时直接用，
 *    估算只做兜底；totalFromProvider=false 且 total=0 时不得当成真成本。
 * 4. **累计口径**：跳过无 usage 的请求逐项相加；部分缺失要能看出来。
 * 5. **真实 session 回放**：用本机真实会话验证命中率算得出、非 0、合理。
 *
 * ## 为什么独立脚本
 *
 * verify-turn.mjs 是共享文件（多会话并行），聚合口径自成一体，
 * 独立脚本避免抢 diff、避免失败计数混在一起。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
  try {
    fn();
    console.log(`✅ ${label}`);
  } catch (e) {
    console.log(`❌ ${label}\n   ${e.message}`);
    fails++;
  }
};

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-usage-"));
const out = path.join(tmpDir, "usage-metrics.mjs");
execFileSync(esbuildBin, [
  path.resolve("src/usage-metrics.ts"), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
], { stdio: "pipe" });

const { metricsOf, aggregateUsage, estimateCost, pct } = await import(pathToFileURL(out).href);

/* ══════════════ ① 口径 ══════════════ */

check("★ 命中率 = cacheRead / (input + cacheRead + cacheWrite)", () => {
  // 文章场景：8108 入 + 716 缓存读 → 716/8824 ≈ 8.1%；换成大命中场景验证 96%
  const m = metricsOf({ input: 400, cacheRead: 9600, cacheWrite: 0, output: 300 });
  assert.ok(Math.abs(m.cacheHitRate - 9600 / 10000) < 1e-9);
  assert.equal(Math.round(m.cacheHitRate * 100), 96);
});

check("命中率分母含 cacheWrite（写缓存也占输入窗口）", () => {
  const m = metricsOf({ input: 100, cacheRead: 100, cacheWrite: 300, output: 0 });
  assert.ok(Math.abs(m.cacheHitRate - 100 / 500) < 1e-9);
});

check("无缓存字段 → 命中率 null（不显示 0%）", () => {
  assert.equal(metricsOf({ input: 500, output: 100 }).cacheHitRate, null);
  assert.equal(metricsOf({}).cacheHitRate, null);
});

check("全 0 输入侧 → null（分母为 0 不是 0% 命中）", () => {
  assert.equal(metricsOf({ input: 0, cacheRead: 0, cacheWrite: 0, output: 10 }).cacheHitRate, null);
});

check("inputTotal 是三分项之和（DSH inputTotal 同款）", () => {
  const m = metricsOf({ input: 10, cacheRead: 20, cacheWrite: 30, output: 5 });
  assert.equal(m.inputTotal, 60);
  assert.equal(m.outputTotal, 5);
  assert.equal(m.reasoningTotal, 0);
});

/* ══════════════ ② 累计 ══════════════ */

check("累计：跳过无 usage 的请求，逐项相加", () => {
  const reqs = [
    { usage: { input: 100, cacheRead: 50, cacheWrite: 0, output: 10, reasoning: 4 } },
    { usage: undefined },
    { usage: { input: 200, cacheRead: 150, cacheWrite: 0, output: 20, reasoning: 8 } },
  ];
  const m = aggregateUsage(reqs);
  assert.equal(m.inputTotal, 500);
  assert.equal(m.outputTotal, 30);
  assert.equal(m.reasoningTotal, 12);
  assert.ok(Math.abs(m.cacheHitRate - 200 / 500) < 1e-9);
});

check("累计：全部无 usage → inputTotal 0 且命中率 null", () => {
  const m = aggregateUsage([{ usage: undefined }, {}]);
  assert.equal(m.inputTotal, 0);
  assert.equal(m.cacheHitRate, null);
});

check("累计：部分缺失仍然命中率为真值（不是被空请求稀释成 0）", () => {
  const m = aggregateUsage([
    { usage: { input: 0, cacheRead: 9000, output: 100 } },
    { usage: undefined },
  ]);
  assert.equal(Math.round(m.cacheHitRate * 100), 100);
});

/* ══════════════ ③ 成本 ══════════════ */

check("provider 已给成本 → 直接用（权威值优先于估算）", () => {
  const c = estimateCost({ input: 1000, output: 100 }, null, 0.025);
  assert.equal(c, 0.025);
});

check("无单价 → null（不编数字）", () => {
  assert.equal(estimateCost({ input: 1000, output: 100 }, null), null);
  assert.equal(estimateCost({ input: 1000 }, {}), null);
});

check("有单价 → Σ(分项/1e6 × 单价)", () => {
  const price = { input: 4, cacheRead: 0.8, cacheWrite: 8, output: 16 };
  const c = estimateCost({ input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, output: 500_000 }, price);
  assert.ok(Math.abs(c - (4 + 0.8 + 8)) < 1e-9);
});

check("cost=0 且非 provider 上报 → 视为无成本（回退单价估算而非信任 0）", () => {
  // 真实 session 的 cost 全是 { total: 0, totalFromProvider: false }：
  // 这是"没接计费"，不是"免费"。existing=0 时仍优先按单价算或返回 null。
  const price = { input: 4, output: 16 };
  const c = estimateCost({ input: 1_000_000, output: 0 }, price, 0);
  assert.ok(Math.abs(c - 4) < 1e-9, "existing=0 应回退估算而不是信任 0");
  assert.equal(estimateCost({ input: 1_000_000, output: 0 }, null, 0), null);
});

/* ══════════════ ④ 格式化 ══════════════ */

check("pct：整数化，null → —", () => {
  assert.equal(pct(0.96), "96%");
  assert.equal(pct(0.081), "8%");
  assert.equal(pct(null), "—");
});

/* ══════════════ ⑤ UI 接线 ══════════════ */

const stripComments = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\/\/.*$/gm, "");
const readSrc = (p) => fs.readFileSync(path.resolve(p), "utf8");

check("UI：TraceFullscreen 有累计徽标 + 命中率 + 本轮/累计对照", () => {
  const ui = stripComments(readSrc("src/InspectorPanels.tsx"));
  assert.ok(ui.includes("aggregateUsage"), "未接 aggregateUsage");
  assert.ok(ui.includes("metricsOf"), "未接 metricsOf");
  assert.ok(ui.includes("pct("), "未接 pct");
  assert.ok(ui.includes("会话累计"), "缺会话累计对照");
  assert.ok(ui.includes("缓存"), "缺缓存命中率展示");
});

check("fmtTokens 由 InspectorPanels 本地提供（紧凑格式）", () => {
  const ui = stripComments(readSrc("src/InspectorPanels.tsx"));
  assert.ok(ui.includes("function fmtTokens"), "缺 fmtTokens 定义");
});

/* ══════════════ ⑥ 真实 session 回放 ══════════════ */

const realDir = path.join(os.homedir(), "CerebroWorkspace", "local", "_conversations");
const realMetrics = (() => {
  try {
    if (!fs.existsSync(realDir)) return null;
    const convs = fs.readdirSync(realDir).filter((d) => !d.startsWith("."));
    for (const c of convs) {
      const sdir = path.join(realDir, c, ".cerebro", "sessions");
      if (!fs.existsSync(sdir)) continue;
      const file = fs.readdirSync(sdir).filter((f) => f.endsWith(".jsonl"))
        .map((f) => ({ f, t: fs.statSync(path.join(sdir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)[0];
      if (!file) continue;
      const reqs = fs.readFileSync(path.join(sdir, file.f), "utf8")
        .split("\n").filter((l) => l.trim())
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((r) => r?.type === "message" && r.message?.role === "assistant")
        .map((r) => ({ usage: r.message.usage }));
      if (reqs.some((r) => r.usage?.cacheRead > 0)) return reqs;
    }
  } catch { return null; }
  return null;
})();

check("真实 session：累计命中率算得出且在 (0,100%]", () => {
  assert.ok(realMetrics, "本地无带 cacheRead 的真实会话");
  const m = aggregateUsage(realMetrics);
  assert.ok(m.inputTotal > 0, "输入侧总量为 0");
  assert.ok(m.cacheHitRate !== null && m.cacheHitRate > 0, "真实会话命中率竟为 null/0");
  assert.ok(m.cacheHitRate <= 1, `命中率超过 100%？${m.cacheHitRate}`);
  assert.ok(m.outputTotal > 0, "输出总量为 0");
});

check("真实 session：所有 cost.total=0 且 totalFromProvider=false（印证不得信任 0）", () => {
  assert.ok(realMetrics, "本地无真实会话");
  const withCost = realMetrics.filter((r) => r.usage?.cost);
  if (withCost.length === 0) return;
  const allZero = withCost.every((r) => r.usage.cost.total === 0 && !r.usage.cost.totalFromProvider);
  assert.ok(allZero, "真实 session 竟有非 0 的 provider 成本——此断言需随数据演进更新");
});

/* ── 收尾 ── */

if (fails > 0) {
  console.log(`\n用量指标门禁：${fails} 项失败`);
  process.exit(1);
}
console.log("用量指标门禁通过");
