/**
 * 范围闸 UI 接线门禁（第 5 步）—— 源码级断言。
 *
 * 为什么单测不够：scope-gate.test.mjs 钉死了裁决纯函数，
 * verify-scope-gate.mjs 钉死了 settings → 安全闸 → system prompt 的链路。
 * 这里补最后一截：**用户怎么配授权、怎么看到授权上下文**。
 * 漏掉任何一环，范围闸在真实会话里就是"配置了但看不见也改不了"。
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

let fails = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) fails++;
}

/* ── 1. 前端 settings 镜像能承载 engagement ── */
check(
  "前端 Settings 镜像含 engagement 字段",
  /engagement\??\s*:/.test(bridge),
);

/* ── 2. 设置页授权范围面板 ── */
check(
  "设置页有授权范围面板组件",
  /function\s+ScopePanel\s*\(/.test(settingsPage),
);
check(
  "设置页渲染授权范围面板",
  /<ScopePanel\b/.test(settingsPage),
);
check(
  "会话级 scope 绑定写 engagement.bindings",
  /engagement\.bindings|bindings\s*:\s*\{\s*\.\.\./.test(settingsPage),
);
check(
  "面板保存走 saveSettings({ engagement })",
  /saveSettings\s*\(\s*\{\s*engagement\s*:/.test(settingsPage),
);

/* ── 3. 审批卡显示 scope 上下文 ── */
check(
  "ApprovalRequest 含 scopeName 字段",
  /scopeName\??\s*:/.test(approval),
);
check(
  "审批卡渲染授权范围标识",
  /授权范围/.test(approval) && /req\.scopeName/.test(approval),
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

/* ── 4. 运行期热更 + 预算计数 ── */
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
if (fails === 0) console.log("范围闸 UI 接线门禁通过");
else console.log(`${fails} 项未接线（第 5 步骨架预期红灯）`);
process.exit(fails === 0 ? 0 : 1);
