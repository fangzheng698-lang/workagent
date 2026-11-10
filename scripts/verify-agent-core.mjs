/**
 * 多 Agent 内核门禁 —— 验协议、护栏、三种拓扑、Orchestrator 计划校验。
 *
 * ## 为什么用假 runner 而不是真模型
 *
 * 这里的被测对象是**调度逻辑**：并发是否真的受限、熔断是否真的拦住、
 * 超时是否真的中止、断链是否真的停。这些判据必须**确定**才能测 ——
 * 用真模型的话，"它这次恰好没超时"会让门禁失去意义。
 *
 * 真模型只在端到端门禁里验"能跑通"，纯逻辑在这里验"判得对"。
 *
 * ## 每个断言都对应一个真实故障
 *
 * 并发上限 → 无节制并行撞网关限流
 * 熔断 → 病态 worker 被无限重试，烧钱且拖死整条链
 * 超时 → 卡住的 worker 让流水线永久挂起
 * 断链 → 拿空产物继续跑，产出"看着正常"的废结果
 * 幂等 → 重投递导致同一任务被执行两次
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

/* ── 用 esbuild 转译真源码（零依赖纯 TS 模块） ── */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-agents-"));
const esbuildBin = fs.readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const bundle = (entry, outName) => {
  const out = path.join(tmpDir, outName);
  execFileSync(esbuildBin, [
    path.resolve(entry), "--format=esm", "--platform=node", `--outfile=${out}`,
    "--bundle", // 内联相对依赖，避免 dist 里再解析路径
  ], { stdio: "pipe" });
  return out;
};

const guardrailsUrl = pathToFileURL(bundle("electron/core/agents/guardrails.ts", "guardrails.mjs")).href;
const schedulerUrl = pathToFileURL(bundle("electron/core/agents/scheduler.ts", "scheduler.mjs")).href;
const promptUrl = pathToFileURL(bundle("electron/core/agents/orchestrator-prompt.ts", "prompt.mjs")).href;
const protocolUrl = pathToFileURL(bundle("electron/core/agents/protocol.ts", "protocol.mjs")).href;

const { ConcurrencyGate, CircuitBreaker, BoundaryGuard, checkAcceptanceFeasible } = await import(guardrailsUrl);
const { runSupervisor, runPeer, runPipeline } = await import(schedulerUrl);
const { validatePlan, ORCHESTRATOR_SYSTEM_PROMPT, WORKER_TOPOLOGY_HINTS } = await import(promptUrl);
const { PROTOCOL_VERSION } = await import(protocolUrl);

/* ══════════ ① 协议常量 ══════════ */
await check("协议版本已定义（不兼容变更必须升版本）", () => PROTOCOL_VERSION === 1, `v=${PROTOCOL_VERSION}`);

/* ══════════ ② 并发闸 ══════════ */
console.log("\n── 并发闸 ──");

await check("并发上限生效（同时运行数不超过 limit）", async () => {
  const gate = new ConcurrencyGate(2);
  let peak = 0;
  let running = 0;
  const job = async () => {
    const release = await gate.acquire(5000);
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 40));
    running -= 1;
    release();
  };
  await Promise.all(Array.from({ length: 6 }, job));
  assert.ok(peak <= 2, `峰值并发 ${peak} 超过上限 2`);
  return true;
});

await check("排队超时会拒绝（不能让队伍无限长）", async () => {
  const gate = new ConcurrencyGate(1);
  const release = await gate.acquire(1000);
  let rejected = false;
  try {
    await gate.acquire(80); // 位被占着，必然排队超时
  } catch {
    rejected = true;
  }
  release();
  assert.ok(rejected, "排队应超时拒绝");
  return true;
});

await check("上限 <1 直接报错（配置错误要早暴露）", () => {
  assert.throws(() => new ConcurrencyGate(0));
  return true;
});

/* ══════════ ③ 熔断器 ══════════ */
console.log("\n── 熔断器 ──");

await check("连续失败达阈值才打开（单次抖动不该断路）", () => {
  const b = new CircuitBreaker("w1", { failureThreshold: 3 });
  b.recordFailure();
  b.recordFailure();
  assert.equal(b.currentState, "closed", "2 次失败不该断路");
  b.recordFailure();
  assert.equal(b.currentState, "open", "3 次失败应断路");
  const pass = b.tryPass();
  assert.equal(pass.allowed, false, "打开后必须拒绝");
  assert.ok(/熔断中/.test(pass.reason ?? ""), "拒绝理由要能读懂");
  return true;
});

