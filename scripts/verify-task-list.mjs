/**
 * 会话内任务清单门禁。
 *
 * 守的是截图里那条能力，而不是再做一份计划清单：
 *   1. 进度来自显式更新（replace / mark），不靠轮次推断
 *   2. 重发清单时，已完成项不会被打回待办
 *   3. 标记一项不存在的任务会追加，不静默丢弃
 *   4. 摘要是「完成 n / m」
 *   5. 工具真的接进了会话（customTools + allowlist + 事件 + UI）
 *   6. 拆不拆由「用户诉求 + 任务复杂度」决定，单一提问的执行步骤不拆
 *   7. 清单按会话分桶：切会话不串、切回能恢复，三条重放路径都接上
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
const { emptyTaskList, replaceTasks, markTask, taskListSummary, TaskListStore } =
  await import(pathToFileURL(out).href);

/* 真跑工具定义：promptGuidelines 是会被 SDK 拼进 <rules> 的运行时值，
   只匹配源码文本会被注释/字符串骗过。 */
const outTool = path.join(tmp, "task-list-tool.mjs");
execFileSync(esbuildBin, [
  path.resolve("electron/cerebro/task-list-tool.ts"),
  "--format=esm", "--platform=node", "--bundle", `--outfile=${outTool}`,
], { stdio: "pipe" });
const { buildTaskListTool } = await import(pathToFileURL(outTool).href);
const guidelines = buildTaskListTool({
  get: () => emptyTaskList(),
  set: () => {},
}).promptGuidelines.join("\n");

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
  /* sessionToolsFor(rt: PiRuntime) 里挂的是局部名 rt，不是 this（HEAD 起就是）。 */
  assert.match(rt, /taskListToolFor\(rt\)/);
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
  /* 浮层重构后计数在 TaskFloat 内部算，不再内联 rt.taskList.filter。 */
  assert.match(chat, /完成 \{done\} \/ \{items\.length\}/);
});
check("★ 浮层三种状态都有对应标记", () => {
  /* 现在按 className={it.status} + TaskMark 渲染，不再逐条写 === 判断。 */
  assert.match(chat, /className=\{it\.status\}/);
  assert.match(chat, /<TaskMark status=\{it\.status\} \/>/);
  assert.match(chat, /it\.status === "doing"/);
});

/* ── 按会话分桶：切会话不串、切回能恢复 ── */
check("★ 清单按会话分桶：别的会话拿不到本会话的清单", () => {
  const store = new TaskListStore();
  assert.equal(store.get("task-A").items.length, 0);
  const a = replaceTasks(emptyTaskList(), [
    { text: "采集" }, { text: "核对" }, { text: "交付" },
  ]);
  store.set("task-A", a);
  assert.equal(store.get("task-A").items.length, 3);
  assert.equal(store.get("task-B").items.length, 0);
  assert.equal(store.get("proj-X::task-A").items.length, 0);
});

check("★ 切回原会话恢复原进度（状态与 revision 都不丢）", () => {
  const store = new TaskListStore();
  let a = replaceTasks(emptyTaskList(), [{ text: "采集" }, { text: "交付" }]);
  a = markTask(a, "采集", "done");
  store.set("task-A", a);
  store.set("task-B", replaceTasks(emptyTaskList(), [{ text: "别的会话" }]));
  const back = store.get("task-A");
  assert.deepEqual(back.items.map((i) => [i.text, i.status]), [
    ["采集", "done"], ["交付", "pending"],
  ]);
  assert.equal(back.revision, a.revision);
  assert.equal(store.get("task-B").items[0].text, "别的会话");
});

/* 源码接线：注释里有同名符号会骗过正则，先剥注释再匹配（ADR-0003） */
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const rtSrc = strip(rt);
const hookSrc = strip(hook);
const mainSrc = strip(fs.readFileSync("electron/main.ts", "utf8"));
const listSrc = strip(fs.readFileSync("electron/cerebro/task-list-tool.ts", "utf8"));
const taskSrc = strip(fs.readFileSync("electron/cerebro/task-tool.ts", "utf8"));

check("★ 运行时 rules 真的带上「用户诉求 + 任务复杂度」判据", () => {
  assert.match(guidelines, /用户诉求/);
  assert.match(guidelines, /任务复杂度/);
  assert.match(guidelines, /两个都不命中就直接做/);
  assert.match(guidelines, /不要把单一诉求的执行步骤拆成清单/);
});
check("★ 旧的「一句话含多项就列清单」规则已移除", () => {
  assert.doesNotMatch(guidelines, /用户一句话里包含多项要做的事/);
});
check("★ 明确禁止把单一提问的执行步骤拆成清单", () => {
  assert.match(listSrc, /不要把单一诉求的执行步骤拆成清单/);
});
check("★ 子代理数量规则标明归属，不再被当成清单条数", () => {
  assert.match(taskSrc, /派子代理：默认 2-3 个即可；4 是硬上限/);
  assert.match(taskSrc, /不是任务清单条数/);
});
check("★ 清单读写都走 conversationKey 分桶", () => {
  assert.match(rtSrc, /taskLists\.get\(this\.conversationKey\(\)\)/);
  assert.match(rtSrc, /taskLists\.set\(this\.conversationKey\(\), next\)/);
});
check("★ 重放只在「工具更新 / adopt 换身份」两处，start 不抢发空清单", () => {
  const hits = rtSrc.match(/this\.replayTaskList\(\)/g) ?? [];
  assert.equal(hits.length, 2, `start 晚到的空事件会覆盖启动窗口里刚到的真实清单，实际 ${hits.length} 处`);
});
check("★ 接回 parked runtime 时重放本会话清单", () => {
  assert.match(mainSrc, /parkedHit\.replayTaskList\(\)/);
});
check("★ UI 在 start 与 switchConversation 两处都先清清单", () => {
  const hits = hookSrc.match(/setTaskList\(\[\]\)/g) ?? [];
  assert.ok(hits.length >= 2, `start 与 switchConversation 都该清，实际 ${hits.length} 处`);
});

console.log(fails ? `\n${fails} 项失败` : "\n任务清单门禁通过");
process.exit(fails ? 1 : 0);
