/**
 * 摘要化门禁 —— 证明「回传主会话的是有界结论，不是 worker 全文」。
 *
 * ## 为什么要门禁
 *
 * 这里的失败模式全是「静默」：摘要超预算不会报错，只是主会话慢慢变卡；
 * 抽不出要点不会报错，只是摘要变成一句空话；失败原因被截断不会报错，
 * 只是模型看不懂该改什么。三种都能让多 Agent 看起来在跑、实际不能用。
 *
 * ## 断言口径
 *
 *   · 有界：任何输入下输出长度 ≤ 给定预算（**硬上界**，不含尾注豁免）
 *   · 保结论：要点行要保留，产物路径与全文路径必须在
 *   · 不丢失败原因：失败条的错误信息不能被截成看不懂
 *   · 短输出不压缩：为了省几字把脉络压没，是过度工程
 *   · 预算分摊：总预算不被 N 个 worker 线性放大
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-sum-"));
const outfile = path.join(dir, "summarize.mjs");
await build({
  entryPoints: [path.resolve("electron/core/agents/summarize.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile,
  logLevel: "silent",
});
const S = await import(`file://${outfile}?t=${Date.now()}`);
rmSync(dir, { recursive: true, force: true });

/** 造一段"像 worker 真实输出"的长文本：大量过程 + 少量结论。 */
const longOutput = () => {
  const noise = Array.from({ length: 60 }, (_, i) =>
    `我正在读取第 ${i} 个文件，看起来和问题关系不大，继续看看下一个。`).join("\n");
  return [
    "我先看一下项目结构。",
    noise,
    "## 结论",
    "- 索引能加速查询，因为 B+ 树的比较次数是 O(log n)。",
    "- 已生成 out/reason-a.md，共 482 字节。",
    "- 注意：磁盘 IO 是真正的瓶颈，索引只减少逻辑读。",
  ].join("\n");
};

/* ═══════════ 有界 ═══════════ */

await test("超长输出被压到预算内（硬上界）", () => {
  const text = longOutput();
  assert.ok(text.length > 2000, `测试前提：原始输出必须够长（实际 ${text.length}）`);
  const s = S.buildSummaryText({ title: "写产物", ok: true, output: text }, 800);
  assert.ok(
    s.length <= 800,
    `摘要长度 ${s.length} 超出预算 800 —— 这就是主会话被撑爆的路径`,
  );
});

await test("预算是硬上界：多种长度都不得越界", () => {
  for (const budget of [200, 400, 800, 1200]) {
    const s = S.buildSummaryText({ title: "任务", ok: true, output: longOutput() }, budget);
    assert.ok(s.length <= budget, `预算 ${budget} 时长度 ${s.length} 越界`);
  }
});

await test("N 个 worker 的总量受总预算约束（不线性放大）", () => {
  const items = Array.from({ length: 8 }, () => ({ ok: true, output: longOutput() }));
  const budgets = S.pickBudgets(items);
  const total = budgets.reduce((a, b) => a + b, 0);
  assert.ok(
    total <= S.TOTAL_BUDGET_CHARS + 8 * 300,
    `8 个 worker 预算合计 ${total}，不应显著超出总预算 ${S.TOTAL_BUDGET_CHARS}`,
  );
  /* 单条也不得超单条上限。 */
  assert.ok(budgets.every((b) => b <= S.SUMMARY_BUDGET_CHARS));
});

await test("单条必须 ≥ 一个可用下限（不能压成没有信息量）", () => {
  const items = [{ ok: true, output: "x" }, { ok: true, output: longOutput() }];
  const budgets = S.pickBudgets(items);
  assert.ok(budgets.every((b) => b >= 200), `出现低于可用下限的预算：${budgets}`);
});

/* ═══════════ 保结论 ═══════════ */

await test("结论型要点被保留（列表项 + 结论动词）", () => {
  const s = S.buildSummaryText({ title: "写产物", ok: true, output: longOutput() }, 800);
  assert.match(s, /索引能加速查询/, "核心结论不该被压掉");
  assert.match(s, /磁盘 IO|瓶颈/, "风险提示是结论的一部分");
});

await test("噪声（过程叙述）被压掉", () => {
  const s = S.buildSummaryText({ title: "写产物", ok: true, output: longOutput() }, 800);
  const noiseCount = (s.match(/我正在读取第/g) ?? []).length;
  assert.ok(noiseCount <= 1, `摘要里残留 ${noiseCount} 行过程噪声，压缩没起作用`);
});