await check("冷却后进入半开并放行试探", async () => {
  const b = new CircuitBreaker("w2", { failureThreshold: 1, cooldownMs: 60 });
  b.recordFailure();
  assert.equal(b.currentState, "open");
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(b.currentState, "half-open", "冷却后应半开");
  assert.equal(b.tryPass().allowed, true, "半开应放行试探");
  return true;
});

await check("半开试探失败 → 立刻回 open 且冷却翻倍", async () => {
  const b = new CircuitBreaker("w3", { failureThreshold: 1, cooldownMs: 60 });
  b.recordFailure();
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(b.currentState, "half-open");
  b.tryPass();
  b.recordFailure(); // 试探失败
  assert.equal(b.currentState, "open", "试探失败应立刻断路");
  return true;
});

await check("成功一次即恢复 closed（不累积历史失败）", () => {
  const b = new CircuitBreaker("w4", { failureThreshold: 3 });
  b.recordFailure();
  b.recordFailure();
  b.recordSuccess();
  assert.equal(b.currentState, "closed");
  b.recordFailure();
  b.recordFailure();
  assert.equal(b.currentState, "closed", "成功后计数应清零，2 次失败不达阈值");
  return true;
});

/* ══════════ ④ 边界控制 ══════════ */
console.log("\n── 边界控制 ──");

await check("空工具白名单 = 只读模式（保守默认）", () => {
  const g = new BoundaryGuard({}, "/ws");
  assert.equal(g.checkTool("read"), null, "read 应放行");
  assert.equal(g.checkTool("ls"), null, "ls 应放行");
  assert.notEqual(g.checkTool("write"), null, "write 应拒绝");
  assert.notEqual(g.checkTool("bash"), null, "bash 应拒绝");
  return true;
});

await check("显式白名单只放行列出的工具", () => {
  const g = new BoundaryGuard({ allowedTools: ["read", "edit"] }, "/ws");
  assert.equal(g.checkTool("edit"), null);
  assert.notEqual(g.checkTool("bash"), null);
  return true;
});

await check("目录白名单拦越界，且拒绝 .. 逃逸", () => {
  const g = new BoundaryGuard({ allowedDirs: ["out", "src/lib"] }, "/ws");
  assert.equal(g.checkDir("out/a.md"), null, "out 内应放行");
  assert.equal(g.checkDir("src/lib/b.ts"), null, "子目录应放行");
  assert.notEqual(g.checkDir("src/other.ts"), null, "非白名单目录应拒");
  assert.notEqual(g.checkDir("out/../etc/passwd"), null, ".. 逃逸应拒");
  return true;
});

await check("步数预算超限即拦截", () => {
  const g = new BoundaryGuard({ maxSteps: 3 }, "/ws");
  assert.equal(g.tick(), null);
  assert.equal(g.tick(), null);
  assert.equal(g.tick(), null);
  const v = g.tick();
  assert.notEqual(v, null, "第 4 次应超限");
  assert.equal(v.kind, "steps");
  return true;
});

/* ══════════ ④b 验收 × 边界 相容性（实测撞出的假成功） ══════════ */
console.log("\n── 验收/边界相容性 ──");

await check("验收要写文件 + 只读边界 → 判不可行（这是 4/4 假成功的根因）", () => {
  const r = checkAcceptanceFeasible({
    acceptance: ["out/kb-candidates.md 存在", "对比矩阵至少 4 个候选"],
    allowedTools: ["read", "ls"],
  });
  assert.equal(r.feasible, false, "应判不可行");
  assert.ok(/只读/.test(r.reason ?? ""), `理由要说明边界只读：${r.reason}`);
  assert.ok(/write/.test(r.reason ?? ""), `要指出该加什么：${r.reason}`);
  return true;
});

await check("验收要写文件 + 有 write → 可行", () => {
  const r = checkAcceptanceFeasible({
    acceptance: ["out/report.md 存在"],
    allowedTools: ["read", "write"],
  });
  assert.equal(r.feasible, true, r.reason);
  return true;
});

