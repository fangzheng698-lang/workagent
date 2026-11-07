/**
 * verify-effects —— durable effect 队列的门禁。不启动 Electron，不连模型。
 *
 * 判据（每条对应一个真实故障模式）：
 *   1. enqueue 后 drain 才执行；handler 抛异常不丢，退避后重试。
 *   2. 连续 POISON_THRESHOLD 次失败 → poisoned，健康快照可见（不静默）。
 *   3. 同 key pending 合并：只留最后一次，attempts 归零。
 *   4. enqueueAtomic：状态写入与 effect 同事务；work 抛异常时两者一起回滚。
 *   5. 未知 kind → poisoned（宁可吵闹，不可装作成功）。
 *   6. requeuePoisoned 人工放行后能再次执行。
 *   7. 崩溃恢复：重新打开同一个库，pending 的 effect 继续执行（at-least-once）。
 *   8. 默认启动路径不 import 本模块（workgraph 隔离圈约定）。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import test from "node:test";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const built = path.join(root, "dist-electron");

async function load(rel) {
  const source = path.join(built, rel.slice("electron/".length)).replace(/\.ts$/, ".js");
  const href = pathToFileURL(source).href;
  return import(`${href}?t=${Date.now()}`);
}

/** 打开一个临时库，返回已构建的模块与队列句柄。 */
async function openQueue(opts = {}) {
  const { WorkGraphStore } = await load("electron/cerebro/workgraph/store.ts");
  const { EffectQueue } = await load("electron/cerebro/workgraph/effects.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fx-"));
  const file = path.join(dir, "wg.db");
  const store = new WorkGraphStore(file);
  const queue = new EffectQueue(
    // 与 openEffectfulWorkGraph 同一访问路径：共享 store 的连接
    store.queueAccessForTest(),
    opts,
  );
  return { store, queue, dir, file, WorkGraphStore, EffectQueue };
}

let tick = 0;
const stepClock = () => 1_700_000_000_000 + (tick += 1) * 1000;

test("enqueue 后 drain 才执行；失败退避重试", async () => {
  const { queue } = await openQueue({ now: stepClock, backoffBaseMs: 100 });
  const seen = [];
  queue.register("notify", (p) => seen.push(p));
  queue.enqueue({ key: null, kind: "notify", payload: { text: "hi" } });
  assert.deepEqual(seen, [], "commit 后未 drain 不应执行");
  assert.equal(queue.drain(), 1);
  assert.deepEqual(seen, [{ text: "hi" }]);
  assert.equal(queue.get(queue.list("done")[0].id).state, "done");

  const failing = [];
  queue.register("flaky", () => {
    failing.push(1);
    throw new Error("瞬断");
  });
  const id = queue.enqueue({ key: null, kind: "flaky", payload: null });
  assert.equal(queue.drain(), 0, "第 1 次失败");
  const r1 = queue.get(id);
  assert.equal(r1.state, "pending");
  assert.equal(r1.attempts, 1);
  assert.match(r1.lastError, /瞬断/);
  assert.ok(r1.nextAt > stepClock() - 1000, "退避时间在未来");
});

test("连续 3 次失败 → poisoned，health() 可见", async () => {
  const { queue } = await openQueue({ now: stepClock, backoffBaseMs: 0 });
  queue.register("always_fails", () => {
    throw new Error("持续失败");
  });
  const id = queue.enqueue({ key: null, kind: "always_fails", payload: null });
  queue.drain();
  assert.equal(queue.get(id).attempts, 1);
  queue.drain();
  queue.drain();
  const r = queue.get(id);
  assert.equal(r.state, "poisoned", "第 3 次失败应 poisoned");
  assert.match(r.lastError, /持续失败/);
  const h = queue.health();
  assert.equal(h.poisoned, 1);
  assert.equal(h.pending, 0);
  assert.equal(queue.drain(), 0, "poisoned 不再自动执行");
});

test("同 key pending 合并：只留最后一次", async () => {
  const { queue } = await openQueue({ now: stepClock });
  const seen = [];
  queue.register("digest", (p) => seen.push(p));
  queue.enqueue({ key: "digest:file-a", kind: "digest", payload: "v1" });
  queue.enqueue({ key: "digest:file-a", kind: "digest", payload: "v2" });
  queue.enqueue({ key: "digest:file-a", kind: "digest", payload: "v3" });
  assert.equal(queue.list("pending").length, 1, "三条同 key 应合并成一条");
  queue.drain();
  assert.deepEqual(seen, ["v3"], "应只执行最后一次载荷");
  assert.equal(queue.health().pending, 0);
});

