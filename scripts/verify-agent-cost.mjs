/**
 * 成本汇总门禁 —— 锁住「拿不到用量就说拿不到」。
 *
 * ## 为什么这条门禁的重点是 null 与 0 的区别
 *
 * 这是最容易犯又最危险的错：把"没统计到"当 0 显示。界面上 "0 tok"
 * 和真实零消耗长得一样，用户会以为省了钱 —— 而实际是统计链路断了。
 * 这类"看起来是好消息的错误"不会被任何人报上来。
 *
 * 所以断言重心在：
 *   · 全部缺失 → tokens 必须是 null，绝不能是 0
 *   · 部分缺失 → 必须标出覆盖率，不能报一个偏低的总数冒充完整
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-cost-"));
const outfile = path.join(dir, "cost.mjs");
await build({
  entryPoints: [path.resolve("src/agent-cost.ts")],
  bundle: true, format: "esm", platform: "node", outfile, logLevel: "silent",
});
const C = await import(`file://${outfile}?t=${Date.now()}`);
rmSync(dir, { recursive: true, force: true });

/* ═══════════ ① null vs 0：绝不可混 ═══════════ */

await test("全部子任务都没有用量 → tokens 为 null，不是 0", () => {
  const s = C.summarizeAgentCost([{ ok: true }, { ok: true }]);
  assert.equal(s.tokens, null, "没统计到必须是 null —— 报 0 会被读成『没花钱』");
  assert.equal(s.covered, 0);
  assert.equal(s.complete, false);
});

await test("真实零消耗 → tokens 为 0（与未知区分开）", () => {
  const s = C.summarizeAgentCost([{ ok: true, totalTokens: 0 }]);
  assert.equal(s.tokens, 0, "确实是 0 时要如实报 0");
  assert.equal(s.complete, true);
});

await test("拿不到用量时文案明说『未统计』，不显示 0", () => {
  const s = C.summarizeAgentCost([{ ok: true }]);
  const text = C.describeCost(s);
  assert.match(text, /未统计/);
  assert.ok(!/0 tok/.test(text), `不该出现 0 tok，实际：${text}`);
});

/* ═══════════ ② 部分统计必须标覆盖 ═══════════ */

/**
 * 失败路径常常不走到统计那一步，所以"部分有"是常态。
 * 报一个偏低的总数而不标覆盖，等于**系统性低估**且用户看不出来。
 */
await test("部分有用量 → 标出覆盖率，不冒充完整", () => {
  const s = C.summarizeAgentCost([
    { ok: true, totalTokens: 30_000 },
    { ok: false },                    // 失败，用量缺失
    { ok: true, totalTokens: 20_000 },
  ]);
  assert.equal(s.tokens, 50_000);
  assert.equal(s.covered, 2);
  assert.equal(s.total, 3);
  assert.equal(s.complete, false, "3 个里只有 2 个有数据，不算完整");

  const text = C.describeCost(s);
  assert.match(text, /2\/3/, `必须标出覆盖，实际：${text}`);
});

await test("全部有用量 → complete 为 true，文案不标覆盖", () => {
  const s = C.summarizeAgentCost([
    { ok: true, totalTokens: 10_000 },
    { ok: true, totalTokens: 12_000 },
  ]);
  assert.equal(s.complete, true);
  const text = C.describeCost(s);
  assert.ok(!/\d+\/\d+/.test(text), `完整时不该打扰用户，实际：${text}`);
});

/* ═══════════ ③ 脏数据不能污染总和 ═══════════ */

await test("NaN / Infinity / 负数被忽略，不污染总和", () => {
  const s = C.summarizeAgentCost([
    { ok: true, totalTokens: 10_000 },
    { ok: true, totalTokens: Number.NaN },
    { ok: true, totalTokens: Number.POSITIVE_INFINITY },
    { ok: true, totalTokens: -500 },
  ]);
  assert.equal(s.tokens, 10_000, "脏数据必须被跳过，总和不能变成 NaN");
  assert.equal(s.covered, 1);
});

/* ═══════════ ④ token 数的可读格式 ═══════════ */

await test("formatTokens 按量级折叠，且不丢可读性", () => {
  assert.equal(C.formatTokens(999), "999");
  assert.equal(C.formatTokens(1234), "1.2k");
  assert.equal(C.formatTokens(41_000), "41k");
  assert.equal(C.formatTokens(1_234_567), "1.2M");
  assert.equal(C.formatTokens(null), "—", "未知要显示破折号，不是 0");
});

