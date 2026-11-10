/**
 * 多 Agent 运行入口门禁 —— 验"串联 + 兜底"的正确性。
 *
 * ## 重点验什么
 *
 * 这个模块的价值不在"能跑"，而在**失败时说得清**。所以断言集中三类：
 *   1. 主管计划非法时打回、两次都非法则明确失败（不假装成功）
 *   2. 未完成项必须出现在 summary 里（核心承诺，不许瞒）
 *   3. 断链后未执行的阶段要显式列进 unfinished
 *
 * 用假 decide / 假 worker，判据确定。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = async (label, fn, extra = "") => {
  try {
    const r = await fn();
    const ok = r !== false;
    console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
    if (!ok) fails++;
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-runner-"));
const esbuildBin = fs.readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) { console.log("❌ 找不到 esbuild"); process.exit(1); }

const outFile = path.join(tmpDir, "runner.mjs");
execFileSync(esbuildBin, [
  path.resolve("electron/core/agents/runner.ts"),
  "--format=esm", "--platform=node", "--bundle", `--outfile=${outFile}`,
], { stdio: "pipe" });

const { runMultiAgent, extractJson, summarizeResult, looksUnderSplit } = await import(pathToFileURL(outFile).href);

/* ══════════ 拆解兜底（looksUnderSplit） ══════════ */
console.log("\n── 拆解兜底 ──");

await check("编号列举 + 只拆 1 个 → 判拆得过粗（实测撞到的退化）", () => {
  const r = looksUnderSplit(
    "分别用一句话回答两个问题：(1) 为什么索引能加速查询 (2) 为什么要做限流", 1,
  );
  assert.equal(r.split, true, "应判过粗");
  assert.ok(/编号列举/.test(r.reason ?? ""), `理由要点明依据：${r.reason}`);
  assert.ok(/退化/.test(r.reason ?? ""), "要说明后果");
  return true;
});

await check("已拆多个 → 不判过粗（不打扰正常计划）", () => {
  assert.equal(looksUnderSplit("(1) 问 A (2) 问 B", 2).split, false);
  assert.equal(looksUnderSplit("(1) 问 A (2) 问 B", 3).split, false);
  return true;
});

await check("短目标里只有「和」→ 不误判（可能是同一个事物的两面）", () => {
  /* 长度 < 20，宁可漏判也不硬拆 */
  assert.equal(looksUnderSplit("查一下 A 和 B", 1).split, false);
  return true;
});

await check("有并列标记但目标很短 → 不误判", () => {
  assert.equal(looksUnderSplit("(1) A (2) B", 1).split, false);
  return true;
});

await check("「分别」这类词也能识别", () => {
  assert.equal(looksUnderSplit("请分别说明缓存穿透和缓存雪崩的成因与应对手段", 1).split, true);
  return true;
});

await check("圈号列举 ①② 也能识别", () => {
  assert.equal(looksUnderSplit("回答两件事：①为什么需要索引 ②为什么需要限流", 1).split, true);
  return true;
});

await check("没有并列标记的长目标 → 不误判", () => {
  assert.equal(looksUnderSplit("帮我分析这个项目的架构问题并给出改进建议，重点看依赖方向", 1).split, false);
  return true;
});

/** 合法计划 JSON（可按需覆盖字段）。 */
const validPlan = (over = {}) => JSON.stringify({
  topology: "supervisor",
  reasoning: "子任务独立可并行",
  subtasks: [
    { title: "查资料", instruction: "查 X", acceptance: ["找到 2 条来源"] },
    { title: "写总结", instruction: "写 Y", acceptance: ["包含结论"] },
  ],
  concurrency: 2,
  ...over,
});

/** 假 worker：按 index 决定成败/快慢。 */
const mkWorker = (i, opts = {}) => ({
  id: `w${i}`,
  async run({ instruction, signal }) {
    if (opts.hang) {
      await new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))));
    }
    await new Promise((r) => setTimeout(r, opts.delay ?? 10));
    if (opts.fail) throw new Error(opts.fail);
    return { ok: true, output: `w${i} 产出：${instruction.slice(0, 12)}` };
  },
  async dispose() {},
});

/* ══════════ extractJson ══════════ */
await check("能从裸 JSON 提取", () => {
  const r = extractJson('{"a":1}');
  assert.equal(r.a, 1);
  return true;
});

await check("能从 ```json 围栏提取", () => {
  const r = extractJson('前置说明\n```json\n{"a":2}\n```\n后置');
  assert.equal(r.a, 2);
  return true;
});

