/**
 * 会话标题来源门禁 + 审批卡动作按钮可见性门禁。
 *
 * ## 会话标题（2026-11-03 用户反馈）
 *
 * 侧栏 / 右侧历史导航的标题曾是 `lastAssistant || title`——
 * 显示成 LLM 最后一段回复，多会话并排时无法分辨。用户首条消息
 * 才是任务锚点；助手回复不进标题。没有用户消息就留空，UI 回落到日期。
 *
 * ## 审批卡按钮可见（2026-11-03 用户反馈）
 *
 * .approval-dock overflow 裁切把「允许/拒绝」按钮裁出视口。
 * 长命令必须在 .approval-cmd code 内部收滚动（max-height + overflow），
 * dock 不能成为单卡按钮被裁的根因。
 */
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import assert from "node:assert";
import test from "node:test";

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

/* ── 会话标题：pi-runtime 源码级断言 ── */
const rtSrc = strip(readFileSync("electron/pi-runtime.ts", "utf8"));

await test("标题只用用户首条消息，助手回复不进标题", () => {
  assert.match(rtSrc, /return \{ title, preview \}/,
    "scanConversationTexts 必须只返回用户首条 title");
  assert.doesNotMatch(rtSrc, /return \{ title: (title \|\| lastAssistant|lastAssistant \|\| title)/,
    "不允许把助手回复并进标题");
});

await test("侧栏标题先剥附件块，再截用户自己的话", () => {
  assert.match(rtSrc, /function visibleUserText/, "标题扫描必须有展示层剥离");
  assert.match(rtSrc, /visibleUserText\(text\)/, "用户消息进标题前必须剥附件");
});

/* ── 审批卡按钮可见性 ── */
const css = readFileSync("src/styles.css", "utf8");

await test("长命令在命令框内部收滚动，不被 dock 裁掉按钮", () => {
  const cmd = css.match(/\.approval-cmd code\s*\{[^}]*\}/);
  assert.ok(cmd, ".approval-cmd code 规则存在");
  assert.match(cmd[0], /max-height:\s*\d+px/, "命令框必须限高");
  assert.match(cmd[0], /overflow-y:\s*auto/, "命令框必须内部滚动");
});

await test("dock 兜底上限存在且不小于单卡所需", () => {
  const dock = css.match(/\.approval-dock\s*\{[^}]*\}/);
  assert.ok(dock, ".approval-dock 规则存在");
  const mh = Number((dock[0].match(/max-height:\s*(\d+)px/) ?? [])[1]);
  assert.ok(mh >= 340, `dock max-height 应 ≥340px（实际 ${mh}），单卡+按钮需完整可见`);
});

/* ── 纯逻辑回归：标签回落链路仍然完好 ── */
const tmp = `/tmp/verify-conv-title-${Date.now()}.mjs`;
await build({
  entryPoints: ["src/conversation-label.ts"],
  bundle: true, format: "esm", outfile: tmp, logLevel: "silent",
});
const mod = await import(`file://${tmp}?t=${Date.now()}`);
rmSync(tmp, { force: true });

await test("conversationListLabel：自定义标题优先，空标题回落日期", () => {
  assert.equal(mod.conversationListLabel("task-1", "用户起的标题"), "用户起的标题");
  const now = Date.parse("2026-11-03T12:00:00+08:00");
  const id = `task-${Date.parse("2026-10-01T10:00:00+08:00")}`;
  assert.equal(mod.conversationListLabel(id, "", now), "新建对话 · 10-01");
  assert.equal(mod.conversationListLabel(id, "   ", now), "新建对话 · 10-01");
});

console.log("会话标题 + 审批卡可见性门禁通过");
