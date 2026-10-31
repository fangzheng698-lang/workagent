/**
 * 计划模式工具面收敛门禁。
 *
 * ## 守的契约
 *
 * plan-like 策略（write+exec 双 deny）下，模型激活面**不含**写/执行工具；
 * 非 plan 策略原样透传。这是"选择层预防"（模型看不见就不试），
 * 与执行层 deny（试了也拦）互补 —— 两层都在才是完整闭环。
 *
 * ## 变异
 *
 * 摘 planToolSurface 接线（恢复原 residentToolNames 透传），本门禁的
 * 源码级断言必红。既有 verify-plan-gate 只锁"切模式下发策略"，
 * 锁不到工具面 —— 这里的后三断言补上那一半。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(path.resolve("dist-electron/cerebro/plan-tools.js")).href);
const { isPlanLikePolicy, planToolSurface, PLAN_MODE_REMOVED_TOOLS } = mod;

let fails = 0;
const check = (label, fn) => {
  try {
    const note = fn();
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const PLAN = { read: "allow", write: "deny", exec: "deny", external: "ask" };
const CAUTIOUS = { read: "allow", write: "ask", exec: "ask", external: "ask" };
const BALANCED = { read: "allow", write: "allow", exec: "ask", external: "ask" };
const FULL = { read: "allow", write: "allow", exec: "allow", external: "ask" };
const ALL_TOOLS = ["read", "write", "edit", "ls", "grep", "find", "bash", "powershell", "fetch", "web_search", "task_list", "memory_search", "install_capability"];

/* ══════ 1. plan-like 判定 ══════ */

check("plan-only 策略 → plan-like", () => {
  assert.equal(isPlanLikePolicy(PLAN), true);
});
check("手写同值策略 → plan-like（判行为不判标签）", () => {
  assert.equal(isPlanLikePolicy({ read: "allow", write: "deny", exec: "deny", external: "ask" }), true);
});
check("cautious / balanced / full → 非 plan-like", () => {
  assert.equal(isPlanLikePolicy(CAUTIOUS), false);
  assert.equal(isPlanLikePolicy(BALANCED), false);
  assert.equal(isPlanLikePolicy(FULL), false);
});

/* ══════ 2. 摘面与留面 ══════ */

check("plan 下写/执行工具被摘", () => {
  const kept = planToolSurface(ALL_TOOLS, PLAN);
  for (const gone of ["write", "edit", "bash", "powershell", "install_capability"]) {
    assert.ok(!kept.includes(gone), `${gone} 应被摘掉`);
  }
});
check("plan 下只读与规划工具保留", () => {
  const kept = planToolSurface(ALL_TOOLS, PLAN);
  for (const keep of ["read", "ls", "grep", "find", "fetch", "web_search", "task_list", "memory_search"]) {
    assert.ok(kept.includes(keep), `${keep} 应保留`);
  }
});
check("plan 下顺序不变", () => {
  const kept = planToolSurface(ALL_TOOLS, PLAN);
  const expected = ALL_TOOLS.filter((n) => !PLAN_MODE_REMOVED_TOOLS.has(n));
  assert.deepEqual(kept, expected);
});
check("非 plan 策略原样透传", () => {
  assert.deepEqual(planToolSurface(ALL_TOOLS, CAUTIOUS), ALL_TOOLS);
  assert.deepEqual(planToolSurface(ALL_TOOLS, BALANCED), ALL_TOOLS);
  assert.deepEqual(planToolSurface(ALL_TOOLS, FULL), ALL_TOOLS);
});
check("未知工具在 plan 下保留（摘的只是已证实的写/执行）", () => {
  const kept = planToolSurface(["some_mcp_tool", "read"], PLAN);
  assert.deepEqual(kept, ["some_mcp_tool", "read"]);
});

/* ══════ 3. 接线（源码级，先剥注释再匹配） ══════ */

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const rt = strip(fs.readFileSync("electron/pi-runtime.ts", "utf-8"));

check("★ 接线：启动激活面走 planToolSurface", () => {
  assert.ok(/setActiveToolsByName\(planToolSurface\(residentToolNames\(all\), this\.policy\)\)/.test(rt),
    "启动激活未接 planToolSurface");
});
check("★ 接线：模型切换后激活面走 planToolSurface", () => {
  assert.ok(/setActiveToolsByName\(planToolSurface\(residentToolNames\(session\.getAllTools\(\)\.map\(\(t\) => t\.name\)\), this\.policy\)\)/.test(rt),
    "切换后激活未接 planToolSurface");
});
check("★ 接线：热重载激活面走 planToolSurface", () => {
  assert.ok(/planToolSurface\(residentToolNames\(session\.getAllTools\(\)\.map\(\(t\) => t\.name\)\), this\.policy\)/.test(rt),
    "hotReloadCapabilities 未接 planToolSurface");
});
check("★ 接线：setPolicy 热更后同步工具面", () => {
  const setPolicyBody = rt.slice(rt.indexOf("setPolicy(raw: unknown)"), rt.indexOf("currentPolicy()"));
  assert.ok(/planToolSurface/.test(setPolicyBody), "setPolicy 未同步工具面（切档不生效）");
});

console.log(`\n${fails === 0 ? "✅ 计划模式工具面门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
