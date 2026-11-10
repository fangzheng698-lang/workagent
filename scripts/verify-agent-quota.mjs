/**
 * 配额门禁 —— 对齐 WorkBuddy 的三层配额，锁死取值与拒绝语义。
 *
 * ## 为什么断言要连"拒绝时说什么"一起锁
 *
 * 只断言 `checkQuota` 返回非 null 不够：拒绝之后模型会不会**换个说法
 * 重试**，才是成本是否真的停下来的关键。WorkBuddy 三条拒绝文案都以
 * "Complete this work directly using your tools instead of spawning more
 * agents" 结尾 —— 这是从失败中得出的设计。只说"超限了"，模型会认为
 * 换个参数就能过。
 *
 * ## 数值必须与 WorkBuddy 一致（本次明确要求）
 *
 * 来源：`cli/dist/codebuddy-lite-wb.mjs` 模块 40159 实常量
 *   `let s = 5, c = 20, h = 200`
 * 语义：
 *   · 深度 5  —— 硬常量，**连 env 都不读**
 *   · 并发 20 —— 读 `..._MAX_CONCURRENT_SUBAGENTS`，非法值回落默认
 *   · 每会话 200 —— 读 `..._MAX_SUBAGENTS_PER_SESSION`，非法值回落默认
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-quota-"));
const outfile = path.join(dir, "quota.mjs");
await build({
  entryPoints: [path.resolve("electron/core/agents/quota.ts")],
  bundle: true, format: "esm", platform: "node", outfile, logLevel: "silent",
});
const Q = await import(`file://${outfile}?t=${Date.now()}`);
rmSync(dir, { recursive: true, force: true });

/** 全部通过的基线状态。 */
const okState = () => ({ depth: 0, active: 0, spawned: 0, tokensUsed: 0 });
/** 干净环境，避免本机 env 干扰断言。 */
const cleanEnv = {};

/* ═══════════ ① 取值与 WorkBuddy 一致 ═══════════ */

await test("深度上限 = 5（对齐 WorkBuddy 的 s=5）", () => {
  assert.equal(Q.MAX_DEPTH, 5);
});

await test("并发默认 = 20（对齐 WorkBuddy 的 c=20）", () => {
  assert.equal(Q.DEFAULT_MAX_CONCURRENT, 20);
});

await test("每会话默认 = 200（对齐 WorkBuddy 的 h=200）", () => {
  assert.equal(Q.DEFAULT_MAX_SPAWNS_PER_SESSION, 200);
});

await test("默认解析结果就是 5 / 20 / 200", () => {
  const l = Q.resolveLimits({}, cleanEnv);
  assert.equal(l.maxDepth, 5);
  assert.equal(l.maxConcurrent, 20);
  assert.equal(l.maxSpawns, 200);
});

/* ═══════════ ② 深度：硬常量 ═══════════ */

await test("深度不接受 overrides 放宽", () => {
  const l = Q.resolveLimits({ maxConcurrent: 50 }, cleanEnv);
  assert.equal(l.maxDepth, 5, "深度必须恒为硬常量");
});

await test("深度不读环境变量（WorkBuddy 也没给）", () => {
  const l = Q.resolveLimits({}, { CEREBRO_MAX_DEPTH: "99", CEREBRO_MAX_SUBAGENT_DEPTH: "99" });
  assert.equal(l.maxDepth, 5, "深度不该有 env 入口");
});

await test("depth<5 允许，depth>=5 拒绝", () => {
  const l = Q.resolveLimits({}, cleanEnv);
  assert.equal(Q.checkQuota({ ...okState(), depth: 4 }, l), null);
  assert.equal(Q.checkQuota({ ...okState(), depth: 5 }, l)?.kind, "depth");
});

await test("深度拒绝要说「用自己的工具做完」且说明不可调", () => {
  const d = Q.checkQuota({ ...okState(), depth: 5 }, Q.resolveLimits({}, cleanEnv));
  assert.match(d.advice, /自己的工具/, "要给出收手方式");
  assert.match(d.advice, /硬上限|无法调整/, "要说明调不了，别让模型去试");
  assert.ok(!d.raiseEnv, "不该给出深度相关的 env 引导");
});

