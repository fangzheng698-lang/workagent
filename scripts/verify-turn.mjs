/**
 * 对话结构门禁 —— 验证 turn 分组、折叠确定性、滚动意图三条不变量。
 *
 * ## 为什么全用纯函数
 *
 * 这三块的 bug 都极其"手感化"：折叠粘滞、上翻被拽回、答案被顶走。
 * 用截图或人工点很难稳定复现，而它们的**核心判据全是纯函数**
 * （`turn-group.ts` / `disclosure-choice.ts` / `scroll-intent.ts`）。
 *
 * 所以这里用 esbuild 单文件转译后**直接 import 真源码**——验的是实现，
 * 不是手抄的期望值。判据改了而这里没改，门禁立刻红。
 *
 * ## 三条不变量
 *
 * 1. 一轮 = 折叠体 + 答案，且答案**必须**在折叠体外面
 * 2. 折叠：显式选择持久、阅读保护瞬时、两者绝不互相写入
 * 3. 滚动：只有真实手势能改变跟随状态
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

/* ── 转译三个纯逻辑模块 ── */
const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-turn-"));
/**
 * 转译并**内联**相对依赖。
 *
 * 为什么必须 `--bundle`：esbuild 默认按文件逐个转译，产出的 import
 * 语句是 `from "./edit-group"`（没有扩展名），而 Node 的 ESM 解析要求
 * 显式扩展名 —— 于是 `density.ts` 依赖 `edit-group.ts` 时会
 * `ERR_MODULE_NOT_FOUND`。
 *
 * 打包后相对依赖被内联，只剩 `import type`（编译期消除，不产生运行时
 * 依赖），所以不会把 React 之类的东西拖进来。
 */
async function load(rel) {
  const out = path.join(tmpDir, path.basename(rel).replace(/\.ts$/, ".mjs"));
  execFileSync(
    esbuildBin,
    [path.resolve(rel), "--bundle", "--format=esm", `--outfile=${out}`],
    { stdio: "pipe" },
  );
  return import(pathToFileURL(out).href);
}

const turnGroup = await load("src/turn-group.ts");
const disclosure = await load("src/disclosure-choice.ts");
const scrollIntent = await load("src/scroll-intent.ts");
const msgActions = await load("src/message-actions.ts");
const density = await load("src/density.ts");
const compaction = await load("src/compaction.ts");
const search = await load("src/search.ts");
const win = await load("src/window.ts");
const queueMod = await load("src/queue.ts");
const draftMod = await load("src/draft.ts");
const fileCand = await load("src/file-candidates.ts");
const diffParse = await load("src/diff-parse.ts");
const mdSafety = await load("src/markdown-safety.ts");
const historyMod = await load("src/input-history.ts");
const pasteMod = await load("src/paste-image.ts");
const planMod = await load("src/plan-steps.ts");
const goalMod = await load("src/goal.ts");
const approvalNote = await load("src/approval-note.ts");

/* ── 构造最小 ChatBlock ── */
const user = (id, text) => ({ id, kind: "user", text, at: 1000 });
const asst = (id, text) => ({ id, kind: "assistant", text, at: 2000 });
const think = (id, text, done = true) => ({ id, kind: "thinking", text, done, at: 1500 });
const tool = (id, name, arg, extra = {}) => ({
  id, kind: "tool", at: 1800,
  call: { callId: id, tool: name, arg, phase: "ok", ...extra },
});
const notice = (id, text) => ({ id, kind: "notice", text, at: 2100 });

/* ══════════════ ① turn 分组 ══════════════ */

check("一轮 = 1 个 turn 组", () => {
  const g = turnGroup.groupTurns([user("u1", "你好")]);
  assert.equal(g.length, 1);
  assert.equal(g[0].kind, "turn");
  assert.equal(g[0].turnId, "u1");
});

check("插话挂在当前轮，不另开一轮", () => {
  const g = turnGroup.groupTurns([
    user("u1", "读这份招标参数"),
    tool("t1", "bash", "pandoc"),
    { id: "s1", kind: "user", text: "补充：面向电网侧", at: 1900, steerNote: "补充说明" },
    think("k2", "还在核对", false),
  ]);
  assert.equal(g.length, 1);
  assert.equal(g[0].turnId, "u1");
  assert.equal(g[0].supplements.length, 1);
  assert.equal(g[0].supplements[0].id, "s1");
  assert.ok(!g[0].body.some((b) => b.id === "s1"), "插话不是过程块");
});

check("没有 steerNote 的下一条用户消息仍开新轮", () => {
  const g = turnGroup.groupTurns([
    user("u1", "第一问"),
    { id: "u2", kind: "user", text: "第二问", at: 3000 },
  ]);
  assert.equal(g.length, 2);
  assert.equal(g[0].supplements.length, 0);
});

check("两轮 → 2 个 turn，边界由 user 块判定", () => {
  const g = turnGroup.groupTurns([
    user("u1", "第一个问题"), asst("a1", "回答一"),
    user("u2", "第二个问题"), asst("a2", "回答二"),
  ]);
  assert.equal(g.length, 2);
  assert.equal(g[0].turnId, "u1");
  assert.equal(g[1].turnId, "u2");
});

check("答案取 turn 内**最后**一个有正文的 assistant", () => {
  const g = turnGroup.groupTurns([
    user("u1", "q"),
    asst("a1", "先说明一下我要做什么"),   // 过程性正文
    tool("t1", "bash", "npm run build"),
    asst("a2", "结论：是 safe-delete 拦的"),  // 真答案
  ]);
  assert.equal(g[0].answer.id, "a2");
});

check("答案必须落在折叠体外面（body 里不含 answer）", () => {
  const g = turnGroup.groupTurns([
    user("u1", "q"), think("k1", "想…"), tool("t1", "read", "a.md"), asst("a1", "答案"),
  ]);
  const turn = g[0];
  assert.equal(turn.answer.id, "a1");
  assert.ok(!turn.body.some((b) => b.id === "a1"), "答案不应出现在 body 里");
});

check("纯工具轮次 → 没有答案，过程全在 body", () => {
  const g = turnGroup.groupTurns([user("u1", "跑一下"), tool("t1", "bash", "ls")]);
  assert.equal(g[0].answer, null);
  assert.equal(g[0].body.length, 1);
});

check("过程中间正文留在 body（它是过程，不是答案）", () => {
  const g = turnGroup.groupTurns([
    user("u1", "q"), asst("a1", "我先查一下"), tool("t1", "read", "x"), asst("a2", "答案"),
  ]);
  const bodyIds = g[0].body.map((b) => b.id);
  assert.ok(bodyIds.includes("a1"), "中间正文应在过程里");
  assert.ok(!bodyIds.includes("a2"), "最终答案不该在过程里");
});

check("空文本 assistant 不占位置（历史回填的空壳）", () => {
  const g = turnGroup.groupTurns([user("u1", "q"), { id: "e1", kind: "assistant", text: "  ", at: 1 }]);
  assert.equal(g[0].body.length, 0);
  assert.equal(g[0].answer, null);
});

check("notice/error 永不被收进折叠体", () => {
  const g = turnGroup.groupTurns([
    user("u1", "q"), tool("t1", "bash", "x"), notice("n1", "旁注"),
    { id: "er1", kind: "error", text: "崩了", at: 2200 },
  ]);
  const attachedIds = g[0].attached.map((b) => b.id);
  assert.ok(attachedIds.includes("n1"), "notice 应可见");
  assert.ok(attachedIds.includes("er1"), "error 应可见");
  assert.ok(!g[0].body.some((b) => b.kind === "notice" || b.kind === "error"));
});

check("首个 user 之前的块保持独立，不硬塞给某轮", () => {
  const g = turnGroup.groupTurns([notice("n0", "会话开始"), user("u1", "q")]);
  assert.equal(g[0].kind, "block");
  assert.equal(g[1].kind, "turn");
});

check("body 保持原始顺序（叙事不能被打乱）", () => {
  const g = turnGroup.groupTurns([
    user("u1", "q"),
    think("k1", "想"), tool("t1", "read", "a"), think("k2", "再想"), tool("t2", "bash", "ls"),
  ]);
  assert.deepEqual(g[0].body.map((b) => b.id), ["k1", "t1", "k2", "t2"]);
});

/* ── 步数与默认展开 ── */

check("步数：showThinking=false 时已完成思考不计数", () => {
  const body = [think("k1", "想完了", true), tool("t1", "read", "a")];
  assert.equal(turnGroup.visibleStepCount(body, { showThinking: false, live: false }), 1);
  assert.equal(turnGroup.visibleStepCount(body, { showThinking: true, live: false }), 2);
});

check("步数：流式中的思考即使 showThinking=false 也算（那是唯一活动信号）", () => {
  const body = [think("k1", "还在想", false)];
  assert.equal(turnGroup.visibleStepCount(body, { showThinking: false, live: true }), 1);
});

check("步数 0 → 不画折叠体", () => {
  assert.equal(turnGroup.turnStartsOpen(0, { live: false, hasVisibleThinking: false }), false);
});

check("默认展开：活跃轮次必展开（工作进行中不能折起来）", () => {
  assert.equal(turnGroup.turnStartsOpen(30, { live: true, hasVisibleThinking: false }), true);
});

check("默认展开：≤4 步展开，>4 步收起", () => {
  assert.equal(turnGroup.turnStartsOpen(4, { live: false }), true);
  assert.equal(turnGroup.turnStartsOpen(5, { live: false }), false);
});

check("★ 含思考不单独触发展开（否则长轮次永远折不起来）", () => {
  // 6 步的长轮次带推理，仍应收起 —— 推理在折叠体内，展开一次就能看到
  assert.equal(turnGroup.turnStartsOpen(6, { live: false }), false);
});

check("活跃轮次即使规模大也展开", () => {
  assert.equal(turnGroup.turnStartsOpen(40, { live: true }), true);
});

/* ══════════════ ② 折叠确定性 ══════════════ */

const K = disclosure.disclosureKey("turn", "u1");

check("无选择无阅读 → 用自动默认", () => {
  const st = disclosure.emptyDisclosureState();
  assert.equal(disclosure.resolveOpen(K, true, st), true);
  assert.equal(disclosure.resolveOpen(K, false, st), false);
});

check("显式选择覆盖自动默认", () => {
  let st = disclosure.emptyDisclosureState();
  st = disclosure.setChoice(st, K, false);
  assert.equal(disclosure.resolveOpen(K, true, st), false, "用户关了就不许自动开");
});

check("★ 阅读保护是瞬时的：离开后立刻回到自动默认", () => {
  let st = disclosure.emptyDisclosureState();
  st = disclosure.setReading(st, K, true);
  assert.equal(disclosure.resolveOpen(K, false, st), true, "读的时候不许关");
  st = disclosure.setReading(st, K, false);
  assert.equal(disclosure.resolveOpen(K, false, st), false, "离开后必须交还控制权");
  assert.equal(st.choices.size, 0, "阅读保护绝不能写成 choice");
});

check('★ 手动操作不能被阅读保护改写成"用户想开着"', () => {
  let st = disclosure.emptyDisclosureState();
  st = disclosure.setReading(st, K, true);
  // 用户在阅读中手动收起
  st = disclosure.setChoice(st, K, false);
  assert.equal(disclosure.resolveOpen(K, true, st), false, "显式选择优先于阅读保护");
  // 离开后仍是关闭
  st = disclosure.setReading(st, K, false);
  assert.equal(disclosure.resolveOpen(K, true, st), false);
});

