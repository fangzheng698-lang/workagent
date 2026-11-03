/**
 * 对话区右缘导航门禁。
 *
 * 右缘只列当前会话的用户消息。别的会话、助手回复都不进。
 * 点击滚到那一句，不切会话。
 */
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import assert from "node:assert";
import test from "node:test";

const tmp = `/tmp/verify-history-nav-${Date.now()}.mjs`;
await build({
  entryPoints: ["src/history-nav.ts"],
  bundle: true,
  format: "esm",
  outfile: tmp,
  logLevel: "silent",
});
const mod = await import(`file://${tmp}?t=${Date.now()}`);
rmSync(tmp, { force: true });

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const chat = strip(readFileSync("src/pages/ChatPage.tsx", "utf8"));
const app = strip(readFileSync("src/App.tsx", "utf8"));
const nav = strip(readFileSync("src/HistoryNav.tsx", "utf8"));
const css = readFileSync("src/styles.css", "utf8");

await test("超过 10 条用户消息才显示右缘导航", () => {
  assert.equal(mod.HISTORY_NAV_MIN, 11);
  assert.equal(mod.historyNavVisible(0), false);
  assert.equal(mod.historyNavVisible(10), false);
  assert.equal(mod.historyNavVisible(11), true);
});

await test("只列当前会话的用户消息，助手回复和其他会话不进", () => {
  const items = mod.buildTurnNav([
    { id: "u1", kind: "user", text: "分析这个 word" },
    { id: "a1", kind: "assistant", text: "一页搞定。用 python-pptx 画真实 pptx" },
    { id: "t1", kind: "tool", text: "mode-1793628256866" },
    { id: "u2", kind: "user", text: "打开谷歌浏览器" },
    { id: "u3", kind: "user", text: "   " },
  ]);
  assert.deepEqual(items.map((x) => x.label), ["分析这个 word", "打开谷歌浏览器"]);
  assert.equal(items.at(-1).active, true);
  assert.equal(items[0].active, false);
  assert.equal(items.some((x) => /python-pptx|mode-179/.test(x.label)), false);
});

await test("超长列表只留最近的，不挤掉当前句", () => {
  const blocks = Array.from({ length: 30 }, (_, i) => ({
    id: `u${i}`,
    kind: "user",
    text: `第 ${i} 句`,
  }));
  const items = mod.buildTurnNav(blocks, { limit: 24 });
  assert.equal(items.length, 24);
  assert.equal(items[0].label, "第 6 句");
  assert.equal(items.at(-1).id, "u29");
  assert.equal(items.at(-1).active, true);
});

await test("右缘挂在主区，数据来自当前会话 blocks，点击不切会话", () => {
  assert.match(app, /<HistoryNav/);
  assert.match(app, /buildTurnNav\(rt\.blocks\)/);
  assert.doesNotMatch(app, /buildHistoryNav/);
  assert.match(app, /cortex:jump-user/);
  assert.doesNotMatch(nav, /openProjectConversation|onOpen\(/);
  assert.match(nav, /onJump\(item\.id\)/);
  assert.match(chat, /cortex:jump-user/);
  assert.match(chat, /data-block-id/);
  assert.match(app, /!isHome && historyNavVisible/);
  assert.match(app, /<main className="main-area">[\s\S]*<HistoryNav/);
  assert.doesNotMatch(chat, /<HistoryNav/);
  assert.match(css, /\.main-area > \.history-nav\s*\{[^}]*position:\s*absolute/);
  assert.doesNotMatch(css, /\.history-nav\s*\{[^}]*position:\s*fixed/);
});

await test("横线在对话区右缘，比上一版更短，当前项更深", () => {
  assert.match(css, /\.history-nav\s*\{[^}]*right:\s*6px/);
  assert.match(css, /\.history-nav-mark\s*\{[^}]*width:\s*8px/);
  assert.match(css, /\.history-nav-mark\s*\{[^}]*height:\s*2px/);
  assert.match(css, /\.history-nav-item\.active \.history-nav-mark\s*\{[^}]*#1c2430/);
  assert.match(css, /\.history-nav\.open \.history-nav-item\.active\s*\{[^}]*font-weight:\s*500/);
  assert.match(css, /\.history-nav\.open \.history-nav-item\.active \.history-nav-mark\s*\{[^}]*width:\s*20px/);
});
