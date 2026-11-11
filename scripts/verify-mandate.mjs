/**
 * verify-mandate —— 不可变授权对象的门禁。不启动 Electron，不连模型。
 *
 * 判据（对应真实故障模式）：
 *   1. 签发后字段不可变；账本只有 issue/revoke，没有修改入口。
 *   2. revoke 后 revalidate 拒绝（幂等撤销）。
 *   3. 过期 = 没有授权。
 *   4. policyVersion 变了 → policy_changed（规则表更新不自动续命）。
 *   5. deny 命中 → 无论 Mandate 范围多宽都拒。
 *   6. scope 不覆盖 → scope_mismatch（批了 git status 不覆盖 git push）。
 *   7. scope 覆盖 → 放行且决策入账。
 *   8. 与 approval-rules.matchesRule 粘合后语义一致（前缀/路径两种模式）。
 *   9. mandate.ts 零依赖纯逻辑：不 import node:fs / node:sqlite。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const built = path.join(root, "dist-electron");

async function load(rel) {
  const source = path.join(built, rel.slice("electron/".length)).replace(/\.ts$/, ".js");
  return import(pathToFileURL(source).href + `?t=${Date.now()}`);
}

let tick = 0;
const stepClock = () => 1_700_000_000_000 + (tick += 1) * 1000;

test("签发后字段不可变：没有修改入口，快照不受账本影响", async () => {
  const { MandateLedger } = await load("electron/plugins/enterprise/mandate.ts");
  const ledger = new MandateLedger({ now: stepClock });
  const m = ledger.issue({
    basis: { via: "human", note: "用户点允许" },
    tool: "bash",
    pattern: "git status",
    prefix: true,
    policyVersion: "v1",
  });
  const snapshot = JSON.stringify(m);
  assert.ok(ledger.get(m.id));
  assert.equal(JSON.stringify(ledger.get(m.id)), snapshot, "账本里的对象不应变化");
  assert.equal(m.scope.tool, "bash");
  assert.equal(m.scope.prefix, true);
  assert.equal(m.expiresAt, null);
});

test("revoke 后拒绝；幂等撤销返回 false", async () => {
  const { MandateLedger } = await load("electron/plugins/enterprise/mandate.ts");
  const ledger = new MandateLedger({ now: stepClock });
  const m = ledger.issue({ basis: { via: "human" }, tool: "bash", policyVersion: "v1" });
  const env = { policyVersion: "v1", rulesDenyHit: false, scopeMatches: () => true };
  assert.equal(ledger.revalidate(m.id, { tool: "bash", value: "ls" }, env).ok, true);
  assert.equal(ledger.revoke(m.id), true);
  assert.equal(ledger.revoke(m.id), false, "重复撤销应返回 false");
  const r = ledger.revalidate(m.id, { tool: "bash", value: "ls" }, env);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "revoked");
  assert.equal(ledger.live().length, 0);
});

test("过期 = 没有授权", async () => {
  const { MandateLedger } = await load("electron/plugins/enterprise/mandate.ts");
  let tick = 0;
  /* 独立时钟：issue 用一次，revalidate 各用一次，步进可控 */
  const clock = () => 1_700_000_000_000 + (tick += 1) * 1000;
  const ledger = new MandateLedger({ now: clock });
  /* issue 耗一个 tick（T+1000），TTL 4s → 过期点 T+5000 */
  const m = ledger.issue({ basis: { via: "human" }, tool: "bash", policyVersion: "v1", ttlMs: 4000 });
  const env = { policyVersion: "v1", rulesDenyHit: false, scopeMatches: () => true };
  assert.equal(m.expiresAt, 1_700_000_005_000);
  assert.equal(ledger.revalidate(m.id, { tool: "bash", value: "ls" }, env).ok, true, "未过期应放行");
  tick += 10; /* 直接跳到过期之后 */
  const r = ledger.revalidate(m.id, { tool: "bash", value: "ls" }, env);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "expired");
});

test("policyVersion 变了 → policy_changed", async () => {
  const { MandateLedger } = await load("electron/plugins/enterprise/mandate.ts");
  const ledger = new MandateLedger({ now: stepClock });
  const m = ledger.issue({ basis: { via: "rule", spec: "bash(git status:*)", scope: "user" }, tool: "bash", policyVersion: "v1" });
  const env = { policyVersion: "v2", rulesDenyHit: false, scopeMatches: () => true };
  const r = ledger.revalidate(m.id, { tool: "bash", value: "git status" }, env);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "policy_changed");
});

