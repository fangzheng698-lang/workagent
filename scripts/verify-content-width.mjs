// verify-content-width.mjs
// P1-6 门禁：对话阅读宽度可拖拽（默认撑满 + 拖拽收窄居中限宽 + 持久化），
// 并把 body 硬约束 min-width:1100px 降到更温和的地板。
// 纯 CSS/JSX 接线 + 源码级断言（无业务逻辑单测）。
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const chatpage = read("src/pages/ChatPage.tsx");
const css = read("src/styles.css");

function stripComments(s) {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}
const cssCode = stripComments(css);

let pass = 0, fail = 0;
const fails = [];
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === false) throw new Error("返回 false");
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++; fails.push(name);
    console.log(`  ✗ ${name} —— ${e.message}`);
  }
}

console.log("P1-6 内容宽度可拖拽 + 最小宽度预留");

await check("CSS 定义 .conv-width-handle 把手", () => {
  assert.ok(/\.conv-width-handle\s*\{/.test(cssCode), "缺少 .conv-width-handle");
  return true;
});

await check(".conversation 应用 --conv-max 且默认撑满（var 回退 none）", () => {
  const m = cssCode.match(/\.conversation-page \.conversation\s*\{([\s\S]*?)\n\}/);
  assert.ok(m, "未匹配到 .conversation-page .conversation 规则");
  assert.ok(/max-width:\s*var\(--conv-max,\s*none\)/.test(m[1]), "缺少 max-width: var(--conv-max, none)");
  assert.ok(/max-width:\s*var\(--conv-max,\s*var\(--cb-chat-max-content-width,\s*832px\)\)/.test(m[1]), "未拖拽时应回退动态阅读列宽");
  assert.ok(/margin-inline:\s*auto/.test(m[1]), "缺少 margin-inline: auto（收窄后应居中）");
  return true;
});

await check("把手 hover/拖拽时显形（::after 背景）", () => {
  assert.ok(/\.conv-width-handle:\s*hover::after/.test(cssCode), "缺少 hover 显形");
  assert.ok(/body\.col-resizing \.conv-width-handle::after/.test(cssCode), "缺少拖拽中显形");
  return true;
});

await check("body min-width 不再硬编码 1100px（降到温和地板）", () => {
  const m = cssCode.match(/body\s*\{[^}]*\}/);
  assert.ok(m, "未匹配 body 规则");
  assert.ok(!/min-width:\s*1100px/.test(m[0]), "body 仍是 min-width:1100px");
  assert.ok(/min-width:\s*\d+px/.test(m[0]), "缺少 min-width 地板");
  return true;
});

await check("ChatPage 渲染拖拽把手（conv-width-handle 元素）", () => {
  assert.ok(/className="conv-width-handle"/.test(chatpage), "缺少 conv-width-handle 元素");
  return true;
});

await check("把手绑定指针事件（down/move/up + 双击重置）", () => {
  assert.ok(/onPointerDown=\{onWidthDown\}/.test(chatpage), "缺 onPointerDown");
  assert.ok(/onPointerMove=\{onWidthMove\}/.test(chatpage), "缺 onPointerMove");
  assert.ok(/onPointerUp=\{onWidthUp\}/.test(chatpage), "缺 onPointerUp");
  assert.ok(/onDoubleClick=\{resetWidth\}/.test(chatpage), "缺双击重置");
  return true;
});

await check("拖拽逻辑：宽度钳制到 [560, 页宽]（最小宽度预留下限）", () => {
  assert.ok(/Math\.max\(560/.test(chatpage), "缺下限 560");
  assert.ok(/Math\.min\(s\.pageW/.test(chatpage), "缺上限（页宽）");
  return true;
});

await check("拖拽逻辑：写入 --conv-max 并持久化 localStorage", () => {
  assert.ok(/setProperty\("--conv-max"/.test(chatpage), "未写 --conv-max");
  assert.ok(/localStorage\.setItem\("cortex:content-width"/.test(chatpage), "未持久化宽度");
  return true;
});

await check("恢复：挂载时读取持久化宽度并回填 --conv-max", () => {
  assert.ok(/localStorage\.getItem\("cortex:content-width"\)/.test(chatpage), "未读取持久化宽度");
  assert.ok(/setProperty\("--conv-max", `\$\{n\}px`\)/.test(chatpage) || /`\$\{n\}px`/.test(chatpage), "恢复时未回填");
  return true;
});

await check("收窄到接近页宽时回退为撑满（removeProperty）", () => {
  assert.ok(/removeProperty\("--conv-max"\)/.test(chatpage), "未回退撑满");
  assert.ok(/localStorage\.removeItem\("cortex:content-width"\)/.test(chatpage), "未清除持久化");
  return true;
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log("失败项：" + fails.join("、"));
  process.exit(1);
}
console.log("P1-6 门禁全绿");
