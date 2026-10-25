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

check("手势事件清单必须是四个，且不含 scroll", () => {
  assert.deepEqual(
    [...scrollIntent.GESTURE_EVENTS].sort(),
    ["pointerdown", "touchmove", "touchstart", "wheel"].sort(),
  );
  assert.ok(!scrollIntent.GESTURE_EVENTS.includes("scroll"), "scroll 无法区分用户与内容增高");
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

/* ══════════════ ⑥ 源码级不变量（防止实现被改回去） ══════════════ */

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

check("★ ChatPage 不在渲染期预取 entryId（会无限重渲染白屏）", () => {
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

/* ── 收尾 ── */
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
