/**
 * 范围闸 UI 接线门禁（HIT 修订版，§8.5）—— 源码级断言。
 *
 * 修订背景（设计方案 §8）：授权不再预配置（ScopePanel 编辑表单已废弃），
 * 改为 HIT 运行时授权：模型调 request_engagement 提交草案 → 弹审批卡
 * （允许一次 / 本次会话始终允许 / 拒绝）→ 决策回写。
 *
 * 对标 WorkBuddy（asar 实证）：授权动作全在审批卡，设置页只放通用策略。
 *
 * 源码级断言先 stripComments 再匹配——注释里写同名符号会让断言恒真。
 */
import * as fs from "node:fs";

const strip = (s) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const read = (p) => strip(fs.readFileSync(p, "utf8"));

const bridge = read("src/bridge.ts");
const settingsPage = read("src/pages/SettingsPage.tsx");
const approval = read("src/Approval.tsx");
const useRuntime = read("src/usePiRuntime.ts");
const runtime = read("electron/pi-runtime.ts");
const main = read("electron/main.ts");
const gate = read("electron/core/scope-gate.ts");
const engTool = fs.existsSync("electron/core/engagement-tool.ts")
  ? read("electron/core/engagement-tool.ts")
  : "";

let fails = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) fails++;
}

/* ── 1. 草案展示链路：approval-request 带 scopeProposal ── */
check(
  "bridge approval-request 事件带 scopeProposal",
  /scopeProposal\??\s*:/.test(bridge),
);
check(
  "ApprovalRequest 含 scopeProposal 字段",
  /scopeProposal\??\s*:/.test(approval),
);
check(
  "审批卡渲染授权草案",
  /req\.scopeProposal/.test(approval),
);
check(
  "主进程 requestApproval 支持携带草案",
  /scopeProposal\??\s*:/.test(runtime) && /scopeProposal/.test(approval),
);
check(
  "前端审批事件回填 scopeProposal",
  /scopeProposal\s*:\s*e\.scopeProposal/.test(useRuntime),
);

/* ── 2. HIT 三按钮语义（复用 allow/always/deny，文案换 scope 语义） ── */
check(
  "草案卡按钮文案：允许一次",
  /允许一次/.test(approval),
);
check(
  "草案卡按钮文案：本次会话始终允许",
  /本次会话始终允许/.test(approval),
);
check(
  "决策回发仍走 bridge.approve(allow|always|deny)",
  /approve\(id,\s*decision/.test(useRuntime) || /approve\s*\(/.test(useRuntime),
);

/* ── 3. request_engagement 工具（模型提交授权草案的入口） ── */
check(
  "engagement-tool.ts 定义 request_engagement",
  /name:\s*"request_engagement"/.test(engTool),
);
check(
  "工具挂进会话 customTools",
  /engagementToolFor|buildEngagementTool/.test(runtime),
);
check(
  "范围闸 deny 引导模型提案（request_engagement 出现在 deny reason）",
  /request_engagement/.test(runtime),
);

/* ── 4. HIT 决策落点（pi-runtime） ── */
check(
  "「允许一次」：scopeOnceArmed 短路（不产生绑定）",
  /scopeOnceArmed/.test(runtime),
);
check(
  "「本次会话始终允许」：绑定写 engagement.bindings",
  /mergeScopeBinding/.test(runtime),
);
check(
  "拒绝返回 error 给模型",
  /用户拒绝授权/.test(runtime),
);

/* ── 5. mergeScopeBinding 纯函数（scope-gate） ── */
check(
  "scope-gate 导出 mergeScopeBinding",
  /export function mergeScopeBinding/.test(gate),
);

/* ── 6. 设置页改只读展示（不再有编辑表单） ── */
check(
  "设置页保留授权范围只读展示",
  /授权范围/.test(settingsPage),
);
check(
  "设置页不再写 engagement.bindings（编辑入口已废弃）",
  !/saveSettings\s*\(\s*\{\s*engagement\s*:/.test(settingsPage),
);
check(
  "设置页不再有编辑表单（editing 状态与 scope-form 已移除）",
  !/setEditing|scope-form/.test(settingsPage),
);

/* ── 7. 保留：scopeName 上下文 + 热更 + 预算计数 ── */
check(
  "前端 Settings 镜像含 engagement 字段",
  /engagement\??\s*:/.test(bridge),
);
check(
  "approval-request 事件带 scopeName",
  /scopeName\??\s*:/.test(bridge) && /scopeName\??\s*:/.test(runtime),
);
check(
  "前端审批事件回填 scopeName",
  /scopeName\s*:\s*e\.scopeName/.test(useRuntime),
);
check(
  "主进程 requestApproval 发 scopeName",
  /scopeName\s*:\s*this\.currentScope\s*\(\)\s*\?/.test(runtime),
);
check(
  "pi-runtime 有 setEngagement 热更入口",
  /setEngagement\s*\(/.test(runtime),
);
check(
  "主进程 settings:save 热更 engagement",
  /setEngagement/.test(main),
);
check(
  "securityGateDeps 传 scopeCtx 真实计数",
  /scopeCtx\s*:\s*\(\)\s*=>/.test(runtime) && /usedHosts/.test(runtime) && /usedRequests/.test(runtime),
);

console.log("");
if (fails === 0) console.log("范围闸 HIT 接线门禁通过");
else console.log(`${fails} 项未接线（HIT 修订预期红灯）`);
process.exit(fails === 0 ? 0 : 1);
