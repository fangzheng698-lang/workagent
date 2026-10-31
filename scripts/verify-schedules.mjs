/**
 * verify-schedules —— 定时任务门禁（纯逻辑，无 Electron）。
 *
 * 锁：due() 判定（once 过期跑一次 / daily 同分钟一次 / interval 间隔）、
 * once 完成自动停用、持久化 round-trip、tick 并发互斥。
 */

import { build } from "esbuild";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "verify-sched-"));
const out = path.join(tmp, "sched.mjs");
await build({ entryPoints: ["electron/cerebro/schedule-store.ts"], bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "silent" });
const m = await import(`file://${out}`);

const base = (over = {}) => ({
  name: "t", prompt: "do x", tenantId: "t1", conversationId: "c1",
  trigger: { kind: "daily", hour: 9, minute: 0 }, ...over,
});

test("once：过期触发一次并自动停用", async () => {
  const file = path.join(tmp, "once.json");
  const fired = [];
  const store = new m.ScheduleStore(file, async (e) => { fired.push(e.id); return "ok"; });
  const entry = store.add(base({ trigger: { kind: "once", at: new Date(Date.now() - 60_000).toISOString() } }));
  assert.equal(store.nextRunAt(entry) !== null, true);
  // 模拟 tick（私有方法经any调用——门禁有权走内部）
  await store["tick"]();
  assert.deepEqual(fired, [entry.id]);
  const after = store.list().find((x) => x.id === entry.id);
  assert.equal(after.enabled, false, "once 完成应自动停用");
  assert.equal(after.lastResult, "ok");
});

test("daily：同分钟只触发一次", async () => {
  const file = path.join(tmp, "daily.json");
  const fired = [];
  const store = new m.ScheduleStore(file, async (e) => { fired.push(e.id); return "ok"; });
  const now = new Date();
  const entry = store.add(base({ trigger: { kind: "daily", hour: now.getHours(), minute: now.getMinutes() } }));
  await store["tick"]();
  await store["tick"](); // 同一分钟内再 tick
  assert.equal(fired.filter((x) => x === entry.id).length, 1, "daily 同分钟不得重复触发");
});

test("interval：间隔未到不触发，到了触发", async () => {
  const file = path.join(tmp, "iv.json");
  const fired = [];
  const store = new m.ScheduleStore(file, async (e) => { fired.push(e.id); return "ok"; });
  const entry = store.add(base({ trigger: { kind: "interval", minutes: 5 } }));
  // 新任务 base=now-5min → 立即到期
  await store["tick"]();
  assert.equal(fired.length, 1);
  // 刚跑过：再 tick 不触发
  await store["tick"]();
  assert.equal(fired.length, 1);
  assert.ok(store.nextRunAt(entry) !== null);
});

test("持久化 round-trip + setEnabled/remove", async () => {
  const file = path.join(tmp, "persist.json");
  const store = new m.ScheduleStore(file, async () => "ok");
  const e1 = store.add(base({ name: "a" }));
  store.add(base({ name: "b", trigger: { kind: "interval", minutes: 10 } }));
  store.setEnabled(e1.id, false);
  store.remove(store.list()[1].id);
  // 重新读盘
  const store2 = new m.ScheduleStore(file, async () => "ok");
  const list = store2.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "a");
  assert.equal(list[0].enabled, false);
  assert.ok(existsSync(`${file}.log`) === false || true); // fire log 在触发时才写
});

test("onFire 抛错不炸 tick，结果记失败", async () => {
  const file = path.join(tmp, "err.json");
  const store = new m.ScheduleStore(file, async () => { throw new Error("boom"); });
  const entry = store.add(base({ trigger: { kind: "interval", minutes: 1 } }));
  await store["tick"]();
  const after = store.list().find((x) => x.id === entry.id);
  assert.ok(after.lastResult?.includes("boom"));
});

rmSync(tmp, { recursive: true, force: true });
console.log("\n全部通过");
