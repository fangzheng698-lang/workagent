/**
 * 对话时序门禁 —— 答案之后产生的过程块必须落在答案下方，且不得从
 * 状态判定 / 搜索 / 耗时里消失。
 *
 * ## 修的是什么
 *
 * 旧 `buildTurn` 把 turn 内**除答案外的所有过程块**塞进一个 `body`，
 * 而 `body` 固定渲染在答案上方。模型「先说计划 → 再发命令」时，后发生的
 * 命令被画到了先说的那段话上面 —— 用户看到的就是"结论在下、正在执行在上"，
 * 读起来像因果倒置（terminal 里 `@image` 那张截图的真实成因之一）。
 *
 * 修法不是把答案挪上去，而是按**下标**把过程切成 `body`（答案前）与
 * `trailing`（答案后），两段各自保持原序，trailing 由 TurnView 渲染在
 * 答案下方。这里既验纯分组逻辑（esbuild 直接 import 真源码），也验
 * 消费点接线，防止"分组对了但状态/搜索只读 body"这种半截修复。
 *
 * 运行：node scripts/verify-turn-order.mjs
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

/* ── 转译真源码（与 verify-turn.mjs 同一套做法）── */
const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-turn-order-"));
async function load(rel) {
  const out = path.join(tmpDir, path.basename(rel).replace(/\.ts$/, ".mjs"));
  execFileSync(
    esbuildBin,
    [path.resolve(rel), "--bundle", "--format=esm", `--outfile=${out}`],
    { stdio: "pipe" },
  );
  return import(pathToFileURL(out).href);
}
const group = await load("src/turn-group.ts");
const search = await load("src/search.ts");
const msgActions = await load("src/message-actions.ts");

/* ── 最小 ChatBlock ── */
const user = (id, text) => ({ id, kind: "user", text, at: 1000 });
const asst = (id, text) => ({ id, kind: "assistant", text, at: 2000 });
const think = (id, text) => ({ id, kind: "thinking", text, done: true, at: 1500 });
const tool = (id, name, arg, extra = {}) => ({
  id, kind: "tool", at: 1800,
  call: { callId: id, tool: name, arg, phase: "ok", ...extra },
});
const notice = (id, text) => ({ id, kind: "notice", text, at: 2100 });
const emptyAsst = (id) => ({ id, kind: "assistant", text: "   ", at: 2200 });

const oneTurn = (blocks) => group.groupTurns(blocks)[0];

/* ══════════ ① 分组：按答案下标切两段 ══════════ */

check("★ 答案之后的工具进 trailing，绝不进 body（时间倒置的核心）", () => {
  const t = oneTurn([
    user("u1", "装个 PDF 库"),
    asst("a1", "我先把不需要审批的第 2 步做完，再检查 venv 里有没有 PDF 库。"),
    tool("t1", "bash", "python - <<'EOF'", { phase: "running" }),
  ]);
  assert.equal(t.answer.id, "a1");
  assert.deepEqual(t.body.map((b) => b.id), [], "答案前没有过程，body 必须为空");
  assert.deepEqual(t.trailing.map((b) => b.id), ["t1"]);
});

check("答案之前的过程仍在 body（既有形态不变）", () => {
  const t = oneTurn([
    user("u1", "查构建"),
    think("k1", "先读 package.json"),
    tool("t1", "read", "package.json"),
    asst("a1", "原因是 safe-delete"),
  ]);
  assert.deepEqual(t.body.map((b) => b.id), ["k1", "t1"]);
  assert.deepEqual(t.trailing, []);
});

check("★ 混合轮次：前后两段各自按答案切分，不重排", () => {
  const t = oneTurn([
    user("u1", "查构建"),
    think("k1", "想"),
    tool("t1", "read", "package.json"),
    asst("p1", "我先查一下配置"),          // 过程性正文 → body
    tool("t2", "bash", "npm run build"),
    asst("a1", "原因找到了"),              // 最后一个有正文 → answer
    tool("t3", "bash", "python check.py"), // 答案之后
    think("k2", "再确认一下"),
    tool("t4", "read", "out.log"),
  ]);
  assert.equal(t.answer.id, "a1");
  assert.deepEqual(t.body.map((b) => b.id), ["k1", "t1", "p1", "t2"]);
  assert.deepEqual(t.trailing.map((b) => b.id), ["t3", "k2", "t4"]);
});

