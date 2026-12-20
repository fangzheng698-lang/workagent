/**
 * 范围闸接线门禁 —— 真实链路行为（第 3 步）。
 *
 * 与 verify-scope-gate.mjs 的分工：
 *   · verify-scope-gate.mjs  = 源码级接线断言（结构在不在）
 *   · 本脚本                  = import 编译产物跑真实行为（判据落在 outcome）
 *
 * 只 import dist-electron/ 的真实模块，不手抄判据（与 verify-security-center.mjs
 * 同纪律）。跑之前必须 `npx tsc -b tsconfig.electron.json --force` 出最新产物。
 *
 * 守住的契约：
 *   1. settings 的 engagement 解析：合法条目保留、非法条目整条丢弃、缺省为空
 *   2. 无 scope（老调用方不传依赖）→ 行为零变化
 *   3. 超范围 → gateSecurityCall block + 写"范围闸"审计
 *   4. 范围内 → 继续走下游规则（审批卡）；硬底线 cmd-sudo deny 仍压过范围
 */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import * as path from "node:path";

const sec = await import(pathToFileURL(path.resolve("dist-electron/core/security-center.js")).href);
const settings = await import(pathToFileURL(path.resolve("dist-electron/core/settings-store.js")).href);
const { gateSecurityCall, DEFAULT_SECURITY_CONFIG } = sec;
const { normalizeSettingsForTest } = settings;

