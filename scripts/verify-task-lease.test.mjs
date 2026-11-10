/**
 * 任务租约状态机 —— 单测。
 *
 * ## 这份测试要钉住什么（都是会真出事的行为）
 *
 *   1. **同一任务不会被两个 worker 同时领走**（并发窗口）；
 *   2. **丢了租约的 worker 不能把别人的任务标成 done**（身份篡改）；
 *   3. 租约过期后任务能重新被领取（崩溃可恢复）；
 *   4. 重试配额耗尽后不再无限重派（防止死循环烧 token）；
 *   5. 重复登记同一批次不产生重复行（恢复时幂等）。
 *
 * 第 1、2 条无法靠"读代码觉得对"证明：必须真的并发/串行地试。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TaskLeaseStore } from "../electron/core/agents/lease.ts";

function freshStore(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-lease-"));
  const db = new DatabaseSync(path.join(dir, "lease.sqlite"));
  const store = new TaskLeaseStore(db, opts);
  return { store, db, dir };
}

function withTasks(store) {
  store.enqueueBatch("run-1", [
    { seq: 0, title: "任务甲", payload: { instruction: "做甲" } },
    { seq: 1, title: "任务乙", payload: { instruction: "做乙" } },
  ]);
}

test("登记批次后可逐个领取", () => {
  const { store } = freshStore();
  withTasks(store);
  const a = store.claim("worker-1");
  assert.equal(a.ok, true);
  assert.equal(a.task.seq, 0);
  const b = store.claim("worker-2");
  assert.equal(b.ok, true);
  assert.equal(b.task.seq, 1);
  const c = store.claim("worker-3");
  assert.equal(c.ok, false, "两个任务都被领走后不应该还能领到");
});

test("同一任务不会被两个 worker 领走（token 不同）", () => {
  const { store } = freshStore();
  store.enqueueBatch("run-1", [{ seq: 0, title: "唯一任务", payload: {} }]);
  const first = store.claim("worker-1");
  const second = store.claim("worker-2");
  assert.equal(first.ok, true);
  assert.equal(second.ok, false, "第二个 worker 不该领到同一条");
  assert.equal(second.reason, "already-claimed");
});

test("续租成功后可继续持有；过期后他人可接手", () => {
  let now = 1_000_000;
  const { store } = freshStore({ now: () => now, leaseMs: 1000 });
  store.enqueueBatch("run-1", [{ seq: 0, title: "任务", payload: {} }]);
  const c = store.claim("worker-1");
  assert.equal(c.ok, true);

  /* 租约内续租成功 */
  now += 500;
  assert.equal(store.renew(c.task.id, "worker-1", c.token), true);

  /* 超过租约不再续：另一 worker 可接手 */
  now += 2000;
  const c2 = store.claim("worker-2");
  assert.equal(c2.ok, true, "租约过期后必须可被接手");
  assert.notEqual(c2.token, c.token, "接手后 token 必须更换");
});

test("丢了租约的 worker 不能把任务标成 done（身份篡改）", () => {
  let now = 1_000_000;
  const { store } = freshStore({ now: () => now, leaseMs: 1000 });
  store.enqueueBatch("run-1", [{ seq: 0, title: "任务", payload: {} }]);
  const oldOwner = store.claim("worker-1");

  now += 2000; /* worker-1 的租约过期 */
  const newOwner = store.claim("worker-1"); /* 同名 worker 接手（模拟进程重启后 id 复用） */
  assert.equal(newOwner.ok, true);

  /* 旧 token 交还必须被拒 —— 只按 owner 名判定的话这里会误标 done */
  const stale = store.complete(oldOwner.task.id, "worker-1", oldOwner.token, { ok: true });
  assert.equal(stale, false, "过期 token 不得交还任务");
  const row = store.batch("run-1")[0];
  assert.equal(row.state, "running", "任务应仍由新持有者持有");

  /* 新 token 交还成功 */
  const fresh = store.complete(newOwner.task.id, "worker-1", newOwner.token, { ok: true });
  assert.equal(fresh, true);
  assert.equal(store.batch("run-1")[0].state, "done");
});

test("必然超时的任务不得饿死后续任务", () => {
  let now = 1_000_000;
  const { store } = freshStore({ now: () => now, leaseMs: 1000, defaultRetries: 5 });
  store.enqueueBatch("run-1", [
    { seq: 0, title: "坏任务", payload: {} },
    { seq: 1, title: "好任务", payload: {} },
  ]);

  /**
   * 只按 seq 排序时，坏任务每次过期都排在队首被反复重领 ——
   * 实测连续 5 次全是 seq=0，seq=1 一次都没跑。
   * 修法是 attempts 升序：没尝试过的永远优先。
   */
  const seqs = [];
  for (let i = 0; i < 4; i++) {
    const c = store.claim("w");
    if (c.ok) seqs.push(c.task.seq);
    now += 2000;
  }
  assert.ok(seqs.includes(1), `好任务必须至少被领到一次，实际序列：${seqs.join(",")}`);
});

