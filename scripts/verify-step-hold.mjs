// 当前步骤暂停必须拦住下一次工具调用，但不能复用重复失败标记。
// 依赖门只放行前置已完成的项；没有依赖时不进这条门。
import assert from "node:assert/strict";
import { build } from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-step-hold-"));
const outfile = path.join(dir, "scheduler.mjs");
await build({
  entryPoints: [path.join(root, "electron/core/agents/scheduler.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile,
  logLevel: "silent",
});
const sched = await import(pathToFileURL(outfile).href);
fs.rmSync(dir, { recursive: true, force: true });

let pass = 0;
function check(name, fn) {
  fn();
  pass += 1;
  console.log(`  ✓ ${name}`);
}

function task(title, dependsOn) {
  return {
    title,
    instruction: title,
    acceptance: ["完成"],
    boundary: {},
    dependsOn,
  };
}

console.log("当前步骤暂停与依赖放行");

check("暂停用独立标记拦住下一次调用，不写空的重复失败键", () => {
  const runtime = read("electron/pi-runtime.ts");
  const stop = runtime.slice(
    runtime.indexOf("private async stopCurrentStep"),
    runtime.indexOf("private async resumePausedStep"),
  );
  assert.match(stop, /this\.stepHold = `用户暂停了/);
  assert.doesNotMatch(stop, /this\.repeatStopKey = ""/);
  assert.doesNotMatch(stop, /this\.abort\(/);
  assert.match(runtime, /if \(this\.stepHold\) \{[\s\S]{0,240}block: true/);
  assert.match(runtime, /private async resumePausedStep[\s\S]{0,180}this\.stepHold = null/);
  assert.doesNotMatch(
    runtime.slice(runtime.indexOf("const repeat = repeatFailure"), runtime.indexOf("const prior = callId")),
    /stepHold/,
  );
  assert.match(runtime, /async abort\(\): Promise<void> \{[\s\S]{0,200}this\.stepHold = null/);
  assert.match(runtime, /this\.turnToolCalls = \[\];\n\s*this\.stepHold = null;/);
  assert.match(runtime, /action === "resume" && \(!this\.stepHold \|\| this\.stepHoldTaskId === id\)/);
});

check("没有依赖的项全部立刻可跑", () => {
  const gate = sched.releaseReady([task("甲"), task("乙")], []);
  assert.deepEqual(gate.ready.map((row) => row.title), ["甲", "乙"]);
  assert.equal(gate.waiting.length, 0);
});

check("前置没完成就留下等待，不放行", () => {
  const gate = sched.releaseReady([task("甲"), task("乙", ["甲"])], []);
  assert.deepEqual(gate.ready.map((row) => row.title), ["甲"]);
  assert.equal(gate.waiting[0].subtask.title, "乙");
  assert.match(gate.waiting[0].reason, /等待前置完成：甲/);
});

check("前置完成后才放行后继", () => {
  const gate = sched.releaseReady([task("乙", ["甲"])], ["甲"]);
  assert.deepEqual(gate.ready.map((row) => row.title), ["乙"]);
  assert.equal(gate.waiting.length, 0);
});

check("不存在的依赖不当成已完成", () => {
  const gate = sched.releaseReady([task("乙", ["不存在"])], []);
  assert.equal(gate.ready.length, 0);
  assert.match(gate.waiting[0].reason, /依赖不存在：不存在/);
});

check("前置失败要显式说失败，不说还在等待", () => {
  const gate = sched.releaseReady([task("乙", ["甲"])], [], ["甲"]);
  assert.equal(gate.ready.length, 0);
  assert.match(gate.waiting[0].reason, /前置失败：甲/);
});

check("计划校验会保留 dependsOn，不在入口丢掉", () => {
  const src = read("electron/core/agents/orchestrator-prompt.ts");
  assert.match(src, /dependsOn\?: string\[\]/);
  assert.match(src, /dependsOn && dependsOn\.length > 0 \? \{ dependsOn \}/);
  assert.match(src, /dependsOn 必须是非空字符串数组/);
});

check("死代码 planToTopology 已移除，不得复活", () => {
  const src = read("electron/core/agents/pi-runner.ts");
  assert.doesNotMatch(src, /planToTopology/);
  /* 真实链路只认计划里声明的拓扑；改判逻辑在 runner 里，不存在第二份。 */
  assert.match(read("electron/core/agents/runner.ts"), /const topology = req\.forceTopology \?\? p\.topology/);
});

check("调度器只在真有依赖时走依赖门，无依赖仍走原队列", () => {
  const src = read("electron/core/agents/scheduler.ts");
  assert.match(src, /const hasDeps = subtasks\.some\(\(task\) => \(task\.dependsOn\?\.length \?\? 0\) > 0\)/);
  assert.match(src, /if \(!hasDeps\) \{[\s\S]{0,240}taskQueue\.shift\(\)/);
  assert.match(src, /releaseReady\(pending, doneTitles, failedTitles\)/);
});

console.log(`\n${pass} passed`);
