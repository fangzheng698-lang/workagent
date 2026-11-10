/**
 * 子智能体边界门禁 —— 证明「模型声明的边界真的传到了执行体」。
 *
 * ## 为什么这条门禁必须存在
 *
 * 三个缺陷的共同特征是**全绿但错了**：类型检查过、调度器跑通、
 * 4/4 子任务返回 ok=true，而实际上
 *   · 模型说只读，worker 拿到全量工具（含 write）
 *   · 模型给了产出文件的验收，却在派活前 100% 判"不可执行"
 * 没有任何一处报错。只有把边界当成**可断言的值**去比对才能发现。
 *
 * ## 断言分两层，缺一不可
 *
 * 1. **纯逻辑层**：`validatePlan` 必须忠实还原模型声明。这一层不需要
 *    SDK、不需要 Electron，改坏了立刻红。
 * 2. **执行层**：`PiAgentRunner` 真正交给 session 的工具集必须等于
 *    期望值。这一层证明"还原的边界"没有在下一跳再丢一次 ——
 *    这正是历史缺陷所在（`{}` 在 runner 里被解释成"全保留"）。
 *
 * 第 2 层用假 SessionFactory 记录 `create()` 收到的 spec，
 * 不启动 Electron、不连网关，因此可以进 unit 段。
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-boundary-"));
const out = path.join(dir, "bundle.mjs");

await build({
  entryPoints: [
    path.resolve("electron/core/agents/orchestrator-prompt.ts"),
    path.resolve("electron/core/agents/pi-runner.ts"),
    path.resolve("electron/core/agents/guardrails.ts"),
  ],
  bundle: true,
  format: "esm",
  platform: "node",
  outdir: dir,
  outExtension: { ".js": ".mjs" },
  logLevel: "silent",
});

const plan = await import(`file://${dir}/orchestrator-prompt.mjs?t=${Date.now()}`);
const runner = await import(`file://${dir}/pi-runner.mjs?t=${Date.now()}`);
const dirGuard = dir;

const basePlan = (boundary) => ({
  topology: "supervisor",
  subtasks: [
    {
      title: "写报告",
      instruction: "生成 out/r.md",
      acceptance: ["out/r.md 存在"],
      ...(boundary === undefined ? {} : { boundary }),
    },
  ],
});

/* ═══════════ ① 纯逻辑：boundary 忠实地穿过 validatePlan ═══════════ */

await test("validatePlan 保留模型声明的 allowedTools（缺陷：曾被整个丢掉）", () => {
  const r = plan.validatePlan(basePlan({ allowedTools: ["read", "write"] }));
  assert.equal(r.ok, true, `计划应合法：${r.errors.join("；")}`);
  assert.deepEqual(
    r.plan.subtasks[0].boundary.allowedTools,
    ["read", "write"],
    "allowedTools 必须原样带出 —— 丢掉它会让 worker 拿到父级全量工具",
  );
});

await test("validatePlan 保留 allowedDirs", () => {
  const r = plan.validatePlan(basePlan({ allowedTools: ["write"], allowedDirs: ["out"] }));
  assert.deepEqual(r.plan.subtasks[0].boundary.allowedDirs, ["out"]);
});

await test("空数组是「显式只读」，不能被折叠成未声明", () => {
  const r = plan.validatePlan(basePlan({ allowedTools: [] }));
  assert.deepEqual(
    r.plan.subtasks[0].boundary.allowedTools,
    [],
    "[] 与 undefined 语义不同，折叠掉它就把只读任务变成全权任务",
  );
});

await test("未声明 boundary → 保持 undefined（继承 worker 授权，不误剪）", () => {
  const r = plan.validatePlan(basePlan(undefined));
  assert.equal(r.plan.subtasks[0].boundary.allowedTools, undefined);
});

await test("boundary 里的未知键不透传（防模型往控制面写数据）", () => {
  const r = plan.validatePlan(basePlan({ allowedTools: ["read"], evil: "rm -rf /" }));
  assert.equal(r.plan.subtasks[0].boundary.evil, undefined);
});

await test("非字符串混入时整条丢弃，不留半可信名单", () => {
  const r = plan.validatePlan(basePlan({ allowedTools: ["read", 42, null, "write"] }));
  assert.deepEqual(r.plan.subtasks[0].boundary.allowedTools, ["read", "write"]);
});

/* ═══════════ ② 执行层：runner 交给 session 的工具集 ═══════════ */

const SPEC_TOOLS = ["read", "write", "edit", "ls", "grep", "find"];

/** 假工厂：记录 create() 收到的 spec，返回一个立刻成功的 session。 */
function makeFactory() {
  const seen = [];
  return {
    seen,
    factory: {
      async create(spec) {
        seen.push(spec);
        return { prompt: async () => "done", dispose: async () => {} };
      },
    },
  };
}

const runWith = async (boundary) => {
  const { seen, factory } = makeFactory();
  const r = new runner.PiAgentRunner("w1", { id: "w1", systemPrompt: "", tools: SPEC_TOOLS }, factory);
  const res = await r.run({ instruction: "x", boundary, signal: new AbortController().signal });
  return { res, tools: seen[0]?.tools };
};

await test("undefined → 继承 worker 全量授权（不削减既有能力）", async () => {
  const { tools } = await runWith({});
  assert.deepEqual(tools, SPEC_TOOLS);
});

await test("[] → 显式只读，收到只读四件（缺陷：旧代码给了全量）", async () => {
  const { tools } = await runWith({ allowedTools: [] });
  assert.deepEqual(
    tools,
    ["read", "ls", "grep", "find"],
    "runPeer 给协商节点写的就是 []；旧实现让它拿到含 write 的全量工具",
  );
});

await test("显式名单 → 与授权取交集（只收窄不放宽）", async () => {
  const { tools } = await runWith({ allowedTools: ["read", "write"] });
  assert.deepEqual(tools, ["read", "write"]);
});

await test("越权名单 → 交集为空即失败，不静默降级", async () => {
  const { res } = await runWith({ allowedTools: ["bash"] });
  assert.equal(res.ok, false);
  assert.match(res.error, /边界冲突|无交集/);
});

await test("派活前可行性检查收到的是真实边界（缺陷：曾因 {} 恒判只读）", async () => {
  const g = await import(`file://${dirGuard}/guardrails.mjs?t=${Date.now()}`);

  /* 模型声明了 write + 验收要产出文件 → 必须判可行。 */
  const withWrite = plan.validatePlan(basePlan({ allowedTools: ["write"] }));
  const d1 = g.checkAcceptanceFeasible({
    acceptance: withWrite.plan.subtasks[0].acceptance,
    allowedTools: withWrite.plan.subtasks[0].boundary.allowedTools,
  });
  assert.equal(
    d1.feasible,
    true,
    "验收要写文件且边界给了 write，必须可行；旧实现因 boundary={} 恒判只读→不可行",
  );

  /* 只给 read + 验收要产出文件 → 不可行，且理由要指明加 write。 */
  const readOnly = plan.validatePlan(basePlan({ allowedTools: ["read"] }));
  const d2 = g.checkAcceptanceFeasible({
    acceptance: readOnly.plan.subtasks[0].acceptance,
    allowedTools: readOnly.plan.subtasks[0].boundary.allowedTools,
  });
  assert.equal(d2.feasible, false);
  assert.match(d2.reason, /write/);
});

rmSync(dir, { recursive: true, force: true });

console.log("\n子智能体边界门禁完成");