check("自动默认变化不会凭空产生 choice（否则会粘滞）", () => {
  const st = disclosure.emptyDisclosureState();
  disclosure.resolveOpen(K, true, st);
  disclosure.resolveOpen(K, false, st);
  assert.equal(st.choices.size, 0);
});

check("revealRequest 幂等：同一次搜索不反复覆盖用户后来的手动关闭", () => {
  let st = disclosure.emptyDisclosureState();
  st = disclosure.revealFor(st, K, 7);
  assert.equal(disclosure.resolveOpen(K, false, st), true, "搜索命中要展开");
  st = disclosure.setChoice(st, K, false); // 用户随后关掉
  st = disclosure.revealFor(st, K, 7);     // 同一次搜索重渲染
  assert.equal(disclosure.resolveOpen(K, false, st), false, "不该把用户关掉的又掰开");
  st = disclosure.revealFor(st, K, 8);     // 新的一次搜索
  assert.equal(disclosure.resolveOpen(K, false, st), true, "新搜索应能重新展开");
});

check("key 隔离：跨轮同 id 不串（turn:u1 ≠ turn:u2）", () => {
  const K2 = disclosure.disclosureKey("turn", "u2");
  let st = disclosure.emptyDisclosureState();
  st = disclosure.setChoice(st, K, false);
  assert.equal(disclosure.resolveOpen(K2, true, st), true, "另一轮不受影响");
});

/* ══════════════ ③ 滚动意图 ══════════════ */

const TOL = scrollIntent.BOTTOM_TOLERANCE_PX;
const WIN = scrollIntent.GESTURE_WINDOW_MS;

check("★ 真实手势上翻 → 解除跟随", () => {
  const v = scrollIntent.reduceScroll({
    lastGestureAt: 1000, now: 1050, distanceFromBottom: 500, pinned: true,
  });
  assert.equal(v, "release");
});

check("★ 内容增高（无手势）→ 跟随状态不变（这是原来的 bug）", () => {
  const v = scrollIntent.reduceScroll({
    lastGestureAt: -Infinity, now: 1050, distanceFromBottom: 2000, pinned: true,
  });
  assert.equal(v, "ignore", "内容变高不算用户上翻");
});

check("手势回到底部 → 恢复跟随", () => {
  const v = scrollIntent.reduceScroll({
    lastGestureAt: 1000, now: 1050, distanceFromBottom: 0, pinned: false,
  });
  assert.equal(v, "reclaim");
});

check("手势窗口过期后的事件不再归因给用户", () => {
  const v = scrollIntent.reduceScroll({
    lastGestureAt: 1000, now: 1000 + WIN + 1, distanceFromBottom: 900, pinned: true,
  });
  assert.equal(v, "ignore");
});

check("窗口内（惯性滚动尾巴）仍归因给用户", () => {
  const v = scrollIntent.reduceScroll({
    lastGestureAt: 1000, now: 1000 + WIN - 1, distanceFromBottom: 900, pinned: true,
  });
  assert.equal(v, "release");
});

check("容差内视为到底（亚像素 DPR）", () => {
  const v = scrollIntent.reduceScroll({
    lastGestureAt: 1000, now: 1050, distanceFromBottom: TOL - 1, pinned: false,
  });
  assert.equal(v, "reclaim");
});

check("distanceFromBottom 不返回负数（flex 容器实测会小于 0）", () => {
  assert.equal(scrollIntent.distanceFromBottom({ scrollHeight: 100, scrollTop: 100, clientHeight: 50 }), 0);
});

check("手势事件只认滚轮和触摸，且不含 scroll / pointerdown", () => {
  assert.deepEqual(
    [...scrollIntent.GESTURE_EVENTS].sort(),
    ["touchmove", "touchstart", "wheel"].sort(),
  );
  assert.ok(!scrollIntent.GESTURE_EVENTS.includes("scroll"), "scroll 无法区分用户与内容增高");
  assert.ok(!scrollIntent.GESTURE_EVENTS.includes("pointerdown"), "点击折叠不能解除跟随");
});

check("上翻后的程序滚动必须直接停手，不能按高度差改 scrollTop", () => {
  const src = fs.readFileSync(path.resolve("src/useScrollFollower.ts"), "utf8");
  assert.equal(src.includes("holdReadingTop"), false);
  assert.match(src, /userScrolledAwayRef\.current\) return/);
});

check("助手正文不能把 Markdown 空行再画成空白", () => {
  const css = fs.readFileSync(path.resolve("src/styles.css"), "utf8");
  const plain = css.match(/\.message-content\.plain \{[^}]*\}/)?.[0] ?? "";
  assert.match(plain, /white-space:\s*normal/);
  assert.match(css, /\.md-body p,/);
  assert.doesNotMatch(plain, /white-space:\s*pre-wrap/);
});

check("手势监听必须等滚动容器出现后再挂", () => {
  const src = fs.readFileSync(path.resolve("src/useScrollFollower.ts"), "utf8");
  const chat = fs.readFileSync(path.resolve("src/pages/ChatPage.tsx"), "utf8");
  assert.match(src, /const el = scrollNode;/);
  assert.match(src, /\}, \[scrollNode\]\);/);
  assert.match(chat, /ref=\{follower\.bindScrollRef\}/);
  assert.doesNotMatch(
    src,
    /手势监听[\s\S]{0,500}const el = scrollRef\.current;/,
    "首页先渲染时 ref 为空，只挂一次就永远收不到上翻",
  );
});

/* ══════════════ ④ 消息级操作 ══════════════ */

const mkTurn = (userText, answerText, extra = {}) => {
  const g = turnGroup.groupTurns([
    user("u1", userText),
    ...(extra.body ?? []),
    ...(answerText ? [asst("a1", answerText)] : []),
  ]);
  return g[0];
};

check("有答案的轮次可以重新生成", () => {
  const t = mkTurn("问题", "答案");
  assert.equal(msgActions.regenerateAvailability(t, { active: false }).enabled, true);
});

check("★ 执行中的轮次不能重新生成（并给出原因）", () => {
  const t = mkTurn("问题", "答案");
  const r = msgActions.regenerateAvailability(t, { active: true });
  assert.equal(r.enabled, false);
  assert.ok(r.reason && r.reason.length > 4, "禁用必须带人话原因");
});

check("★ 没有答案的轮次不能重新生成（那是「重试」不是「重生成」）", () => {
  const t = mkTurn("问题", "", { body: [tool("t1", "bash", "ls")] });
  const r = msgActions.regenerateAvailability(t, { active: false });
  assert.equal(r.enabled, false);
  assert.ok(/没有产出答复/.test(r.reason ?? ""), r.reason);
});

check("复制只取答案，不含过程", () => {
  const t = turnGroup.groupTurns([
    user("u1", "问题"),
    think("k1", "一大段推理"),
    tool("t1", "read", "a.md"),
    asst("a1", "  答案是这个  "),
  ])[0];
  const payload = msgActions.copyPayload(t);
  assert.equal(payload, "答案是这个", "应 trim");
  assert.ok(!payload.includes("推理"), "不该包含思考");
  assert.ok(!payload.includes("a.md"), "不该包含工具");
});

check("重新生成的 prompt 是原始提问", () => {
  const t = mkTurn("  帮我看看  ", "答案");
  const plan = msgActions.regeneratePlan(t, { entryId: "e1", laterTurnCount: 0 });
  assert.equal(plan.prompt, "帮我看看");
  assert.equal(plan.entryId, "e1");
});

check("★ 最后一轮重生成不需要确认（无损）", () => {
  const t = mkTurn("问题", "答案");
  const plan = msgActions.regeneratePlan(t, { laterTurnCount: 0 });
  assert.equal(plan.needsConfirm, false, "最后一轮只是重答，弹确认是多余摩擦");
});

check("★ 会丢后续轮次时必须确认，并报出丢弃数量", () => {
  const t = mkTurn("问题", "答案");
  const plan = msgActions.regeneratePlan(t, { laterTurnCount: 3 });
  assert.equal(plan.needsConfirm, true);
  assert.equal(plan.discardedTurns, 3);
});

check("分支：没有 entryId 时禁用并说明（不许拿假 id 去 navigate）", () => {
  const r = msgActions.branchAvailability(undefined, { active: false, hasLaterTurns: true });
  assert.equal(r.enabled, false);
  assert.ok(/分叉点/.test(r.reason ?? ""), r.reason);
});

check("分支：最后一轮禁用（等价于重新生成，没有分叉价值）", () => {
  const r = msgActions.branchAvailability("e1", { active: false, hasLaterTurns: false });
  assert.equal(r.enabled, false);
  assert.ok(/最后一轮/.test(r.reason ?? ""), r.reason);
});

check("分支：执行中禁用", () => {
  const r = msgActions.branchAvailability("e1", { active: true, hasLaterTurns: true });
  assert.equal(r.enabled, false);
});

check("分支：中间轮 + 有 entryId → 可用", () => {
  const r = msgActions.branchAvailability("e1", { active: false, hasLaterTurns: true });
  assert.equal(r.enabled, true);
});

check("识别历史回填的合成块 id（h0/h12 没有真实 entry）", () => {
  assert.equal(msgActions.isSyntheticBlockId("h0"), true);
  assert.equal(msgActions.isSyntheticBlockId("h12"), true);
  assert.equal(msgActions.isSyntheticBlockId("u1"), false);
  assert.equal(msgActions.isSyntheticBlockId("1712345"), false);
});

check("laterTurnCount 边界", () => {
  assert.equal(msgActions.laterTurnCount(0, 1), 0);
  assert.equal(msgActions.laterTurnCount(0, 4), 3);
  assert.equal(msgActions.laterTurnCount(3, 4), 0);
  assert.equal(msgActions.laterTurnCount(5, 4), 0, "越界返回 0，不返回负数");
});

/* ══════════════ ⑤ 展示密度 ══════════════ */

check("密度归一：脏值回退到默认，不抛错", () => {
  assert.equal(density.normalizeDensity("nonsense"), "fully-folded");
  assert.equal(density.normalizeDensity(undefined), "fully-folded");
  assert.equal(density.normalizeDensity(null), "fully-folded");
  assert.equal(density.normalizeDensity(42), "fully-folded");
  assert.equal(density.normalizeDensity("flat"), "flat");
  assert.equal(density.normalizeDensity("command-first"), "command-first");
});

check("默认是全折叠（一轮动辄 20 次调用，先露答案）", () => {
  assert.equal(density.DEFAULT_DENSITY, "fully-folded");
});

check("只有 command-first 提命令到外层", () => {
  assert.equal(density.liftsCommands("command-first"), true);
  assert.equal(density.liftsCommands("fully-folded"), false);
  assert.equal(density.liftsCommands("flat"), false);
});

check("flat 不渲染内层分组", () => {
  assert.equal(density.usesInnerGroups("flat"), false);
  assert.equal(density.usesInnerGroups("command-first"), true);
  assert.equal(density.usesInnerGroups("fully-folded"), true);
});