/* ═══════════ ③ 并发：env 可覆盖，非法值回落 ═══════════ */

await test("并发可由 env 放宽", () => {
  const l = Q.resolveLimits({}, { [Q.ENV_MAX_CONCURRENT]: "8" });
  assert.equal(l.maxConcurrent, 8);
});

/**
 * WorkBuddy 的写法是 `Number.isInteger(i) && i > 0` 才接受。
 * 极重要：`Number("abc")` 是 NaN、`Number("0")` 是 0，
 * 不校验会变成"上限 NaN/0" —— 功能直接被锁死。
 */
await test("并发 env 非法时回落默认（不能变成 0 或 NaN）", () => {
  for (const bad of ["0", "-3", "abc", "2.5", ""]) {
    const l = Q.resolveLimits({}, { [Q.ENV_MAX_CONCURRENT]: bad });
    assert.equal(l.maxConcurrent, 20, `env="${bad}" 应回落 20，实际 ${l.maxConcurrent}`);
  }
});

await test("显式 overrides 优先于 env", () => {
  const l = Q.resolveLimits({ maxConcurrent: 4 }, { [Q.ENV_MAX_CONCURRENT]: "8" });
  assert.equal(l.maxConcurrent, 4);
});

await test("active 达上限即拒，说明硬派只会更慢，并给出放宽入口", () => {
  const l = Q.resolveLimits({}, cleanEnv);
  assert.equal(Q.checkQuota({ ...okState(), active: 19 }, l), null);
  const d = Q.checkQuota({ ...okState(), active: 20 }, l);
  assert.equal(d?.kind, "concurrency");
  assert.match(d.advice, /等|自己做完/);
  assert.equal(d.raiseEnv, Q.ENV_MAX_CONCURRENT, "要告诉用户怎么放宽");
});

/* ═══════════ ④ 每会话：防慢速跑飞 ═══════════ */

await test("每会话可由 env 覆盖，非法值回落 200", () => {
  assert.equal(Q.resolveLimits({}, { [Q.ENV_MAX_SPAWNS]: "50" }).maxSpawns, 50);
  for (const bad of ["0", "-1", "x"]) {
    assert.equal(Q.resolveLimits({}, { [Q.ENV_MAX_SPAWNS]: bad }).maxSpawns, 200);
  }
});

await test("累计达 200 即拒（每个都成功也要拦）", () => {
  const l = Q.resolveLimits({}, cleanEnv);
  assert.equal(Q.checkQuota({ ...okState(), spawned: 199 }, l), null);
  const d = Q.checkQuota({ ...okState(), spawned: 200 }, l);
  assert.equal(d?.kind, "session-budget");
  assert.match(d.advice, /切得太碎|自己的工具/, "要点明真实原因：切碎或重试");
});

/* ═══════════ ⑤ token 预算（Cortex 补充层） ═══════════ */

await test("token 用尽即拒，要求立刻汇报并禁止继续", () => {
  const l = Q.resolveLimits({ tokenBudget: 1000 }, cleanEnv);
  assert.equal(Q.checkQuota({ ...okState(), tokensUsed: 999 }, l), null);
  const d = Q.checkQuota({ ...okState(), tokensUsed: 1000 }, l);
  assert.equal(d?.kind, "token-budget");
  assert.match(d.advice, /停止|汇报/);
  assert.match(d.advice, /不要.{0,6}继续|重试/, "必须明确禁止继续/重试");
});

/* ═══════════ ⑥ 检查顺序：先拦最贵的 ═══════════ */

await test("深度优先于并发（同时超限时报深度）", () => {
  const l = Q.resolveLimits({ maxConcurrent: 1 }, cleanEnv);
  const d = Q.checkQuota({ depth: 5, active: 1, spawned: 0, tokensUsed: 0 }, l);
  assert.equal(d?.kind, "depth", `应优先报深度，实际 ${d?.kind}`);
});

