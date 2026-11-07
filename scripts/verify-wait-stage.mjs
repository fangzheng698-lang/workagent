// verify-wait-stage.mjs
// 等待阶段只改可见文案：审批 > 重试 > 压缩 > 后台 > 普通处理。
// 不改执行、不改磁盘 activity 枚举。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { classifyWait, streamingWaitLine, waitStageLabel } from "../src/wait-stage.ts";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

let pass = 0;
function check(name, fn) {
  fn();
  pass += 1;
  console.log(`  ✓ ${name}`);
}

console.log("等待阶段分类");

check("没有信号就不显示阶段", () => {
  assert.equal(classifyWait({}), null);
});

check("普通流式仍是正在处理", () => {
  assert.equal(classifyWait({ streaming: true }), "working");
  assert.equal(streamingWaitLine({ streaming: true }), "cortex正在处理…");
});

check("审批压过重试和压缩", () => {
  const stage = classifyWait({ confirming: true, retrying: true, compacting: true, streaming: true });
  assert.equal(stage, "confirming");
  assert.equal(waitStageLabel(stage), "等待你确认");
});

check("没有审批时重试压过压缩", () => {
  assert.equal(classifyWait({ retrying: true, compacting: true }), "retrying");
  assert.equal(streamingWaitLine({ retrying: true }), "cortex等待重试…");
});

check("压缩单独可见", () => {
  assert.equal(classifyWait({ compacting: true, streaming: true }), "compacting");
  assert.equal(streamingWaitLine({ compacting: true }), "cortex正在压缩上下文…");
});

check("多个后台任务写出数量", () => {
  assert.equal(classifyWait({ background: 2 }), "background");
  assert.equal(waitStageLabel("background", 2), "等待 2 个后台任务");
  assert.equal(streamingWaitLine({ background: 2 }), "cortex等待 2 个后台任务…");
});

check("后台为 0 不当成等待", () => {
  assert.equal(classifyWait({ background: 0, streaming: true }), "working");
});

check("状态行真的调用分类器，不再写死正在处理", () => {
  const chat = read("src/pages/ChatPage.tsx");
  assert.match(chat, /streamingWaitLine\(\{/);
  assert.match(chat, /confirming: rt\.approvals\.length > 0/);
  assert.match(chat, /retrying: !!rt\.retry/);
  assert.match(chat, /compacting: rt\.compacting/);
  assert.doesNotMatch(chat, /streaming-line[\s\S]{0,180}cortex正在处理…/);
});

check("压缩开始才置位，结束就清掉", () => {
  const rt = read("src/usePiRuntime.ts");
  assert.match(rt, /setCompacting\(e\.phase === "start"\)/);
  assert.match(rt, /setCompacting\(false\)/);
  assert.match(rt, /compacting,/);
});

check("磁盘活动枚举没有被扩成新状态", () => {
  const runtime = read("electron/pi-runtime.ts");
  assert.match(runtime, /state: "running" \| "confirming" \| "done" \| "idle"/);
  assert.doesNotMatch(runtime, /writeActivity\([^)]*"retrying"/);
  assert.doesNotMatch(runtime, /writeActivity\([^)]*"compacting"/);
});

console.log(`\n${pass} passed`);
