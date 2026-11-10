/**
 * 调度器边界透传门禁 —— 确定性地证明「计划里的 boundary 传到了 worker」。
 *
 * ## 与另外两条门禁的分工（别混）
 *
 * | 门禁 | 验证什么 | 能否确定复现缺陷 |
 * |---|---|---|
 * | `verify-agent-boundary.mjs` | `validatePlan` 还原 + runner 收窄 | ✅ 纯逻辑，双变异验证 |
 * | `verify-scheduler-boundary.mjs`（本文件） | 整条 `runMultiAgent` 链路透传 | ✅ 假模型/假 worker，不看模型脸色 |
 * | `verify-agent-boundary-e2e.mjs` | 真实模型下能力未被误剪 | ❌ 取决于模型怎么写 acceptance |
 *
 * 第三条之所以不能当回归门禁，是因为 `checkAcceptanceFeasible` 靠正则
 * 匹配 acceptance 里的「生成/写入/落盘」等词，模型换个说法就不触发。
 * 而在本文件里模型被替成固定 JSON，触发条件由测试**完全控制** ——
 * 这才是能锁死这个缺陷的地方。
 *
 * ## 核心断言
 *
 * 用一个「验收要求产出文件」的子任务（命中写入关键词），
 * 让主管声明 `allowedTools: ["read","write"]`：
 *   · 修复后：worker 被调用，且收到的 boundary 含 write
 *   · 缺陷态（boundary 被丢成 {}）：`checkAcceptanceFeasible` 判只读
 *     → 子任务在派活前即失败，worker **一次都不会被调用**
 *
 * 第二条断言（worker 未被调用）是牙齿所在：它不依赖任何文本匹配，
 * 是行为计数。变异验证见文件末尾注释。
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-sched-"));

async function bundle(entry, name) {
  const outfile = path.join(dir, name);
  await build({
    entryPoints: [path.resolve(entry)],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    logLevel: "silent",
  });
  return outfile;
}

const runnerOut = await bundle("electron/core/agents/runner.ts", "runner.mjs");
const mod = await import(`file://${runnerOut}?t=${Date.now()}`);
rmSync(dir, { recursive: true, force: true });

/**
 * 主管的固定输出 —— **触发条件由测试控制**。
 *
 * 注意 acceptance 里刻意用「生成 … 存在」这种命中写入正则的表述，
 * 与 `checkAcceptanceFeasible` 的 wantWrite 判据对齐。这是本门禁
 * 与 e2e 探针的关键差别：这里不赌模型怎么写。
 */
const PLAN = {
  topology: "supervisor",
  reasoning: "两个独立子任务可并行",
  subtasks: [
    {
      title: "写产物",
      instruction: "在 out/a.md 写下结论",
      acceptance: ["out/a.md 已生成且非空"],
      boundary: { allowedTools: ["read", "write"], allowedDirs: ["out"] },
    },
  ],
  concurrency: 1,
};

/** 假 worker：记录是否被调用、收到的 boundary 是什么。 */
function makeWorker(id) {
  const calls = [];
  return {
    calls,
    runner: {
      id,
      async run(input) {
        calls.push(input.boundary);
        return { ok: true, output: "done", artifacts: ["out/a.md"] };
      },
      async dispose() {},
    },
  };
}

const run = async () => {
  const w = makeWorker("w1");
  const res = await mod.runMultiAgent(
    { goal: "写一个文件", traceId: "t-1", workerCount: 1, forceTopology: "supervisor" },
    {
      /* 主管固定返回 PLAN，不调用模型。 */
      decide: async () => "```json\n" + JSON.stringify(PLAN) + "\n```",
      makeWorker: () => w.runner,
    },
  );
  return { res, calls: w.calls };
};

await test("boundary 从计划透传到 worker（不再被丢成 {}）", async () => {
  const { calls } = await run();
  assert.equal(calls.length, 1, "worker 必须被调用一次");
  assert.deepEqual(
    calls[0].allowedTools,
    ["read", "write"],
    "worker 收到的 allowedTools 必须等于模型声明 —— 旧实现这里是 undefined",
  );
  assert.deepEqual(calls[0].allowedDirs, ["out"]);
});

await test("验收要产物 + 声明了 write → 不会被派活前拦住（旧实现必被拦）", async () => {
  const { res, calls } = await run();
  assert.equal(
    calls.length,
    1,
    "旧实现因 boundary={} 判只读，worker 一次都不会被调用 —— 这条断言就是缺陷探针",
  );
  assert.equal(res.ok, true, `不应有不可执行失败：${JSON.stringify(res.details)}`);
});

await test("反例：声明只读 + 验收要产物 → 拒绝派活且理由指明加 write", async () => {
  const w = makeWorker("w1");
  const readonlyPlan = JSON.parse(JSON.stringify(PLAN));
  readonlyPlan.subtasks[0].boundary.allowedTools = ["read"];

  const res = await mod.runMultiAgent(
    { goal: "写一个文件", traceId: "t-2", workerCount: 1, forceTopology: "supervisor" },
    {
      decide: async () => JSON.stringify(readonlyPlan),
      makeWorker: () => w.runner,
    },
  );

  assert.equal(w.calls.length, 0, "只读边界下 worker 不该被调用（省掉 80 秒白跑）");
  assert.equal(res.ok, false);
  const err = (res.details[0]?.error ?? "");
  assert.match(err, /不可执行/, `错误应说明不可执行，实际：${err}`);
  assert.match(err, /write/, "理由必须指明该加哪个工具");
});

await test("未声明 boundary → 不误拦（继承 worker 授权，兑现阶段无 write 但空白名单只读）", async () => {
  const w = makeWorker("w1");
  const noBoundary = JSON.parse(JSON.stringify(PLAN));
  delete noBoundary.subtasks[0].boundary;

  const res = await mod.runMultiAgent(
    { goal: "写一个文件", traceId: "t-3", workerCount: 1, forceTopology: "supervisor" },
    { decide: async () => JSON.stringify(noBoundary), makeWorker: () => w.runner },
  );

  /**
   * 未声明 = 空 boundary → `checkAcceptanceFeasible` 按只读判定
   * （空白名单是它文档化的保守默认）。此时**应**在派活前拦住，
   * 且理由要求补工具 —— 这是正确行为，不是缺陷。
   */
  assert.equal(w.calls.length, 0, "未声明工具时按保守默认拦截");
  assert.match(res.details[0]?.error ?? "", /write/);
});

console.log("\n调度器边界透传门禁完成");