const mixedBody = [
  think("k1", "想"),
  tool("t1", "edit", "a.md"),
  tool("t2", "edit", "a.md"),
  tool("t3", "bash", "npm run build"),
  tool("t4", "edit", "b.md"),
  tool("t5", "edit", "b.md"),
];

check("★ fully-folded：命令留在组内，edit 连续聚合", () => {
  const plan = density.planDensityGroups(mixedBody, "fully-folded");
  const kinds = plan.map((p) => p.kind);
  assert.ok(!kinds.includes("detached-run"), "全折叠不提命令");
  const groups = plan.filter((p) => p.kind === "edit-group");
  assert.equal(groups.length, 2, "a.md / b.md 各一组");
});

check("★ command-first：命令提到外层单独成行，其余仍聚合", () => {
  const plan = density.planDensityGroups(mixedBody, "command-first");
  const run = plan.find((p) => p.kind === "detached-run");
  assert.ok(run, "命令应被提出来");
  assert.equal(run.block.id, "t3");
  const groups = plan.filter((p) => p.kind === "edit-group");
  assert.equal(groups.length, 2, "命令打断聚合后仍是两组");
});

check("★ flat：完全不聚合，也不提命令（全部单块）", () => {
  const plan = density.planDensityGroups(mixedBody, "flat");
  assert.equal(plan.length, mixedBody.length);
  assert.ok(plan.every((p) => p.kind === "single"));
});

check("★ 三档输出顺序都与输入一致（叙事链不能断）", () => {
  for (const mode of ["flat", "command-first", "fully-folded"]) {
    const plan = density.planDensityGroups(mixedBody, mode);
    const ids = plan.flatMap((p) =>
      p.kind === "edit-group" ? p.group.map((b) => b.id) : [p.block.id],
    );
    assert.deepEqual(ids, mixedBody.map((b) => b.id), `${mode} 顺序错乱`);
  }
});

check("单个 edit 不聚合成组（一个不成组）", () => {
  const plan = density.planDensityGroups([tool("t1", "edit", "a.md")], "fully-folded");
  assert.equal(plan.length, 1);
  assert.equal(plan[0].kind, "single");
});

check("命令工具识别：bash/powershell 算，read 不算", () => {
  assert.equal(density.isRunTool("bash"), true);
  assert.equal(density.isRunTool("powershell"), true);
  assert.equal(density.isRunTool("read"), false);
  assert.equal(density.isRunTool("grep"), false);
});

check("密度元数据覆盖三档且都有说明", () => {
  assert.equal(density.DENSITY_META.length, 3);
  for (const m of density.DENSITY_META) {
    assert.ok(m.label && m.hint, `${m.id} 缺文案`);
  }
  assert.deepEqual(
    density.DENSITY_META.map((m) => m.id).sort(),
    ["command-first", "flat", "fully-folded"],
  );
});

/* ══════════════ ⑥ 压缩分界线 ══════════════ */

check("★ 压缩块永不进任何一轮的折叠体（否则分界线会被折叠吃掉）", () => {
  const blocks = [
    user("u1", "第一问"),
    tool("t1", "read", "a.md"),
    { id: "cp1", kind: "compaction", text: "上下文已压缩：8000 → 2000 tok", at: 900 },
    asst("a1", "第一答"),
    user("u2", "第二问"),
    asst("a2", "第二答"),
  ];
  const g = turnGroup.groupTurns(blocks);
  /* 压缩块必须是独立的 block 分组 */
  const standalone = g.filter((x) => x.kind === "block" && x.block.id === "cp1");
  assert.equal(standalone.length, 1, "压缩块应独立成行");
  /* 任何 turn 的 body/attached 里都不能有它 */
  for (const item of g) {
    if (item.kind !== "turn") continue;
    assert.ok(
      !item.body.some((b) => b.id === "cp1") && !item.attached.some((b) => b.id === "cp1"),
      `压缩块被收进了 ${item.turnId} 的折叠体`,
    );
  }
});

check("★ 压缩块会终结当前 turn（不把后面内容算进上一轮）", () => {
  const g = turnGroup.groupTurns([
    user("u1", "问"),
    asst("a1", "答"),
    { id: "cp1", kind: "compaction", text: "压缩", at: 900 },
    user("u2", "再问"),
    asst("a2", "再答"),
  ]);
  const kinds = g.map((x) => x.kind);
  assert.deepEqual(kinds, ["turn", "block", "turn"]);
});

check("压缩进行中不算分界（那时上下文还完整）", () => {
  const v = compaction.compactionView("上下文压缩中（手动触发）…", true);
  assert.equal(v.barrier, false);
  assert.equal(v.running, true);
});

check("★ 压缩完成后构成分界", () => {
  const v = compaction.compactionView("上下文已压缩：8000 → 2000 tok", false);
  assert.equal(v.barrier, true);
  assert.equal(v.running, false);
});

check("压缩标题指向「以上内容」（让用户知道分界在哪）", () => {
  const v = compaction.compactionView("上下文已压缩：8000 → 2000 tok", false);
  assert.ok(/以上内容/.test(v.title), v.title);
  assert.ok(/8000/.test(v.detail) && /2000/.test(v.detail), v.detail);
  assert.ok(/省下 6000/.test(v.detail), v.detail);
});

check("压缩原因翻译成人话", () => {
  assert.equal(compaction.reasonLabel("manual"), "手动触发");
  assert.equal(compaction.reasonLabel("threshold"), "接近上限");
  assert.ok(compaction.reasonLabel("whatever").length > 0, "未知原因也要有兜底文案");
});

check("没有 token 数字时 detail 为空，不显示残缺的「→」", () => {
  const v = compaction.compactionView("上下文已压缩（手动触发）", false);
  assert.equal(v.detail, "", `detail="${v.detail}"`);
});

/* ══════════════ ⑦ 会话内搜索 ══════════════ */

const sTurns = turnGroup.groupTurns([
  user("u1", "帮我看看 npm run build 为什么失败"),
  think("k1", "思考里也提到了 build 这个词"),
  tool("t1", "bash", "npm run build", { result: "EPIPE: 命令被沙箱拦截" }),
  asst("a1", "原因是 safe-delete shim 拦截了清 dist 的操作"),
  user("u2", "那怎么修"),
  asst("a2", "改 vite.config.ts 即可"),
]);

check("★ 搜提问能命中", () => {
  const hits = search.searchConversation(sTurns, "为什么失败");
  assert.ok(hits.some((h) => h.where === "question"), JSON.stringify(hits.map((h) => h.where)));
});

check("★ 搜答复能命中", () => {
  const hits = search.searchConversation(sTurns, "safe-delete");
  assert.ok(hits.some((h) => h.where === "answer"));
});

check("★ 搜工具输出能命中（报错只在结果里，这是关键）", () => {
  const hits = search.searchConversation(sTurns, "EPIPE");
  const tool = hits.find((h) => h.where === "tool");
  assert.ok(tool, "EPIPE 只出现在工具结果里，必须能搜到");
  assert.equal(tool.blockId, "t1");
});

check("★ 搜工具命令参数能命中", () => {
  const hits = search.searchConversation(sTurns, "npm run build");
  assert.ok(hits.some((h) => h.where === "tool" || h.where === "question"));
});

check("★ 默认不搜思考（草稿噪音大）", () => {
  const hits = search.searchConversation(sTurns, "思考里也提到");
  assert.equal(hits.length, 0, JSON.stringify(hits));
});

check("打开「含思考」后能搜到思考", () => {
  const hits = search.searchConversation(sTurns, "思考里也提到", { includeThinking: true });
  assert.ok(hits.some((h) => h.where === "thinking"));
});

check("空查询返回空（清空是退出搜索，不是看目录）", () => {
  assert.equal(search.searchConversation(sTurns, "").length, 0);
  assert.equal(search.searchConversation(sTurns, "   ").length, 0);
});

check("命中带 turnId（供滚动定位并展开那一轮）", () => {
  const hits = search.searchConversation(sTurns, "safe-delete");
  assert.equal(hits[0].turnId, "u1");
});

check("片段含命中点且偏移正确（高亮不能错位）", () => {
  const hits = search.searchConversation(sTurns, "EPIPE");
  const h = hits[0];
  const marked = h.snippet.slice(h.matchStart, h.matchStart + h.matchLength);
  assert.equal(marked, "EPIPE", `高亮取到「${marked}」`);
});

check("同一块多处命中都要列出", () => {
  const hits = search.searchConversation(
    turnGroup.groupTurns([user("u1", "a a a"), asst("a1", "x")]),
    "a",
  );
  assert.ok(hits.length >= 3, `hits=${hits.length}`);
});

check("结果上限生效（防超长会话渲染上千条）", () => {
  const many = turnGroup.groupTurns([user("u1", "a ".repeat(400)), asst("a1", "x")]);
  const hits = search.searchConversation(many, "a", { limit: 5 });
  assert.equal(hits.length, 5);
});

check("大小写不敏感默认，可切换", () => {
  const t = turnGroup.groupTurns([user("u1", "EPIPE"), asst("a1", "x")]);
  assert.equal(search.searchConversation(t, "epipe").length, 1, "默认不区分大小写");
  assert.equal(search.searchConversation(t, "epipe", { caseSensitive: true }).length, 0);
});

/* ══════════════ ⑧ 有界挂载窗口 ══════════════ */

const manyTurns = (n) => {
  const blocks = [];
  for (let i = 0; i < n; i += 1) {
    blocks.push(user(`u${i}`, `问题 ${i}`, 1000 + i * 10));
    blocks.push(asst(`a${i}`, `回答 ${i}`, 1000 + i * 10 + 1));
  }
  return turnGroup.groupTurns(blocks);
};

check("会话短于窗口时全量渲染，不做裁剪", () => {
  const r = win.trimWindow(manyTurns(5), 40);
  assert.equal(r.hiddenTurns, 0);
  /* 5 轮 → 5 个 turn 分组（user 和 asst 合并成一轮，不是两块） */
  assert.equal(r.groups.length, 5, `groups=${r.groups.length}`);
  assert.ok(r.groups.every((g) => g.kind === "turn"));
});

check("★ 超长会话只保留最近 N 轮", () => {
  const r = win.trimWindow(manyTurns(100), 40);
  assert.equal(r.hiddenTurns, 60);
  assert.equal(r.groups.filter((g) => g.kind === "turn").length, 40);
});

check("★ 窗口必须包含最后一个 turn（最新那轮在底部）", () => {
  const r = win.trimWindow(manyTurns(100), 40);
  const last = r.groups[r.groups.length - 1];
  assert.equal(last.kind, "turn");
  assert.equal(last.turnId, "u99");
});

check("★ 窗口边界落在轮与轮之间（不劈开一轮）", () => {
  const r = win.trimWindow(manyTurns(100), 40);
  const first = r.groups[0];
  assert.equal(first.kind, "turn", "第一块应是 turn，不是半截过程");
  /* 每个 turn 都带自己的答案，说明没被劈开 */
  for (const g of r.groups) {
    if (g.kind !== "turn") continue;
    assert.ok(g.user && g.answer, `turn ${g.turnId} 结构不完整`);
  }
});