await test("formatTokens 对异常值给破折号，不抛错也不瞎报", () => {
  assert.equal(C.formatTokens(Number.NaN), "—");
  assert.equal(C.formatTokens(-1), "—");
  assert.equal(C.formatTokens(Number.POSITIVE_INFINITY), "—");
});

/* ═══════════ ⑤ 成本口径要带上，便于判断值不值 ═══════════ */

await test("有形态口径时一起显示（用户才能判断多花的钱值不值）", () => {
  const s = C.summarizeAgentCost([{ ok: true, totalTokens: 80_000 }], "3–10×");
  const text = C.describeCost(s);
  assert.match(text, /3–10×/);
  assert.match(text, /80k/);
});

await test("无子任务时不产出文案（避免空块）", () => {
  const s = C.summarizeAgentCost([]);
  assert.equal(C.describeCost(s), "");
});

/* ═══════════ ⑥ 浪费提示：只在真的亏时打扰用户 ═══════════ */

await test("全部失败且消耗大 → 明确提示，并给可行动建议", () => {
  const s = C.summarizeAgentCost([
    { ok: false, totalTokens: 40_000 },
    { ok: false, totalTokens: 30_000 },
  ]);
  const hint = C.wastefulHint(s, 0);
  assert.ok(hint, "全失败 + 7 万 tok 必须提示");
  assert.match(hint, /换说法|单智能体|重试/, "要给出下一步动作，不能只说亏了");
});

await test("消耗低于阈值不打扰（正常长对话也会到这个量级）", () => {
  const s = C.summarizeAgentCost([{ ok: false, totalTokens: 10_000 }]);
  assert.equal(C.wastefulHint(s, 0), null);
});

await test("全部成功时不提示浪费", () => {
  const s = C.summarizeAgentCost([
    { ok: true, totalTokens: 60_000 },
    { ok: true, totalTokens: 60_000 },
  ]);
  assert.equal(C.wastefulHint(s, 2), null);
});

await test("用量未知时不猜（不知道花多少就不说浪费）", () => {
  const s = C.summarizeAgentCost([{ ok: false }, { ok: false }]);
  assert.equal(C.wastefulHint(s, 0), null, "未知用量不能断言浪费");
});

/* ═══════════ ⑦ 接线：数据必须真的流到 UI ═══════════ */

const strip = (p) =>
  readFileSync(path.resolve(p), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ");
const rtSrc = strip("src/usePiRuntime.ts");
const chatSrc = strip("src/pages/ChatPage.tsx");
const compSrc = strip("src/components.tsx");
const mainSrc = strip("electron/pi-runtime.ts");

/**
 * 这一组锁的是"数据流到 UI"的每一环。缺任何一环，界面上都看不到数字，
 * 而且**不会报错** —— 用户只会觉得"这个功能没做"。
 */
await test("主进程回传 traceId（否则前端无法定位块）", () => {
  assert.ok(/traceId,\s*\n\s*\}\s*;/.test(mainSrc) || /^\s*traceId,$/m.test(mainSrc),
    "multiAgent 返回必须带 traceId");
});

await test("details 透传 usage（否则汇总不到 token）", () => {
  assert.ok(/usage:\s*d\.usage|\.\.\.\(d\.usage/.test(mainSrc),
    "主进程组装 details 时必须带上 usage");
});

await test("运行时提供 attachAgentCost 并写进 agent-run 块", () => {
  assert.ok(/const attachAgentCost/.test(rtSrc), "应有回填方法");
  assert.ok(/run:\s*\{\s*\.\.\.b\.run,\s*cost\s*\}/.test(rtSrc),
    "应把 cost 写进对应块的 run 上");
});

await test("ChatPage 真的调用 attachAgentCost（而不是算完就丢）", () => {
  assert.ok(/rt\.attachAgentCost\(/.test(chatSrc), "必须回填，否则数字到不了 UI");
  /* 回填必须用返回的 traceId，不能靠位置猜。 */
  assert.ok(/attachAgentCost\(\s*r\.traceId/.test(chatSrc),
    "应按 traceId 定位块，避免连跑两次写错块");
});

await test("agent-run 头部渲染成本（不用展开就能看到）", () => {
  assert.ok(/run\.cost/.test(compSrc), "组件必须读 run.cost");
  assert.ok(/agent-run-cost/.test(compSrc), "应有专门的展示位");
});

console.log("\n成本汇总门禁完成");
