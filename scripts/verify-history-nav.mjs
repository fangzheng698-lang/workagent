/**
 * 右侧历史会话导航门禁。
 *
 * 纯逻辑：谁出现、当前项、空标题、归档、项目 id。
 * 源码接线：ChatPage 必须挂 HistoryNav，并且点击走 onOpenConversation。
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
const css = readFileSync("src/styles.css", "utf8");

const meta = { pinned: [], archived: ["old-archived"], agents: {} };
const now = Date.parse("2026-11-01T10:00:00+08:00");

function conv(id, extra = {}) {
  return {
    id,
    updatedAt: "2026-11-01T01:00:00.000Z",
    path: `/ws/t/_conversations/${id}`,
    ...extra,
  };
}

await test("对齐 WorkBuddy：少于 5 条不显示", () => {
  assert.equal(mod.HISTORY_NAV_MIN, 5);
  assert.equal(mod.historyNavVisible(0), false);
  assert.equal(mod.historyNavVisible(4), false);
  assert.equal(mod.historyNavVisible(5), true);
});

await test("当前项标记、空标题回落日期、归档默认不进", () => {
  const items = mod.buildHistoryNav([
    conv("task-1790000000000", { title: "推送到仓库", active: true }),
    conv("task-1780000000000", { title: "" }),
    conv("old-archived", { title: "已归档的" }),
  ], meta, { activeId: "task-1790000000000", now });
  assert.equal(items.some((x) => x.id === "old-archived"), false);
  assert.equal(items[0].id, "task-1790000000000");
  assert.equal(items[0].active, true);
  assert.equal(items[0].label, "推送到仓库");
  assert.match(items.find((x) => x.id === "task-1780000000000").label, /新建对话/);
});

await test("项目会话带上 projectId，租户级会话不带", () => {
  assert.equal(
    mod.projectIdOf("/ws/t/_projects/pm1/_conversations/task-1"),
    "pm1",
  );
  assert.equal(mod.projectIdOf("/ws/t/_conversations/task-1"), "");
  assert.equal(mod.projectIdOf("/ws/t/_projects/_conversations/task-1"), "");
});

await test("置顶排在更新时间之前", () => {
  const items = mod.buildHistoryNav([
    conv("a", { title: "新的", updatedAt: "2026-11-01T08:00:00.000Z" }),
    conv("b", { title: "钉住的旧的", updatedAt: "2026-10-01T08:00:00.000Z" }),
  ], { pinned: ["b"], archived: [], agents: {} }, { activeId: "a", now });
  assert.deepEqual(items.map((x) => x.id), ["b", "a"]);
});

await test("导航挂在对话主区右缘，不贴窗口，点击走已有的打开会话回调", () => {
  assert.match(app, /<HistoryNav/);
  assert.match(app, /buildHistoryNav/);
  assert.match(app, /openProjectConversation\(id, projectId \|\| undefined\)/);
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