check("★ 窗口保留中间的压缩分界块（否则用户不知道哪里被摘要过）", () => {
  const blocks = [];
  for (let i = 0; i < 50; i += 1) {
    blocks.push(user(`u${i}`, `问 ${i}`, 1000 + i * 10));
    blocks.push(asst(`a${i}`, `答 ${i}`, 1000 + i * 10 + 1));
    if (i === 45) blocks.push({ id: "cp", kind: "compaction", text: "压缩", at: 2000 });
  }
  const r = win.trimWindow(turnGroup.groupTurns(blocks), 10);
  assert.ok(r.groups.some((g) => g.kind === "block" && g.block.id === "cp"),
    "窗口内的压缩块不能被丢掉");
});

check("canLoadMore：有隐藏轮次才提示", () => {
  assert.equal(win.canLoadMore(0), false, "全都在窗口里就别显示加载按钮");
  assert.equal(win.canLoadMore(5), true);
});

check("★ 窗口按固定步长增长，不翻倍（翻倍会把性能问题带回来）", () => {
  assert.equal(win.nextWindowSize(40), 70);
  assert.equal(win.nextWindowSize(70), 100);
  assert.ok(win.nextWindowSize(400) === 430, "已很大的窗口也只加一个步长");
});

check("向上加载的滚动补偿：插入内容后要把 scrollTop 推高同样差值", () => {
  assert.equal(win.scrollCompensation(3000, 5000), 2000);
  assert.equal(win.scrollCompensation(3000, 3000), 0, "高度没变就不补偿");
  assert.equal(win.scrollCompensation(5000, 3000), 0, "变矮不能返回负数");
});

check("窗口默认值与步长都是正数且步长小于默认值", () => {
  assert.ok(win.DEFAULT_WINDOW_TURNS > 0);
  assert.ok(win.WINDOW_STEP_TURNS > 0);
});

/* ══════════════ ⑨ 回答队列 ══════════════ */

check("空闲时入队成功", () => {
  const r = queueMod.enqueue([], "看下 X", "q1", 1000);
  assert.equal(r.ok, true);
  assert.equal(r.queue.length, 1);
  assert.equal(r.queue[0].text, "看下 X");
});

check("空消息不入队，且不报错（回车按空不该弹提示）", () => {
  const r = queueMod.enqueue([], "   ", "q1", 1000);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "", "空消息的理由为空 → 调用方静默忽略");
});

check("★ 队列有上限，超了明确告知（不静默丢弃）", () => {
  let q = [];
  for (let i = 0; i < queueMod.MAX_QUEUE; i += 1) {
    q = queueMod.enqueue(q, `m${i}`, `q${i}`, 1000).queue;
  }
  assert.equal(q.length, queueMod.MAX_QUEUE);
  const r = queueMod.enqueue(q, "溢出", "qx", 1000);
  assert.equal(r.ok, false);
  assert.ok(/最多排队/.test(r.reason), r.reason);
});

check("★ 自动发送的判据：流式中不发", () => {
  assert.equal(queueMod.shouldAutoSend({ streaming: true, queueLength: 2, aborted: false }), false);
});

check("★ 自动发送的判据：空队列不发", () => {
  assert.equal(queueMod.shouldAutoSend({ streaming: false, queueLength: 0, aborted: false }), false);
});

check("★ 用户中止后不自动发（否则中止就白按了）", () => {
  assert.equal(
    queueMod.shouldAutoSend({ streaming: false, queueLength: 2, aborted: true }),
    false,
    "中止的意思是停下来，不能立刻自动发下一条",
  );
});

check("空闲 + 有货 + 非中止 → 自动发送", () => {
  assert.equal(queueMod.shouldAutoSend({ streaming: false, queueLength: 1, aborted: false }), true);
});

check("★ takeNext 一次只取一条（不合并成一轮）", () => {
  const q = [
    { id: "a", text: "一", queuedAt: 1 },
    { id: "b", text: "二", queuedAt: 2 },
  ];
  const { next, rest } = queueMod.takeNext(q);
  assert.equal(next.text, "一");
  assert.equal(rest.length, 1);
  assert.equal(rest[0].text, "二");
});

check("takeNext 空队列返回 null", () => {
  const { next, rest } = queueMod.takeNext([]);
  assert.equal(next, null);
  assert.equal(rest.length, 0);
});

check("撤销单条按 id，其余保持顺序", () => {
  const q = [
    { id: "a", text: "一", queuedAt: 1 },
    { id: "b", text: "二", queuedAt: 2 },
    { id: "c", text: "三", queuedAt: 3 },
  ];
  const r = queueMod.dequeue(q, "b");
  assert.deepEqual(r.map((m) => m.id), ["a", "c"]);
  assert.equal(q.length, 3, "不能原地改");
});

check("排队时长文案分档", () => {
  assert.equal(queueMod.queueAgeLabel(1000, 2000), "刚排队");
  assert.ok(/排队 30s/.test(queueMod.queueAgeLabel(0, 30_000)));
  assert.ok(/1 分钟/.test(queueMod.queueAgeLabel(0, 70_000)));
});

/* ══════════════ ⑩ 草稿持久化 ══════════════ */

check("★ 只有「已发出」才清草稿", () => {
  assert.equal(draftMod.shouldClearDraft("sent"), true);
  assert.equal(draftMod.shouldClearDraft("switched"), false, "切会话不能清（各存各的）");
  assert.equal(draftMod.shouldClearDraft("failed"), false, "发送失败必须留");
  assert.equal(draftMod.shouldClearDraft("typing"), false);
});

check("★ 发送失败后恢复草稿（用户打的字不能丢）", () => {
  assert.equal(draftMod.restoreAfterFailure("复杂提示词", ""), "复杂提示词");
});

check("★ 失败恢复不覆盖用户正在写的新内容", () => {
  assert.equal(
    draftMod.restoreAfterFailure("旧草稿", "我正在写新的"),
    "我正在写新的",
    "覆盖等于删掉他刚打的字",
  );
});

check("纯空白草稿不值得恢复（否则输入框看起来有内容）", () => {
  assert.equal(draftMod.isRestorableDraft("   \n "), false);
  assert.equal(draftMod.isRestorableDraft("有字"), true);
});

check("草稿长度有上限（防误粘贴超大文本撑爆存储）", () => {
  assert.ok(draftMod.MAX_DRAFT_CHARS > 1000);
});

/* ══════════════ ⑪ @ 文件候选排序 ══════════════ */

const tree = [
  "src/components/AppShell/index.tsx",
  "src/app.ts",
  "src/AppRouter.tsx",
  "src/pages/ChatPage.tsx",
  "src/components/MyChatBox.tsx",
  "README.md",
];

check("★ 文件名命中排在路径命中之前", () => {
  const r = fileCand.rankFileCandidates(tree, "app");
  assert.equal(r[0].path, "src/app.ts", `实际第一是 ${r[0].path}`);
  /* AppShell 是路径里含 app，应该排后面 */
  const shell = r.findIndex((x) => x.path.includes("AppShell"));
  assert.ok(shell > 0, "AppShell 不该排第一");
});

check("★ 前缀命中排在中间命中之前", () => {
  const r = fileCand.rankFileCandidates(tree, "chat");
  assert.equal(r[0].path, "src/pages/ChatPage.tsx", `实际第一是 ${r[0].path}`);
  const mid = r.findIndex((x) => x.base === "MyChatBox.tsx");
  assert.ok(mid > 0, "MyChat 是中间命中，应排在 ChatPage 后面");
});

check("★ 同类命中时短路径优先（主文件更可能被找）", () => {
  const r = fileCand.rankFileCandidates(
    ["src/a/b/c/App.tsx", "src/App.tsx"],
    "app",
  );
  assert.equal(r[0].path, "src/App.tsx");
});

check("不匹配的完全排除", () => {
  const r = fileCand.rankFileCandidates(tree, "zzzz");
  assert.equal(r.length, 0);
});

check("空查询返回全部（按路径长度升序）", () => {
  const r = fileCand.rankFileCandidates(tree, "");
  assert.equal(r.length, tree.length);
  assert.equal(r[0].path, "README.md", "最短路径在最前");
});

check("大小写不敏感但输出保留原样", () => {
  const r = fileCand.rankFileCandidates(["src/ChatPage.tsx"], "chatpage");
  assert.equal(r.length, 1);
  assert.equal(r[0].path, "src/ChatPage.tsx", "不能返回小写化路径");
});

check("结果稳定：同样输入顺序一致", () => {
  const a = fileCand.rankFileCandidates(tree, "a").map((x) => x.path);
  const b = fileCand.rankFileCandidates(tree, "a").map((x) => x.path);
  assert.deepEqual(a, b);
});

check("limit 生效且能算出被截掉多少", () => {
  const many = Array.from({ length: 100 }, (_, i) => `src/f${i}.ts`);
  const r = fileCand.rankFileCandidates(many, "f", 10);
  assert.equal(r.length, 10);
  assert.equal(fileCand.hiddenCandidateCount(many, "f", 10), 90);
});

check("basename 提取兼容 / 与 \\\\", () => {
  assert.equal(fileCand.baseName("src/a/b.ts"), "b.ts");
  assert.equal(fileCand.baseName("src\\\\a\\\\b.ts"), "b.ts");
  assert.equal(fileCand.baseName("no-slash.ts"), "no-slash.ts");
});

check("命中类别标注正确（供 UI 决定是否补目录提示）", () => {
  const r = fileCand.rankFileCandidates(tree, "chatpage");
  assert.equal(r[0].hitIn, "base");
  assert.equal(r[0].base, "ChatPage.tsx");
});

/* ══════════════ ⑫ diff 解析 ══════════════ */

const sampleDiff = `diff --git a/src/app.ts b/src/app.ts
index 3f2a1b..8b1c2d 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,4 +1,5 @@ function main() {
 import x from "x";
-const a = 1;
+const a = 2;
+const b = 3;
 export default a;
`;

check("★ 解析出 hunk 与文件", () => {
  const r = diffParse.parseDiff(sampleDiff);
  assert.equal(r.files.length, 1);
  assert.equal(r.files[0], "src/app.ts");
  assert.equal(r.hunks.length, 1);
});

check("★ 增删行分类正确", () => {
  const r = diffParse.parseDiff(sampleDiff);
  const kinds = r.hunks[0].lines.map((l) => l.kind);
  assert.deepEqual(kinds, ["context", "del", "add", "add", "context"]);
});

check("★ 计数与主进程口径一致（+2 −1，不含 +++/--- 头）", () => {
  const r = diffParse.parseDiff(sampleDiff);
  const c = diffParse.countDiffLines(r.hunks);
  assert.equal(c.added, 2, `added=${c.added}`);
  assert.equal(c.removed, 1, `removed=${c.removed}`);
});

check("★ 头部噪声被丢弃（diff --git / index / --- / +++）", () => {
  const r = diffParse.parseDiff(sampleDiff);
  const all = r.hunks[0].lines.map((l) => l.text).join("\n");
  assert.ok(!all.includes("diff --git"), "不该包含 diff --git");
  assert.ok(!all.includes("index 3f2a"), "不该包含 index 行");
});

check("行号递增正确（旧号只给非新增，新号只给非删除）", () => {
  const r = diffParse.parseDiff(sampleDiff);
  const del = r.hunks[0].lines.find((l) => l.kind === "del");
  assert.equal(del.oldNo, 2, `旧号=${del.oldNo}`);
  assert.equal(del.newNo, undefined, "删除行不该有新行号");
  const add = r.hunks[0].lines.filter((l) => l.kind === "add");
  assert.equal(add[0].newNo, 2);
  assert.equal(add[1].newNo, 3);
});

