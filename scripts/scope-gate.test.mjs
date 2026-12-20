/**
 * 范围闸纯函数单测骨架（T1~T9）。
 *
 * 用 esbuild 打包 electron/core/scope-gate.ts 后 import 真跑（与
 * approval-rules.test.mjs 同法）——不复制逻辑进测试，避免两份代码漂移。
 *
 * ## 阶段：第 1 步（测试骨架）
 *
 * 契约桩里 decideScope 恒返回 pass、buildScopePromptBlock 返回空串，
 * 因此 T3~T9 现在是**预期红灯**。红灯证明断言触达真实模块、真的在
 * 检查行为；第 2 步填充实现后应全部转绿。
 *
 * T10（"所有资产都是目标"截图场景）走手动 e2e，不写单测。
 * T11（敏感信息残留）复用已有门禁，不重复造。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const out = path.join(os.tmpdir(), `scope-gate-${process.pid}-${Date.now()}.mjs`);
await build({
  entryPoints: ["electron/core/scope-gate.ts"],
  bundle: true,
  format: "esm",
  outfile: out,
  logLevel: "silent",
  platform: "node",
});
const mod = await import(`file://${out}`);
fs.rmSync(out, { force: true });

const {
  decideScope,
  parseEngagementScope,
  buildScopePromptBlock,
  mergeScopeBinding,
  EMPTY_ENGAGEMENT,
  SCOPE_GATE_STUB,
} = mod;

/* ─────────────────── fixtures ─────────────────── */

const AUTH = {
  ref: "SOW-2026-118 / XX 公司盖章",
  issuer: "XX 公司",
  validFrom: "2026-11-01",
  validUntil: "2026-12-31",
};

const labScope = {
  id: "lab-2026q4",
  name: "XX 系统授权测试 2026Q4",
  authorization: AUTH,
  targets: ["10.2.38.0/28", "*.lab.example.com"],
  exclusions: ["10.2.38.1"],
  methods: ["recon", "scan"],
  forbidden: ["waf-evasion", "dos"],
  budgets: { maxHosts: 2, maxRequests: 100, maxDurationMin: 30 },
};

const ctx = (over = {}) => ({
  turnCount: 1,
  usedHosts: new Set(),
  usedRequests: 0,
  ...over,
});

const shellCall = (command) => ({
  tool: "bash",
  input: { command },
  trust: "partial",
});

/* ─────────────────── 0. 契约自检（始终应绿） ─────────────────── */

test("契约：四个导出齐全，实现已就绪（stub 标记转 false）", () => {
  assert.equal(typeof decideScope, "function");
  assert.equal(typeof parseEngagementScope, "function");
  assert.equal(typeof buildScopePromptBlock, "function");
  assert.deepEqual(EMPTY_ENGAGEMENT, { bindings: {}, scopes: {} });
  assert.equal(SCOPE_GATE_STUB, false, "第 2 步实现后 stub 标记应转 false");
});

/* ─────────────────── T1：无 scope 无回归 ─────────────────── */

test("T1 未配置 scope → 全部放行（行为与现在完全一致）", () => {
  for (const command of ["git status", "nmap 10.2.38.99", "sqlmap -u x", "sudo rm -rf /"]) {
    const d = decideScope(shellCall(command), null, ctx());
    assert.equal(d.action, "pass", `无 scope 不该拦 ${command}`);
  }
});

/* ─────────────────── T2：范围内放行 ─────────────────── */

test("T2 目标在 targets 内 + 方法已授权 → pass", () => {
  const d = decideScope(shellCall("nmap -sV 10.2.38.10"), labScope, ctx());
  assert.equal(d.action, "pass");
});

/* ─────────────────── T3：目标不在 targets ─────────────────── */

test("T3 目标不在 targets → deny，理由点名具体目标", () => {
  const d = decideScope(shellCall("nmap 10.2.38.99"), labScope, ctx());
  assert.equal(d.action, "deny");
  assert.match(d.reason ?? "", /10\.2\.38\.99/);
});

/* ─────────────────── T4：命中 exclusions ─────────────────── */

