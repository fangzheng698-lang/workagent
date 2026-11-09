/**
 * 会话整理门禁（Session Organization：固定 / 归档）。
 *
 * ## 为什么单独一个脚本而不并进 verify-turn.mjs
 *
 * verify-turn.mjs 是共享文件（多会话并行改同一仓库）。会话整理自成
 * 一体，独立脚本避免和别人抢同一个文件的 diff，也避免把我的断言和
 * 别人的断言混在同一个失败计数里。
 *
 * ## 守的规则
 *
 * 1. 不能归档当前会话（归档后它从列表消失，但用户还在里面打字）
 * 2. 归档不是删除（可一键恢复、有计数、默认隐藏但留可见入口）
 * 3. 固定只改排序权重，不动数据
 * 4. 固定项排最前，其余按更新时间倒序；归档默认隐藏
 * 5. 脏存储不静默部分生效；租户间不串味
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-session-"));
const load = (rel) => {
  const out = path.join(tmpDir, path.basename(rel).replace(/\.ts$/, ".mjs"));
  execFileSync(esbuildBin, [path.resolve(rel), "--bundle", "--format=esm", `--outfile=${out}`], {
    stdio: "pipe",
  });
  return import(pathToFileURL(out).href);
};

const m = await load("src/session-meta.ts");
const {
  EMPTY_META, archiveSession, archivedCount, bucketSidebar, isArchived, isPinned,
  loadMeta, orderConversations, saveMeta, sessionMetaKey, togglePin,
  unarchiveSession,
} = m;

/* ══════════════ ① 固定 toggle ══════════════ */

check("togglePin：没钉过就加上", () => {
  assert.equal(isPinned(togglePin(EMPTY_META, "c1"), "c1"), true);
});

check("togglePin：钉过就取消", () => {
  const a = togglePin(EMPTY_META, "c1");
  assert.equal(isPinned(togglePin(a, "c1"), "c1"), false);
});

check("togglePin：不动 archived", () => {
  const a = { pinned: [], archived: ["c1"] };
  assert.deepEqual(togglePin(a, "c2").archived, ["c1"]);
});

/* ══════════════ ② 归档规则 1：不能归档当前会话 ══════════════ */

check("★ archiveSession：拒绝归档当前会话", () => {
  const r = archiveSession(EMPTY_META, "c1", "c1");
  assert.equal(r.ok, false, "归档当前会话必须被拒");
  assert.ok(r.reason, "拒绝应带原因");
  assert.equal(r.meta, EMPTY_META, "失败时原样返回，不污染 meta");
});

check("archiveSession：归档别的会话成功", () => {
  const r = archiveSession(EMPTY_META, "c1", "c2");
  assert.equal(r.ok, true);
  assert.equal(isArchived(r.meta, "c1"), true);
});

check("★ archiveSession：归档同时清掉 pin（有意）", () => {
  const a = { pinned: ["c1"], archived: [] };
  const r = archiveSession(a, "c1", "c2");
  assert.equal(isPinned(r.meta, "c1"), false);
  assert.equal(isArchived(r.meta, "c1"), true);
});

check("archiveSession：已归档幂等", () => {
  const a = { pinned: [], archived: ["c1"] };
  assert.equal(archiveSession(a, "c1", "c2").meta.archived.length, 1);
});

/* ══════════════ ③ 取消归档 ══════════════ */

check("unarchiveSession：移出归档", () => {
  const a = { pinned: [], archived: ["c1"] };
  assert.equal(isArchived(unarchiveSession(a, "c1"), "c1"), false);
});

check("unarchiveSession：不动 pin", () => {
  const a = { pinned: ["c1"], archived: ["c1"] };
  assert.equal(isPinned(unarchiveSession(a, "c1"), "c1"), true);
});

/* ══════════════ ④ 排序 ══════════════ */

const convs = [
  { id: "a", updatedAt: "2026-01-01" },
  { id: "b", updatedAt: "2026-03-01" },
  { id: "c", updatedAt: "2026-02-01" },
];

check("orderConversations：默认按时间倒序", () => {
  assert.deepEqual(orderConversations(convs, EMPTY_META).map((x) => x.id), ["b", "c", "a"]);
});

check("★ orderConversations：固定项排在最前", () => {
  const ids = orderConversations(convs, { pinned: ["a"], archived: [] }).map((x) => x.id);
  assert.equal(ids[0], "a");
});

check("★ orderConversations：归档默认隐藏", () => {
  const ids = orderConversations(convs, { pinned: [], archived: ["c"] }).map((x) => x.id);
  assert.ok(!ids.includes("c"));
});

check("orderConversations：showArchived 时归档出现", () => {
  const ids = orderConversations(convs, { pinned: [], archived: ["c"] }, { showArchived: true }).map((x) => x.id);
  assert.ok(ids.includes("c"));
});