check("hunk 上下文提示被提取（函数签名）", () => {
  const r = diffParse.parseDiff(sampleDiff);
  assert.ok(/function main/.test(r.hunks[0].context), r.hunks[0].context);
});

check("多 hunk 分别成段", () => {
  const two = `${sampleDiff}@@ -20,3 +21,3 @@ other() {
 a
-b
+c
 d
`;
  const r = diffParse.parseDiff(two);
  assert.equal(r.hunks.length, 2);
});

check("★ 全是上下文的 diff 不值得展示（避免'点了没反应'）", () => {
  const noop = `--- a/x
+++ b/x
@@ -1,2 +1,2 @@
 a
 b
`;
  const r = diffParse.parseDiff(noop);
  assert.equal(diffParse.hasRealChanges(r.hunks), false);
});

check("有增删才值得展示", () => {
  const r = diffParse.parseDiff(sampleDiff);
  assert.equal(diffParse.hasRealChanges(r.hunks), true);
});

check("\\ No newline 提示不当成内容行", () => {
  const d = `--- a/x
+++ b/x
@@ -1 +1 @@
-a
\\ No newline at end of file
+b
`;
  const r = diffParse.parseDiff(d);
  const texts = r.hunks[0].lines.map((l) => l.text);
  assert.ok(!texts.some((t) => t.includes("No newline")), JSON.stringify(texts));
});

check("空 diff / 垃圾输入不抛错", () => {
  assert.equal(diffParse.parseDiff("").hunks.length, 0);
  assert.equal(diffParse.parseDiff("随便一段不是 diff 的字").hunks.length, 0);
});

check("摘要含增删数与该数", () => {
  const r = diffParse.parseDiff(sampleDiff);
  const s = diffParse.diffSummary(r.hunks);
  assert.equal(s.added, 2);
  assert.equal(s.removed, 1);
  assert.equal(s.hunks, 1);
});

/* ══════════════ ⑬ Markdown URL 安全 ══════════════ */

check("★ javascript: 链接必须被拦（这是现存风险，不是潜在）", () => {
  assert.equal(mdSafety.isSafeUrl("javascript:alert(1)"), false);
  assert.equal(mdSafety.safeUrlTransform("javascript:alert(1)"), "");
});

check("★ 大小写变体也要拦", () => {
  assert.equal(mdSafety.isSafeUrl("JaVaScRiPt:alert(1)"), false);
  assert.equal(mdSafety.isSafeUrl("JAVASCRIPT:alert(1)"), false);
});

check("★ 控制字符绕过要拦（java\\tscript:）", () => {
  assert.equal(mdSafety.isSafeUrl("java\tscript:alert(1)"), false);
  assert.equal(mdSafety.isSafeUrl("java\nscript:alert(1)"), false);
  assert.equal(mdSafety.isSafeUrl("java\u0000script:alert(1)"), false);
});

check("★ data: 要拦（data:text/html 会执行）", () => {
  assert.equal(mdSafety.isSafeUrl("data:text/html;base64,PHNjcmlwdD4="), false);
});

check("★ vbscript: / file: / blob: 都拦", () => {
  assert.equal(mdSafety.isSafeUrl("vbscript:msgbox(1)"), false);
  assert.equal(mdSafety.isSafeUrl("file:///etc/passwd"), false);
  assert.equal(mdSafety.isSafeUrl("blob:https://x/y"), false);
});

check("正常协议放行", () => {
  assert.equal(mdSafety.isSafeUrl("https://example.com/a"), true);
  assert.equal(mdSafety.isSafeUrl("http://example.com"), true);
  assert.equal(mdSafety.isSafeUrl("mailto:a@b.com"), true);
  assert.equal(mdSafety.isSafeUrl("tel:+8610000"), true);
});

check("★ 相对路径全部放行（拦掉会让正常链接失效）", () => {
  assert.equal(mdSafety.isSafeUrl("./docs/a.md"), true);
  assert.equal(mdSafety.isSafeUrl("/api/x"), true);
  assert.equal(mdSafety.isSafeUrl("#section"), true);
  assert.equal(mdSafety.isSafeUrl("?q=1"), true);
  assert.equal(mdSafety.isSafeUrl("a/b/c.md"), true);
});

check("相对路径里带冒号不被误判成协议（./a:b/c）", () => {
  assert.equal(mdSafety.isSafeUrl("./a:b/c"), true, "这是相对路径，不是协议");
});

check("空 URL 不放行", () => {
  assert.equal(mdSafety.isSafeUrl(""), false);
  assert.equal(mdSafety.isSafeUrl("   "), false);
});

check("★ safeUrlTransform 对危险链接返回空串（保留文字、消除点击）", () => {
  assert.equal(mdSafety.safeUrlTransform("javascript:x"), "");
  assert.equal(mdSafety.safeUrlTransform("https://ok"), "https://ok");
});

check("★ 判定是否可安全引入 raw HTML", () => {
  assert.equal(mdSafety.canEnableRawHtml(false), false, "没有 sanitize 就不许开 raw");
  assert.equal(mdSafety.canEnableRawHtml(true), true);
});

check("能识别含有原始 HTML 的文本（评估需求真伪用）", () => {
  assert.equal(mdSafety.containsRawHtml("<div class='x'>hi</div>"), true);
  assert.equal(mdSafety.containsRawHtml("纯文本，没有标签"), false);
});

/* ══════════════ ⑭ 输入历史 ══════════════ */

check("记历史：最新的在前", () => {
  const h = historyMod.pushHistory([], "第一条");
  assert.deepEqual(h, ["第一条"]);
});

check("★ 相邻重复不记（连续重试同一句）", () => {
  const h = historyMod.pushHistory(["同一句"], "同一句");
  assert.equal(h.length, 1, "不该多出一条");
});

check("★ 非相邻的相同内容要记（隔了几条又是它，语境不同）", () => {
  /* 最新是 b，a 在更早 —— 不相邻，所以 a 应该被重新记到最前 */
  const h = historyMod.pushHistory(["b", "a"], "a");
  assert.deepEqual(h, ["a", "b", "a"], `实际 ${JSON.stringify(h)}`);
});

check("空内容不记", () => {
  assert.deepEqual(historyMod.pushHistory(["a"], "   "), ["a"]);
});

check("历史有上限", () => {
  let h = [];
  for (let i = 0; i < historyMod.MAX_HISTORY + 10; i += 1) h = historyMod.pushHistory(h, `m${i}`);
  assert.equal(h.length, historyMod.MAX_HISTORY);
});

check("★ ↑ 第一次按下时保存草稿", () => {
  const r = historyMod.goOlder(["上一条"], historyMod.EMPTY_CURSOR, "我正在写的");
  assert.equal(r.text, "上一条");
  assert.equal(r.cursor.draft, "我正在写的", "草稿必须存下来");
});

check("★ 继续按 ↑ 不覆盖草稿（否则自己写的就没了）", () => {
  const a = historyMod.goOlder(["二", "一"], historyMod.EMPTY_CURSOR, "我的草稿");
  const b = historyMod.goOlder(["二", "一"], a.cursor, "二的内容");
  assert.equal(b.text, "一");
  assert.equal(b.cursor.draft, "我的草稿", `draft=${b.cursor.draft}`);
});

check("★ ↓ 回到开头时把草稿还回来", () => {
  const a = historyMod.goOlder(["上一条"], historyMod.EMPTY_CURSOR, "我的草稿");
  const b = historyMod.goNewer(["上一条"], a.cursor);
  assert.equal(b.text, "我的草稿");
  assert.equal(b.cursor.pos, -1);
});

check("没有更早历史时返回 null（保持原样）", () => {
  assert.equal(historyMod.goOlder([], historyMod.EMPTY_CURSOR, "x"), null);
  const r = historyMod.goOlder(["only"], historyMod.EMPTY_CURSOR, "");
  assert.equal(historyMod.goOlder(["only"], r.cursor, ""), null);
});

check("没在浏览时按 ↓ 返回 null（不该吞掉正常的下移光标）", () => {
  assert.equal(historyMod.goNewer(["a"], historyMod.EMPTY_CURSOR), null);
});

check("★ 光标在第一行行首才允许 ↑ 取历史", () => {
  assert.equal(historyMod.atFirstLineStart("单行", 0), true);
  assert.equal(historyMod.atFirstLineStart("多行\n第二行", 0), true, "第一行行首可以");
  assert.equal(historyMod.atFirstLineStart("多行\n第二行", 8), false, "在第二行，↑ 该移光标");
  assert.equal(historyMod.atFirstLineStart("abc", 2), false, "行中不该触发");
});

check("★ 光标在最后一行行尾才允许 ↓", () => {
  assert.equal(historyMod.atLastLineEnd("单行", 2), true);
  assert.equal(historyMod.atLastLineEnd("第一行\n第二行", 3), false, "在中间行不该触发");
  assert.equal(historyMod.atLastLineEnd("第一行\n第二行", 8), true);
});

check("发送后游标归零（否则下次 ↑ 会漏掉最新一条）", () => {
  assert.equal(historyMod.resetCursor().pos, -1);
});

/* ══════════════ ⑮ 粘贴图片 ══════════════ */

check("★ 有 path 的当普通文件（最省事，不用落盘）", () => {
  const r = pasteMod.classifyPaste({ mime: "image/png", hasPath: true, size: 100 });
  assert.equal(r.kind, "file");
});

check("★ 截图（无 path + 图片 MIME）要走落盘", () => {
  const r = pasteMod.classifyPaste({ mime: "image/png", hasPath: false, size: 100 });
  assert.equal(r.kind, "image");
  assert.equal(r.ext, "png");
});

check("★ 这一条是关键：截图原来会被静默丢弃", () => {
  /**
   * `filePathOf` 只读 `file.path`，截图没有 path → 返回空串 →
   * `filter(Boolean)` 丢掉 → 用户粘了图什么都没发生。
   * 现在它必须被判成 image 而不是被丢。
   */
  const r = pasteMod.classifyPaste({ mime: "image/png", hasPath: false, size: 2048 });
  assert.notEqual(r.kind, "text", "截图不能被当成纯文本");
});

check("常见图片格式都认", () => {
  for (const [mime, ext] of [
    ["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"],
    ["image/webp", "webp"], ["image/bmp", "bmp"],
  ]) {
    const r = pasteMod.classifyPaste({ mime, hasPath: false, size: 100 });
    assert.equal(r.kind, "image", mime);
    assert.equal(r.ext, ext, mime);
  }
});

check("★ 超限图片明确拒绝并说清原因（不静默失败）", () => {
  const r = pasteMod.classifyPaste({
    mime: "image/png", hasPath: false, size: pasteMod.MAX_IMAGE_BYTES + 1,
  });
  assert.equal(r.kind, "reject");
  assert.ok(/上限/.test(r.reason), r.reason);
});

check("空图片拒绝（可能没真读到内容）", () => {
  const r = pasteMod.classifyPaste({ mime: "image/png", hasPath: false, size: 0 });
  assert.equal(r.kind, "reject");
});