await test("token 预算优先于每会话累计（已在烧钱先止损）", () => {
  const l = Q.resolveLimits({ maxSpawns: 1, tokenBudget: 100 }, cleanEnv);
  const d = Q.checkQuota({ depth: 0, active: 0, spawned: 5, tokensUsed: 100 }, l);
  assert.equal(d?.kind, "token-budget", `应先报预算，实际 ${d?.kind}`);
});

/* ═══════════ ⑦ 并发槽：原子占位 + 幂等释放 ═══════════ */

/**
 * 对应 WorkBuddy 的 `acquireSubagentExecutionSlot`。
 * 关键不只是"能占位"，而是 **release 幂等**：worker 的 finally
 * 和超时兜底可能都会调 release，减成负数会让后续判断全错。
 */
await test("并发槽占满即拒，release 后可再占", () => {
  const slots = new Q.ExecutionSlots(Q.resolveLimits({ maxConcurrent: 2 }, cleanEnv));
  const a = slots.acquire();
  const b = slots.acquire();
  assert.ok(!("denial" in a) && !("denial" in b), "前两个应成功");
  const c = slots.acquire();
  assert.ok("denial" in c, "第三个应被拒");
  assert.equal(c.denial.kind, "concurrency");
  if (!("denial" in a)) a.release();
  assert.equal(slots.running, 1);
  assert.ok(!("denial" in slots.acquire()), "释放后可再占");
});

await test("重复 release 不会把计数减成负数（幂等）", () => {
  const slots = new Q.ExecutionSlots(Q.resolveLimits({ maxConcurrent: 2 }, cleanEnv));
  const a = slots.acquire();
  assert.ok(!("denial" in a));
  if (!("denial" in a)) { a.release(); a.release(); a.release(); }
  assert.equal(slots.running, 0, "重复释放必须幂等，否则后续判断全错");
});

/* ═══════════ ⑧ 派生预算：consume / refund ═══════════ */

await test("派生预算耗尽即拒，refund 后可再用（对齐 refundSpawn）", () => {
  const b = new Q.SpawnBudget(Q.resolveLimits({ maxSpawns: 2 }, cleanEnv));
  assert.equal(b.consume(), null);
  assert.equal(b.consume(), null);
  assert.equal(b.consume()?.kind, "session-budget");
  b.refund();
  assert.equal(b.used, 1);
  assert.equal(b.consume(), null, "退还后应能再占一次");
});

await test("refund 有下界保护（不会减成负数）", () => {
  const b = new Q.SpawnBudget(Q.resolveLimits({ maxSpawns: 2 }, cleanEnv));
  b.refund(); b.refund();
  assert.equal(b.used, 0);
  assert.equal(b.consume(), null, "过度 refund 不该白送无限名额");
});

/* ═══════════ ⑨ 按形态给并发建议 ═══════════ */

await test("并发建议：single=1，peer 最小", () => {
  assert.equal(Q.suggestConcurrency("single"), 1);
  assert.ok(Q.suggestConcurrency("peer") <= 3, "peer 轮数×节点数会乘起来，必须小");
});

await test("token 预算估算受总上限约束（不随 worker 数无限涨）", () => {
  assert.ok(Q.estimateTokenBudget(2) < Q.estimateTokenBudget(6));
  assert.ok(Q.estimateTokenBudget(100) <= Q.TASK_TOKEN_BUDGET);
});

/* ═══════════ ⑩ 接线：必须真的被调用 ═══════════ */

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const rtSrc = strip(readFileSync(path.resolve("electron/pi-runtime.ts"), "utf8"));

await test("主进程入口真的用配额算 workerCount（不再硬编码 3）", () => {
  assert.ok(/resolveLimits|suggestConcurrency/.test(rtSrc), "pi-runtime 必须接配额");
  assert.ok(!/workerCount:\s*req\.workerCount\s*\?\?\s*3/.test(rtSrc),
    "不该再有硬编码的 `?? 3`");
});

