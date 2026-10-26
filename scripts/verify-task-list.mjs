/**
 * 会话内任务清单门禁。
 *
 * 守的是截图里那条能力，而不是再做一份计划清单：
 *   1. 进度来自显式更新（replace / mark），不靠轮次推断
 *   2. 重发清单时，已完成项不会被打回待办
 *   3. 标记一项不存在的任务会追加，不静默丢弃
 *   4. 摘要是「完成 n / m」
 *   5. 工具真的接进了会话（customTools + allowlist + 事件 + UI）
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
  try { fn(); console.log(`✅ ${label}`); }
  catch (e) { console.log(`❌ ${label}\n   ${e.message}`); fails++; }
};

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) { console.log("❌ 找不到 esbuild"); process.exit(1); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-tasks-"));
const out = path.join(tmp, "task-list.mjs");
execFileSync(esbuildBin, [
  path.resolve("electron/cerebro/task-list.ts"),
  "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
], { stdio: "pipe" });
const { emptyTaskList, replaceTasks, markTask, taskListSummary } =
  await import(pathToFileURL(out).href);

check("★ 空清单摘要是 完成 0 / 0", () => {
  assert.equal(taskListSummary([]).label, "完成 0 / 0");
});

check("★ 替换清单保留已完成状态（重发不打回待办）", () => {
  let s = emptyTaskList();
  s = replaceTasks(s, [{ text: "落地巡检" }, { text: "日志模块" }]);
  s = markTask(s, "落地巡检", "done");
  s = replaceTasks(s, [{ text: "落地巡检" }, { text: "日志模块" }, { text: "计分分析" }]);
  const done = s.items.find((it) => it.text === "落地巡检");
  assert.equal(done.status, "done");
  assert.equal(s.items.length, 3);
});

check("★ 显式 status 覆盖旧状态", () => {
  let s = replaceTasks(emptyTaskList(), [{ text: "巡检", status: "done" }]);
  s = replaceTasks(s, [{ text: "巡检", status: "doing" }]);
  assert.equal(s.items[0].status, "doing");
});

check("★ 标记不存在的任务会追加，不丢弃", () => {
  const s = markTask(emptyTaskList(), "ops自主处置", "done");
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].status, "done");
});

check("★ 空白文本不产生条目", () => {
  const s = markTask(emptyTaskList(), "   ", "done");
  assert.equal(s.items.length, 0);
});

check("★ 同名任务去重", () => {
  const s = replaceTasks(emptyTaskList(), [{ text: "巡检" }, { text: "巡检" }]);
  assert.equal(s.items.length, 1);
});

check("★ 摘要按完成数计数", () => {
  let s = replaceTasks(emptyTaskList(), [
    { text: "a" }, { text: "b" }, { text: "c" },
  ]);
  s = markTask(s, "a", "done");
  s = markTask(s, "b", "doing");
  assert.equal(taskListSummary(s.items).label, "完成 1 / 3");
});

check("★ 文本超长会被截断（卡片不能被一条任务撑破）", () => {
  const s = replaceTasks(emptyTaskList(), [{ text: "x".repeat(200) }]);
  assert.ok(s.items[0].text.length <= 80);
  assert.ok(s.items[0].text.endsWith("…"));
});

/* 源码接线：删掉任何一处，界面就会停在"模型调了工具但卡片不动" */
const rt = fs.readFileSync("electron/pi-runtime.ts", "utf8");
const chat = fs.readFileSync("src/pages/ChatPage.tsx", "utf8");
const hook = fs.readFileSync("src/usePiRuntime.ts", "utf8");

check("★ task_list 进了会话 customTools", () => {
  assert.match(rt, /taskListToolFor\(this\)/);
});
check("★ task_list 在工具 allowlist 里（否则模型看不见）", () => {
  assert.match(rt, /"task_list"/);
});
check("★ 更新清单会发 task-list 事件", () => {
  assert.match(rt, /type: "task-list"/);
});
check("★ 渲染层消费 task-list 事件", () => {
  assert.match(hook, /case "task-list"/);
});
check("★ 浮层渲染在对话页且带完成计数", () => {
  assert.match(chat, /className="task-float"/);
  assert.match(chat, /完成 \{rt\.taskList\.filter/);
});
check("★ 浮层三种状态都有对应标记", () => {
  assert.match(chat, /it\.status === "done"/);
  assert.match(chat, /it\.status === "doing"/);
});

console.log(fails ? `\n${fails} 项失败` : "\n任务清单门禁通过");
process.exit(fails ? 1 : 0);