check("不认识的图片类型明确说不支持", () => {
  const r = pasteMod.classifyPaste({ mime: "image/tiff", hasPath: false, size: 100 });
  assert.equal(r.kind, "reject");
  assert.ok(/不支持/.test(r.reason), r.reason);
});

check("纯文本不拦（交给浏览器默认行为）", () => {
  const r = pasteMod.classifyPaste({ mime: "text/plain", hasPath: false, size: 10 });
  assert.equal(r.kind, "text");
});

check("多个粘贴项：接受的与拒绝的分开汇总", () => {
  const r = pasteMod.summarizePaste([
    { mime: "image/png", hasPath: false, size: 100 },
    { mime: "image/png", hasPath: false, size: pasteMod.MAX_IMAGE_BYTES + 1 },
  ]);
  assert.equal(r.accepted.length, 1);
  assert.equal(r.rejects.length, 1);
});

check("临时文件名带时间戳、无空格无中文（要进 shell 和工具参数）", () => {
  const n = pasteMod.pastedImageName(1792938000000, "png");
  assert.equal(n, "paste-1792938000000.png");
  assert.ok(!/[\s\u4e00-\u9fa5]/.test(n), n);
});

check("同毫秒多张用 index 区分", () => {
  const a = pasteMod.pastedImageName(1000, "png", 0);
  const b = pasteMod.pastedImageName(1000, "png", 1);
  assert.notEqual(a, b);
});

check("只有图片路径才尝试缩略图", () => {
  assert.equal(pasteMod.isPreviewableImage("/tmp/paste-1.png"), true);
  assert.equal(pasteMod.isPreviewableImage("/tmp/a.md"), false);
  assert.equal(pasteMod.isPreviewableImage("relative.png"), false, "没目录的不当本地图");
});

/* ══════════════ ⑯ 计划清单 ══════════════ */

check("★ 认得有序列表", () => {
  const r = planMod.extractPlan("1. 读取配置\n2. 修改代码\n3. 跑测试");
  assert.equal(r.steps.length, 3);
  assert.equal(r.steps[0].text, "读取配置");
  assert.equal(r.confident, true);
});

check("★ 认得无序列表", () => {
  const r = planMod.extractPlan("- 读文件\n- 改文件");
  assert.equal(r.steps.length, 2);
});

check("★ 认得已勾选状态", () => {
  const r = planMod.extractPlan("- [x] 已完成的事\n- [ ] 待办的事");
  assert.equal(r.steps[0].done, true);
  assert.equal(r.steps[1].done, false);
});

check("★ 认得标题式步骤（第 N 步 / Step N）", () => {
  const r = planMod.extractPlan("## 第 1 步：读配置\n### 2. 改代码");
  assert.equal(r.steps.length, 2);
  assert.equal(r.steps[0].text, "第 1 步：读配置");
});

check("★ 普通章节标题不算步骤（噪音）", () => {
  const r = planMod.extractPlan("## 概览\n## 风险\n正文一段话");
  assert.equal(r.steps.length, 0, "章节名不是步骤");
});

check("★ 代码块里的列表不算步骤", () => {
  const r = planMod.extractPlan("计划：\n```sql\n1. select a\n2. select b\n```\n1. 真的步骤\n2. 第二步");
  assert.equal(r.steps.length, 2, `steps=${r.steps.length}`);
});

check("小数不被当步骤（3.14）", () => {
  assert.equal(planMod.matchStep("3.14 是圆周率"), null);
});

check("★ 只有 1 步不算可信计划（否则出现只有一格的面板）", () => {
  const r = planMod.extractPlan("1. 只有一步");
  assert.equal(r.confident, false);
});

check("剥掉粗体与行内代码标记", () => {
  const r = planMod.extractPlan("1. **读取** `config.ts`\n2. 修改");
  assert.equal(r.steps[0].text, "读取 config.ts");
});

check("步骤有稳定 key（文本改了也不串）", () => {
  const r = planMod.extractPlan("1. a\n2. b");
  assert.deepEqual(r.steps.map((s) => s.key), ["s0", "s1"]);
});

check("步骤数有上限", () => {
  const md = Array.from({ length: 40 }, (_, i) => `${i + 1}. 步骤 ${i}`).join("\n");
  assert.equal(planMod.extractPlan(md).steps.length, planMod.MAX_PLAN_STEPS);
});

check("★ 手动勾选能覆盖推断结果", () => {
  const steps = planMod.extractPlan("1. a\n2. b").steps;
  const t = planMod.toggleStep(steps, "s0");
  assert.equal(t[0].done, true);
  assert.equal(t[1].done, false);
  /* 再点一次取消 */
  assert.equal(planMod.toggleStep(t, "s0")[0].done, false);
});

check("进度摘要正确", () => {
  const steps = [
    { text: "a", done: true, key: "s0" },
    { text: "b", done: false, key: "s1" },
  ];
  const s = planMod.planSummary(steps);
  assert.equal(s.done, 1);
  assert.equal(s.total, 2);
  assert.equal(s.label, "1/2 完成");
});

check("looksLikePlan 与 extractPlan.confident 一致", () => {
  assert.equal(planMod.looksLikePlan("1. a\n2. b"), true);
  assert.equal(planMod.looksLikePlan("就是一句话"), false);
});

/* ══════════════ ⑮ 目标模式（Goal mode） ══════════════ */

check("parseGoalDraft：精确切分", () => {
  const g = goalMod.parseGoalDraft("第一行目标\n第二行继续\n1. 标准一\n2. 标准二\n3. [x] 旧勾选忽略");
  assert.equal(g.objective, "第一行目标\n第二行继续");
  assert.deepEqual(g.criteria, ["标准一", "标准二", "旧勾选忽略"]);
});

check("parseGoalDraft：没有列表项时标准为空（那是普通描述）", () => {
  const g = goalMod.parseGoalDraft("就一大段话\n没有列表");
  assert.equal(g.objective, "就一大段话\n没有列表");
  assert.deepEqual(g.criteria, []);
});

check("parseGoalDraft：* 与 - [ ] 形态都认，空列表项丢弃", () => {
  const g = goalMod.parseGoalDraft("目标\n* 星号项\n- [ ] 勾选框\n- \n- 真实项");
  assert.deepEqual(g.criteria, ["星号项", "勾选框", "真实项"]);
});

check("isValidGoal：没目标 / 没标准都要拦，且说得出原因", () => {
  assert.equal(goalMod.isValidGoal({ objective: "", criteria: ["a"] }).ok, false);
  assert.equal(goalMod.isValidGoal({ objective: "x", criteria: [] }).ok, false);
  assert.equal(goalMod.isValidGoal({ objective: "x", criteria: ["  ", ""] }).ok, false);
  assert.equal(goalMod.isValidGoal({ objective: "x", criteria: ["a"] }).ok, true);
  /* 原因必须非空——静默拒绝会让用户以为点了没反应 */
  assert.ok(goalMod.isValidGoal({ objective: "x", criteria: [] }).reason);
});

check("formatGoalPrompt：含目标、编号标准、附件与验收块格式要求", () => {
  const p = goalMod.formatGoalPrompt("修好构建", ["退出码 0", "无 warning"], ["/tmp/a.ts"]);
  assert.ok(p.includes("目标：\n修好构建"));
  assert.ok(p.includes("1. 退出码 0"));
  assert.ok(p.includes("2. 无 warning"));
  assert.ok(p.includes("/tmp/a.ts"));
  /* 验收块头 + 勾选语法必须写进去，否则解析端没有契约可依 */
  assert.ok(p.includes("[验收]"));
  assert.ok(p.includes("- [x]"));
  assert.ok(p.includes("- [ ]"));
});

check("parseVerdicts：全过的验收块", () => {
  const s = goalMod.parseVerdicts("做完了。\n\n[验收]\n- [x] 标准一\n- [x] 标准二", ["标准一", "标准二"]);
  assert.deepEqual(s, ["met", "met"]);
});

check("parseVerdicts：混合状态逐条对", () => {
  const s = goalMod.parseVerdicts("[验收]\n- [x] 甲\n- [ ] 乙\n- [x] 丙", ["甲", "乙", "丙"]);
  assert.deepEqual(s, ["met", "unmet", "met"]);
});

check("★ parseVerdicts：标准可重排——按文本匹配不按行号", () => {
  /* 提示词说了"顺序不限"。按行号对会把重排误判成全部未达标 */
  const s = goalMod.parseVerdicts("[验收]\n- [x] 丙\n- [ ] 甲\n- [x] 乙", ["甲", "乙", "丙"]);
  assert.deepEqual(s, ["unmet", "met", "met"]);
});

check("parseVerdicts：认 numbered 与 * 形态、[X] 大写", () => {
  const s = goalMod.parseVerdicts("[验收]\n1. [X] 甲\n* [x] 乙", ["甲", "乙"]);
  assert.deepEqual(s, ["met", "met"]);
});

check("★ parseVerdicts：没验收块 → 全部待定，不算未达标", () => {
  const s = goalMod.parseVerdicts("我做完了，应该都满足。", ["甲", "乙"]);
  assert.deepEqual(s, ["unknown", "unknown"]);
});

check("parseVerdicts：块里没提某条 → 那条待定，不影响其他", () => {
  const s = goalMod.parseVerdicts("[验收]\n- [x] 甲", ["甲", "乙"]);
  assert.deepEqual(s, ["met", "unknown"]);
});

check("parseVerdicts：验收头之后的非勾选正文意味着块结束", () => {
  const s = goalMod.parseVerdicts("[验收]\n- [x] 甲\n补充说明：乙还没做\n- [ ] 乙", ["甲", "乙"]);
  /* 第二行起块已结束，"乙" 那行不算数 → 待定 */
  assert.deepEqual(s, ["met", "unknown"]);
});

check("parseVerdicts：头写法兼容（验收：/## 验收/【验收】）", () => {
  for (const head of ["[验收]", "验收：", "## 验收", "【验收】"]) {
    const s = goalMod.parseVerdicts(`${head}\n- [x] 甲`, ["甲"]);
    assert.deepEqual(s, ["met"], `头「${head}」应被识别`);
  }
});

check("parseVerdicts：大小写与空白不影响匹配", () => {
  const s = goalMod.parseVerdicts("[验收]\n- [x]  标准   一  ", ["标准一"]);
  assert.deepEqual(s, ["met"]);
});

check("goalProgress：待定单独计数，不混进未达标", () => {
  const p = goalMod.goalProgress(["met", "unmet", "unknown"]);
  assert.equal(p.met, 1);
  assert.equal(p.total, 3);
  assert.equal(p.pending, 1);
});

check("goalProgress：手动覆盖压过智能体自评", () => {
  const p = goalMod.goalProgress(["met", "unmet"], { c2: true });
  assert.equal(p.met, 2);
  const p2 = goalMod.goalProgress(["met"], { c1: false });
  assert.equal(p2.met, 0);
});

check("criterionKey 稳定且与覆盖表配套", () => {
  assert.equal(goalMod.criterionKey(0), "c1");
  assert.equal(goalMod.criterionKey(2), "c3");
  const p = goalMod.goalProgress(["unknown"], { c1: true });
  assert.equal(p.met, 1);
});

