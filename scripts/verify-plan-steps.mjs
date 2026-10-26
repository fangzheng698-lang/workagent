/**
 * 计划清单门禁（P1-8）：把 plan 模式输出结构化成可勾选清单。
 *
 * 并行会话已实现 src/plan-steps.ts（纯逻辑）+ ChatPage 接线（钉在输入框上方、
 * 可勾选、带进度摘要）。这里不重做，用 esbuild 打包后真跑逻辑并断言 UI 接线。
 *
 * 守的规则（对齐差距分析 P1-8 + plan-steps.ts 设计注释）：
 *   1. 认得四种步骤形态：有序/无序/勾选框/带序号标题
 *   2. 普通章节标题（## 概览）不算步骤
 *   3. 至少 MIN_PLAN_STEPS(2) 步才算"有信心的计划"，否则不显示清单
 *   4. 代码块内的列表不当步骤
 *   5. 进度靠轮次推断，手动勾选覆盖推断
 *   6. planSummary 输出 "x/y 完成"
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
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-plan-"));
const build = (entry, name) => {
  const out = path.join(tmpDir, name);
  execFileSync(
    esbuildBin,
    [path.resolve(entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`],
    { stdio: "pipe" },
  );
  return out;
};
const p = await import(pathToFileURL(build("src/plan-steps.ts", "plan.mjs")).href);
const {
  MIN_PLAN_STEPS, MAX_PLAN_STEPS, matchStep, extractPlan,
  progressFromTurn, toggleStep, planSummary, looksLikePlan,
} = p;

/* ════════ ① matchStep：四种形态 ════════ */
check("★ 有序列表 `1. 读取配置` 认作步骤", () => {
  assert.deepEqual(matchStep("1. 读取配置"), { text: "读取配置", done: false });
});
check("★ 无序列表 `- 读取配置` 认作步骤", () => {
  assert.deepEqual(matchStep("- 读取配置"), { text: "读取配置", done: false });
});
check("★ 勾选框 `- [x] 已完成` 认作已完成步骤", () => {
  assert.deepEqual(matchStep("- [x] 已完成"), { text: "已完成", done: true });
});
check("★ 带序号标题 `## 第 1 步：读取配置` 认作步骤", () => {
  assert.deepEqual(matchStep("## 第 1 步：读取配置"), { text: "第 1 步：读取配置", done: false });
});
check("★ 普通章节标题 `## 概览` 不算步骤", () => {
  assert.equal(matchStep("## 概览"), null, "章节名不是步骤");
});
check("★ 小数 `3.14` 不被误判为步骤", () => {
  assert.equal(matchStep("3.14 是版本号"), null);
});

/* ════════ ② extractPlan：信心阈值 ════════ */
check("★ 三段有序列表 → 3 步且 confident=true", () => {
  const md = "1. 读配置\n2. 改代码\n3. 跑测试";
  const r = extractPlan(md);
  assert.equal(r.steps.length, 3);
  assert.equal(r.confident, true);
});
check("★ 单步 `1. 做一件事` → confident=false（不显示清单）", () => {
  const r = extractPlan("1. 做一件事");
  assert.equal(r.steps.length, 1);
  assert.equal(r.confident, false);
});
check("★ 代码块内的列表不当步骤", () => {
  const md = "计划如下：\n```\n1. 这是示例代码\n2. 也不是步骤\n```\n1. 真正第一步";
  const r = extractPlan(md);
  assert.equal(r.steps.length, 1, "代码块内的 1./2. 应被忽略");
});

/* ════════ ③ 推断进度 + 手动覆盖 ════════ */
const steps = extractPlan("1. a\n2. b\n3. c\n4. d\n5. e").steps;
check("★ 轮次 2 → 前 2 步完成", () => {
  const prog = progressFromTurn(steps, 2);
  assert.equal(prog.filter((s) => s.done).length, 2);
  assert.equal(prog[0].done && prog[1].done, true);
  assert.equal(prog[2].done, false);
});
check("★ 手动勾选覆盖推断", () => {
  const toggled = toggleStep(steps, "s2");
  assert.equal(toggled[2].done, true, "第三步(s2)应被翻转");
});
check("★ planSummary 输出 'x/y 完成'", () => {
  const sum = planSummary(progressFromTurn(steps, 2));
  assert.equal(sum.total, 5);
  assert.equal(sum.done, 2);
  assert.equal(sum.label, "2/5 完成");
});

/* ════════ ④ 边界 ════════ */
check("★ MAX_PLAN_STEPS 上限 20", () => {
  assert.equal(MAX_PLAN_STEPS, 20);
  const many = Array.from({ length: 40 }, (_, i) => `${i + 1}. 步骤${i}`).join("\n");
  assert.equal(extractPlan(many).steps.length, 20, "超出 20 应截断");
});
check("★ 无步骤文本 → 空且 not confident", () => {
  const r = extractPlan("就是一段普通说明，没有列表");
  assert.equal(r.steps.length, 0);
  assert.equal(r.confident, false);
});
check("★ looksLikePlan 等价于 extractPlan(...).confident", () => {
  assert.equal(looksLikePlan("1. a\n2. b"), true);
  assert.equal(looksLikePlan("随便说两句"), false);
});

/* ════════ ⑤ 源码接线 ════════ */
const strip = (x) => x.replace(/\/\*[\s\S]*?\*\//g, "");
const chatSrc = strip(fs.readFileSync(path.resolve("src/pages/ChatPage.tsx"), "utf8"));
check("★ ChatPage 从 ../plan-steps 引入 extractPlan/looksLikePlan/planSummary/toggleStep", () => {
  assert.ok(/from "\.\.\/plan-steps"/.test(chatSrc), "需引入 ../plan-steps");
  assert.ok(/looksLikePlan/.test(chatSrc), "需用 looksLikePlan 识别计划输出");
  assert.ok(/extractPlan/.test(chatSrc), "需用 extractPlan 提取步骤");
  assert.ok(/planSummary/.test(chatSrc), "需用 planSummary 显示进度");
  assert.ok(/toggleStep|togglePlanStep/.test(chatSrc), "需支持手动勾选");
});
check("★ ChatPage 渲染可勾选清单（checkbox + 进度摘要）", () => {
  assert.ok(/pd-prog/.test(chatSrc), "需渲染进度摘要（planSummary 的 label）");
});

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(fails === 0 ? "\n计划清单门禁全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