test("deny 命中 → 无论 Mandate 范围多宽都拒", async () => {
  const { MandateLedger } = await load("electron/plugins/enterprise/mandate.ts");
  const ledger = new MandateLedger({ now: stepClock });
  const m = ledger.issue({ basis: { via: "human" }, tool: "bash", policyVersion: "v1" });
  const env = { policyVersion: "v1", rulesDenyHit: true, scopeMatches: () => true };
  const r = ledger.revalidate(m.id, { tool: "bash", value: "git push" }, env);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "denied_by_rule");
});

test("scope 不覆盖 → scope_mismatch（批 git status 不覆盖 git push）", async () => {
  const { MandateLedger, makeScopeMatcher } = await load("electron/plugins/enterprise/mandate.ts");
  const { matchesRule } = await load("electron/plugins/enterprise/approval-rules.ts");
  const ledger = new MandateLedger({ now: stepClock });
  const scopeMatches = makeScopeMatcher(matchesRule);
  const m = ledger.issue({
    basis: { via: "human" },
    tool: "bash",
    pattern: "git status",
    prefix: true,
    policyVersion: "v1",
  });
  const env = { policyVersion: "v1", rulesDenyHit: false, scopeMatches };
  assert.equal(ledger.revalidate(m.id, { tool: "bash", value: "git status --short" }, env).ok, true, "前缀内应放行");
  const r = ledger.revalidate(m.id, { tool: "bash", value: "git push origin main" }, env);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "scope_mismatch");
});

test("与 approval-rules 粘合：路径模式与纯工具模式语义一致", async () => {
  const { MandateLedger, makeScopeMatcher } = await load("electron/plugins/enterprise/mandate.ts");
  const { matchesRule } = await load("electron/plugins/enterprise/approval-rules.ts");
  const ledger = new MandateLedger({ now: stepClock });
  const scopeMatches = makeScopeMatcher(matchesRule);
  const env = { policyVersion: "v1", rulesDenyHit: false, scopeMatches };

  const pathM = ledger.issue({ basis: { via: "human" }, tool: "read", pattern: "./src/**", policyVersion: "v1" });
  assert.equal(ledger.revalidate(pathM.id, { tool: "read", value: "/proj/src/a/b.ts" }, { ...env }).ok, false, "cwd 缺省时不做相对化，宁可拒绝");
  assert.equal(ledger.revalidate(pathM.id, { tool: "read", value: "src/a/b.ts" }, env).ok, true, "相对路径直接命中");

  const toolM = ledger.issue({ basis: { via: "human" }, tool: "*", policyVersion: "v1" });
  assert.equal(ledger.revalidate(toolM.id, { tool: "write", value: null }, env).ok, true, "* 工具无模式时按工具名放行");
});

test("mandate.ts 零依赖：不 import fs / sqlite / electron", async () => {
  const src = readFileSync(path.join(root, "electron/plugins/enterprise/mandate.ts"), "utf8");
  assert.ok(!/from ["']node:fs/.test(src), "不得 import node:fs");
  assert.ok(!/from ["']node:sqlite/.test(src), "不得 import node:sqlite");
  assert.ok(!/from ["']electron/.test(src), "不得 import electron");
});

test("决策入账：放行记录可导出审计", async () => {
  const { MandateLedger, makeScopeMatcher } = await load("electron/plugins/enterprise/mandate.ts");
  const { matchesRule } = await load("electron/plugins/enterprise/approval-rules.ts");
  const ledger = new MandateLedger({ now: stepClock });
  const scopeMatches = makeScopeMatcher(matchesRule);
  const m = ledger.issue({ basis: { via: "human", note: "测试签发" }, tool: "bash", policyVersion: "v1" });
  const env = { policyVersion: "v1", rulesDenyHit: false, scopeMatches };
  ledger.revalidate(m.id, { tool: "bash", value: "ls" }, env);
  ledger.revalidate(m.id, { tool: "bash", value: "cat a.txt" }, env);
  assert.equal(ledger.decisionLog().length, 2);
  assert.equal(ledger.decisionLog()[0].mandateId, m.id);
});