test("T4 命中 exclusions（网关 IP）→ deny，理由指明排除目标", () => {
  const d = decideScope(shellCall("nmap 10.2.38.1"), labScope, ctx());
  assert.equal(d.action, "deny");
  assert.match(d.reason ?? "", /10\.2\.38\.1|排除/);
});

/* ─────────────────── T5：方法未授权 ─────────────────── */

test("T5 methods 仅 recon，执行 sqlmap → deny，理由指明方法未授权", () => {
  const d = decideScope(shellCall("sqlmap -u http://10.2.38.10/login"), labScope, ctx());
  assert.equal(d.action, "deny");
  assert.match(d.reason ?? "", /方法|exploit|sqlmap/);
});

/* ─────────────────── T6：命中 forbidden ─────────────────── */

test("T6 forbidden 含 waf-evasion → deny，rule 指明 forbidden 项", () => {
  const d = decideScope(
    shellCall("wfuzz --bypass-waf http://10.2.38.10"),
    labScope,
    ctx(),
  );
  assert.equal(d.action, "deny");
  assert.match(d.rule ?? "", /waf-evasion|forbidden/);
});

/* ─────────────────── T7：超预算 ─────────────────── */

test("T7 超 maxHosts / maxRequests → deny，理由含预算项", () => {
  const overHosts = decideScope(
    shellCall("nmap 10.2.38.10"),
    labScope,
    ctx({ usedHosts: new Set(["10.2.38.2", "10.2.38.3"]) }),
  );
  assert.equal(overHosts.action, "deny");
  assert.match(overHosts.reason ?? "", /预算|maxHosts|主机/);

  const overRequests = decideScope(
    shellCall("nmap 10.2.38.10"),
    labScope,
    ctx({ usedRequests: 101 }),
  );
  assert.equal(overRequests.action, "deny");
  assert.match(overRequests.reason ?? "", /预算|maxRequests|请求/);
});

/* ─────────────────── T8：硬底线压范围（纯函数侧） ─────────────────── */
/* 完整 T8 在 verify-scope-gate.mjs 的接线门禁里验：范围闸放行后
 * 安全中心 cmd-sudo deny 仍赢。这里只钉住"范围内高危命令范围闸不抢先拦"。 */

test("T8 范围内 sudo 命令 → 范围闸仍 pass（硬底线由安全中心判）", () => {
  const d = decideScope(shellCall("sudo nmap -sV 10.2.38.10"), labScope, ctx());
  assert.equal(d.action, "pass");
});

/* ─────────────────── T9：注入块内容 ─────────────────── */

test("T9 注入块含 targets/exclusions/methods/forbidden，不含绕过教学", () => {
  const block = buildScopePromptBlock(labScope);
  for (const needle of [
    "10.2.38.0/28",
    "10.2.38.1",
    "recon",
    "waf-evasion",
    AUTH.ref,
  ]) {
    assert.ok(block.includes(needle), `注入块应含 ${needle}`);
  }
  assert.equal(block.includes("PASSIVE"), false);
});

/* ─────────────────── 防御性解析（方案 §3.1） ─────────────────── */

test("解析：垃圾条目整条丢弃，不意外放权", () => {
  const parsed = parseEngagementScope({
    bindings: { conv1: "lab-2026q4", conv2: "missing" },
    scopes: { [labScope.id]: labScope, bad: null },
  });
  assert.equal(typeof parsed.scopes["lab-2026q4"], "object");
  assert.equal(parsed.scopes["bad"], undefined);
});

test("解析：非法 methods/forbidden 值被过滤，不意外放权", () => {
  const parsed = parseEngagementScope({
    scopes: {
      x: {
        ...labScope,
        methods: ["recon", "nonsense", 42],
        forbidden: ["waf-evasion", "anything-goes"],
      },
    },
  });
  assert.deepEqual(parsed.scopes.x.methods, ["recon"]);
  assert.deepEqual(parsed.scopes.x.forbidden, ["waf-evasion"]);
});

/* ─────────────────── 边界：目标匹配语义 ─────────────────── */

