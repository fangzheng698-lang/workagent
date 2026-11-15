/**
 * 项目规约（AGENTS.md）解析 —— 纯逻辑单测。
 *
 * 钉住四件会真实出事的行为：
 *
 *   1. 两级同时存在时**都注入**，顺序为 工作区 → 项目（项目更近、更具体）。
 *   2. 超单份上限**整份拒绝**，绝不截断（半条硬规矩比没规矩更危险）。
 *   3. 两级合计超限时拒绝后者，且**必须报告**（静默不生效最难排查）。
 *   4. 空文件 / 纯空白 / BOM 视同不存在，不产生空块。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  resolveInstructions,
  prepareInstructionRaw,
  tailWithinBudget,
  MAX_INSTRUCTIONS_BYTES,
  MAX_INVARIANTS_BYTES,
  MAX_TOTAL_INSTRUCTIONS_BYTES,
} from "../electron/core/agents-instructions.ts";

test("两级都存在时都注入，工作区在前项目在后", () => {
  const r = resolveInstructions([
    { scope: "project", path: "/p/AGENTS.md", raw: "项目规则 A" },
    { scope: "workspace", path: "/w/AGENTS.md", raw: "工作区规则 B" },
  ]);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.sources.length, 2);
  /* 即使输入顺序颠倒，输出顺序也必须是 工作区 → 项目 */
  assert.deepEqual(
    r.sources.map((s) => s.scope),
    ["workspace", "project"],
  );
  const iW = r.text.indexOf("工作区规则 B");
  const iP = r.text.indexOf("项目规则 A");
  assert.ok(iW > 0 && iP > iW, "项目规约必须排在工作区规约之后");
});

test("超单份上限整份拒绝，不截断、不静默", () => {
  const huge = "x".repeat(MAX_INSTRUCTIONS_BYTES + 1);
  const r = resolveInstructions([{ scope: "project", path: "/p/AGENTS.md", raw: huge }]);
  assert.equal(r.sources.length, 0, "超限文件不得部分注入");
  assert.equal(r.text, "", "不得产生被截断的注入块");
  assert.equal(r.rejected.length, 1);
  assert.match(r.rejected[0].reason, /超过单份上限/);
});

test("两级合计超限时拒绝后一份并报告", () => {
  const half = "y".repeat(MAX_INSTRUCTIONS_BYTES - 100);
  const r = resolveInstructions([
    { scope: "workspace", path: "/w/AGENTS.md", raw: half },
    { scope: "project", path: "/p/AGENTS.md", raw: half },
  ]);
  assert.equal(r.sources.length, 1, "只应保留第一份");
  assert.equal(r.sources[0].scope, "workspace");
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].scope, "project");
  assert.match(r.rejected[0].reason, /合计上限/);
  assert.ok(r.text.length > 0);
  assert.ok(Buffer.byteLength(r.text, "utf8") <= MAX_TOTAL_INSTRUCTIONS_BYTES + 512);
});

test("空文件、纯空白、仅 BOM 均视同不存在", () => {
  const r = resolveInstructions([
    { scope: "workspace", path: "/w/AGENTS.md", raw: "" },
    { scope: "project", path: "/p/AGENTS.md", raw: "   \n\t\n" },
    { scope: "project", path: "/p2/AGENTS.md", raw: "\uFEFF" },
  ]);
  assert.equal(r.text, "");
  assert.equal(r.sources.length, 0);
  assert.equal(r.rejected.length, 0, "空文件不算拒绝，只是没内容");
});

test("null / undefined 不抛异常", () => {
  const r = resolveInstructions([
    { scope: "workspace", path: "/w/AGENTS.md", raw: null },
    { scope: "project", path: "/p/AGENTS.md", raw: undefined },
  ]);
  assert.equal(r.text, "");
});

test("不变量排在项目规约之后，超 4KB 整份拒绝", () => {
  const r = resolveInstructions([
    { scope: "project", path: "/p/AGENTS.md", raw: "项目规则" },
    { scope: "invariants", path: "/p/INVARIANTS.md", raw: "口令单源" },
  ]);
  assert.ok(r.text.indexOf("口令单源") > r.text.indexOf("项目规则"));
  const huge = "守".repeat(MAX_INVARIANTS_BYTES);
  const rejected = resolveInstructions([
    { scope: "invariants", path: "/p/INVARIANTS.md", raw: huge },
  ]);
  assert.equal(rejected.text, "");
  assert.match(rejected.rejected[0].reason, /超过单份上限/);
});

test("删掉不变量的一行后，注入文本里那一行消失", () => {
  const before = resolveInstructions([
    { scope: "invariants", path: "/p/INVARIANTS.md", raw: "口令单源\n禁止自造厂商名" },
  ]);
  const after = resolveInstructions([
    { scope: "invariants", path: "/p/INVARIANTS.md", raw: "口令单源" },
  ]);
  assert.match(before.text, /禁止自造厂商名/);
  assert.doesNotMatch(after.text, /禁止自造厂商名/);
  assert.match(after.text, /口令单源/);
});

test("超限会话记录只留尾部完整行，半行不得注入", () => {
  const head = "旧失败 ".repeat(900);
  const tail = "src/new.ts 无对应验证";
  const prepared = prepareInstructionRaw("ledger", `${head}\n${tail}`);
  assert.ok(!prepared.includes("旧失败"));
  assert.match(prepared, /src\/new\.ts 无对应验证/);
  assert.ok(Buffer.byteLength(prepared, "utf8") <= MAX_INVARIANTS_BYTES);
  const untouched = prepareInstructionRaw("invariants", "口令单源\n禁止自造厂商名");
  assert.equal(untouched, "口令单源\n禁止自造厂商名");
  /* 变异：readInstructions 直接把原文交给解析器，本断言必须变红。 */
  const runtime = readFileSync(new URL("../electron/pi-runtime.ts", import.meta.url), "utf8");
  assert.equal(runtime.includes("prepareInstructionRaw(c.scope, raw)"), true);
  assert.equal(runtime.includes("verifyEditedFiles(abs, files)"), true);
  assert.equal(runtime.includes("ledgerBlock(edits, gate)"), true);
  const trimmed = tailWithinBudget(`${head}\n${tail}`, 64);
  assert.ok(!trimmed.includes("旧失败"));
  assert.equal(trimmed, tail);
  assert.ok(Buffer.byteLength(trimmed, "utf8") <= 64);
  const injected = resolveInstructions([
    { scope: "ledger", path: "/s/session-ledger.md", raw: trimmed },
  ]);
  assert.match(injected.text, /src\/new\.ts 无对应验证/);
  assert.equal(injected.rejected.length, 0);
});

test("BOM 被剥掉，内容首行不被污染", () => {
  const r = resolveInstructions([
    { scope: "project", path: "/p/AGENTS.md", raw: "\uFEFF# 规则\n- 不许 force push" },
  ]);
  assert.ok(r.text.includes("# 规则"));
  assert.ok(!r.text.includes("\uFEFF"));
});

test("注入文本带来源路径注释，可审计", () => {
  const r = resolveInstructions([
    { scope: "project", path: "/Users/qz/proj/AGENTS.md", raw: "只 add 自己的文件" },
  ]);
  assert.ok(r.text.includes("<!-- 项目规约: /Users/qz/proj/AGENTS.md -->"));
  /* 明确优先级声明，避免模型把规约当建议 */
  assert.ok(r.text.includes("优先级高于"));
});
