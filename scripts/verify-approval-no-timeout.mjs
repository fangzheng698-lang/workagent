/**
 * 审批卡「无时间限制」不变量门禁。
 *
 * 契约：审批请求发出后**没有定时器**，也不在事件里下发倒计时时钟；
 * 只有用户在卡上点「允许本次 / 总是允许 / 拒绝」才会结束等待。
 * 渲染层不得再画倒计时或「已超时」态 —— 那会让用户以为卡会自己消失。
 *
 * 源码级断言必须先剥注释（AGENTS.md §7），否则文档里的历史描述会把断言骗绿。
 * 运行：node scripts/verify-approval-no-timeout.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const pi = strip(readFileSync("electron/pi-runtime.ts", "utf8"));
const security = strip(readFileSync("electron/core/security-center.ts", "utf8"));
const bridge = strip(readFileSync("src/bridge.ts", "utf8"));
const approval = strip(readFileSync("src/Approval.tsx", "utf8"));
const trace = strip(readFileSync("src/TraceTabs.tsx", "utf8"));

await test("主进程审批等待没有计时器、没有 timeout 决策", () => {
  assert.doesNotMatch(pi, /APPROVAL_TIMEOUT_MS/, "不应再有时长常量");
  assert.doesNotMatch(pi, /resolve\(\s*["']timeout["']\s*\)/, "不应再自动按超时收尾");
  assert.doesNotMatch(pi, /type\s+ApprovalDecision\s*=\s*[^;]*["']timeout["']/, "决策枚举不应含 timeout");
  assert.doesNotMatch(security, /reply\s*===\s*["']timeout["']/, "安全中心不应再判超时");

  const start = pi.indexOf("requestApproval(req:");
  assert.ok(start >= 0, "应能定位 requestApproval 实现");
  const body = pi.slice(start, pi.indexOf("resolveApproval(id:", start));
  assert.doesNotMatch(body, /setTimeout/, "requestApproval 不应起定时器");
});

await test("审批卡事件不再下发倒计时时钟", () => {
  /* 负向前瞻拦住下一个事件类型，避免 approval-request 定义行"借"到后面
     browser-secret-input 的 timeoutMs（它有自己的时限，不在本次改动范围）。 */
  const clockAfterApproval = (src) =>
    /type:\s*["']approval-request["'](?:(?!type:\s*["'][a-zA-Z-]+["'])[\s\S]){0,600}?(timeoutMs|issuedAt)/.test(src);
  assert.ok(!clockAfterApproval(pi), "pi-runtime 的审批事件不应带时钟字段");
  assert.ok(!clockAfterApproval(bridge), "bridge 的审批事件不应带时钟字段");
  assert.ok(/type:\s*["']approval-request["']/.test(pi), "发卡事件本身必须保留");
});

await test("渲染层不画倒计时/过期态，卡片按钮始终可点", () => {
  assert.doesNotMatch(approval, /approvalRemainingMs|approval-clock|formatRemain|\bexpired\b/);
  assert.doesNotMatch(trace, /approvalRemainingMs|tj-approval-timer/);
  assert.doesNotMatch(approval, /disabled=\{busy\s*\|\|\s*expired\}/);
});
