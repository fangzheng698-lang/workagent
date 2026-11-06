/**
 * 任务卡浮层门禁。
 *
 * 守的是截图里的两件事：
 * 1. 卡片不再进 composer 文档流，所以不会把消息区和输入框挤矮。
 * 2. 「正在处理」不再画在消息滚动区底部，卡片也让位给审批卡。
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-task-float-"));
const out = path.join(tmpDir, "task-float.mjs");
execFileSync(esbuildBin, [
  path.resolve("src/task-float.ts"), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
], { stdio: "pipe" });
const m = await import(pathToFileURL(out).href);

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const page = strip(fs.readFileSync("src/pages/ChatPage.tsx", "utf8"));
const css = strip(fs.readFileSync("src/styles.css", "utf8"));

check("高度夹在 120–360，脏值回默认", () => {
  assert.equal(m.clampTaskFloatHeight(80), 120);
  assert.equal(m.clampTaskFloatHeight(900), 360);
  assert.equal(m.clampTaskFloatHeight(180.6), 181);
  assert.equal(m.clampTaskFloatHeight(Number.NaN), m.TASK_FLOAT_DEFAULT);
});

check("收起行优先显示进行中，否则第一条待办", () => {
  const items = [
    { id: "a", text: "环境探测", status: "pending" },
    { id: "b", text: "定位布局", status: "doing" },
    { id: "c", text: "写门禁", status: "pending" },
  ];
  assert.equal(m.taskFloatHeadline(items)?.id, "b");
  assert.equal(m.taskFloatHeadline(items.filter((it) => it.id !== "b"))?.id, "a");
  assert.equal(m.taskFloatHeadline([]), null);
  assert.equal(m.taskFloatDoneCount(items), 0);
});

check("审批在场时任务卡让位", () => {
  assert.equal(m.taskFloatYieldsToApproval(true), true);
  assert.equal(m.taskFloatYieldsToApproval(false), false);
});

check("页面把卡片挂在 dock-anchor，不挂在 composer 文档流", () => {
  assert.match(page, /className="dock-anchor"/);
  assert.match(page, /<TaskFloat items=\{rt\.taskList\} \/>/);
  assert.doesNotMatch(page, /composer-wrap[\s\S]{0,400}task-float/);
  const dock = page.match(/className="dock-anchor"[\s\S]{0,700}/)?.[0] ?? "";
  assert.match(dock, /streaming-line/);
  assert.match(dock, /TaskFloat/);
  const streamAt = dock.indexOf("streaming-line");
  const cardAt = dock.indexOf("TaskFloat");
  assert.ok(streamAt >= 0 && cardAt > streamAt, "状态条必须在卡片之前，卡片才能锚在它上沿");
});

check("样式是绝对定位且向上长，列表高度不再写死 220", () => {
  assert.match(css, /\.task-float\s*\{[^}]*position:\s*absolute/);
  assert.match(css, /\.task-float\s*\{[^}]*bottom:\s*calc\(100% \+ 8px\)/);
  assert.doesNotMatch(css, /\.task-float ol\s*\{[^}]*max-height:\s*220px/);
  assert.match(css, /\.task-float-resize\s*\{[^}]*cursor:\s*ns-resize/);
});

check("全部完成后圆消失", () => {
  assert.equal(m.taskFloatVisible([]), false);
  assert.equal(m.taskFloatVisible([
    { id: "a", text: "甲", status: "done" },
    { id: "b", text: "乙", status: "done" },
  ]), false);
  assert.equal(m.taskFloatVisible([
    { id: "a", text: "甲", status: "done" },
    { id: "b", text: "乙", status: "pending" },
  ]), true);
  assert.match(page, /taskFloatVisible\(rt\.taskList\)/);
  assert.doesNotMatch(page, /rt\.taskList\.length > 0 && !taskFloatYieldsToApproval/);
});

check("收起是圆，展开是浮层", () => {
  const block = css.match(/\.task-float\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(block, /width:\s*32px/);
  assert.match(block, /height:\s*32px/);
  assert.doesNotMatch(block, /right:\s*0/);
  assert.match(css, /\.task-orb\s*\{[^}]*border-radius:\s*50%/);
  assert.match(page, /className="task-orb"/);
  assert.match(page, /className="task-float-panel"/);
  assert.doesNotMatch(page, /task-float-bar/);
});

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n任务卡浮层门禁通过");