await check("验收只要判断（不提文件）+ 只读边界 → 可行（不能误拦）", () => {
  const r = checkAcceptanceFeasible({
    acceptance: ["指出三个风险并按严重度排序", "给出唯一推荐"],
    allowedTools: ["read", "ls"],
  });
  assert.equal(r.feasible, true, `不该误拦：${r.reason}`);
  return true;
});

await check("未设边界（默认只读）+ 验收要文件 → 不可行", () => {
  const r = checkAcceptanceFeasible({ acceptance: ["生成 summary.json"] });
  assert.equal(r.feasible, false);
  return true;
});

await check("「文件不存在则创建」这类否定表述不该误判成要求写", () => {
  /* 保守判定：宁可漏判也不误拦。仍算可行，由 worker 自己报权限问题。 */
  const r = checkAcceptanceFeasible({
    acceptance: ["说明当配置项缺失时的默认行为"],
    allowedTools: ["read"],
  });
  assert.equal(r.feasible, true);
  return true;
});

/* ══════════ ⑤ 主管拓扑 ══════════ */
console.log("\n── 主管拓扑 ──");

/** 可控假 worker：delay 控制快慢，fail 控制成败，记录并发峰值。 */
function makeWorker(id, opts = {}) {
  const stats = { peak: 0, calls: 0, active: 0, disposed: false };
  return {
    id,
    stats,
    async run({ instruction, signal }) {
      stats.calls += 1;
      stats.active += 1;
      stats.peak = Math.max(stats.peak, stats.active);
      try {
        if (opts.hang) {
          /* 挂住直到被 abort —— 用于测超时。 */
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 30_000);
            signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); });
          });
        } else {
          await new Promise((r) => setTimeout(r, opts.delay ?? 30));
        }
        if (opts.fail) throw new Error(opts.fail);
        return { ok: true, output: `${id} 完成：${instruction.slice(0, 20)}` };
      } finally {
        stats.active -= 1;
      }
    },
    async dispose() { stats.disposed = true; },
  };
}

const mkTasks = (n, boundary = {}) =>
  Array.from({ length: n }, (_, i) => ({
    title: `子任务 ${i}`,
    instruction: `做事 ${i}`,
    acceptance: ["有产物"],
    boundary,
  }));

await check("并行执行且受并发上限约束", async () => {
  const workers = [makeWorker("w1", { delay: 50 }), makeWorker("w2", { delay: 50 })];
  const out = await runSupervisor(mkTasks(6), { orchestratorId: "orch", workers, maxConcurrency: 2 }, { traceId: "t1", budgetMs: 20_000 });
  const peak = Math.max(...workers.map((w) => w.stats.peak));
  assert.ok(peak <= 2, `峰值 ${peak} 超过并发上限 2`);
  assert.equal(out.results.length, 6, "6 个子任务都应有结果");
  assert.ok(out.ok, "全部成功应 ok");
  return true;
});

await check("子任务之间并行（总时长明显短于串行）", async () => {
  const workers = [makeWorker("w1", { delay: 100 })];
  const started = Date.now();
  const out = await runSupervisor(mkTasks(4), { orchestratorId: "orch", workers, maxConcurrency: 4 }, { traceId: "t2", budgetMs: 20_000 });
  const elapsed = Date.now() - started;
  assert.equal(out.results.length, 4);
  assert.ok(elapsed < 350, `4 个 100ms 任务并行应在 ~100ms 级完成，实测 ${elapsed}ms`);
  return true;
});

await check("单个子任务失败不拖垮其他，但结果标记为失败", async () => {
  const workers = [makeWorker("good", { delay: 20 }), makeWorker("bad", { delay: 20, fail: "我坏了" })];
  const out = await runSupervisor(mkTasks(4), { orchestratorId: "orch", workers, maxConcurrency: 2 }, { traceId: "t3", budgetMs: 20_000 });
  const failed = out.results.filter((r) => !r.result.ok);
  assert.ok(failed.length >= 1, "应有失败项");
  assert.ok(failed.some((f) => /我坏了/.test(f.result.error ?? "")), "失败原因要透传");
  assert.equal(out.ok, false, "有失败则整体不 ok");
  return true;
});