await check("能从夹带解释文字的文本里提取", () => {
  const r = extractJson('我的计划如下：{"topology":"peer","subtasks":[]} 希望合适');
  assert.equal(r.topology, "peer");
  return true;
});

await check("非法 JSON 返回 null（不抛异常）", () => {
  assert.equal(extractJson("完全不是 JSON"), null);
  return true;
});

/* ══════════ 正常路径：supervisor ══════════ */
await check("supervisor 全成功 → ok 且 details 完整", async () => {
  const r = await runMultiAgent(
    { goal: "做两件事", traceId: "t1" },
    { decide: async () => validPlan(), makeWorker: (i) => mkWorker(i) },
  );
  assert.equal(r.ok, true, r.error);
  assert.equal(r.topology, "supervisor");
  assert.equal(r.details.length, 2);
  assert.ok(r.details.every((d) => d.ok));
  assert.equal(r.unfinished.length, 0);
  assert.ok(/完成 2\/2/.test(r.summary), r.summary);
  return true;
});

await check("产生了协议消息（事件链可回溯）", async () => {
  const r = await runMultiAgent(
    { goal: "x", traceId: "t2" },
    { decide: async () => validPlan(), makeWorker: (i) => mkWorker(i) },
  );
  assert.ok(r.messages.length > 0, "应有消息");
  const tasks = r.messages.filter((m) => m.t === "task");
  const results = r.messages.filter((m) => m.t === "result");
  assert.ok(tasks.length >= 2, `应有 ≥2 条 task，实际 ${tasks.length}`);
  assert.ok(results.length >= 2, `应有 ≥2 条 result，实际 ${results.length}`);
  /* 每条消息都必须带 traceId 与版本 */
  assert.ok(r.messages.every((m) => m.traceId === "t2" && m.v === 1), "消息必须带 traceId 与协议版本");
  return true;
});

/* ══════════ 失败路径：如实报告 ══════════ */
await check("子任务失败 → ok=false，且失败项在 summary 里点名", async () => {
  const r = await runMultiAgent(
    { goal: "x", traceId: "t3" },
    { decide: async () => validPlan(), makeWorker: () => mkWorker(0, { fail: "工具没权限" }) },
  );
  assert.equal(r.ok, false);
  assert.ok(r.details.some((d) => !d.ok));
  assert.ok(/失败 \d+ 项/.test(r.summary), `summary 应提到失败：${r.summary}`);
  assert.ok(r.summary.includes("工具没权限") || r.details.some((d) => d.error?.includes("工具没权限")), "失败原因要透传");
  return true;
});

await check("预算用尽 → 未执行项出现在 unfinished 且 summary 说明原因", async () => {
  const r = await runMultiAgent(
    { goal: "x", traceId: "t4", budgetMs: 250 },
    { decide: async () => validPlan({ concurrency: 1 }), makeWorker: () => mkWorker(0, { delay: 400 }) },
  );
  assert.equal(r.ok, false, "有未执行项就不该报 ok");
  assert.ok(r.unfinished.length > 0, "应有未执行项");
  assert.ok(/未执行 \d+ 项/.test(r.summary), `summary 必须提未完成：${r.summary}`);
  return true;
});

/* ══════════ 主管计划非法 ══════════ */
await check("主管给出非法计划 → 明确报错，不假装成功", async () => {
  const r = await runMultiAgent(
    { goal: "太模糊的目标", traceId: "t5" },
    { decide: async () => "我不知道该怎么做", makeWorker: (i) => mkWorker(i) },
  );
  assert.equal(r.ok, false);
  assert.ok(/没给出合法计划|未返回可解析/.test(r.error ?? ""), `错误应说明计划非法：${r.error}`);
  assert.equal(r.topology, null);
  return true;
});

await check("第一次非法、第二次合法 → 打回后能恢复（错误回灌有效）", async () => {
  let calls = 0;
  const goals = [];
  const r = await runMultiAgent(
    { goal: "做点事", traceId: "t6" },
    {
      decide: async (_sys, goal) => {
        calls += 1;
        goals.push(goal);
        /* 第一次缺 acceptance，第二次正常 */
        return calls === 1
          ? JSON.stringify({ topology: "supervisor", subtasks: [{ title: "a", instruction: "b" }] })
          : validPlan();
      },
      makeWorker: (i) => mkWorker(i),
    },
  );
  assert.equal(calls, 2, "应重试一次");
  assert.equal(r.ok, true, r.error);
  /* 第二次必须把错误写进 prompt —— 否则模型只会再犯 */
  assert.ok(/acceptance/.test(goals[1]), `第二次 prompt 应包含上次的错误，实际：${goals[1].slice(-160)}`);
  return true;
});