let fails = 0;
const check = async (label, fn) => {
  try {
    await fn();
    console.log(`✅ ${label}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const AUTH = {
  ref: "SOW-2026-118 / XX 公司盖章", issuer: "XX 公司",
  validFrom: "2026-11-01", validUntil: "2026-12-31",
};
const labScope = {
  id: "lab-2026q4", name: "XX 系统授权测试 2026Q4", authorization: AUTH,
  targets: ["10.2.38.0/28"], exclusions: ["10.2.38.1"],
  methods: ["recon", "scan"], forbidden: ["waf-evasion"],
  budgets: { maxHosts: 2, maxRequests: 100 },
};

/** 记录所有审计与审批的 deps。 */
function deps(over = {}) {
  const log = [];
  const d = {
    cfg: () => structuredClone(DEFAULT_SECURITY_CONFIG),
    requestApproval: async (info) => { log.push({ approval: info }); return "allow"; },
    audit: (e) => log.push({ audit: e }),
    backup: () => {},
    ...over,
    _log: log,
  };
  return d;
}

/* ── 1. settings engagement 解析 ── */
await check("settings：缺省 engagement 为空壳（无范围闸）", () => {
  const s = normalizeSettingsForTest({});
  assert.deepEqual(s.engagement, { bindings: {}, scopes: {} });
});

await check("settings：合法 scope 保留，非法条目整条丢弃", () => {
  const s = normalizeSettingsForTest({
    engagement: {
      bindings: { conv1: "lab-2026q4", conv2: "missing" },
      scopes: { "lab-2026q4": labScope, bad: null },
    },
  });
  assert.ok(s.engagement.scopes["lab-2026q4"], "合法 scope 应保留");
  assert.equal(s.engagement.scopes["bad"], undefined, "坏 scope 应丢弃");
  assert.equal(s.engagement.bindings.conv1, "lab-2026q4");
  assert.equal(s.engagement.bindings.conv2, undefined, "悬空绑定应丢弃");
});

/* ── 2. 无 scope：老调用方零变化 ── */
await check("无 scope 依赖 → 超范围命令也不拦（向后兼容）", async () => {
  const d = deps();
  const r = await gateSecurityCall(
    { tool: "bash", input: { command: "nmap 10.2.99.99" }, trust: "partial" },
    d,
  );
  assert.equal(r.block, undefined, `老调用方不该被拦：${JSON.stringify(r)}`);
  assert.equal(d._log.some((x) => x.audit?.kind === "范围闸"), false);
});

/* ── 3. 超范围拦截 + 审计 ── */
await check("超范围目标 → block + 写范围闸审计", async () => {
  const d = deps({ scope: () => labScope, scopeCtx: () => ({ turnCount: 1, usedHosts: new Set(), usedRequests: 0 }) });
  const r = await gateSecurityCall(
    { tool: "bash", input: { command: "nmap 10.2.99.99" }, trust: "partial" },
    d,
  );
  assert.equal(r.block, true, `应拦：${JSON.stringify(r)}`);
  assert.match(r.reason, /范围闸/);
  assert.match(r.reason, /10\.2\.99\.99/);
  assert.ok(d._log.some((x) => x.audit?.kind === "范围闸" && x.audit.action === "blocked"), "应写范围闸审计");
});

await check("超范围拦截不进审批卡（范围闸在审批之前）", async () => {
  const d = deps({ scope: () => labScope, scopeCtx: () => ({ turnCount: 1, usedHosts: new Set(), usedRequests: 0 }) });
  await gateSecurityCall(
    { tool: "bash", input: { command: "nmap 10.2.99.99" }, trust: "partial" },
    d,
  );
  assert.equal(d._log.some((x) => x.approval), false, "超范围不该弹审批卡");
});

/* ── 4. 范围内 + 硬底线压范围 ── */
await check("范围内命令 → 范围闸放行，继续走下游（不 block）", async () => {
  const d = deps({ scope: () => labScope, scopeCtx: () => ({ turnCount: 1, usedHosts: new Set(), usedRequests: 0 }) });
  const r = await gateSecurityCall(
    { tool: "bash", input: { command: "nmap -sV 10.2.38.10" }, trust: "partial" },
    d,
  );
  assert.equal(r.block, undefined, `范围内不该拦：${JSON.stringify(r)}`);
  assert.equal(d._log.some((x) => x.audit?.kind === "范围闸" && x.audit.action === "blocked"), false);
});

await check("硬底线压范围：范围内 sudo nmap 仍被 cmd-sudo deny 拦", async () => {
  const d = deps({ scope: () => labScope, scopeCtx: () => ({ turnCount: 1, usedHosts: new Set(), usedRequests: 0 }) });
  const r = await gateSecurityCall(
    { tool: "bash", input: { command: "sudo nmap -sV 10.2.38.10" }, trust: "partial" },
    d,
  );
  assert.equal(r.block, true, "cmd-sudo deny 应压过范围放行");
  assert.ok(d._log.some((x) => x.audit?.kind === "命令安全" && x.audit.action === "blocked"), "应由命令安全拦，不是范围闸");
});

/* ── 5. 预算计数：递进的 usedHosts/usedRequests 真的会拦 ── */
const scopeGate = await import(pathToFileURL(path.resolve("dist-electron/core/scope-gate.js")).href);
const { decideScope, extractScopeTargets } = scopeGate;

await check("预算计数：maxRequests 用满后拦下一条", () => {
  const call = { tool: "bash", input: { command: "nmap -sV 10.2.38.10" }, trust: "partial" };
  const free = decideScope(call, labScope, {
    turnCount: 1, usedHosts: new Set(), usedRequests: 99,
  });
  assert.equal(free.action, "pass", "第 100 次应放行");
  const over = decideScope(call, labScope, {
    turnCount: 1, usedHosts: new Set(), usedRequests: 100,
  });
  assert.equal(over.action, "deny", "第 101 次应拦");
  assert.match(over.rule, /budgets\.maxRequests/);
});

await check("预算计数：maxHosts 用满后拦下新主机", () => {
  const call = { tool: "bash", input: { command: "nmap -sV 10.2.38.10" }, trust: "partial" };
  /* 已用满 2 台，本次命令是一台新主机 → 1 + 2 > 2 应拦 */
  const used = new Set(["10.2.38.2", "10.2.38.3"]);
  assert.equal(extractScopeTargets(call).length > 0, true, "提取器应能拿到本次目标");
  const over = decideScope(call, labScope, { turnCount: 1, usedHosts: used, usedRequests: 0 });
  assert.equal(over.action, "deny", "已用满 2 台再打新主机应拦");
  assert.match(over.rule, /budgets\.maxHosts/);
});

/* ── 6. HIT 决策：mergeScopeBinding 绑定合并（设计方案 §8.3） ── */
const { mergeScopeBinding, EMPTY_ENGAGEMENT } = scopeGate;

await check("HIT「本次会话始终允许」：草案固化为绑定，旧绑定保留", () => {
  const draft = {
    id: "hit-1", name: "内网渗透授权", targets: ["10.2.38.0/28"],
    exclusions: [], methods: ["recon", "scan"], forbidden: [], boundAt: 0, boundConv: "",
  };
  const next = mergeScopeBinding(EMPTY_ENGAGEMENT, draft, "conv-a");
  assert.equal(next.scopes["hit-1"]?.name, "内网渗透授权", "草案应入库");
  assert.equal(next.bindings["conv-a"], "hit-1", "会话应绑定草案");
});

await check("HIT 绑定更新：同会话换授权覆盖，其他会话不受影响", () => {
  const draftA = { id: "hit-a", name: "A", targets: ["10.0.0.0/8"], exclusions: [], methods: ["recon"], forbidden: [], boundAt: 1, boundConv: "" };
  const draftB = { id: "hit-b", name: "B", targets: ["10.2.38.0/28"], exclusions: [], methods: ["scan"], forbidden: [], boundAt: 2, boundConv: "" };
  let eng = mergeScopeBinding(EMPTY_ENGAGEMENT, draftA, "conv-1");
  eng = mergeScopeBinding(eng, draftB, "conv-1");
  assert.equal(eng.bindings["conv-1"], "hit-b", "同会话重绑应覆盖");
  assert.equal(eng.bindings["conv-2"], undefined, "其他会话不受影响");
  assert.ok(eng.scopes["hit-a"], "旧 scope 清单保留（审计可回溯）");
});

await check("HIT 草案缺 id/name 时拒绝入库（防御性）", () => {
  const bad = { name: "", targets: ["10.0.0.0/8"], methods: [] };
  const next = mergeScopeBinding(EMPTY_ENGAGEMENT, bad, "conv-1");
  assert.equal(next.bindings["conv-1"], undefined, "无 id 的草案不得绑定");
});

console.log("");
if (fails === 0) console.log("范围闸接线行为门禁通过");
else console.log(`${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