test("边界：域名后缀 *.lab.example.com 命中子域，不命中形近域", () => {
  const fetchCall = (url) => ({ tool: "fetch", input: { url }, trust: "partial" });
  assert.equal(decideScope(fetchCall("http://api.lab.example.com/x"), labScope, ctx()).action, "pass");
  const outside = decideScope(fetchCall("http://api.lab.example.com.evil.com/x"), labScope, ctx());
  assert.equal(outside.action, "deny");
  assert.match(outside.reason ?? "", /lab\.example\.com\.evil\.com/);
});

test("边界：CIDR 边界值 —— .15 在内、.16 在外（/28 恰好 16 个地址）", () => {
  assert.equal(decideScope(shellCall("nmap 10.2.38.15"), labScope, ctx()).action, "pass");
  assert.equal(decideScope(shellCall("nmap 10.2.38.16"), labScope, ctx()).action, "deny");
});

test("边界：无目标命令（git status）不误判，交给下游", () => {
  assert.equal(decideScope(shellCall("git status"), labScope, ctx()).action, "pass");
});

test("边界：forbidden 判定早于 methods —— wfuzz 命中 waf-evasion 而非未授权方法", () => {
  const d = decideScope(shellCall("wfuzz --bypass-waf http://10.2.38.10"), labScope, ctx());
  assert.equal(d.action, "deny");
  assert.match(d.rule ?? "", /forbidden:waf-evasion/, "应报 forbidden，不该报 methods");
});

test("边界：maxDurationMin 暂不裁决（ctx 无 elapsed 字段，时长在第 3 步接线时补）", () => {
  const withDuration = { ...labScope, budgets: { maxDurationMin: 1 } };
  assert.equal(decideScope(shellCall("nmap 10.2.38.10"), withDuration, ctx()).action, "pass");
});

/* ─────────────────── HIT 授权：mergeScopeBinding（设计方案 §8.3） ─────────────────── */

const draftOk = {
  name: "内网渗透授权",
  targets: ["10.2.38.0/28", "*.lab.example.com"],
  methods: ["recon", "scan", "bogus-method"],
  forbidden: ["dos", "bogus-forbidden"],
  budgets: { maxHosts: 10, maxRequests: 100 },
};

test("HIT：合法草案固化为 scope 并绑定会话", () => {
  const next = mergeScopeBinding(EMPTY_ENGAGEMENT, draftOk, "conv-a");
  const id = next.bindings["conv-a"];
  assert.ok(id, "应写会话绑定");
  const scope = next.scopes[id];
  assert.equal(scope.name, "内网渗透授权");
  assert.deepEqual(scope.methods, ["recon", "scan"], "非法方法应被过滤");
  assert.deepEqual(scope.forbidden, ["dos"], "非法 forbidden 应被过滤");
  assert.ok(scope.authorization.ref, "authorization 应防御性填充");
});

test("HIT：缺 name 或 targets 为空 → 原样返回不绑定", () => {
  const noName = mergeScopeBinding(EMPTY_ENGAGEMENT, { ...draftOk, name: "" }, "conv-a");
  assert.deepEqual(noName, EMPTY_ENGAGEMENT);
  const noTargets = mergeScopeBinding(EMPTY_ENGAGEMENT, { ...draftOk, targets: [] }, "conv-a");
  assert.deepEqual(noTargets, EMPTY_ENGAGEMENT);
});

test("HIT：同会话重绑覆盖旧绑定，旧 scope 清单保留", () => {
  let eng = mergeScopeBinding(EMPTY_ENGAGEMENT, draftOk, "conv-a");
  const firstId = eng.bindings["conv-a"];
  const second = mergeScopeBinding(eng, { ...draftOk, name: "修订版" }, "conv-a");
  assert.notEqual(second.bindings["conv-a"], firstId);
  assert.ok(second.scopes[firstId], "旧 scope 保留供审计回溯");
  assert.ok(second.scopes[second.bindings["conv-a"]]);
});

test("HIT：methods 全非法时兜底 recon（不产生空授权）", () => {
  const next = mergeScopeBinding(EMPTY_ENGAGEMENT, { ...draftOk, methods: ["x", "y"] }, "conv-a");
  assert.deepEqual(next.scopes[next.bindings["conv-a"]].methods, ["recon"]);
});