test("enqueueAtomic：状态与 effect 同事务；work 抛异常一起回滚", async () => {
  const { store, queue } = await openQueue({ now: stepClock });
  const seen = [];
  queue.register("broadcast", (p) => seen.push(p));

  const taskId = store.openTask("原子任务");
  const nodeId = `work-atomic-${Date.now()}`;
  queue.enqueueAtomic(
    (w) => w.addNode({ id: nodeId, taskId, kind: "work", title: "步骤" }),
    { key: null, kind: "broadcast", payload: { event: "node_added" } },
  );
  assert.equal(store.getNode(nodeId).status, "open", "状态应已提交");
  queue.drain();
  assert.deepEqual(seen, [{ event: "node_added" }], "effect 随同一事务可见");

  seen.length = 0;
  const before = store.listNodes(taskId).length;
  assert.throws(
    () =>
      queue.enqueueAtomic(
        (w) => {
          w.addNode({ id: "work-boom", taskId, kind: "work", title: "炸" });
          throw new Error("业务约束失败");
        },
        { key: null, kind: "broadcast", payload: { event: "never" } },
      ),
    /业务约束失败/,
  );
  assert.equal(store.listNodes(taskId).length, before, "状态回滚");
  assert.deepEqual(seen, [], "effect 也未入队");
  assert.equal(queue.list("pending").length, 0, "回滚后无 pending");
});

test("未知 kind → poisoned（不静默丢弃）", async () => {
  const { queue } = await openQueue({ now: stepClock });
  const id = queue.enqueue({ key: null, kind: "no_such_kind", payload: null });
  queue.drain();
  const r = queue.get(id);
  assert.equal(r.state, "poisoned");
  assert.match(r.lastError, /未注册/);
});

test("requeuePoisoned 人工放行后能再次执行", async () => {
  const { queue } = await openQueue({ now: stepClock, backoffBaseMs: 0 });
  let calls = 0;
  queue.register("flaky2", () => {
    calls += 1;
    throw new Error(`第 ${calls} 次失败`);
  });
  const id = queue.enqueue({ key: null, kind: "flaky2", payload: null });
  queue.drain();
  queue.drain();
  queue.drain();
  assert.equal(queue.get(id).state, "poisoned", "连续 3 次失败应 poisoned");
  assert.ok(queue.requeuePoisoned(id), "应能放行");
  assert.equal(queue.get(id).state, "pending");
  assert.equal(queue.get(id).attempts, 0, "attempts 应归零");
  /* 放行后 handler 改好（不再抛），这次成功。 */
  queue.register("flaky2", () => { calls += 100; });
  queue.drain();
  assert.equal(queue.get(id).state, "done", "放行且 handler 修复后成功");
  assert.equal(queue.health().poisoned, 0);
});

test("崩溃恢复：重开同一个库，pending 继续执行（at-least-once）", async () => {
  const { dir, file, WorkGraphStore, EffectQueue } = await openQueue({ now: stepClock });
  const first = new EffectQueue((new WorkGraphStore(file)).queueAccessForTest(), { now: stepClock });
  first.register("write_receipt", (p) => fs.appendFileSync(path.join(dir, "receipts"), `${p}\n`));
  first.enqueue({ key: null, kind: "write_receipt", payload: "r1" });
  first.enqueue({ key: null, kind: "write_receipt", payload: "r2" });
  // 模拟崩溃：不 drain，直接弃用旧实例
  first.tables();

  const second = new EffectQueue((new WorkGraphStore(file)).queueAccessForTest(), { now: stepClock });
  second.register("write_receipt", (p) => fs.appendFileSync(path.join(dir, "receipts"), `${p}\n`));
  assert.equal(second.drain(), 2, "恢复后两条都执行");
  const receipts = readFileSync(path.join(dir, "receipts"), "utf8").trim().split("\n");
  assert.deepEqual(receipts, ["r1", "r2"]);
  assert.equal(second.health().pending, 0);
});

test("默认启动路径不 import effects（workgraph 隔离圈约定）", async () => {
  const startFiles = [
    "electron/main.ts",
    "electron/pi-runtime.ts",
    "electron/bootstrap.cjs",
  ];
  for (const f of startFiles) {
    const src = readFileSync(path.join(root, f), "utf8");
    assert.ok(!/workgraph\/effects/.test(src), `${f} 不得 import workgraph/effects`);
  }
});
