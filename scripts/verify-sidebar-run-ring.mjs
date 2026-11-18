/**
 * 侧栏运行状态环 + 会话授权旁注限时消失 —— 源码级接线门禁。
 *
 * ## 背景（2026-11-14 用户反馈）
 *
 * 1. 侧栏会话执行中的四角星靠光晕呼吸（recent-run-glow），用户读成
 *    "闪烁"，与对话内折叠体的旋转环不是一套语言 → 改成 LoaderCircle
 *    旋转环（run-ring），running 蓝、confirm 琥珀。
 * 2. 「已按会话授权：后续同类 ×× 自动放行」灰字常驻对话挤占空间 →
 *    审批旁注（授权和拒绝）标 ephemeral，10 秒后从对话流移除。
 *
 * ## 为什么是源码级而不是 e2e
 *
 * 两处判据都埋在事件流里（approval-resolved 是一次 IPC 回调），e2e 要
 * 起真实模型、发真提示词才能撞到（verify-approval 已经覆盖那条链路）。
 * 这里守住**结构**：组件用哪个图标、动画名、ephemeral 标记与定时移除
 * 是否接线。行为级断言归 verify-session-status-e2e（黄/蓝点时序）与
 * verify-approval（审批链路）。
 */
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

/** 去注释后再匹配 —— 注释里的同名符号会让断言恒真（踩过）。 */
function stripComments(s) {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

let pass = 0, fail = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === false) throw new Error("返回 false");
    pass++;
    console.log(`✅ ${name}`);
  } catch (e) {
    fail++;
    console.log(`❌ ${name} —— ${e.message}`);
  }
}

const app = stripComments(read("src/App.tsx"));
const css = stripComments(read("src/styles.css"));
const runtime = stripComments(read("src/usePiRuntime.ts"));

console.log("── 侧栏运行状态环 ──");

await check("RunMark 是自绘 SVG 星芒（中心星 + 拖尾弧），不是 lucide 图标", () => {
  const m = app.match(/function RunMark\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(m, "找不到 RunMark 组件");
  assert.ok(/<svg className="run-ring"/.test(m[0]), "RunMark 不是自绘 svg");
  /* 形态三要素：中心四角星 + 外圈弧 + stroke 而非 fill */
  assert.ok(/fill="currentColor"/.test(m[0]) && /stroke="currentColor"/.test(m[0]),
    "缺少 中心星(fill) + 轨道弧(stroke) 的组合");
  assert.ok(!/LoaderPinwheel|LoaderCircle/.test(m[0]),
    "不应直接用 lucide 的 Loader 图标（对齐 WorkBuddy 但形态要区分开）");
  assert.ok(!/run-spark/.test(m[0]), "RunMark 仍在用旧星标 svg");
});

await check("App.tsx 不再从 lucide-react 导入 Loader 系图标", () => {
  const m = app.match(/import\s*\{[^}]*\}\s*from\s*"lucide-react"/);
  assert.ok(m && !/Loader(Pinwheel|Circle)?\b/.test(m[0]), "import 里还残留 Loader 系图标");
});

await check("CSS：.run-ring 挂 tp-rotate 旋转动画", () => {
  const m = css.match(/\.recent-item \.recent-run \.run-ring\s*\{[^}]*\}/);
  assert.ok(m, "缺少 .run-ring 规则");
  assert.ok(/tp-rotate/.test(m[0]), ".run-ring 没有用 tp-rotate");
  assert.ok(/infinite/.test(m[0]), ".run-ring 动画不是 infinite");
});

await check("等审批的会话行显示「待确认」，不是只靠转圈", () => {
  assert.ok(/className="recent-pending"/.test(app), "侧栏确认态没有 recent-pending");
  assert.ok(/>待确认</.test(app), "确认态文案不是「待确认」");
  assert.ok(/\.recent-item \.recent-pending\s*\{[^}]*var\(--amber-deep\)/.test(css),
    "待确认标签没有用琥珀字");
});

await check("CSS：running 用绿色（用户要求）、confirm 用琥珀", () => {
  const base = css.match(/\.recent-item \.recent-run\s*\{[^}]*\}/);
  assert.ok(base && /var\(--green\)/.test(base[0]), "基础态不是 var(--green)");
  const confirm = css.match(/\.recent-item \.recent-run\.confirm\s*\{[^}]*\}/);
  assert.ok(confirm && /var\(--amber\)/.test(confirm[0]), "confirm 态不是 var(--amber)");
});