await check("两次都非法 → 放弃并说明（不无限重试烧钱）", async () => {
  let calls = 0;
  const r = await runMultiAgent(
    { goal: "x", traceId: "t7" },
    { decide: async () => { calls += 1; return "{}"; }, makeWorker: (i) => mkWorker(i) },
  );
  assert.equal(calls, 2, `最多重试 1 次（共 2 次），实际 ${calls}`);
  assert.equal(r.ok, false);
  return true;
});

await check("主管抛异常 → 捕获并返回错误，不崩", async () => {
  const r = await runMultiAgent(
    { goal: "x", traceId: "t8" },
    { decide: async () => { throw new Error("网关 500"); }, makeWorker: (i) => mkWorker(i) },
  );
  assert.equal(r.ok, false);
  assert.ok(/主管决策失败.*网关 500/.test(r.error ?? ""), r.error ?? "");
  return true;
});

/* ══════════ 流水线：断链要显式 ══════════ */
await check("pipeline 断链 → 未执行的阶段显式进 unfinished", async () => {
  let stage = 0;
  const r = await runMultiAgent(
    { goal: "x", traceId: "t9", forceTopology: "pipeline" },
    {
      decide: async () => validPlan({
        topology: "pipeline",
        subtasks: [
          { title: "一", instruction: "步骤1", acceptance: ["a"] },
          { title: "二", instruction: "步骤2", acceptance: ["b"] },
          { title: "三", instruction: "步骤3", acceptance: ["c"] },
        ],
      }),
      makeWorker: () => {
        stage += 1;
        /* 第二段失败 */
        return stage === 2 ? mkWorker(1, { fail: "数据缺失" }) : mkWorker(stage);
      },
    },
  );
  assert.equal(r.ok, false);
  assert.equal(r.topology, "pipeline");
  assert.ok(r.details.length === 2, `应只跑了 2 段，实际 ${r.details.length}`);
  assert.ok(
    r.unfinished.some((u) => u.title === "三" && /中断/.test(u.reason)),
    `第三段必须显式列为未执行，实际：${JSON.stringify(r.unfinished)}`,
  );
  assert.ok(r.summary.includes("未执行"), "summary 必须提未完成");
  return true;
});

/* ══════════ peer：保留异议 ══════════ */
await check("peer 模式保留异议且 summary 展示", async () => {
  const r = await runMultiAgent(
    { goal: "选 A 还是 B", traceId: "t10", forceTopology: "peer", workerCount: 3 },
    { decide: async () => validPlan(), makeWorker: (i) => mkWorker(i) },
  );
  assert.equal(r.topology, "peer");
  assert.ok(r.details.length >= 3, `应有 3 个节点意见，实际 ${r.details.length}`);
  assert.ok(/主责结论/.test(r.summary), r.summary);
  assert.ok(/保留 \d+ 条异议/.test(r.summary), `应保留异议：${r.summary}`);
  return true;
});

/* ══════════ forceTopology 优先级 ══════════ */
await check("forceTopology 覆盖模型选择（用户意图优先）", async () => {
  const r = await runMultiAgent(
    { goal: "x", traceId: "t11", forceTopology: "peer", workerCount: 2 },
    { decide: async () => validPlan({ topology: "supervisor" }), makeWorker: (i) => mkWorker(i) },
  );
  assert.equal(r.topology, "peer", `应强制 peer，实际 ${r.topology}`);
  return true;
});

/* ══════════ summarizeResult 的硬承诺 ══════════ */
await check("summarizeResult 有未执行项时必须写出来", () => {
  const s = summarizeResult({
    topology: "supervisor",
    done: [{ title: "a", ok: true }],
    unfinished: [{ title: "b", reason: "预算用尽" }],
  });
  assert.ok(s.includes("未执行 1 项"), s);
  assert.ok(s.includes("预算用尽"), s);
  return true;
});

await check("全空时说明【没执行任何子任务】", () => {
  const s = summarizeResult({ topology: "supervisor", done: [], unfinished: [] });
  assert.ok(/没有执行任何子任务/.test(s), s);
  return true;
});

console.log("");
console.log(fails === 0 ? "多 Agent 运行入口门禁通过" : `${fails} 项失败`);
fs.rmSync(tmpDir, { recursive: true, force: true });
process.exit(fails === 0 ? 0 : 1);