await test("产物路径与全文路径必须在（主会话据此按需 read）", () => {
  const s = S.buildSummaryText(
    {
      title: "写产物", ok: true, output: longOutput(),
      artifacts: ["out/reason-a.md"],
      fullOutputPath: ".cerebro/agent-outputs/t1/worker-1.md",
    },
    800,
  );
  assert.match(s, /out\/reason-a\.md/, "产物路径丢了，主会话不知道东西在哪");
  assert.match(s, /worker-1\.md/, "全文路径丢了，用户无法查细节");
});

await test("短输出不压缩（不为省几字丢脉络）", () => {
  const short = "已完成。产物见 out/a.md。";
  const s = S.buildSummaryText({ title: "小事", ok: true, output: short }, 1200);
  assert.ok(s.includes(short), "短输出应整段保留");
});

/* ═══════════ 失败信息 ═══════════ */

await test("失败条必须保留可行动的错误原因", () => {
  const s = S.buildSummaryText(
    { title: "写产物", ok: false, error: "验收要求产出文件，但工具边界是只读（read, ls）—— 请加上 write。" },
    800,
  );
  assert.match(s, /只读/, "截掉原因等于让模型无法自纠");
  assert.match(s, /write/, "要指明该怎么改");
  assert.match(s, /失败/, "应标明这是失败");
});

await test("失败条也受预算约束", () => {
  const s = S.buildSummaryText(
    { title: "任务", ok: false, error: "错".repeat(2000) },
    300,
  );
  assert.ok(s.length <= 300, `长度 ${s.length} 越界`);
});

/* ═══════════ 边界情形 ═══════════ */

await test("空输出不崩，且说明没有内容", () => {
  const s = S.buildSummaryText({ title: "任务", ok: true, output: "" }, 400);
  assert.ok(s.length > 0);
  assert.ok(s.length <= 400);
});

await test("全是噪声（抽不出要点）→ 退化为首尾，而不是空摘要", () => {
  const noise = Array.from({ length: 200 }, (_, i) => `第 ${i} 行普通叙述内容`).join("\n");
  const s = S.buildSummaryText({ title: "任务", ok: true, output: noise }, 600);
  assert.ok(s.length > 50, "不能退化成只剩标题");
  assert.ok(s.length <= 600);
});

await test("抽要点时跳过标题行与代码围栏", () => {
  const text = "# 大标题\n```\ncode line\n```\n- 真正的要点在此，已生成 out/x.md\n";
  const keys = S.extractKeyLines(text);
  assert.ok(keys.some((k) => k.includes("真正的要点")));
  assert.ok(!keys.some((k) => k.startsWith("#")), "标题行不该占预算");
  assert.ok(!keys.some((k) => k === "code line"), "代码行不抽（会失真）");
});

/* ═══════════ 表格完整性（实测撞到的可读性缺陷） ═══════════ */

await test("表格被抽时表头必须一起保留（否则读不懂）", () => {
  const text = [
    "已完成实现。",
    "",
    "| 要求 | 状态 |",
    "| --- | --- |",
    "| 文件写入 out/x.md | 成功 |",
    "| 字数达标 | 成功 |",
  ].join("\n");
  const keys = S.extractKeyLines(text);
  const hasHeader = keys.some((k) => /^\|\s*要求\s*\|/.test(k));
  const hasSep = keys.some((k) => /^\|[\s:|-]+\|?$/.test(k));
  assert.ok(hasHeader, `表头必须保留，实际抽出：${JSON.stringify(keys)}`);
  assert.ok(hasSep, "分隔行必须跟着表头，否则 markdown 渲染不成表格");
});

await test("表头落选时，孤立的数据行被丢弃（不留无头表格）", () => {
  /* 只有数据行、且表头因超 limit 落选的情形。 */
  const filler = Array.from({ length: 12 }, (_, i) => `- 要点 ${i}：已生成 out/f${i}.md`).join("\n");
  const text = `${filler}\n\n| 要求 | 状态 |\n| --- | --- |\n| 孤立数据 | 成功 |\n`;
  const keys = S.extractKeyLines(text, 3);
  const orphan = keys.filter((k) => /孤立数据/.test(k));
  if (orphan.length > 0) {
    assert.ok(
      keys.some((k) => /^\|\s*要求\s*\|/.test(k)),
      "留下数据行却不留表头，等于留一句读不懂的话",
    );
  }
});

await test("摘要里表格块渲染完整（表头+分隔+数据成组）", () => {
  const text = "说明。\n\n| 项 | 结果 |\n| --- | --- |\n| A | 成功 |\n";
  const s = S.buildSummaryText({ title: "任务", ok: true, output: text }, 800);
  /* 若保留了 A 行，就必须有表头。 */
  if (/\|\s*A\s*\|/.test(s)) {
    assert.match(s, /\|\s*项\s*\|/, "有数据行就必须有表头");
  }
});

console.log("\n摘要化门禁完成");