test("重试配额耗尽后不再被领取，且归 failed", () => {
  let now = 1_000_000;
  const { store } = freshStore({ now: () => now, leaseMs: 1000, defaultRetries: 2 });
  store.enqueueBatch("run-1", [{ seq: 0, title: "必然失败", payload: {} }]);

  /* 领 2 次（配额 2），每次都让它过期 */
  for (let i = 0; i < 2; i++) {
    const c = store.claim("worker-1");
    assert.equal(c.ok, true, `第 ${i + 1} 次应能领到`);
    now += 2000;
  }
  /* 第 3 次：配额已耗尽 */
  const third = store.claim("worker-1");
  assert.equal(third.ok, false, "配额耗尽后不得再领");
  const row = store.batch("run-1")[0];
  assert.equal(row.state, "failed");
  assert.match(row.last_error ?? "", /配额/);
});

test("重复登记同一批次不产生重复行（恢复幂等）", () => {
  const { store } = freshStore();
  const first = store.enqueueBatch("run-1", [
    { seq: 0, title: "甲", payload: {} },
    { seq: 1, title: "乙", payload: {} },
  ]);
  const second = store.enqueueBatch("run-1", [
    { seq: 0, title: "甲", payload: {} },
    { seq: 1, title: "乙", payload: {} },
  ]);
  assert.equal(first, 2);
  assert.equal(second, 0, "重复登记应插入 0 行");
  assert.equal(store.batch("run-1").length, 2);
});

test("report 如实反映进度与未完成项", () => {
  let now = 1_000_000;
  const { store } = freshStore({ now: () => now, leaseMs: 1000 });
  store.enqueueBatch("run-1", [
    { seq: 0, title: "已完成", payload: {} },
    { seq: 1, title: "还在跑", payload: {} },
    { seq: 2, title: "已过期", payload: {} },
    { seq: 3, title: "没开始", payload: {} },
  ]);
  /* seq 0 完成 */
  const t0 = store.claim("w");
  store.complete(t0.task.id, "w", t0.token, { ok: true });
  /* seq 1 持续持有 */
  const t1 = store.claim("w");
  assert.equal(t1.task.seq, 1);
  /* seq 2 领了但过期 */
  const t2 = store.claim("w");
  assert.equal(t2.task.seq, 2);
  now += 5000;

  const r = store.report("run-1");
  assert.equal(r.total, 4);
  assert.equal(r.done, 1);
  assert.equal(r.running, 0, "租约已过期的不能算在跑");
  /* seq1 与 seq2 都过期了（都没续租）—— 如实计 2，不是 1 */
  assert.equal(r.stale, 2, "所有过期任务都要计入 stale");
  assert.equal(r.queued, 1, "只剩 seq3 从未开始");
  assert.ok(r.outstanding.includes("已过期") || r.outstanding.includes("没开始"));
  assert.equal(r.outstanding.length, 3, "未完成的三条都要列出");
});

test("reclaimOrphans 把上次进程留下的 running 全部降级", () => {
  let now = 1_000_000;
  const { store } = freshStore({ now: () => now, leaseMs: 1000 });
  store.enqueueBatch("run-1", [
    { seq: 0, title: "甲", payload: {} },
    { seq: 1, title: "乙", payload: {} },
  ]);
  store.claim("w1");
  store.claim("w2");
  /* 模拟进程崩溃：租约自然过期 */
  now += 10_000;
  const n = store.reclaimOrphans("run-1");
  assert.equal(n, 2, "两条 running 都应被降级");
  const rows = store.batch("run-1");
  assert.ok(rows.every((r) => r.state === "queued"));
  assert.ok(rows.every((r) => r.owner === null && r.token === null));

  /* 降级后可重新领取 */
  const again = store.claim("w3");
  assert.equal(again.ok, true);
});

test("payload 可原样取回（恢复时要能重派）", () => {
  const { store } = freshStore();
  store.enqueueBatch("run-1", [
    { seq: 0, title: "带载荷", payload: { instruction: "做甲", acceptance: "文件存在" } },
  ]);
  const row = store.batch("run-1")[0];
  const back = JSON.parse(row.payload);
  assert.equal(back.instruction, "做甲");
  assert.equal(back.acceptance, "文件存在");
});

test("未领取时 renew/complete 返回 false（不误操作）", () => {
  const { store } = freshStore();
  store.enqueueBatch("run-1", [{ seq: 0, title: "甲", payload: {} }]);
  assert.equal(store.renew("run-1#0", "w", "fake-token"), false);
  assert.equal(store.complete("run-1#0", "w", "fake-token", { ok: true }), false);
  assert.equal(store.batch("run-1")[0].state, "queued", "不应被改动");
});

test("空批次不报错，report 全零", () => {
  const { store } = freshStore();
  store.enqueueBatch("run-empty", []);
  const r = store.report("run-empty");
  assert.equal(r.total, 0);
  assert.equal(r.done, 0);
  assert.deepEqual(r.outstanding, []);
});