await check("旧的 run-spark 引用已从组件与 CSS 移除", () => {
  assert.ok(!/run-spark/.test(app), "App.tsx 还残留 run-spark");
  assert.ok(!/\.run-spark/.test(css), "styles.css 还残留 .run-spark 选择器");
});

await check("recent-run-glow keyframes 保留（reduced-motion 探针清单引用它）", () => {
  assert.ok(/@keyframes recent-run-glow/.test(css),
    "删掉 keyframes 会让 verify-reduced-motion 的基线缺一项");
});

await check("reduced-motion 白名单放慢 .run-ring（停掉会让用户以为卡死）", () => {
  /* 总闸 = 含全局 `*` 选择器兜底的那一个媒体查询块（文件里有多处
     reduced-motion 块，lastIndexOf 会命中后面的组件级块）。 */
  const blocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?(?=\n\}|$)/g)];
  const gate = blocks.map((m) => m[0]).find((b) => /animation-duration:\s*0?\.?\d+ms\s*!important/.test(b) && /scroll-behavior:\s*auto/.test(b));
  assert.ok(gate, "找不到全局兜底总闸");
  assert.ok(/\.run-ring/.test(gate), "总闸的白名单里没有 .run-ring");
  assert.ok(/infinite !important/.test(gate), "白名单不是放慢（infinite !important）而是停掉");
});

console.log("── 会话授权旁注限时消失 ──");

await check("ChatBlock 有 ephemeral 字段", () => {
  assert.ok(/ephemeral\?:\s*boolean/.test(runtime), "ChatBlock 缺 ephemeral?: boolean");
});

await check("EPHEMERAL_NOTICE_MS 常量存在且为 10 秒", () => {
  const m = runtime.match(/export const EPHEMERAL_NOTICE_MS\s*=\s*([\d_]+);/);
  assert.ok(m, "找不到常量");
  assert.equal(Number(m[1].replace(/_/g, "")), 10_000, "值不是 10000");
});

await check("approval-resolved 把已标 ephemeral 的审批旁注到点按 id 收掉", () => {
  const m = runtime.match(/case "approval-resolved":\s*\{[\s\S]*?\n        \}/);
  assert.ok(m, "找不到 approval-resolved 分支");
  assert.ok(/n\.ephemeral/.test(m[0]), "移除条件没有看块上的 ephemeral 标记");
  assert.ok(/dismissEphemeral\(n\.id\)/.test(m[0]), "没有按 id 收掉");
  assert.ok(!/!n\.deny/.test(m[0].split("dismissEphemeral")[1] ?? ""),
    "拒绝行不该被排除在限时移除之外");
});

await check("拒绝旁注在产出时就标 ephemeral（不常驻）", () => {
  const note = fs.readFileSync(path.resolve("src/approval-note.ts"), "utf8");
  const deny = note.slice(note.indexOf("const deny: DenyInfo"));
  assert.ok(/ephemeral:\s*true/.test(deny), "拒绝块没有 ephemeral: true");
});

/**
 * 渲染接线：字段、常量、定时器都齐了，但组件没把类名画出来，
 * CSS 就是一张废纸 —— 旁注会常驻，10 秒淡出完全不发生。
 *
 * 这条漏过一次：styles.css 的 `.compaction-note.ephemeral` 和
 * usePiRuntime 的移除逻辑都已提交，components.tsx 却一直没接线，
 * 上面四条断言全绿也发现不了。守的是**真正渲染的那条路径**。
 */
await check("组件把 ephemeral 画成类名（否则 CSS 不生效）", () => {
  const comp = fs.readFileSync(path.resolve("src/components.tsx"), "utf8");
  const branch = comp.match(/case "notice":[\s\S]*?default:/)?.[0] ?? "";
  assert.ok(branch, "找不到 notice 渲染分支");
  assert.ok(/b\.ephemeral\s*\?/.test(branch), "notice 分支没有读 b.ephemeral");
  assert.ok(/\$\{fade\}/.test(branch), "类名没有拼上 ephemeral 变量");
  assert.ok(/compaction-note quiet\$\{fade\}/.test(branch), "quiet 分支没带上 ephemeral");
});

console.log("");
console.log(fail === 0 ? "全部通过" : `${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);