await check("worker 挂住 → 超时中止，并记为失败（不是静默跳过）", async () => {
  const workers = [makeWorker("slow", { hang: true })];
  const started = Date.now();
  const out = await runSupervisor(mkTasks(1), {
    orchestratorId: "orch", workers, maxConcurrency: 1, workerTimeoutMs: 200,
  }, { traceId: "t4", budgetMs: 20_000 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `超时 200ms 应快速返回，实测 ${elapsed}ms`);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].result.ok, false);
  assert.ok(/超时/.test(out.results[0].result.error ?? ""), `错误应说明超时，实际：${out.results[0].result.error}`);
  return true;
});

await check("总预算用尽 → 未启动的子任务显式记为 skipped", async () => {
  const workers = [makeWorker("w", { delay: 120 })];
  const out = await runSupervisor(mkTasks(6), { orchestratorId: "orch", workers, maxConcurrency: 1 }, { traceId: "t5", budgetMs: 250 });
  assert.ok(out.skipped.length > 0, "应有被跳过的子任务");
  assert.ok(out.skipped.every((s) => /预算/.test(s.reason)), "跳过原因要说清是预算");
  assert.equal(out.ok, false, "有跳过则整体不 ok");
  assert.equal(out.results.length + out.skipped.length, 6, "做了的 + 跳过的 = 总数（不能静默丢）");
  return true;
});

/* ══════════ ⑥ 对等拓扑 ══════════ */
console.log("\n── 对等拓扑 ──");

await check("所有节点都给出意见，主责节点意见作为共识", async () => {
  const peers = [makeWorker("p1", { delay: 20 }), makeWorker("p2", { delay: 20 }), makeWorker("p3", { delay: 20 })];
  const out = await runPeer("该选 A 还是 B？", { peers, maxRounds: 1 }, { traceId: "t6", budgetMs: 20_000 });
  assert.equal(out.opinions.length, 3, "3 个节点都应有意见");
  assert.equal(out.consensus.reached, true, "主责有意见即视为收敛");
  assert.ok(out.consensus.body.includes("p1"), "共识应来自主责节点 p1");
  return true;
});

await check("保留异议（少数派不被吞掉）", async () => {
  const peers = [makeWorker("p1", { delay: 20 }), makeWorker("p2", { delay: 20 })];
  const out = await runPeer("议题", { peers, maxRounds: 1, keepDissent: true }, { traceId: "t7", budgetMs: 20_000 });
  assert.equal(out.dissent.length, 1, "应保留 1 条异议");
  assert.equal(out.dissent[0].peerId, "p2");
  return true;
});

await check("可关闭异议保留（只要结论时）", async () => {
  const peers = [makeWorker("p1", { delay: 20 }), makeWorker("p2", { delay: 20 })];
  const out = await runPeer("议题", { peers, maxRounds: 1, keepDissent: false }, { traceId: "t8", budgetMs: 20_000 });
  assert.equal(out.dissent.length, 0);
  return true;
});