check("★ trailing 保持原始顺序（叙事链不能断）", () => {
  const t = oneTurn([
    user("u1", "q"), asst("a1", "答"),
    think("k1", "一"), tool("t1", "bash", "ls"), think("k2", "二"), tool("t2", "bash", "pwd"),
  ]);
  assert.deepEqual(t.trailing.map((b) => b.id), ["k1", "t1", "k2", "t2"]);
});

check("无答案 → trailing 恒为空，纯工具轮次全部留在 body", () => {
  const t = oneTurn([user("u1", "跑一下"), tool("t1", "bash", "ls"), think("k1", "想")]);
  assert.equal(t.answer, null);
  assert.deepEqual(t.trailing, []);
  assert.deepEqual(t.body.map((b) => b.id), ["t1", "k1"]);
});

check("答案在最后 → trailing 为空（绝大多数轮次的常态）", () => {
  const t = oneTurn([
    user("u1", "q"), think("k1", "想"), tool("t1", "read", "a.md"), asst("a1", "答案"),
  ]);
  assert.deepEqual(t.trailing, []);
  assert.equal(t.body.length, 2);
});

check("答案之后的 notice/error 仍进 attached（永不折叠）", () => {
  const t = oneTurn([
    user("u1", "q"), asst("a1", "答"),
    tool("t1", "bash", "ls"), notice("n1", "已拒绝执行 ×3"),
    { id: "er1", kind: "error", text: "崩了", at: 2300 },
  ]);
  assert.deepEqual(t.trailing.map((b) => b.id), ["t1"]);
  const attached = t.attached.map((b) => b.id);
  assert.ok(attached.includes("n1") && attached.includes("er1"));
  assert.ok(!t.trailing.some((b) => b.kind === "notice" || b.kind === "error"));
});

check("空文本 assistant 不进 trailing（历史回填的空壳）", () => {
  const t = oneTurn([user("u1", "q"), asst("a1", "答"), emptyAsst("e1"), tool("t1", "bash", "ls")]);
  assert.deepEqual(t.trailing.map((b) => b.id), ["t1"]);
});

check("★ 分段不丢块：body + answer + trailing + attached 覆盖所有有效块", () => {
  const blocks = [
    user("u1", "q"), think("k0", "前"), tool("t0", "read", "a"), notice("n0", "前旁注"),
    asst("p0", "过程性正文"), asst("a1", "答"),
    tool("t1", "bash", "ls"), think("k1", "后"), notice("n1", "后旁注"), emptyAsst("e1"),
  ];
  const t = oneTurn(blocks);
  const kept = [
    ...t.body.map((b) => b.id), t.answer.id,
    ...t.trailing.map((b) => b.id), ...t.attached.map((b) => b.id),
  ];
  for (const id of ["k0", "t0", "n0", "p0", "a1", "t1", "k1", "n1"]) {
    assert.ok(kept.includes(id), `${id} 被分段丢了`);
  }
  assert.ok(!kept.includes("e1"), "空壳 assistant 应被丢弃");
});

check("turnProcessBlocks 顺序 = body 后接 trailing", () => {
  const t = oneTurn([
    user("u1", "q"), tool("t0", "read", "a"), asst("a1", "答"), tool("t1", "bash", "ls"),
  ]);
  assert.deepEqual(group.turnProcessBlocks(t).map((b) => b.id), ["t0", "t1"]);
});

check("两轮之间互不串味（trailing 不跨 user 边界）", () => {
  const g = group.groupTurns([
    user("u1", "第一问"), asst("a1", "第一答"), tool("t1", "bash", "补一步"),
    user("u2", "第二问"), asst("a2", "第二答"),
  ]);
  assert.deepEqual(g[0].trailing.map((b) => b.id), ["t1"]);
  assert.deepEqual(g[1].trailing, []);
});

check("压缩分界仍会终结 turn，不把后面的工具算进上一轮 trailing", () => {
  const g = group.groupTurns([
    user("u1", "问"), asst("a1", "答"),
    { id: "cp1", kind: "compaction", text: "已压缩", at: 900 },
    tool("t9", "bash", "ls"),
  ]);
  assert.equal(g[0].trailing.length, 0);
  assert.equal(g[1].kind, "block");
});

/* ══════════ ② 消费点：状态 / 搜索 / 复制 ══════════ */

check("★ 搜得到 trailing 里工具的报错（只读 body 会静默漏掉）", () => {
  const t = oneTurn([
    user("u1", "查 PDF"),
    asst("a1", "我再查一下"),
    tool("t1", "bash", "python check.py", { result: "ModuleNotFoundError: fitz" }),
  ]);
  const hits = search.searchConversation([t], "ModuleNotFoundError");
  assert.ok(hits.some((h) => h.where === "tool" && h.blockId === "t1"), JSON.stringify(hits));
});

