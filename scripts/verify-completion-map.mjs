/**
 * 完成判定：写过文件必须有对应验证，自评不进失败项。
 *
 * 变异：把 verdictForEdits 改回「没有映射也 pass」，本文件必须变红。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  checkCompletionGate,
  matchVerifyRule,
  parseVerifyMap,
} from "../electron/plugins/enterprise/completion-gate.ts";

const writes = [{ tool: "edit", ok: true }, { tool: "read", ok: true }, { tool: "bash", ok: true }];

test("写工具全部成功、但没有对应验证，不得 pass", () => {
  const gate = checkCompletionGate({
    taskClass: "multi_step",
    toolCalls: writes,
    answer: "已经修好了",
    selfReview: { confidence: 0.2, verdict: "flag", issues: ["疑似笔误"] },
    aborted: false,
    edits: [{ path: "mirrorabyss-go/iec104.go", check: null }],
  });
  assert.equal(gate.decision, "unverified");
  assert.match(gate.failures.join("\n"), /iec104.go/);
  assert.equal(gate.failures.some((f) => f.includes("疑似笔误")), false);
});

test("对应命令退出码不是 0，判定为 fail", () => {
  const gate = checkCompletionGate({
    taskClass: "high_risk_operational",
    toolCalls: [{ tool: "edit", ok: true }],
    answer: "已修复",
    selfReview: null,
    aborted: false,
    edits: [{ path: "proto/iec104.go", check: { command: "node probe.js", exitCode: 1, errored: false } }],
  });
  assert.equal(gate.decision, "fail");
});

test("对应命令退出码 0 才 pass", () => {
  const gate = checkCompletionGate({
    taskClass: "multi_step",
    toolCalls: writes,
    answer: "已修复",
    selfReview: { confidence: 0.1, verdict: "fail", issues: ["疑似笔误"] },
    aborted: false,
    edits: [{ path: "proto/iec104.go", check: { command: "node probe.js", exitCode: 0, errored: false } }],
  });
  assert.equal(gate.decision, "pass");
  assert.equal(gate.failures.length, 0);
});

test("路径前缀按目录段匹配，src 不得命中 src2", () => {
  const map = parseVerifyMap(JSON.stringify({
    rules: [
      { prefix: "src", command: "node src-probe.js" },
      { prefix: "src/proto", command: "node proto-probe.js" },
    ],
  }));
  assert.equal(map.ok, true);
  assert.equal(matchVerifyRule("src2/a.go", map.map), null);
  assert.equal(matchVerifyRule("src/proto/iec104.go", map.map).command, "node proto-probe.js");
});
