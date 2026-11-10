/**
 * 租约接入真实调度 —— 集成验证。
 *
 * ## 为什么单测不够
 *
 * `verify-task-lease.test.mjs` 证明租约表本身对，但证明不了
 * 「`runSupervisor` 真的会 claim / 续租 / 交还」。接线错的表现是
 * 状态表始终为空或永远停在 running —— 而调度结果(ok、results)照样正确，
 * 单测和既有门禁都是绿的。这类"接了但没接对"只能靠跑真实调度发现。
 *
 * ## 断言的四件事
 *
 *   1. 跑完一批后，租约表里每个子任务都是 done（不是停在 running）；
 *   2. 交付了 `lease` 与不交付，调度结果**完全一致**（增量化不改变行为）；
 *   3. 预置一条"别人持有且未过期"的租约，本次调度**不会**重复执行它；
 *   4. 进程崩溃模拟（租约过期）后 reclaimOrphans + 重新调度能补上。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/* ── 用 esbuild 打包真源码（与 verify-agent-core 同一套办法） ── */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-lease-e2e-"));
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
  return out;
}

const schedUrl = pathToFileURL(bundle("electron/core/agents/scheduler.ts", "scheduler.mjs")).href;
const leaseUrl = pathToFileURL(bundle("electron/core/agents/lease.ts", "lease.mjs")).href;
const { runSupervisor } = await import(schedUrl);
const { TaskLeaseStore } = await import(leaseUrl);

/** 造一个会记录调用次数的假 worker。 */
function makeWorker(id, opts = {}) {
  const calls = [];
  return {
    id,
    calls,
    async run({ instruction }) {
      calls.push(instruction);
      if (opts.delay) await new Promise((r) => setTimeout(r, opts.delay));
      if (opts.fail) throw new Error("故意失败");
      return { ok: true, output: `完成 ${instruction}` };
    },
    async dispose() {},
  };
}

const mkTasks = (n) =>
  Array.from({ length: n }, (_, i) => ({
    title: `子任务 ${i}`,
    instruction: `做事 ${i}`,
    acceptance: ["有产物"],
    boundary: {},
  }));

function freshLease(opts = {}) {
  const dir = fs.mkdtempSync(path.join(tmpdirRoot, "lease-"));
  const db = new DatabaseSync(path.join(dir, "l.sqlite"));
  return { store: new TaskLeaseStore(db, opts), db };
}
const tmpdirRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-lease-db-"));

/* ══════════ ① 不传 lease：行为与改造前一致 ══════════ */
{
  const workers = [makeWorker("w1", { delay: 20 }), makeWorker("w2", { delay: 20 })];
  const out = await runSupervisor(
    mkTasks(4),
    { orchestratorId: "orch", workers, maxConcurrency: 2 },
    { traceId: "no-lease", budgetMs: 20_000 },
  );
  check("不传 lease 时调度照常完成（增量化，不是必需依赖）",
    out.ok && out.results.length === 4, `ok=${out.ok} results=${out.results.length}`);
}

/* ══════════ ② 传 lease：跑完后每条都是 done ══════════ */
{
  const { store } = freshLease();
  const workers = [makeWorker("w1", { delay: 20 }), makeWorker("w2", { delay: 20 })];
  const out = await runSupervisor(
    mkTasks(4),
    { orchestratorId: "orch", workers, maxConcurrency: 2, lease: store },
    { traceId: "with-lease", budgetMs: 20_000 },
  );
  check("传 lease 时调度结果正确", out.ok && out.results.length === 4);
  const rows = store.batch("with-lease");
  check("租约表登记了全部子任务", rows.length === 4, `实际 ${rows.length} 条`);
  check("跑完后每条都是 done（没有停在 running）",
    rows.every((r) => r.state === "done"),
    `状态：${rows.map((r) => r.state).join(",")}`);
  check("跑完后不残留 owner/token",
    rows.every((r) => r.owner === null && r.token === null));
  const rep = store.report("with-lease");
  check("report 显示 4/4 完成", rep.done === 4 && rep.outstanding.length === 0,
    JSON.stringify(rep));
}

/* ══════════ ③ 预置未过期租约：不得重复执行 ══════════ */
{
  const { store } = freshLease({ leaseMs: 60_000 });
  store.enqueueBatch("occupy", [
    { seq: 0, title: "子任务 0", payload: {} },
    { seq: 1, title: "子任务 1", payload: {} },
  ]);
  /* 模拟"另一个进程"持有 seq=0 */
  const held = store.claim("other-process");
  assert.equal(held.ok, true);

  const workers = [makeWorker("w1"), makeWorker("w2")];
  const out = await runSupervisor(
    mkTasks(2),
    { orchestratorId: "orch", workers, maxConcurrency: 2, lease: store },
    { traceId: "occupy", budgetMs: 20_000 },
  );
  const executed = workers.flatMap((w) => w.calls);
  check("已被他人持有的任务不会被重复执行",
    !executed.includes("做事 0"), `实际执行：${executed.join(" | ")}`);
  check("其余任务照常执行", out.results.length >= 1, `results=${out.results.length}`);
  const row0 = store.batch("occupy").find((r) => r.seq === 0);
  check("被持有的任务仍归原持有者", row0.state === "running" && row0.owner === "other-process",
    `state=${row0.state} owner=${row0.owner}`);
}

/* ══════════ ④ 崩溃恢复：过期后 reclaim + 重跑 ══════════ */
{
  let now = 1_000_000;
  const { store } = freshLease({ now: () => now, leaseMs: 1000, defaultRetries: 3 });
  const workers1 = [makeWorker("crash-1")];
  /* 第一轮：能让它"开始"就行 —— 用极短预算直接断开模拟崩溃 */
  store.enqueueBatch("crash", [
    { seq: 0, title: "子任务 0", payload: {} },
    { seq: 1, title: "子任务 1", payload: {} },
  ]);
  const c = store.claim("crash-1");
  assert.equal(c.ok, true);

  /* 进程"崩溃"：租约自然过期 */
  now += 10_000;
  const rep0 = store.report("crash");
  check("崩溃后 report 能看出有任务没跑完",
    rep0.outstanding.length > 0, JSON.stringify(rep0));

  const reclaimed = store.reclaimOrphans("crash");
  check("reclaimOrphans 把孤儿任务降级", reclaimed >= 1, `降级 ${reclaimed} 条`);

  const workers2 = [makeWorker("recover-1"), makeWorker("recover-2")];
  const out = await runSupervisor(
    mkTasks(2),
    { orchestratorId: "orch", workers: workers2, maxConcurrency: 2, lease: store },
    { traceId: "crash", budgetMs: 20_000 },
  );
  check("恢复后重新调度成功", out.ok, `ok=${out.ok}`);
  const rep1 = store.report("crash");
  check("恢复后两条都完成", rep1.done === 2, JSON.stringify(rep1));
}

/* ══════════ ⑤ 失败任务被标记 failed 而不是卡在 running ══════════ */
{
  const { store } = freshLease();
  const workers = [makeWorker("w-bad", { fail: true })];
  const out = await runSupervisor(
    mkTasks(1),
    { orchestratorId: "orch", workers, maxConcurrency: 1, lease: store },
    { traceId: "fail-run", budgetMs: 20_000 },
  );
  check("失败调度返回 ok=false", out.ok === false);
  const row = store.batch("fail-run")[0];
  check("失败任务标 failed 并记录原因",
    row.state === "failed" && /故意失败/.test(row.last_error ?? ""),
    `state=${row.state} err=${row.last_error}`);
}

for (const d of [tmpDir, tmpdirRoot]) {
  try {
    fs.rmSync(d, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