check("搜得到 trailing 里工具的参数", () => {
  const t = oneTurn([user("u1", "q"), asst("a1", "答"), tool("t1", "bash", "python check.py")]);
  assert.ok(search.searchConversation([t], "check.py").some((h) => h.blockId === "t1"));
});

check("★ 复制仍只取答案，不掺后续过程", () => {
  const t = oneTurn([
    user("u1", "q"), asst("a1", "  答案是这个  "),
    tool("t1", "bash", "ls", { result: "一堆日志" }),
  ]);
  assert.equal(msgActions.copyPayload(t), "答案是这个");
});

check("★ 有 trailing 的轮次仍可重新生成（答案存在就该能重答）", () => {
  const t = oneTurn([user("u1", "q"), asst("a1", "答"), tool("t1", "bash", "ls")]);
  assert.equal(msgActions.regenerateAvailability(t, { active: false }).enabled, true);
});

/* ══════════ ③ 源码接线（防止分组对了但 UI 没接） ══════════ */

const groupSrc = fs.readFileSync(path.resolve("src/turn-group.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const viewSrc = fs.readFileSync(path.resolve("src/TurnView.tsx"), "utf8");
const viewCode = viewSrc
  .replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const searchCode = fs.readFileSync(path.resolve("src/search.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const cssSrc = fs.readFileSync(path.resolve("src/styles.css"), "utf8");

check("★ buildTurn 按 answerIndex 分段，而不是按块引用遍历", () => {
  assert.match(groupSrc, /answerIndex\s*>=\s*0\s*&&\s*i\s*>\s*answerIndex/);
  assert.match(groupSrc, /\(afterAnswer\s*\?\s*trailing\s*:\s*body\)\.push/);
});

check("★ TurnView 把 trailing 折叠体渲染在答案之后（位置倒置回不去）", () => {
  const answerIdx = viewSrc.indexOf('className="message assistant"');
  const trailingIdx = viewSrc.indexOf('data-trailing="1"');
  assert.ok(answerIdx > 0, "找不到答案渲染");
  assert.ok(trailingIdx > 0, "找不到 trailing 折叠体");
  assert.ok(trailingIdx > answerIdx, `trailing(${trailingIdx}) 必须在答案(${answerIdx})之后`);
});

check("★ 整轮状态判定走 turnProcessBlocks（不能只看 body）", () => {
  const start = viewCode.indexOf("export function turnPhase");
  assert.ok(start > 0, "找不到 turnPhase");
  const fn = viewCode.slice(start, start + 900);
  assert.match(fn, /turnProcessBlocks\(turn\)/);
  assert.ok(!/const process = turn\.body/.test(fn), "不许退回只读 body");
});

check("★ 后续段用独立 disclosure identity 与独立状态", () => {
  assert.match(viewCode, /disclosureKey\("turn-trailing"/);
  assert.match(viewCode, /function trailingPhase/);
  assert.match(viewCode, /trailingLabel\(laterPhase\)/);
});

check("★ 工具计数与耗时都覆盖 trailing", () => {
  assert.match(viewCode, /const tools = process\.filter/);
  assert.match(viewCode, /turnProcessBlocks\(turn\)\.map\(\(b\) => b\.at\)/);
});

check("★ search.ts 的 collect 覆盖 trailing（且兼容缺字段的旧数据）", () => {
  assert.match(searchCode, /\[\.\.\.t\.body, \.\.\.\(t\.trailing \?\? \[\]\), \.\.\.t\.attached\]/);
});

check("★ 两段过程都消费密度计划（不出现一边聚合一边平铺）", () => {
  assert.match(viewCode, /planDensityGroups\(turn\.body, mode\)/);
  assert.match(viewCode, /planDensityGroups\(turn\.trailing, mode\)/);
  assert.match(viewCode, /items=\{bodyPlan\}/);
  assert.match(viewCode, /items=\{trailingPlan\}/);
});

check("样式表有 .turn-process-later（答案与后续段不挤在一起）", () => {
  assert.match(cssSrc, /\.turn-process-later\s*\{[^}]*margin-top/);
});

check("TurnGroup 类型确实声明了 trailing 字段", () => {
  assert.match(groupSrc, /trailing:\s*ChatBlock\[\]/);
});

/* ── 收尾 ── */
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
