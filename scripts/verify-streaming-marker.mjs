// verify-streaming-marker.mjs
// P1-5 门禁：流式运行指示器从「旋转图标」改为「静态文字 + 小状态点（1s 脉冲）」，
// 并确认 prefers-reduced-motion 覆盖新标记。
// 不涉及业务逻辑单测（纯 CSS/JSX 接线），只做源码级 + 样式级断言。
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const components = read("src/components.tsx");
const chatpage = read("src/pages/ChatPage.tsx");
const css = read("src/styles.css");

// 剥离注释，避免被注释/字符串误导（之前踩过的坑）
function stripComments(s) {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}
const cssCode = stripComments(css);

let pass = 0;
let fail = 0;
const fails = [];
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === false) throw new Error("返回 false");
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    fails.push(name);
    console.log(`  ✗ ${name} —— ${e.message}`);
  }
}

console.log("P1-5 流式标记（calm + reduced-motion）");

await check("CSS 定义 .run-dot 基础样式", () => {
  assert.ok(/\.run-dot\s*\{/.test(cssCode), "缺少 .run-dot 规则");
  return true;
});

await check(".run-dot.thinking 变体存在（紫色思考点）", () => {
  assert.ok(/\.run-dot\.thinking\s*\{/.test(cssCode), "缺少 .run-dot.thinking");
  return true;
});

await check("@keyframes run-dot-pulse 存在（1s 脉冲）", () => {
  assert.ok(/@keyframes\s+run-dot-pulse\b/.test(cssCode), "缺少 run-dot-pulse 关键帧");
  return true;
});

await check("脉冲为透明度变化而非旋转（尊重文档 ADR 0149）", () => {
  const m = cssCode.match(/@keyframes\s+run-dot-pulse\s*\{([\s\S]*?)\}/);
  assert.ok(m, "未匹配到关键帧体");
  assert.ok(/opacity/.test(m[1]), "脉冲应作用于 opacity，而非 transform: rotate");
  assert.ok(!/rotate/.test(m[1]), "不应再出现旋转");
  return true;
});

await check("prefers-reduced-motion 覆盖 .run-dot 与 .run-dot.thinking", () => {
  // 文件里有多处 reduced-motion 媒体查询，取最后一个（含 .tp-spin 的完整块）
  const i = cssCode.lastIndexOf("@media (prefers-reduced-motion: reduce)");
  assert.ok(i >= 0, "缺少 reduced-motion 媒体查询");
  const block = cssCode.slice(i);
  assert.ok(/\.run-dot\b/.test(block), "reduced-motion 未禁用 .run-dot");
  assert.ok(/\.run-dot\.thinking\b/.test(block), "reduced-motion 未禁用 .run-dot.thinking");
  assert.ok(/animation:\s*none/.test(block), "reduced-motion 未设 animation:none");
  return true;
});

await check("ProcessBlock 思考态用 calm 点（run-dot thinking）", () => {
  assert.ok(/className="run-dot thinking"/.test(components), "ProcessBlock 未改用 run-dot thinking");
  return true;
});

await check("ProcessBlock 思考态不再用旋转 RefreshCw", () => {
  // 仅校验 ProcessBlock 这一处：去掉注释后不应再有「RefreshCw ... spin」紧邻思考块
  const stripped = stripComments(components);
  // 在 done? 分支里找：done 用 Check，否则用 run-dot thinking
  assert.ok(!/done \? <Check[^>]*> : <RefreshCw[^>]*spin/.test(stripped), "ProcessBlock 仍在用旋转图标");
  return true;
});

await check("streaming-line 用 calm 点（run-dot）且保留静态文字", () => {
  assert.ok(/className="run-dot"[^>]*\/>\s*Cortex 正在处理/.test(chatpage), "streaming-line 未改用 run-dot + 文字");
  return true;
});

await check("streaming-line 不再用旋转 RefreshCw", () => {
  const stripped = stripComments(chatpage);
  assert.ok(!/streaming-line[^]*?<RefreshCw[^>]*spin/.test(stripped), "streaming-line 仍在用旋转图标");
  return true;
});

await check("RefreshCw import 仍被使用（工具行 87 行），不被误删", () => {
  assert.ok(/import \{[^}]*RefreshCw/.test(components), "RefreshCw 仍应被 import");
  assert.ok(/phase === "running" \? <RefreshCw/.test(components), "工具行仍用 RefreshCw（非思考块）");
  return true;
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log("失败项：" + fails.join("、"));
  process.exit(1);
}
console.log("P1-5 门禁全绿");
