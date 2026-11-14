/**
 * 会话内搜索门禁（P1-7）。
 *
 * 并行会话已实现 src/search.ts（纯逻辑）+ ChatPage 接线。这里不重做，
 * 而是用 esbuild 把 TS 逻辑打包后真跑一遍，锁死关键不变量，并断言 UI 接线。
 *
 * 守的规则（对齐差距分析 P1-7）：
 *   1. 空查询返回空（不返回"全部"）
 *   2. 答/问/工具参数+结果+错误都能搜到；大小写不敏感；片段保留原文大小写
 *   3. 思考默认不搜，开关打开才搜
 *   4. 结果上限 50，不静默截断（UI 显式说明）
 *   5. 命中类别标签齐全（question/answer/tool/notice/thinking）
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
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-search-"));
const build = (entry, name) => {
  const out = path.join(tmpDir, name);
  execFileSync(
    esbuildBin,
    [path.resolve(entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`],
    { stdio: "pipe" },
  );
  return out;
};
const s = await import(pathToFileURL(build("src/search.ts", "search.mjs")).href);
const { searchConversation, HIT_WHERE_LABEL } = s;

/* ════════ 测试夹具 ════════ */
const turn = (id, q, a) => ({
  kind: "turn",
  turnId: id,
  user: { id: `u-${id}`, text: q },
  answer: { id: `a-${id}`, kind: "assistant", text: a },
  body: [],
  trailing: [],
  attached: [],
});
const toolBlock = (id, arg, result, error) => ({
  kind: "block",
  block: { id, kind: "tool", call: { tool: "bash", arg: arg ?? "", result: result ?? "", error: error ?? "" } },
});
const thinkingBlock = (id, text) => ({ kind: "block", block: { id, kind: "thinking", text } });

/* ════════ ① 空查询 ════════ */
check("★ 空查询返回空数组（不返回全部）", () => {
  assert.deepEqual(searchConversation([turn("t1", "hi", "hello")], ""), []);
  assert.deepEqual(searchConversation([turn("t1", "hi", "hello")], "   "), []);
});

/* ════════ ② 答/问/工具 都能搜到，大小写不敏感，片段保留原文大小写 ════════ */
const data = [
  turn("t1", "如何配置代理", "请设置 HTTP_PROXY 环境变量"),
  toolBlock("b1", "npm run build", "", "build failed: EPIPE"),
];
check("★ 答文本命中（大小写不敏感）", () => {
  const hits = searchConversation(data, "http_proxy");
  assert.ok(hits.length >= 1, "应命中答复里的 HTTP_PROXY");
  assert.ok(hits[0].where === "answer", "类别应为 answer");
});
check("★ 片段保留原文大小写（不被小写化）", () => {
  const hits = searchConversation(data, "http_proxy");
  assert.ok(hits[0].snippet.includes("HTTP_PROXY"), "片段应保留大写原文");
});
check("★ 工具结果里的报错也能搜到（build failed）", () => {
  const hits = searchConversation(data, "build failed");
  assert.ok(hits.some((h) => h.where === "tool" && h.snippet.includes("EPIPE")), "应命中工具错误里的 EPIPE");
});
check("★ 提问文本可搜", () => {
  const hits = searchConversation(data, "代理");
  assert.ok(hits.some((h) => h.where === "question"), "应命中提问");
});

/**
 * 答案之后产生的工具（turn-group 的 `trailing`）同样要能被搜到。
 * 只遍历 body 会让"答完又跑的那条命令"在会话搜索里凭空消失。
 */
const trailingTurn = turn("t9", "查 PDF 库", "我再确认一下");
trailingTurn.trailing = [{
  id: "tr1", kind: "tool",
  call: { tool: "bash", arg: "python check.py", result: "ModuleNotFoundError: fitz", error: "" },
}];
check("★ trailing 里的工具结果也能搜到（不只是 body）", () => {
  const hits = searchConversation([trailingTurn], "ModuleNotFoundError");
  assert.ok(hits.some((h) => h.where === "tool" && h.blockId === "tr1"),
    `应命中后续过程里的工具，实际 ${JSON.stringify(hits.map((h) => h.where))}`);
});

/* ════════ ③ 思考默认不搜，开关打开才搜 ════════ */
const withThink = [turn("t1", "q", "公开回答"), thinkingBlock("tk1", "我在想用 EPIPE 这个线索")];
check("★ 思考默认不搜", () => {
  const hits = searchConversation(withThink, "EPIPE", { includeThinking: false });
  assert.ok(!hits.some((h) => h.where === "thinking"), "默认不应出现 thinking 命中");
});
check("★ 打开 includeThinking 后思考可搜", () => {
  const hits = searchConversation(withThink, "EPIPE", { includeThinking: true });
  assert.ok(hits.some((h) => h.where === "thinking"), "打开开关后应能搜到思考");
});

/* ════════ ④ 结果上限 50 ════════ */
check("★ 高频词命中截断到 50 条（不静默超量）", () => {
  const many = Array.from({ length: 60 }, (_, i) => turn(`t${i}`, "alpha", "beta alpha gamma"));
  const hits = searchConversation(many, "alpha");
  assert.ok(hits.length <= 50, `应 ≤ 50，实际 ${hits.length}`);
  assert.equal(hits.length, 50, "默认上限应为 50");
});

/* ════════ ⑤ 命中类别标签齐全 ════════ */
check("★ HIT_WHERE_LABEL 五类齐全", () => {
  assert.deepEqual(
    Object.keys(HIT_WHERE_LABEL).sort(),
    ["answer", "notice", "question", "thinking", "tool"].sort(),
  );
});

/* ════════ ⑥ 命中偏移正确（片段内定位） ════════ */
check("★ matchStart 指向片段内命中起点", () => {
  const d = [turn("t1", "x", "hello WORLD foo bar")];
  const hits = searchConversation(d, "world");
  assert.ok(hits.length === 1);
  const h = hits[0];
  assert.equal(h.matchStart, "hello ".length, "命中起点应为 'hello ' 之后");
  assert.equal(h.matchLength, "world".length);
  assert.equal(h.snippet.slice(h.matchStart, h.matchStart + h.matchLength), "WORLD");
});

/* ════════ ⑦ 源码接线 ════════ */
const strip = (x) => x.replace(/\/\*[\s\S]*?\*\//g, "");
const chatSrc = strip(fs.readFileSync(path.resolve("src/pages/ChatPage.tsx"), "utf8"));
check("★ ChatPage 从 ../search 引入 searchConversation 与 HIT_WHERE_LABEL", () => {
  assert.ok(/from "\.\.\/search"/.test(chatSrc), "需引入 ../search");
  assert.ok(/searchConversation/.test(chatSrc), "需使用 searchConversation");
  assert.ok(/HIT_WHERE_LABEL/.test(chatSrc), "需使用 HIT_WHERE_LABEL 标注类别");
});
check("★ ChatPage 渲染命中列表并支持跳转到命中（jumpToHit）", () => {
  assert.ok(/cs-hits/.test(chatSrc), "需有命中列表容器");
  assert.ok(/jumpToHit/.test(chatSrc), "需有跳转到命中的逻辑");
});
check("★ 搜索面板提供「含思考」开关（排查推理路径）", () => {
  assert.ok(/searchIncludeThinking/.test(chatSrc), "需有含思考开关状态");
});

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(fails === 0 ? "\n会话内搜索门禁全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
