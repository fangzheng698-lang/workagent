/**
 * 会改文件的子代理不得写父目录。
 *
 * 变异：isolateEditCwd 在 allowEdits 时直接返回父目录，本文件必须变红。
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const dir = mkdtempSync(path.join(tmpdir(), "verify-edit-wt-"));
const out = path.join(dir, "seam.mjs");
await build({
  entryPoints: ["electron/core/subagent/subagent-seam.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "silent",
});
const { isolateEditCwd } = await import(`file://${out}`);
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

function git(status, created = true) {
  return (args) => {
    if (args[0] === "rev-parse") return { code: 0, out: "/repo", err: "" };
    if (args[0] === "status") return { code: 0, out: status, err: "" };
    if (args[0] === "worktree") return created
      ? { code: 0, out: "", err: "" }
      : { code: 1, out: "", err: "worktree add failed" };
    return { code: 1, out: "", err: "unexpected" };
  };
}

test("只读委派继续使用父目录", () => {
  const r = isolateEditCwd("/repo", { allowEdits: false, label: "read" });
  assert.equal(r.ok, true);
  assert.equal(r.cwd, "/repo");
});

test("有未提交改动时拒绝，不退回父目录", () => {
  const r = isolateEditCwd("/repo", {
    allowEdits: true,
    label: "edit-a",
    runGit: git(" M dashboard/app.py"),
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /未提交改动/);
});

test("两个写入者拿到不同 worktree，父目录不作为 cwd", () => {
  const a = isolateEditCwd("/repo", { allowEdits: true, label: "edit-a", runGit: git("") });
  const b = isolateEditCwd("/repo", { allowEdits: true, label: "edit-b", runGit: git("") });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.notEqual(a.cwd, "/repo");
  assert.notEqual(b.cwd, "/repo");
  assert.notEqual(a.cwd, b.cwd);
});
