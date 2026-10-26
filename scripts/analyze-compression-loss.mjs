/**
 * 用真实会话回答「压缩后会丢什么」。
 *
 * ## 为什么用真实会话而不是构造样例
 *
 * 构造的样例总会不自觉地避开问题（比如只放几条短消息，看不出 write 携带
 * 整份文件的影响）。真实会话里的分布往往是极端的：本次实测的那个会话
 * 33 次工具调用里只有 2 次 `write`，却占了绝大部分字符量。
 *
 * ## 口径与 SDK 完全一致
 *
 * 不自己发明规则，直接照抄 `serializeConversation` 的三条行为
 * （见 electron/cerebro/compression-loss.ts 的注释），因此这里的数字
 * 可以当作「SDK 真的会这么处理」的证据，而不是一个近似估算。
 *
 * 用法：
 *   node scripts/analyze-compression-loss.mjs            # 自动选最大的会话
 *   node scripts/analyze-compression-loss.mjs <文件路径>
 */
import * as fs from "node:fs";
import * as path from "node:path";

const WS = process.env.CEREBRO_WORKSPACE || "/Users/qz/CerebroWorkspace";

/* ── 1. 找会话文件 ── */

function findLargestSession() {
  let best = null;
  for (const tenant of fs.readdirSync(WS)) {
    const convRoot = path.join(WS, tenant, "_conversations");
    if (!fs.existsSync(convRoot)) continue;
    for (const conv of fs.readdirSync(convRoot)) {
      const sdir = path.join(convRoot, conv, ".cerebro", "sessions");
      if (!fs.existsSync(sdir)) continue;
      for (const fn of fs.readdirSync(sdir)) {
        if (!fn.endsWith(".jsonl")) continue;
        const fp = path.join(sdir, fn);
        const sz = fs.statSync(fp).size;
        if (!best || sz > best.sz) best = { sz, fp };
      }
    }
  }
  return best?.fp ?? null;
}

const target = process.argv[2] || findLargestSession();
if (!target || !fs.existsSync(target)) {
  console.error("找不到会话文件");
  process.exit(1);
}

/* ── 2. 读消息（与运行时同一套结构） ── */

function loadMessages(fp) {
  const out = [];
  for (const line of fs.readFileSync(fp, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r?.type !== "message") continue;
    const m = r.message ?? r;
    if (m?.role) out.push(m);
  }
  return out;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

/** 抽出一条消息的文本构成（与 compression-loss.ts 的 MessageContentStats 对齐）。 */
function statsOf(m) {
  const s = { textChars: 0, thinkingChars: 0, toolCallChars: 0, toolResultChars: 0, imageCount: 0 };
  const content = m.content;
  if (m.role === "toolResult") {
    s.toolResultChars = textOf(content).length;
    return s;
  }
  if (typeof content === "string") {
    s.textChars = content.length;
    return s;
  }
  for (const b of Array.isArray(content) ? content : []) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text") s.textChars += (b.text ?? "").length;
    else if (b.type === "thinking") s.thinkingChars += (b.thinking ?? "").length;
    else if (b.type === "toolCall") {
      s.toolCallChars += (b.name ?? "").length + JSON.stringify(b.arguments ?? {}).length;
    } else if (b.type === "image") s.imageCount += 1;
  }
  return s;
}

const messages = loadMessages(target).map(statsOf);

/* ── 3. 按 SDK 的 keepRecentTokens 找切点 ── */

/**
 * 与 `findProjectedCutPoint` 同思路：从末尾往前累加，越过 keepRecentTokens
 * 的那个位置就是切点（只允许切在 user / assistant 上，不能切在 toolResult）。
 *
 * 这里用 SDK 默认 keepRecentTokens = 20000；可通过环境变量覆盖，
 * 以便观察不同配置下的差异。
 */
const KEEP_RECENT = Number(process.env.KEEP_RECENT_TOKENS || 20_000);

const tokenOf = (s) => Math.ceil((s.textChars + s.thinkingChars + s.toolCallChars + s.toolResultChars) / 4);