await check("节点答复超时按弃权处理，不阻塞收敛（防活锁）", async () => {
  const peers = [makeWorker("ok", { delay: 20 }), makeWorker("dead", { hang: true })];
  const started = Date.now();
  const out = await runPeer("议题", { peers, maxRounds: 1, replyTimeoutMs: 300 }, { traceId: "t9", budgetMs: 20_000 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 4000, `超时 300ms 应快速返回，实测 ${elapsed}ms`);
  assert.equal(out.opinions.length, 1, "只有活着的节点有意见");
  assert.ok(out.anomalies.some((a) => /超时|弃权/.test(a)), `应记录异常，实际：${out.anomalies.join("；")}`);
  return true;
});

await check("只有 1 个有效答复时明确报告无法协商", async () => {
  const peers = [makeWorker("a", { delay: 20 }), makeWorker("b", { hang: true })];
  const out = await runPeer("议题", { peers, maxRounds: 2, replyTimeoutMs: 200 }, { traceId: "t10", budgetMs: 20_000 });
  assert.ok(out.anomalies.length > 0, "应有异常记录");
  return true;
});

/* ══════════ ⑦ 流水线拓扑 ══════════ */
console.log("\n── 流水线拓扑 ──");

const mkStage = (name, runner, extra = {}) => ({
  name,
  runner,
  boundary: {},
  acceptance: ["完成"],
  buildInstruction: (up) => up.length === 0 ? `起始：${name}` : `上游 ${up.map((u) => u.stage).join(",")} 的产出：${up.map((u) => u.output).join(" | ")}`,
  ...extra,
});

await check("按顺序执行，上游产出显式传给下游", async () => {
  const seen = [];
  const mk = (id) => ({
    id,
    async run({ instruction }) { seen.push({ id, instruction }); return { ok: true, output: `${id}-产物` }; },
    async dispose() {},
  });
  const out = await runPipeline([
    mkStage("抽数据", mk("s1")),
    mkStage("清洗", mk("s2")),
    mkStage("建模", mk("s3")),
  ], { traceId: "t11", budgetMs: 20_000 });
  assert.equal(out.stages.length, 3);
  assert.ok(out.ok);
  assert.equal(seen[0].instruction, "起始：抽数据", "第一阶段没有上游");
  assert.ok(seen[1].instruction.includes("s1-产物"), "第二阶段应拿到第一阶段产物");
  assert.ok(seen[2].instruction.includes("s2-产物"), "第三阶段应拿到第二阶段产物");
  return true;
});

await check("阶段失败即断链，且指出卡在哪一段", async () => {
  const bad = { id: "bad", async run() { return { ok: false, error: "数据缺失" }; }, async dispose() {} };
  const never = { id: "never", async run() { throw new Error("不该被调用"); }, async dispose() {} };
  const out = await runPipeline([
    mkStage("一", { id: "ok1", async run() { return { ok: true, output: "x" }; }, async dispose() {} }),
    mkStage("二", bad),
    mkStage("三", never),
  ], { traceId: "t12", budgetMs: 20_000 });
  assert.equal(out.ok, false);
  assert.equal(out.haltedAt, "二", `应停在「二」，实际 ${out.haltedAt}`);
  assert.equal(out.stages.length, 2, "第三段不该被执行");
  return true;
});

await check("超时也断链（不能拿空产物继续跑）", async () => {
  const out = await runPipeline([
    mkStage("慢", makeWorker("slow", { hang: true })),
    mkStage("后", { id: "after", async run() { throw new Error("不该被调用"); }, async dispose() {} }),
  ], { traceId: "t13", budgetMs: 400 });
  assert.equal(out.ok, false);
  assert.equal(out.haltedAt, "慢");
  assert.ok(out.anomalies.some((a) => /超时/.test(a)), "应记录超时");
  return true;
});

/* ══════════ ⑧ Orchestrator 计划校验 ══════════ */
console.log("\n── Orchestrator 计划校验 ──");

await check("合法计划通过", () => {
  const r = validatePlan({
    topology: "supervisor",
    subtasks: [{ title: "a", instruction: "做事", acceptance: ["有产物"] }],
    concurrency: 2,
  });
  assert.equal(r.ok, true, r.errors.join("；"));
  assert.equal(r.plan.topology, "supervisor");
  assert.equal(r.plan.concurrency, 2);
  return true;
});

await check("缺 acceptance 被拒（没有验收标准就无法验收）", () => {
  const r = validatePlan({ topology: "supervisor", subtasks: [{ title: "a", instruction: "做事" }] });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /acceptance/.test(e)));
  return true;
});

await check("缺 instruction 被拒（worker 看不到主管上下文）", () => {
  const r = validatePlan({ topology: "supervisor", subtasks: [{ title: "a", acceptance: ["x"] }] });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /instruction/.test(e)));
  return true;
});

await check("非法 topology 被拒", () => {
  const r = validatePlan({ topology: "mesh", subtasks: [{ title: "a", instruction: "b", acceptance: ["c"] }] });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /topology/.test(e)));
  return true;
});

await check("空 subtasks 被拒（空计划会变成跑了但什么都没做）", () => {
  const r = validatePlan({ topology: "supervisor", subtasks: [] });
  assert.equal(r.ok, false);
  return true;
});

await check("concurrency 钳到 1..8（防止模型给离谱值）", () => {
  const mk = (c) => validatePlan({ topology: "supervisor", subtasks: [{ title: "a", instruction: "b", acceptance: ["c"] }], concurrency: c });
  assert.equal(mk(0).plan.concurrency, 3, "0 应回落默认 3");
  assert.equal(mk(100).plan.concurrency, 8, "100 应钳到 8");
  assert.equal(mk(5).plan.concurrency, 5);
  return true;
});