check("statusLabel 三态措辞固定", () => {
  assert.equal(goalMod.statusLabel("met"), "已达标");
  assert.equal(goalMod.statusLabel("unmet"), "未达标");
  assert.equal(goalMod.statusLabel("unknown"), "待定");
});

check("验收标准按会话存取（伪造 store）", () => {
  const mem = new Map();
  const store = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => void mem.set(k, v),
  };
  goalMod.saveCriteria(store, "conv-a", ["一", "二"]);
  assert.deepEqual(goalMod.loadCriteria(store, "conv-a"), ["一", "二"]);
  /* 会话间不串味 */
  assert.deepEqual(goalMod.loadCriteria(store, "conv-b"), []);
  /* 脏数据不炸，退化为空 */
  mem.set("cortex.criteria.conv-c", "{不是JSON");
  assert.deepEqual(goalMod.loadCriteria(store, "conv-c"), []);
  mem.set("cortex.criteria.conv-d", '["ok", 5, null]');
  assert.deepEqual(goalMod.loadCriteria(store, "conv-d"), ["ok"]);
});

/* ══════════════ ⑰ 源码级不变量（防止实现被改回去） ══════════════ */

const chatSrc = fs.readFileSync(path.resolve("src/pages/ChatPage.tsx"), "utf8");
const followerSrc = fs.readFileSync(path.resolve("src/useScrollFollower.ts"), "utf8");
const turnSrc = fs.readFileSync(path.resolve("src/TurnView.tsx"), "utf8");

check("ChatPage 不再有 `if (rt.streaming) return` 式的滚动回避", () => {
  assert.ok(
    !/if \(rt\.streaming\) return;/.test(chatSrc),
    "旧的回避判据必须移除，否则流式中无法上翻",
  );
});

check("ChatPage 用 groupTurns 渲染（不再是扁平 block 列表）", () => {
  assert.ok(/groupTurns\(rt\.blocks\)/.test(chatSrc));
  assert.ok(!/groupEditBlocks\(rt\.blocks\)/.test(chatSrc), "编辑聚合已移进 turn 内部");
});

