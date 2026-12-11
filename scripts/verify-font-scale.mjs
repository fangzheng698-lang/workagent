/**
 * 聊天字号档 + 阅读列宽门禁。
 *
 * 对照 WorkBuddy：
 *   根字号 6 档，默认第 2 档 17.143px，正文 0.875em = 15px。
 *   列宽 <=1200 → 832；<=1600 → 65%；<=2000 → 60%；否则 min(55%, 1400)。
 * 拖拽 --conv-max 仍优先，不能被动态列宽盖掉。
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

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-font-"));
const build = (entry, name) => {
  const out = path.join(tmpDir, name);
  execFileSync(esbuildBin, [
    path.resolve(entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
  ], { stdio: "pipe" });
  return out;
};

const font = await import(pathToFileURL(build("src/font-size.ts", "font.mjs")).href);
const col = await import(pathToFileURL(build("src/chat-column.ts", "col.mjs")).href);

check("默认第 1 档，根 16，正文 15（2026-12-11 用户反馈第 2 档偏大）", () => {
  assert.equal(font.DEFAULT_FONT_SIZE_LEVEL, 1);
  assert.equal(font.FONT_SIZE_ROOT_PX[1], 16);
  assert.equal(font.BODY_EM, 0.933);
  assert.equal(font.bodyPx(1), 16 * 0.933);
  assert.ok(Math.abs(font.bodyPx(1) - 14.93) < 0.02);
});

check("六档根字号表与 WorkBuddy et 一致", () => {
  assert.deepEqual(font.FONT_SIZE_ROOT_PX, {
    1: 16, 2: 17.143, 3: 18.286, 4: 20.571, 5: 22.857, 6: 26.286,
  });
  assert.deepEqual(font.FONT_SIZE_OFFSET, { 1: -1, 2: 0, 3: 1, 4: 2, 5: 3, 6: 4 });
});

check("偏移 clamp 到 [-1, 2]，第 6 档不再加到 4", () => {
  assert.equal(font.clampedOffset(1), -1);
  assert.equal(font.clampedOffset(4), 2);
  assert.equal(font.clampedOffset(6), 2);
});

check("脏档位归一，不崩", () => {
  assert.equal(font.normalizeFontSizeLevel("nope"), 1);
  assert.equal(font.normalizeFontSizeLevel(0), 1);
  assert.equal(font.normalizeFontSizeLevel(9), 6);
  assert.equal(font.normalizeFontSizeLevel(3.2), 3);
});

check("列宽公式：窄窗 92%（≥832）/ 65% / 60% / min(55%, 1400)", () => {
  /* 2026-11-12：窄窗（≤1200）从固定 832 改为 92%，消除两侧大片空白 */
  assert.equal(font.computeDynamicChatContentWidth(1000), 920);
  assert.equal(font.computeDynamicChatContentWidth(1200), 1104);
  assert.equal(font.computeDynamicChatContentWidth(900), 832); /* 828 → clamp 到 832 */
  assert.equal(font.computeDynamicChatContentWidth(1600), 1040);
  assert.equal(font.computeDynamicChatContentWidth(2000), 1200);
  assert.equal(font.computeDynamicChatContentWidth(3000), 1400);
  assert.equal(font.computeDynamicChatContentWidth(0), 832);
});

check("有 --conv-max 时不覆盖动态列宽", () => {
  const props = new Map([["--conv-max", "700px"]]);
  const style = {
    getPropertyValue: (name) => props.get(name) ?? "",
    setProperty: (name, value) => props.set(name, value),
  };
  assert.equal(col.applyDynamicChatColumn(1600, style), false);
  assert.equal(props.get("--cb-chat-max-content-width"), undefined);
  props.set("--conv-max", "");
  assert.equal(col.applyDynamicChatColumn(1600, style), true);
  assert.equal(props.get("--cb-chat-max-content-width"), "1040px");
});

check("热键：⌘+/-/0 生效，输入框和 ⌘F 不抢", () => {
  const base = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, code: "" };
  assert.equal(font.shouldHandleFontHotkey({ ...base, key: "=" }), true);
  assert.equal(font.shouldHandleFontHotkey({ ...base, key: "f" }), false);
  assert.equal(font.shouldHandleFontHotkey({ ...base, key: "-", altKey: true }), false);
  assert.equal(font.shouldHandleFontHotkey({ ...base, key: "-", shiftKey: true }), false);
  assert.equal(font.shouldHandleFontHotkey({
    ...base, key: "=", target: { tagName: "TEXTAREA" },
  }), false);
  assert.equal(font.fontHotkeyDelta({ key: "=" }), 1);
  assert.equal(font.fontHotkeyDelta({ key: "-" }), -1);
  assert.equal(font.fontHotkeyDelta({ key: "0" }), 0);
  assert.equal(font.stepFontSizeLevel(2, 1), 3);
  assert.equal(font.stepFontSizeLevel(6, 1), 6);
});