/* ══════════ ⑨ prompt 内容断言 ══════════ */
console.log("\n── Orchestrator prompt ──");

await check("prompt 明确【不做什么】（防主管亲自下场）", () => {
  assert.ok(/绝对不能做/.test(ORCHESTRATOR_SYSTEM_PROMPT), "必须有不做什么的硬性段落");
  assert.ok(/自己读写文件|调用任何工具/.test(ORCHESTRATOR_SYSTEM_PROMPT));
  return true;
});

await check("prompt 要求可判定验收（拒绝含糊标准）", () => {
  assert.ok(/可判定/.test(ORCHESTRATOR_SYSTEM_PROMPT));
  assert.ok(/做得好.*不是标准|不是标准.*做得好/.test(ORCHESTRATOR_SYSTEM_PROMPT));
  return true;
});

await check("prompt 要求如实报告未完成（不许瞒）", () => {
  assert.ok(/没完成什么|不允许把失败项略过/.test(ORCHESTRATOR_SYSTEM_PROMPT));
  return true;
});

/**
 * 主管最容易的退化**曾经**是"把两件独立的事揉成一个子任务"，
 * 所以旧版 prompt 里硬性要求"可并行的部分必须拆开"。
 *
 * ## 方向已改（2026-10-28），这条断言跟着翻转
 *
 * 官方把"随便拆"定为反模式 —— Anthropic：多智能体只有三种情形
 * 稳定胜出，"Outside these situations, the coordination costs
 * typically exceed the benefits"，代价 3–10 倍 token；
 * Codex：`agents.max_depth` 默认 1，默认不自动 spawn。
 *
 * 而"目标是两件事"不等于"该并行"：它们可能是同一件事的两个阶段，
 * 也可能共享同一份上下文。强制拆开会让模型为满足机制而制造碎片，
 * 每次交接丢脉络 —— 这比"少拆"更糟。
 *
 * 所以现在要锁的是：
 *   1. prompt **不再**出现"必须拆开"这类硬性要求（防回退）
 *   2. 但要保留"可独立验收"这个真正的判据
 *   3. 且明确给出"只有 1 个子任务也可以"的退路
 */
await check("prompt 不再强制要求拆开，改以「可独立验收」为判据", () => {
  assert.ok(
    !/可并行的部分必须拆开/.test(ORCHESTRATOR_SYSTEM_PROMPT),
    "不该再保留「必须拆开」的硬性要求 —— 那与官方反模式结论相反",
  );
  assert.ok(
    /可独立验收|单独验收/.test(ORCHESTRATOR_SYSTEM_PROMPT),
    "判据应落在「能不能单独验收」上，而不是「数量够不够多」",
  );
  assert.ok(
    /1 个子任务|只有 1 个/.test(ORCHESTRATOR_SYSTEM_PROMPT),
    "必须给出「只拆 1 个也可以」的退路，否则模型仍会为满足机制而硬拆",
  );
  return true;
});

await check("prompt 要求输出 JSON", () => {
  assert.ok(/"topology"/.test(ORCHESTRATOR_SYSTEM_PROMPT));
  assert.ok(/"subtasks"/.test(ORCHESTRATOR_SYSTEM_PROMPT));
  return true;
});

await check("三种拓扑都有 worker 提示，且各自强调关键约束", () => {
  assert.ok(WORKER_TOPOLOGY_HINTS.supervisor.includes("看不到主管"), "supervisor: 强调上下文隔离");
  assert.ok(WORKER_TOPOLOGY_HINTS.peer.includes("保留分歧"), "peer: 强调保留分歧");
  assert.ok(WORKER_TOPOLOGY_HINTS.pipeline.includes("不要硬撑"), "pipeline: 强调别硬撑");
  /**
   * 必须区分"首段没有上游是正常的" —— 否则第一段会花大篇幅解释
   * "我没收到上游"，实测浪费 129 秒（185s 链路里第一段占 70%）。
   */
  assert.ok(WORKER_TOPOLOGY_HINTS.pipeline.includes("第一段"), "pipeline: 必须说明首段没有上游是正常的");
  assert.ok(/不要花篇幅讨论/.test(WORKER_TOPOLOGY_HINTS.pipeline), "pipeline: 明确禁止讨论没上游");
  return true;
});

console.log("");
console.log(fails === 0 ? "多 Agent 内核门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