check("滚动引擎挂的是手势事件，不是 scroll", () => {
  assert.ok(/addEventListener\(name, mark/.test(followerSrc) || /GESTURE_EVENTS/.test(followerSrc));
  assert.ok(/GESTURE_EVENTS/.test(followerSrc));
});

check("ChatPage 有 aria-live:log（屏幕阅读器播报新消息）", () => {
  assert.ok(/role="log"/.test(chatSrc));
  assert.ok(/aria-live="polite"/.test(chatSrc));
});

/* ── 目标模式接线（P0-1） ── */

const modesSrc = fs.readFileSync(path.resolve("src/modes.ts"), "utf8");
const goalSrc = fs.readFileSync(path.resolve("src/goal.ts"), "utf8");
const plusSrc = fs.readFileSync(path.resolve("src/PlusMenu.tsx"), "utf8");

check("modes.ts 有四种模式且含 goal", () => {
  assert.ok(/"chat" \| "plan" \| "goal" \| "agents"/.test(modesSrc));
  assert.ok(/id: "goal"/.test(modesSrc));
});

check("PlusMenu 的 MODE_ICON 覆盖全部模式（漏一个就渲染崩）", () => {
  /* MODE_ICON 是 Record<WorkMode, ...>，TS 会拦；但运行时 fallback 会静默
     显示错图标，这里双保险 */
  for (const m of ["chat", "plan", "goal", "agents"]) {
    assert.ok(new RegExp(`${m}:\\s*\\w+,`).test(plusSrc), `MODE_ICON 缺 ${m}`);
  }
});

check("★ send() 里目标校验在排队检查之前（流式中也要先报目标问题）", () => {
  const sendStart = chatSrc.indexOf("const send = async");
  assert.ok(sendStart > 0, "找不到 send");
  const body = chatSrc.slice(sendStart, sendStart + 1600);
  const validateIdx = body.indexOf("isValidGoal");
  const streamIdx = body.indexOf("if (rt.streaming)");
  assert.ok(validateIdx > 0, "send 里应验目标");
  assert.ok(streamIdx > 0, "send 里应有排队分支");
  assert.ok(
    validateIdx < streamIdx,
    `目标校验(${validateIdx}) 必须在排队检查(${streamIdx}) 之前——否则流式期间只提示“不排队”，不说目标哪不对`,
  );
});

check("目标发送走 formatGoalPrompt（不是裸发正文）", () => {
  assert.ok(/formatGoalPrompt\(clean, criteria, attachments\)/.test(chatSrc));
});

check("验收对照发出去的那一版（sentGoal），不是编辑器当前值", () => {
  assert.ok(/setSentGoal\(\{ objective: clean, criteria \}\)/.test(chatSrc));
  assert.ok(/parseVerdicts\(lastAsst\.text, sentGoal\.criteria\)/.test(chatSrc));
});

check("手动覆盖以 criterionKey 寻址（换标准后不串味）", () => {
  assert.ok(/criterionKey\(i\)/.test(chatSrc));
});

check("验收标准按会话持久化（切会话不丢、不串）", () => {
  assert.ok(/saveCriteria\(localStorage, draftConvRef\.current, goalCriteria\)/.test(chatSrc));
  assert.ok(/setGoalCriteria\(loadCriteria\(localStorage, activeConvId\)\)/.test(chatSrc));
});

check("★ goal.ts 的 norm 去全部空白（中英混排标准才能对上）", () => {
  assert.ok(/replace\(\/\\s\+\/g, ""\)/.test(goalSrc), "norm 必须去空白而非压缩");
});

/* ══════════ 三块新能力的接线断言 ══════════ */

check("★ 粘贴走 classifyPaste（不再只读 file.path 就丢掉）", () => {
  /**
   * 守住真实缺陷：原来 `files.map(filePathOf).filter(Boolean)`。
   * 截图没有 path → 返回空串 → 被 filter 掉 → 用户粘了图毫无反应。
   */
  const idx = chatSrc.indexOf("onPaste={");
  assert.ok(idx > 0, "找不到 onPaste");
  const body = chatSrc.slice(idx, idx + 2600)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  assert.ok(/classifyPaste\(/.test(body), "必须用 classifyPaste 分类");
  assert.ok(/savePastedImage\(/.test(body), "截图必须落盘拿真实路径");
  assert.ok(
    !/files\.map\(filePathOf\)\.filter\(Boolean\)/.test(body),
    "旧的「只认 path」写法不能回来",
  );
});

check("★ ↑/↓ 取历史前先判光标位置（不能吞掉正常光标移动）", () => {
  assert.ok(/atFirstLineStart\(/.test(chatSrc), "↑ 必须判第一行行首");
  assert.ok(/atLastLineEnd\(/.test(chatSrc), "↓ 必须判最后一行行尾");
});

check("★ 发送后重置历史游标（否则下次 ↑ 漏最新一条）", () => {
  const idx = chatSrc.indexOf("确认能发 → 现在才清输入与草稿");
  assert.ok(idx > 0);
  const body = chatSrc.slice(idx, idx + 400);
  assert.ok(/resetCursor\(/.test(body), "发送后必须重置游标");
  assert.ok(/rememberInput\(/.test(body), "发送后必须记历史");
});

check("★ 计划清单只在 plan 模式下出现", () => {
  const idx = chatSrc.indexOf("const planInfo");
  assert.ok(idx > 0, "找不到 planInfo");
  const body = chatSrc.slice(idx, idx + 600)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  assert.ok(/mode !== "plan"/.test(body), "别的模式不该给计划清单");
});

check("★ 手动勾选以 blockId 为界（新计划不能串旧勾选）", () => {
  assert.ok(/stepsOverride\?\.blockId === planInfo\.blockId/.test(chatSrc),
    "必须用 blockId 比对，否则换了计划勾选状态会串");
});

check("★ 图片落盘必须校验文件名（IPC 边界不能信任输入）", () => {
  const mainSrc = fs.readFileSync(path.resolve("electron/main.ts"), "utf8");
  const idx = mainSrc.indexOf("cerebro:save-pasted-image");
  assert.ok(idx > 0, "找不到 save-pasted-image handler");
  const body = mainSrc.slice(idx, idx + 2400);
  assert.ok(/\^paste-/.test(body), "必须白名单校验文件名");
  assert.ok(/\.\.|resolve\(/.test(body), "必须有路径越界兜底");
});

/* ══════════ Markdown 安全的守门断言 ══════════ */

const mdSrc = fs.readFileSync(path.resolve("src/Markdown.tsx"), "utf8");

check("★ Markdown 一定挂了 urlTransform（否则 javascript: 链接可点）", () => {
  assert.ok(
    /urlTransform=\{safeUrlTransform\}/.test(mdSrc),
    "缺少 urlTransform：模型输出 [点我](javascript:...) 会变成可点链接",
  );
});

check("★ 轻量渲染 inline() 的链接也必须过白名单（首帧/降级路径的 XSS 入口）", () => {
  /**
   * 安全审计 M2 补的门禁。此前只有富渲染器挂了 urlTransform，
   * 轻量渲染器 inline() 里的 `<a href={mm[2]}>` 直接采用模型输出 ——
   * 而首帧（富渲染 import 未完成）与 import 失败时走的就是它。
   *
   * 判据先剥注释：注释里提到了 mm[2] 和 unsafe 字样，直接匹配会恒真。
   */
  const code = mdSrc
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  const start = code.indexOf("function inline(");
  assert.ok(start > 0, "找不到轻量渲染器 inline()");
  const body = code.slice(start, start + 1600);
  assert.ok(
    /safeUrlTransform\(mm\[2\]\)/.test(body),
    "inline() 的链接必须经 safeUrlTransform 白名单，否则首帧 [x](javascript:) 可点",
  );
  assert.ok(
    !/href=\{mm\[2\]\}/.test(body),
    "inline() 不得把模型输出的 URL 原样写进 href",
  );
});

check("★ 引入 rehype-raw 必须同时有 sanitize（这条守住注入面）", () => {
  /**
   * 这是本项目最重要的一条安全不变量。
   *
   * 现在没引 `rehype-raw`，所以 HTML 被丢弃、是安全的。但那个安全
   * 依赖"没人为了支持 HTML 顺手加一行"。加了之后：
   *   · 模型输出 `<img src=x onerror=alert(1)>` 会真的执行
   *   · 而且不会有任何测试报警
   *
   * ## 判据必须先剥注释（这里踩过坑）
   *
   * 第一版直接对原文做正则，结果 `hasSanitize` 恒为 true —— 因为
   * **实现里的注释提到了 `rehype-sanitize` 这个词**，正则把它当成了
   * 真的引入了插件。变异验证时门禁死活不报警，才发现的。
   *
   * 只判**代码**，不判注释和字符串里的提及。
   */
  const code = mdSrc
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  const hasRaw = /rehype-raw|rehypeRaw/.test(code);
  const hasSanitize = /rehype-sanitize|rehypeSanitize/.test(code);
  if (hasRaw) {
    assert.ok(
      hasSanitize,
      "引入了 rehype-raw 却没有 rehype-sanitize —— 模型输出的 HTML 会被直接执行",
    );
  }
  assert.ok(!hasRaw || hasSanitize);
});

check("★ 工具行在只有 diff 时也可展开（否则最想看的东西点不开）", () => {
  const src = fs.readFileSync(path.resolve("src/components.tsx"), "utf8");
  const idx = src.indexOf("const hasDetail");
  assert.ok(idx > 0, "找不到 hasDetail");
  const body = src.slice(idx, idx + 400)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  assert.ok(
    /call\.diff/.test(body),
    "hasDetail 必须算上 call.diff，否则 result 被摘要过时这一行不可展开",
  );
});

check("★ 清空输入发生在「运行时就绪检查」之后（否则失败就丢字）", () => {
  /**
   * 守住一个真实缺陷：`send()` 原来第一行就 `setPrompt("")`，
   * 然后才检查 `rt.conn !== "ready"`。运行时没就绪时，用户写的
   * 一整段提示词被清空，只剩一句"运行时未就绪"。
   *
   * ## 判据为什么要剥掉注释
   *
   * 实现里那段注释**引用了**旧代码（"原来这里一进来就 `setPrompt("")`"），
   * 直接 indexOf 会先命中注释里的字符串，得出错误结论。
   * 所以比对前先把注释剥掉，只在真代码上找。
   */
  const sendStart = chatSrc.indexOf("const send = async");
  assert.ok(sendStart > 0, "找不到 send");
  const raw = chatSrc.slice(sendStart, sendStart + 1800);
  /* 剥掉块注释与行注释，只留代码 */
  const body = raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");

  const checkIdx = body.indexOf('rt.conn !== "ready"');
  const clearIdx = body.indexOf('setPrompt("")');
  assert.ok(checkIdx > 0, "send 里应有就绪检查");
  assert.ok(clearIdx > 0, "send 里应有清空输入");
  assert.ok(
    checkIdx < clearIdx,
    `就绪检查(${checkIdx}) 必须在清空输入(${clearIdx}) 之前`,
  );
});

check("★ 流式中走排队分支，不直接拒绝也不打断", () => {
  const sendStart = chatSrc.indexOf("const send = async");
  const body = chatSrc.slice(sendStart, sendStart + 1800);
  assert.ok(/if \(rt\.streaming\)/.test(body), "send 里应有流式分支");
  assert.ok(/enqueue\(/.test(body), "流式分支应调用 enqueue");
  /* 不能是「提示一下然后丢掉」 */
  assert.ok(!/notify\("上一轮还在执行"\)/.test(body), "不该只提示后丢弃");
});

check("★ 自动发送受 shouldAutoSend 控制（中止后不发）", () => {
  assert.ok(/shouldAutoSend\(/.test(chatSrc), "必须用统一判据，不能自己拼条件");
});

check("ChatPage 不在渲染期预取 entryId（会无限重渲染白屏）", () => {
  /**
   * 这条守住一个真实事故：`entryIdOf` 曾经在回调里调 `ensureEntryId`，
   * 而它内部 `setState`。切页回来重挂载时立刻无限循环，
   * 整页白掉（`verify:chat` 报 delta=undefined）。
   *
   * 判据：`entryIdOf` 的实现体内不能出现 setState 类调用。
   */
  const start = chatSrc.indexOf("entryIdOf:");
  assert.ok(start > 0, "找不到 entryIdOf 实现");
  const impl = chatSrc.slice(start, start + 420);
  assert.ok(
    !/setState|forceEntryIdRefresh|setPendingRegen|notify\(/.test(impl),
    `entryIdOf 必须是纯读取，实测到副作用：${impl.slice(0, 160)}`,
  );
  assert.ok(/entryIdCache\.current\.get/.test(impl), "应只读缓存");
});

check("折叠体 header 不回显命令（避免把元数据挤走）", () => {
  const head = turnSrc.slice(turnSrc.indexOf("turn-process-head"), turnSrc.indexOf("turn-process-body"));
  assert.ok(!/call\.arg|call\.tool\b/.test(head), "header 里不该出现命令/参数");
  assert.ok(/tp-meta/.test(head), "应有时长/工具数元数据");
});

check("样式表有 prefers-reduced-motion 覆盖", () => {
  const css = fs.readFileSync(path.resolve("src/styles.css"), "utf8");
  assert.ok(/@media \(prefers-reduced-motion: reduce\)/.test(css));
  assert.ok(/\.tp-spin[^{]*\{[^}]*animation: none/.test(css), "旋转指示器必须能被关掉");
});

/* ══════════════ 审批结果旁注：允许不留痕，拒绝合并成一行 ══════════════ */

let seq = 0;
const mkId = () => `n${++seq}`;
const outcome = (allowed, scope = "once") =>
  approvalNote.approvalOutcomeBlocks({ allowed, scope }, { tool: "bash", target: "git status" }, mkId, 2100);

check("允许（仅本次）不产生任何块 —— 不许再往对话里推「已允许执行」", () => {
  assert.equal(outcome(true, "once").length, 0);
});

check("允许（本会话）只留一行灰字（说明后续行为变了）", () => {
  const made = outcome(true, "session");
  assert.equal(made.length, 1);
  assert.equal(made[0].kind, "notice");
  assert.equal(made[0].quiet, true);
  assert.equal(made[0].deny, undefined);
  assert.match(made[0].text, /自动放行/);
});

check("拒绝留痕：带被拒命令，且标记成 quiet（一行灰字，不是卡片）", () => {
  const made = outcome(false);
  assert.equal(made.length, 1);
  assert.equal(made[0].quiet, true);
  assert.equal(made[0].ephemeral, true, "拒绝旁注必须限时，不能常驻");
  assert.equal(made[0].deny.count, 1);
  assert.match(made[0].text, /^已拒绝执行/);
  assert.match(made[0].text, /bash git status/);
});

check("连续拒绝合并成一行 ×N，明细取最近一次", () => {
  const merged = approvalNote.mergeDenyNotes([
    ...outcome(false),
    ...approvalNote.approvalOutcomeBlocks(
      { allowed: false, scope: "once" }, { tool: "bash", target: "rm -rf build" }, mkId, 2200,
    ),
    ...approvalNote.approvalOutcomeBlocks(
      { allowed: false, scope: "once" }, { tool: "read", target: "/etc/hosts" }, mkId, 2300,
    ),
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].deny.count, 3);
  assert.match(merged[0].text, /已拒绝执行 ×3/);
  assert.match(merged[0].text, /read \/etc\/hosts/, "明细应是最近那条");
});

check("被别的旁注隔开时不合并（时间上不连续）", () => {
  const merged = approvalNote.mergeDenyNotes([
    ...outcome(false),
    notice("x1", "多 Agent 协作完成：2/3 成功"),
    ...outcome(false),
  ]);
  assert.equal(merged.length, 3, "中间隔着别的旁注就不该缝在一起");
});

check("超长目标截断成一行（旁注不能被换行撑成一块）", () => {
  const long = "echo " + "a".repeat(400);
  const [b] = approvalNote.approvalOutcomeBlocks(
    { allowed: false, scope: "once" }, { tool: "bash", target: `line1\n${long}` }, mkId, 2400,
  );
  assert.ok(!b.text.includes("\n"), "不能带换行");
  assert.ok(b.text.length < 140, `应截断，实际 ${b.text.length} 字`);
});

check("源码里不再存在「已允许执行」文案（允许不留痕是结构性的，不只是分支判断）", () => {
  /* 只看字符串字面量：注释里保留这段历史是允许的（否则没人知道为什么删）。 */
  const hits = [];
  for (const dir of ["src", "electron"]) {
    for (const f of fs.readdirSync(path.resolve(dir), { recursive: true })) {
      const p = path.resolve(dir, String(f));
      if (!/\.(ts|tsx)$/.test(p) || !fs.statSync(p).isFile()) continue;
      if (/["'`]已允许执行/.test(fs.readFileSync(p, "utf8"))) hits.push(p);
    }
  }
  assert.deepEqual(hits, []);
});

/* ══════════ 助手身份行：一轮一个，只在答案上 ══════════ */

const turnViewSrc = fs.readFileSync(path.resolve("src/TurnView.tsx"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/\/\/.*$/gm, " ");

check("★ 身份行在用户消息之后、过程折叠体之前（没答案的失败轮也要有）", () => {
  const userIdx = turnViewSrc.indexOf("message user");
  const idIdx = turnViewSrc.indexOf("<AssistantIdentity");
  const processIdx = turnViewSrc.indexOf("turn-process");
  assert.ok(userIdx > 0 && idIdx > userIdx, "身份行必须在用户消息之后");
  assert.ok(processIdx > idIdx, "身份行必须在过程折叠体之前，不能等答案落地");
  assert.equal(turnViewSrc.split("<AssistantIdentity").length - 1, 1, "一轮只能挂一次");
  assert.ok(/cortex-cat\.gif/.test(turnViewSrc), "身份行用猫图（动态 GIF）");
  assert.ok(!/CortexAvatar/.test(turnViewSrc), "身份行不走应用图标，侧栏和欢迎页保持机器人");
  assert.ok(/>Cortex</.test(turnViewSrc), "名字写死 Cortex");
});

check("★ 身份行不报时长、不报思考状态（那些归折叠体）", () => {
  const start = turnViewSrc.indexOf("function AssistantIdentity");
  assert.ok(start > 0, "找不到 AssistantIdentity");
  const fn = turnViewSrc.slice(start, start + 400);
  assert.ok(!/turnElapsed|phaseLabel|已处理|正在思考/.test(fn),
    "身份行再报时长或思考状态，就会和折叠体 header 各说一套");
});

check("★ 失效审批连点只留一行，不堆蓝卡", () => {
  let blocks = [{ id: "u1", kind: "user", text: "去看演示平台", at: 1 }];
  let ids = 0;
  for (let i = 0; i < 4; i += 1) {
    const noted = approvalNote.noteStaleApproval(blocks, () => `s${ids += 1}`, 1000 + i);
    blocks = noted.blocks;
  }
  const stale = blocks.filter((b) => b.staleApproval);
  assert.equal(stale.length, 1, "四次点击只能有一条失效提示");
  assert.equal(blocks.length, 2, "不能把对话撑出四张卡");
  assert.equal(stale[0].quiet, true, "必须是一行灰字，不能走全宽蓝卡");
  assert.equal(stale[0].ephemeral, true, "到点必须能收掉");
  assert.equal(stale[0].staleApproval.count, 4);
  assert.match(stale[0].text, /已点 4 次/);
  assert.doesNotMatch(stale[0].text, /超时/, "失效原因不止超时，写死会让人以为自己看错了时间");
});

check("★ 第一次失效点击不带次数，文案说清下一步", () => {
  const noted = approvalNote.noteStaleApproval([], () => "s1", 1);
  assert.equal(noted.fresh, true);
  assert.equal(noted.blocks[0].text, approvalNote.STALE_APPROVAL_TEXT);
  assert.match(noted.blocks[0].text, /重新发起/);
});

check("decideApproval 走合并，不再每次追加蓝卡", () => {
  const src = fs.readFileSync(path.resolve("src/usePiRuntime.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ");
  const start = src.indexOf("const decideApproval");
  assert.ok(start > 0, "找不到 decideApproval");
  const body = src.slice(start, start + 900);
  assert.ok(/noteStaleApproval\(/.test(body), "失效提示必须走合并");
  assert.ok(!/这张审批已经超时失效/.test(body), "不能再每次追加那句蓝卡文案");
});

/* ── 收尾 ── */
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