check("★ bucketSidebar：三段互斥，运行中/等确认留在原分组", () => {
  const loose = [
    { id: "loose-pin", updatedAt: "2026-01-01", path: "/ws/t/_conversations/loose-pin" },
    { id: "loose-new", updatedAt: "2026-06-01" },
    { id: "loose-live", updatedAt: "2026-09-01", activity: "confirming" },
    /* 既钉住又在跑：归置顶，状态点由行内渲染，不另起分组 */
    { id: "pin-and-live", updatedAt: "2026-10-01", activity: "running" },
  ];
  const project = [
    { id: "proj-pin", updatedAt: "2026-05-01", path: "/ws/t/_projects/p/_conversations/proj-pin" },
    { id: "proj-live", updatedAt: "2026-07-01", activity: "running" },
    { id: "proj-old", updatedAt: "2026-02-01" },
  ];
  const b = bucketSidebar(loose, project, {
    pinned: ["loose-pin", "proj-pin", "pin-and-live"], archived: [],
  });
  assert.equal(b.live, undefined, "运行中不该再是独立分组");
  assert.deepEqual(b.pinned.map((c) => c.id), ["pin-and-live", "proj-pin", "loose-pin"]);
  assert.deepEqual(b.project.map((c) => c.id), ["proj-live", "proj-old"]);
  assert.deepEqual(b.recent.map((c) => c.id), ["loose-new", "loose-live"]);
  const seen = new Map();
  for (const id of [...b.pinned, ...b.project, ...b.recent].map((c) => c.id)) {
    seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  for (const [id, n] of seen) assert.equal(n, 1, `${id} 在侧栏出现了 ${n} 次`);
  assert.equal(seen.size, 7, "有会话被三段丢掉了");
});

check("bucketSidebar：归档默认不进任何区块，打开开关才回来", () => {
  const loose = [{ id: "gone", updatedAt: "2026-08-01" }];
  const hidden = bucketSidebar(loose, [], { pinned: ["gone"], archived: ["gone"] });
  assert.equal(hidden.pinned.length + hidden.recent.length, 0);
  const shown = bucketSidebar(loose, [], { pinned: ["gone"], archived: ["gone"] }, { showArchived: true });
  assert.deepEqual(shown.pinned.map((c) => c.id), ["gone"]);
  assert.equal(shown.recent.length, 0);
});

check("★ 归档 + 运行中的会话同样只出现一次，且不另起分组", () => {
  const loose = [{ id: "gone-live", updatedAt: "2026-08-01", activity: "running" }];
  const shown = bucketSidebar(loose, [], { pinned: ["gone-live"], archived: ["gone-live"] }, { showArchived: true });
  assert.deepEqual(shown.pinned.map((c) => c.id), ["gone-live"]);
  assert.equal(shown.recent.length, 0);
  assert.equal(shown.live, undefined);
});

check("orderConversations：固定组内部仍按时间倒序", () => {
  const many = [
    { id: "p1", updatedAt: "2026-01-01" },
    { id: "p2", updatedAt: "2026-05-01" },
    { id: "n1", updatedAt: "2026-04-01" },
  ];
  const ids = orderConversations(many, { pinned: ["p1", "p2"], archived: [] }).map((x) => x.id);
  assert.deepEqual(ids, ["p2", "p1", "n1"]);
});

/* ══════════════ ⑤ 归档计数 ══════════════ */

check("archivedCount：数归档项", () => {
  assert.equal(archivedCount(convs, { pinned: [], archived: ["a", "c"] }), 2);
});

/* ══════════════ ⑥ 持久化 + 消毒 + 租户隔离 ══════════════ */

const memStore = () => {
  const mem = new Map();
  return {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => void mem.set(k, v),
  };
};

check("saveMeta / loadMeta round-trip", () => {
  const s = memStore();
  const meta = { pinned: ["a"], archived: ["b"], agents: {} };
  saveMeta(s, "k", meta);
  assert.deepEqual(loadMeta(s, "k"), meta);
});

check("loadMeta：空存储回 EMPTY_META", () => {
  assert.deepEqual(loadMeta(memStore(), "k"), EMPTY_META);
});

check("★ loadMeta：坏 JSON 回 EMPTY_META（不静默部分生效）", () => {
  const s = memStore();
  s.setItem("k", "{坏");
  assert.deepEqual(loadMeta(s, "k"), EMPTY_META);
});

check("★ loadMeta：类型不对 / 含非法项被消毒", () => {
  const s = memStore();
  s.setItem("k", '{"pinned":["a",1,null],"archived":"x"}');
  assert.deepEqual(loadMeta(s, "k"), { pinned: ["a"], archived: [], agents: {} });
});

check("sessionMetaKey：按租户区分，空租户落 default", () => {
  assert.equal(sessionMetaKey("t1"), "cortex.sessionMeta.t1");
  assert.equal(sessionMetaKey(""), "cortex.sessionMeta.default");
});

check("★ 租户隔离：不同租户落不同键、互不串味", () => {
  const s = memStore();
  saveMeta(s, sessionMetaKey("t1"), { pinned: ["a"], archived: [], agents: {} });
  saveMeta(s, sessionMetaKey("t2"), { pinned: ["b"], archived: [], agents: {} });
  assert.deepEqual(loadMeta(s, sessionMetaKey("t1")), { pinned: ["a"], archived: [], agents: {} });
  assert.deepEqual(loadMeta(s, sessionMetaKey("t2")), { pinned: ["b"], archived: [], agents: {} });
});

/* ══════════════ ⑦ 源码级接线（App.tsx） ══════════════ */

const appSrc = fs.readFileSync(path.resolve("src/App.tsx"), "utf8");
/* 去掉块注释，避免注释里的示例文案骗过断言 */
const src = appSrc.replace(/\/\*[\s\S]*?\*\//g, "");

check("App.tsx 接入 ./session-meta", () => {
  assert.ok(/from "\.\/session-meta"/.test(appSrc), "应 import ./session-meta");
});

check("★ 列表用 orderConversations（不是裸 slice）", () => {
  assert.ok(/orderConversations\(/.test(src), "列表排序必须走 orderConversations（固定/归档）");
  assert.ok(!/orderConversations\(\s*rt\.conversations/.test(src), "不能再拿全集排序后平铺");
});

check("★ 侧栏三段互斥，运行中不再单独成组", () => {
  assert.ok(/bucketSidebar\(/.test(src), "分区必须走 bucketSidebar，不能在 JSX 里各写一套");
  assert.ok(/data-lane="pinned"/.test(src), "缺置顶区块");
  assert.ok(/lanes\.recent\.filter/.test(src), "最近会话仍可能把置顶再列一次");
  assert.ok(/lanes\.project\.filter/.test(src), "项目展开仍可能把置顶再列一次");
  /*
   * 运行中 / 等确认是行内状态，不是分组。单列区块（尤其还做横切副本）
   * 会让同一条会话画成两行同名、同高亮、同状态点的行。
   */
  assert.doesNotMatch(src, /data-lane="live"/, "运行中独立分组没删干净");
  assert.doesNotMatch(src, /lanes\.live/, "仍在渲染运行中区块");
  /**
   * 状态点必须带文字，但**文案已经收敛进 rowWaitTitle**（f2d73db）。
   *
   * 原断言找字面量 `title="运行中"`；现在 App.tsx 写的是
   * `title={rowWaitTitle(c.id, "working")}`，函数内部才对非当前会话
   * 返回字面量「运行中」/「需要确认」。字符串匹配从此永久假红。
   *
   * 所以要验的是三件事，而不是某个 JSX 写法：
   *   1. 状态点仍然走 helper（不是裸 span）；
   *   2. helper 里确实产出这两句中文（状态是文字，不是纯色点）；
   *   3. 两种态都覆盖到（confirming / working）。
   */
  assert.match(src, /rowWaitTitle\(/, "状态点必须带文字（走 rowWaitTitle）");
  assert.match(src, /"运行中"/, "helper 里必须有「运行中」文案");
  assert.match(src, /"需要确认"/, "helper 里必须有「需要确认」文案");
  assert.match(src, /rowWaitTitle\(c\.id, "confirming"\)/, "等确认态要接到 helper");
  assert.match(src, /rowWaitTitle\(c\.id, "working"\)/, "运行态要接到 helper");
  /*
   * 回到原分组后，运行中会话不能被「同一天的空会话」折叠成
   * 「展开 N 个」按钮藏起来 —— 那样用户就看不到状态点了。
   */
  const label = fs.readFileSync(path.resolve("src/conversation-label.ts"), "utf8");
  assert.match(label, /c\.activity === "running"/);
  assert.match(label, /c\.activity === "confirming"/);
  const meta = fs.readFileSync(path.resolve("src/session-meta.ts"), "utf8");
  assert.doesNotMatch(meta, /isLiveActivity|liveIds/, "运行中摘走逻辑应一并删掉");
});

check("★ 归档按钮把当前会话 id 传进去（规则 1 的护栏）", () => {
  assert.ok(/archiveSession\(sessionMeta, id, activeConvId\)/.test(src), "归档必须传 activeConvId 做当前会话拒签");
  assert.ok(/onArchive=\{\(\) => archiveOne\(c\.id\)\}/.test(src), "行上的归档必须走到 archiveOne");
});

check("归档失败提示原因，不静默", () => {
  assert.ok(/const archiveOne = \(id: string\) => \{[\s\S]*?if \(!r\.ok\)/.test(src), "r.ok 为假应提示原因而非吞掉");
});

check("已归档开关仅在有归档时出现", () => {
  assert.ok(/archivedN > 0 && \(/.test(src), "归档数为 0 时不应显示归档入口");
});

/* ── 汇总 ── */
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(fails === 0 ? "\n会话整理门禁全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
