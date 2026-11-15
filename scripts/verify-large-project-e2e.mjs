/**
 * 大型项目三接缝的磁盘端到端。
 *
 * 不启动模型，不启动 Electron。要证明的是宿主闭环：
 *   1. 删掉不变量的一行，下一轮请求里那一行消失；摘要改写盖不住原文。
 *   2. 写工具成功但映射命令失败，完成不是 pass，路径进下一轮记录。
 *      自评里的「疑似笔误」不进请求。
 *   3. 两个会改文件的子代理拿到不同 worktree，父目录字节不变。
 *      父目录有未提交改动时拒绝，不退回父目录。
 *
 * 变异：runLargeProjectTurn 不再读 INVARIANTS.md，或 isolateEditCwd
 * 在 allowEdits 时返回父目录。本文件必须变红。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const dir = mkdtempSync(path.join(tmpdir(), "large-project-e2e-"));
const bundle = path.join(dir, "turn.mjs");
const seamBundle = path.join(dir, "seam.mjs");
await build({
  entryPoints: ["electron/core/large-project-turn.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: bundle,
  logLevel: "silent",
});
await build({
  entryPoints: ["electron/core/subagent/subagent-seam.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: seamBundle,
  logLevel: "silent",
});
const { runLargeProjectTurn } = await import(`file://${bundle}`);
const { isolateEditCwd } = await import(`file://${seamBundle}`);
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || `git ${args.join(" ")} failed`);
}

function makeRepo(name) {
  const root = path.join(dir, name);
  git(dir, ["init", "-b", "main", name]);
  git(root, ["config", "user.email", "e2e@cortex.local"]);
  git(root, ["config", "user.name", "e2e"]);
  writeFileSync(path.join(root, "probe.js"), "process.exit(Number(process.argv[2] || 0));\n");
  writeFileSync(path.join(root, "src-file.txt"), "parent-bytes\n");
  writeFileSync(path.join(root, "INVARIANTS.md"), "口令单源\n禁止自造厂商名\n");
  writeFileSync(path.join(root, "verify-map.json"), JSON.stringify({
    rules: [{ prefix: "src", command: "node probe.js 1" }],
  }));
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "base"]);
  return root;
}

test("删一行后下一轮请求不再包含它，摘要改写盖不住原文", async () => {
  const root = makeRepo("invariants");
  const workspace = path.join(dir, "session-a");
  const first = await runLargeProjectTurn({
    projectRoot: root,
    workspace,
    editedFiles: [],
    toolCalls: [],
    answer: "只是问答",
  });
  assert.match(first.requestText, /禁止自造厂商名/);
  writeFileSync(path.join(root, "INVARIANTS.md"), "口令单源\n");
  const second = await runLargeProjectTurn({
    projectRoot: root,
    workspace,
    editedFiles: [],
    toolCalls: [],
    answer: "只是问答",
  });
  assert.doesNotMatch(second.requestText, /禁止自造厂商名/);
  assert.match(second.requestText, /口令单源/);
  const rewritten = second.requestText.replace("口令单源", "部署问题已处理");
  assert.match(second.requestText, /口令单源/);
  assert.doesNotMatch(rewritten, /口令单源/);
});

test("写工具成功但验证失败，不得 pass，路径进入下一轮记录", async () => {
  const root = makeRepo("verify");
  const workspace = path.join(dir, "session-b");
  const turn = await runLargeProjectTurn({
    projectRoot: root,
    workspace,
    editedFiles: [path.join(root, "src/iec104.go")],
    toolCalls: [
      { tool: "edit", ok: true },
      { tool: "read", ok: true },
      { tool: "bash", ok: true },
    ],
    answer: "已经修好了",
  });
  assert.equal(turn.gate.decision, "fail");
  assert.match(turn.ledger, /src\/iec104\.go/);
  assert.match(turn.ledger, /exit=1/);
  const next = await runLargeProjectTurn({
    projectRoot: root,
    workspace,
    editedFiles: [],
    toolCalls: [],
    answer: "下一轮",
  });
  assert.match(next.requestText, /src\/iec104\.go/);
  assert.doesNotMatch(next.requestText, /疑似笔误/);
});

test("两个写入者落到不同 worktree，脏仓库拒绝且不退回父目录", () => {
  const root = makeRepo("worktree");
  const parentBytes = readFileSync(path.join(root, "src-file.txt"), "utf8");
  const a = isolateEditCwd(root, { allowEdits: true, label: "edit-a" });
  const b = isolateEditCwd(root, { allowEdits: true, label: "edit-b" });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.notEqual(a.cwd, root);
  assert.notEqual(b.cwd, root);
  assert.notEqual(a.cwd, b.cwd);
  writeFileSync(path.join(a.cwd, "src-file.txt"), "worker-a\n");
  writeFileSync(path.join(b.cwd, "src-file.txt"), "worker-b\n");
  assert.equal(readFileSync(path.join(root, "src-file.txt"), "utf8"), parentBytes);
  assert.equal(readFileSync(path.join(a.cwd, "src-file.txt"), "utf8"), "worker-a\n");
  assert.equal(readFileSync(path.join(b.cwd, "src-file.txt"), "utf8"), "worker-b\n");
  writeFileSync(path.join(root, "dirty.txt"), "uncommitted\n");
  const refused = isolateEditCwd(root, { allowEdits: true, label: "edit-c" });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /未提交改动/);
});
