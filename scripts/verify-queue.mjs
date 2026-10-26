/**
 * 回答队列门禁（2.1.12 + 2.2 队列提示行对应的纯逻辑）。
 *
 * 这套逻辑已从 ChatPage 的 send() 抽出到 `src/queue.ts`，但此前**没有任何
 * 门禁守护** —— 一旦有人改坏"中止后不发""上限 5 条"等不变量，静默回退。
 * 本脚本用 esbuild 打包 TS 后真跑一遍，锁死关键行为。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
  try {
    fn();
    console.log(`✅ ${label}`);
  } catch (e) {
    console.log(`❌ ${label}\n   ${e.message}`);
    fails++;
  }
};

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-queue-"));
const build = (entry, name) => {
  const out = path.join(tmpDir, name);
  execFileSync(esbuildBin, [
    path.resolve(entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
  ], { stdio: "pipe" });
  return out;
};

const q = await import(pathToFileURL(build("src/queue.ts", "queue.mjs")).href);
const { MAX_QUEUE, enqueue, dequeue, takeNext, shouldAutoSend, queueAgeLabel } = q;

/* ══════════════ ① 上限与基础不变量 ══════════════ */

check("★ MAX_QUEUE 为 5（差距分析要求有界，防排到天亮）", () => {
  assert.equal(MAX_QUEUE, 5);
});

check("enqueue 空消息返回 ok:false 且理由为空（调用方据此静默忽略）", () => {
  const r = enqueue([], "   ", "x", 1000);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "");
});

check("enqueue 非空消息追加并 trim", () => {
  const r = enqueue([], "  你好  ", "a1", 1000);
  assert.equal(r.ok, true);
  assert.equal(r.queue.length, 1);
  assert.equal(r.queue[0].text, "你好");
  assert.equal(r.queue[0].id, "a1");
});

check("enqueue 不污染入参数组", () => {
  const base = [{ id: "old", text: "x", queuedAt: 1 }];
  const snapshot = JSON.stringify(base);
  enqueue(base, "new", "a2", 2);
  assert.equal(JSON.stringify(base), snapshot, "入参数组不应被修改");
});

check("enqueue 到达上限返回拒绝理由", () => {
  const full = Array.from({ length: MAX_QUEUE }, (_, i) => ({ id: `q${i}`, text: `m${i}`, queuedAt: i }));
  const r = enqueue(full, "overflow", "z", 9);
  assert.equal(r.ok, false);
  assert.ok(/5/.test(r.reason), `拒绝理由应提及上限，实际：${r.reason}`);
});

check("dequeue 按 id 移除且不污染入参", () => {
  const arr = [
    { id: "a", text: "1", queuedAt: 1 },
    { id: "b", text: "2", queuedAt: 2 },
    { id: "c", text: "3", queuedAt: 3 },
  ];
  const snapshot = JSON.stringify(arr);
  const next = dequeue(arr, "b");
  assert.equal(JSON.stringify(arr), snapshot, "入参不应被修改");
  assert.deepEqual(next.map((m) => m.id), ["a", "c"]);
});

/* ══════════════ ② FIFO 取用 ══════════════ */

check("takeNext 空队列返回 next:null", () => {
  const r = takeNext([]);
  assert.equal(r.next, null);
  assert.deepEqual(r.rest, []);
});

check("takeNext 取队首（FIFO），一条一条发", () => {
  const arr = [
    { id: "a", text: "1", queuedAt: 1 },
    { id: "b", text: "2", queuedAt: 2 },
  ];
  const r1 = takeNext(arr);
  assert.equal(r1.next.id, "a");
  assert.deepEqual(r1.rest.map((m) => m.id), ["b"]);
  const r2 = takeNext(r1.rest);
  assert.equal(r2.next.id, "b");
  assert.deepEqual(r2.rest, []);
});

/* ══════════════ ③ 自动续发三道闸 ══════════════ */

check("shouldAutoSend：仍在流式 → 不发", () => {
  assert.equal(shouldAutoSend({ streaming: true, queueLength: 3, aborted: false }), false);
});

check("shouldAutoSend：队列空 → 不发", () => {
  assert.equal(shouldAutoSend({ streaming: false, queueLength: 0, aborted: false }), false);
});

check("shouldAutoSend：被用户中止 → 不发（否则中止白按）", () => {
  assert.equal(shouldAutoSend({ streaming: false, queueLength: 2, aborted: true }), false);
});

check("shouldAutoSend：空闲 + 有货 + 未中止 → 发", () => {
  assert.equal(shouldAutoSend({ streaming: false, queueLength: 1, aborted: false }), true);
});

/* ══════════════ ④ 时长展示 ══════════════ */

check("queueAgeLabel：<5s 显示「刚排队」", () => {
  assert.equal(queueAgeLabel(1000, 1000 + 3000), "刚排队");
});

check("queueAgeLabel：<60s 显示「排队 Ns」", () => {
  assert.equal(queueAgeLabel(1000, 1000 + 42000), "排队 42s");
});

check("queueAgeLabel：≥60s 显示「排队 N 分钟」", () => {
  assert.equal(queueAgeLabel(1000, 1000 + 150 * 1000), "排队 2 分钟");
});

console.log(`\n队列门禁：${fails === 0 ? "全部通过" : `${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