/**
 * ★ 调度层也必须被配额夹住。
 *
 * 真实缺口：`runMultiAgent` 里原本写 `maxConcurrency: p.concurrency`，
 * 而 `p.concurrency` 是**主管模型自己填的数**。它倾向"多派几个更保险"，
 * 于是配额层算出的 maxConcurrent 从未生效 —— 上层算得再对，
 * 调度器不看就全白费。这类"算出来了但下游不用"是假接线的高发形态。
 */
await test("调度器的并发必须被配额夹住（不是直接用模型填的值）", () => {
  const runnerSrc = strip(readFileSync(path.resolve("electron/core/agents/runner.ts"), "utf8"));
  assert.ok(/resolveLimits\s*\(/.test(runnerSrc), "runner 必须读配额");
  assert.ok(
    !/maxConcurrency:\s*p\.concurrency\s*,/.test(runnerSrc),
    "不该直接把模型填的 p.concurrency 交给调度器",
  );
  assert.ok(/effectiveConcurrency/.test(runnerSrc), "应算出夹持后的并发值");
});

/**
 * ★ 夹持必须是「三元最小」，缺一项都会漏。
 *
 * ## 这里必须读源码，不能复算公式（踩过的坑）
 *
 * 第一版这条断言是"自己写一遍 clamp 公式再断言它成立" —— 那是**自我
 * 验证**：无论源码怎么写，只要我写的公式对，断言就绿。变异验证暴露了
 * 它：把源码里的 `quotaMax` 换成 `Number.MAX_SAFE_INTEGER`（等于彻底
 * 去掉配额夹持），门禁仍然 27/27 全绿。
 *
 * 一个不会因为缺陷变红的断言，比没有断言更坏 —— 它给了虚假的信心。
 * 现在改成从 `runner.ts` 源码里提取那段表达式，逐项检查：
 *   · 必须引用 `quotaMax`（否则 env 上限形同虚设）
 *   · 必须引用 `subtasks.length`（否则会开空转槽）
 *   · 空值时回落到 `quotaMax` 而不是写死 3（否则配额被绕开）
 */
await test("并发夹持表达式必须真的引用 quotaMax（读源码，不复算公式）", () => {
  const runnerSrc = strip(readFileSync(path.resolve("electron/core/agents/runner.ts"), "utf8"));
  const m = runnerSrc.match(/const effectiveConcurrency\s*=\s*Math\.max\(([\s\S]{0,320}?)\);/);
  assert.ok(m, "应能找到 effectiveConcurrency 的赋值表达式");
  const expr = m[1];

  assert.ok(/quotaMax/.test(expr),
    `表达式必须引用 quotaMax，否则 env 并发上限无效。实际：${expr.replace(/\s+/g, " ").slice(0, 150)}`);
  assert.ok(/subtasks\.length/.test(expr),
    `表达式必须跟 subtasks.length 取小，否则会开空转槽。实际：${expr.replace(/\s+/g, " ").slice(0, 150)}`);
  assert.ok(/p\.concurrency\s*\?\?\s*quotaMax/.test(expr),
    `主管不填时应回落到 quotaMax，而不是写死 3。实际：${expr.replace(/\s+/g, " ").slice(0, 150)}`);
  assert.ok(!/MAX_SAFE_INTEGER/.test(expr),
    "MAX_SAFE_INTEGER 出现在这里等于去掉了配额夹持");
});

/**
 * env 到运行时的贯通：同一份夹持公式，在不同 env 下应给出不同结果。
 * 这一条把「env 可调」从"常量定义了"升级为"真的影响计算结果"。
 */
await test("env 改变会真的改变最终并发（不只是定义了个变量）", () => {
  const results = [1, 4, 20].map((n) => {
    const limits = Q.resolveLimits({}, { [Q.ENV_MAX_CONCURRENT]: String(n) });
    /* 模拟：主管想开 8，有 10 件任务。 */
    return Math.max(1, Math.min(8, limits.maxConcurrent, 10));
  });
  assert.deepEqual(results, [1, 4, 8], `env 应逐级生效，实际 ${JSON.stringify(results)}`);
});

console.log("\n配额门禁完成");