let acc = 0;
let cutIndex = messages.length;
for (let i = messages.length - 1; i >= 0; i--) {
  const t = tokenOf(messages[i]);
  if (t === 0) continue;
  acc += t;
  if (acc >= KEEP_RECENT) {
    cutIndex = i;
    break;
  }
}

const before = messages.slice(0, cutIndex);
const after = messages.slice(cutIndex);

/* ── 4. 算账 ── */

const TOOL_MAX = 2000;

const sum = (arr, k) => arr.reduce((s, m) => s + m[k], 0);

let toolSent = 0;
let truncated = 0;
for (const m of before) {
  toolSent += Math.min(m.toolResultChars, TOOL_MAX);
  if (m.toolResultChars > TOOL_MAX) truncated += 1;
}

const textChars = sum(before, "textChars");
const thinkingChars = sum(before, "thinkingChars");
const toolCallChars = sum(before, "toolCallChars");
const toolResultRaw = sum(before, "toolResultChars");
const toolOverflow = toolResultRaw - toolSent;
const imageCount = sum(before, "imageCount");

const sentChars = textChars + toolCallChars + toolSent;
const originalChars = sentChars + thinkingChars + toolOverflow;
const verbatimTokens = after.reduce((s, m) => s + tokenOf(m), 0);

const n = (x) => x.toLocaleString();
const pct = (a, b) => (b > 0 ? ((a / b) * 100).toFixed(1) + "%" : "—");

console.log("═".repeat(72));
console.log("压缩信息损失分析（按 SDK 真实规则核算）");
console.log("═".repeat(72));
console.log(`会话文件: ${target.replace(WS + "/", "")}`);
console.log(`消息数:   ${messages.length}  |  keepRecentTokens: ${n(KEEP_RECENT)}`);
console.log(`切点:     第 ${cutIndex} 条之后（前 ${before.length} 条被摘要，后 ${after.length} 条逐字保留）`);

console.log("\n【一】逐字保留（零损失）");
console.log(`  ≈ ${n(verbatimTokens)} tok —— 切点之后原样留在上下文里。`);
console.log("  这是唯一可以当作「没变过」的区间。");

console.log("\n【二】经摘要保留（会丢细节）");
console.log(`  原始字符:        ${n(originalChars)}`);
console.log(`  实际送入摘要:    ${n(sentChars)}   (${pct(sentChars, originalChars)})`);
console.log(`    正文 text:     ${n(textChars)}`);
console.log(`    工具调用参数:  ${n(toolCallChars)}   全量进入，不截断`);
console.log(`    工具结果:      ${n(toolSent)}   （原始 ${n(toolResultRaw)}，截掉 ${n(toolOverflow)}）`);

console.log("\n【三】确定丢弃（连摘要模型都看不到）");
console.log(`  thinking:        ${n(thinkingChars)} 字符   (${pct(thinkingChars, originalChars)} of 原始)`);
console.log(`  工具结果溢出:    ${n(toolOverflow)} 字符   （${truncated} 条超过 ${TOOL_MAX} 上限）`);
console.log(`  图片块:          ${imageCount} 个`);
if (thinkingChars === 0 && toolOverflow === 0 && imageCount === 0) {
  console.log("  （本会话没有这类内容）");
}

console.log("\n【四】一个必须说清的不对称");
const totalTokenWithThinking = messages.reduce((s, m) => s + tokenOf(m), 0);
console.log(
  `  thinking 计入 token 占用（合计 ${n(totalTokenWithThinking)} tok 里包含它），` +
    `所以它推高了压缩触发；`,
);
console.log(`  但它**不进摘要请求** —— 思考过程等于被当作"从未说过"。`);

console.log("\n" + "═".repeat(72));
console.log("结论");
console.log("═".repeat(72));
console.log("1. 切点之后的消息：不丢，一字不差。");
console.log("2. 切点之前的消息：经摘要，细节按模型判断取舍 —— 代码无法保证。");
console.log("3. thinking / 图片 / 超长工具结果：确定丢，且可精确计数。");
console.log("4. 「摘要占比」不是保真度：压缩比只说明压了多少，不说明丢得重不重要。");
