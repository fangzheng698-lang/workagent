/**
 * verify-workspace-changes —— 轮次级工作区快照门禁。
 *
 * 纯逻辑（porcelain/stat 解析）+ 真实 git 仓库端到端（临时 repo 改文件
 * → captureWorkspaceChanges → 断言 files/行数/untracked/干净目录 null）。
 */

import { build } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { execSync } from "node:child_process";
import assert from "node:assert";
import test from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "verify-wsc-"));
const out = path.join(tmp, "wsc.mjs");
await build({ entryPoints: ["electron/cerebro/workspace-changes.ts"], bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "silent" });
const wsc = await import(`file://${out}`);

function gitIn(dir, cmd) {
  return execSync(`git ${cmd}`, { cwd: dir, encoding: "utf8" });
}

test("parsePorcelain：状态/路径/rename/引号", () => {
  const parsed = wsc.parsePorcelain(
    [
      " M src/a.ts",
      "?? new file with space.txt",
      'R  "old name.md" -> "new name.md"',
      " D deleted.ts",
      "",
    ].join("\n"),
  );
  assert.deepEqual(
    parsed.map((e) => [e.status, e.path]),
    [
      ["M", "src/a.ts"],
      ["??", "new file with space.txt"],
      ["R", "new name.md"],
      ["D", "deleted.ts"],
    ],
  );
});

test("parseDiffStat：汇总与 per-file", () => {
  const parsed = wsc.parseDiffStat(
    [
      " src/a.ts    | 10 ++++++----",
      " src/b.ts    | 2 +",
      " 2 files changed, 11 insertions(+), 1 deletion(-)",
      "",
    ].join("\n"),
  );
  assert.equal(parsed.added, 11);
  assert.equal(parsed.removed, 1);
  assert.equal(parsed.perFile.get("src/a.ts").added, 6);
  assert.equal(parsed.perFile.get("src/a.ts").removed, 4);
});

test("端到端：真实 git 仓库改动 → 快照", () => {
  const repo = path.join(tmp, "repo");
  mkdirSync(repo, { recursive: true });
  gitIn(repo, "init -q");
  gitIn(repo, "config user.email t@t");
  gitIn(repo, "config user.name t");
  writeFileSync(path.join(repo, "base.txt"), "one\ntwo\n");
  gitIn(repo, "add .");
  gitIn(repo, 'commit -qm base');
  // 改动：改一个 + 新增一个 untracked
  writeFileSync(path.join(repo, "base.txt"), "one\nTWO\nthree\n");
  writeFileSync(path.join(repo, "untracked.txt"), "fresh\n");

  const snap = wsc.captureWorkspaceChanges(repo);
  return snap.then((s) => {
    assert.ok(s, "non-git or error should be null; got null for a real repo");
    const paths = s.files.map((f) => f.path).sort();
    assert.deepEqual(paths, ["base.txt", "untracked.txt"]);
    assert.ok(s.totalAdded >= 1, `totalAdded=${s.totalAdded}`);
    assert.equal(s.hasUntracked, true);
  });
});

test("干净目录 → null（本轮无改动不画卡）", async () => {
  const repo = path.join(tmp, "clean");
  mkdirSync(repo, { recursive: true });
  gitIn(repo, "init -q");
  writeFileSync(path.join(repo, "x"), "x");
  gitIn(repo, "add .");
  gitIn(repo, 'commit -qm x');
  const s = await wsc.captureWorkspaceChanges(repo);
  assert.equal(s, null);
});

test("非 git 目录 → null（fail-open）", async () => {
  const dir = path.join(tmp, "nogit");
  mkdirSync(dir, { recursive: true });
  const s = await wsc.captureWorkspaceChanges(dir);
  assert.equal(s, null);
});

rmSync(tmp, { recursive: true, force: true });
console.log("\n全部通过");