const css = strip(fs.readFileSync("src/styles.css", "utf8"));
const main = strip(fs.readFileSync("src/main.tsx", "utf8"));
const chat = strip(fs.readFileSync("src/pages/ChatPage.tsx", "utf8"));
const settings = strip(fs.readFileSync("src/pages/SettingsPage.tsx", "utf8"));

check("正文容器用 --cb-md-root，段落 0.933em / 行高 1.75，字体走系统栈", () => {
  assert.match(css, /\.md-body\s*\{[^}]*font-size:\s*var\(--cb-md-root,\s*17\.143px\)/);
  assert.match(css, /\.md-body\s*\{[^}]*line-height:\s*1\.75/);
  assert.match(css, /\.md-body p,\s*\.md-body \.md-p\s*\{[^}]*font-size:\s*0\.933em/);
  assert.match(css, /\.md-body p,\s*\.md-body \.md-p\s*\{[^}]*line-height:\s*1\.75/);
  assert.match(css, /\.md-body p,\s*\.md-body \.md-p\s*\{[^}]*padding:\s*0 0 12px/);
  assert.match(css, /\.md-body ul, \.md-body ol\s*\{[^}]*line-height:\s*1\.75/);
  assert.match(css, /\.md-body li\s*\{[^}]*padding-bottom:\s*8px/);
  assert.match(css, /--font-reading:\s*"Inter",\s*-apple-system/);
  assert.match(css, /\.md-body\s*\{[^}]*font-family:\s*var\(--font-reading\)/);
  assert.match(css, /--font-reading:[^;]*PingFang SC/);
  assert.doesNotMatch(css, /\.md-body\s*\{[^}]*font-size:\s*17\.143px\s*;/);
  assert.doesNotMatch(css, /\.md-body\s*\{[^}]*Noto Sans SC/);
  assert.doesNotMatch(css, /\.md-body p,\s*\.md-body \.md-p\s*\{[^}]*line-height:\s*22px/);
});

check("用户气泡与助手正文同档 root×0.933（level2=16px）浅蓝卡片", () => {
  /* 2026-11-12：浅蓝气泡保留；字号与左侧正文对齐。
     2026-11-17：正文档从 0.875/15px 收到豆包 0.933/16px，行高 1.75。 */
  const m = css.match(/\.message\.user \.message-content\s*\{([^}]+)\}/);
  assert.ok(m, "缺用户气泡规则");
  assert.match(m[1], /font-size:\s*calc\(var\(--cb-md-root,\s*17\.143px\)\s*\*\s*0\.933\)/);
  assert.match(m[1], /line-height:\s*1\.75/);
  assert.match(m[1], /background:\s*var\(--user-bubble\)/);
  assert.doesNotMatch(m[1], /\*\s*0\.76/);
  assert.doesNotMatch(m[1], /\*\s*0\.875/);
});

check("对话列和输入框走动态列宽，拖拽覆盖仍优先", () => {
  assert.match(css, /\.conversation-page \.conversation\s*\{[^}]*max-width:\s*var\(--conv-max,\s*var\(--cb-chat-max-content-width,\s*832px\)\)/);
  assert.match(css, /\.conversation-page \.composer-wrap\s*\{[^}]*max-width:\s*var\(--conv-max,\s*var\(--cb-chat-max-content-width,\s*832px\)\)/);
  /* 审批卡必须与消息列 / composer 同一条阅读宽（2026-11-12） */
  assert.match(css, /\.approval-dock\s*\{[^}]*max-width:\s*var\(--conv-max,\s*var\(--cb-chat-max-content-width,\s*832px\)\)/);
});

check("入口、对话页、设置页都接上了", () => {
  assert.match(main, /initFontSize\(/);
  assert.match(chat, /applyDynamicChatColumn/);
  assert.match(chat, /className="conv-width-handle"/);
  assert.match(settings, /applyFontSize/);
  assert.match(settings, /聊天字号/);
  assert.match(settings, /⌘\/Ctrl \+/);
});

if (fails > 0) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n字号与阅读列门禁全绿");
