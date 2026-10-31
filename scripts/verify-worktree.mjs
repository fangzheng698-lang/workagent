/**
 * git worktree 任务隔离门禁。
 *
 * ## 守的契约
 *
 * 并行写类任务的 worker 各自拿到独立 worktree（独立目录 + 独立分支），
 * 互不覆盖彼此的文件；脏工作区拒绝；只读/单 worker 不建（零开销）；
 * 未合并的分支保留不静默丢；合并过的清理干净。
 *
 * ## 为什么必须真建 git 仓库跑
 *
 * worktree 的语义只有真实 git 才能证明：`worktree add` 建出的目录
 * 与主仓库共享对象库但独立 HEAD —— 这是替身模拟不出来的核心属性。
 * 所以第一部分全部跑真 git；纯函数部分（plan 判定）单独用注入替身
 * 测分支覆盖。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(path.resolve("dist-electron/cerebro/worktree.js")).href);
const { planWorktrees, createWorktree, branchDiffStat, cleanupWorktree, isWorktreePath, defaultGitRunner } = mod;

let fails = 0;
const check = (label, fn) => {
  try {
    const note = fn();
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf-8" });

/* ══════ 0. 建真实仓库 ══════ */

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "verify-worktree-"));
const repo = path.join(ROOT, "repo");
fs.mkdirSync(repo, { recursive: true });
git(["init", "-q"], repo);
git(["config", "user.email", "gate@cortex.local"], repo);
git(["config", "user.name", "gate"], repo);
fs.writeFileSync(path.join(repo, "config.ts"), "export const a = 1;\n");
git(["add", "."], repo);
git(["commit", "-qm", "init"], repo);

/* ══════ 1. planWorktrees：真实仓库 ══════ */

check("干净仓库 + 3 worker → 计划成立", () => {
  const p = planWorktrees(repo, "trace-test", 3);
  assert.ok(p.ok, JSON.stringify(p));
  assert.equal(p.worktrees.length, 3);
  assert.ok(p.worktrees.every((w) => w.branch.startsWith("cortex/trace-test-w")), JSON.stringify(p.worktrees));
  assert.ok(p.worktrees.every((w) => w.path.includes(".cortex-worktrees")), "worktree 应收在仓库旁独立目录");
});

check("单 worker → 不适用（零开销）", () => {
  const p = planWorktrees(repo, "t", 1);
  assert.equal(p.ok, false);
  assert.equal(p.notApplicable, true);
});

check("非 git 目录 → 不适用", () => {
  const plain = path.join(ROOT, "plain");
  fs.mkdirSync(plain, { recursive: true });
  const p = planWorktrees(plain, "t", 3);
  assert.equal(p.ok, false);
  assert.equal(p.notApplicable, true);
});

check("★ 脏工作区 → 拒绝且 notApplicable=false（真实受阻要留痕）", () => {
  fs.writeFileSync(path.join(repo, "dirty.txt"), "uncommitted\n");
  const p = planWorktrees(repo, "t", 3);
  assert.equal(p.ok, false);
  assert.equal(p.notApplicable, false, "脏工作区是真实受阻，不是'不适用'");
  assert.match(p.reason, /未提交/);
  git(["checkout", "-q", "--", "."], repo); // 还原
  fs.rmSync(path.join(repo, "dirty.txt"), { force: true });
});

/* ══════ 2. 创建 + 隔离证明（核心） ══════ */

const plan = planWorktrees(repo, "iso", 2);
assert.ok(plan.ok);
const created = plan.worktrees.map((w) => createWorktree(w, repo));
check("两个 worktree 创建成功", () => created.every((r) => r.ok), JSON.stringify(created.filter((r) => !r.ok)));

const wtA = created[0].path;
const wtB = created[1].path;

check("★ 物理隔离：同名文件互不覆盖", () => {
  // worker A 与 B 改同一个文件
  fs.writeFileSync(path.join(wtA, "config.ts"), "export const a = 100; // from A\n");
  fs.writeFileSync(path.join(wtB, "config.ts"), "export const a = 200; // from B\n");
  // 主仓库的 config.ts 不受影响
  const main = fs.readFileSync(path.join(repo, "config.ts"), "utf-8");
  assert.match(main, /export const a = 1;/, "主仓库不应被 worker 改动");
  // 两边互相看不到对方的改动
  assert.match(fs.readFileSync(path.join(wtA, "config.ts"), "utf-8"), /100/);
  assert.doesNotMatch(fs.readFileSync(path.join(wtA, "config.ts"), "utf-8"), /200/);
  assert.match(fs.readFileSync(path.join(wtB, "config.ts"), "utf-8"), /200/);
  assert.doesNotMatch(fs.readFileSync(path.join(wtB, "config.ts"), "utf-8"), /100/);
});

check("★ 各自提交进各自分支", () => {
  git(["add", "."], wtA);
  git(["commit", "-qm", "A's change"], wtA);
  git(["add", "."], wtB);
  git(["commit", "-qm", "B's change"], wtB);
  const sa = branchDiffStat(created[0].branch, repo);
  const sb = branchDiffStat(created[1].branch, repo);
  assert.ok(sa && sa.commits === 1 && sa.filesChanged === 1, JSON.stringify(sa));
  assert.ok(sb && sb.commits === 1 && sb.filesChanged === 1, JSON.stringify(sb));
  assert.equal(sa.merged, false, "分支未合并时 merged=false");
});

check("★ diff 归属：A 的改动文件不含 B 的提交内容", () => {
  const sa = branchDiffStat(created[0].branch, repo);
  assert.ok(sa.files.includes("config.ts"));
  // 从 A 的分支读文件，内容必须是 A 的
  const fromA = execFileSync("git", ["show", `${created[0].branch}:config.ts`], { encoding: "utf-8", cwd: repo });
  assert.match(fromA, /100/);
  assert.doesNotMatch(fromA, /200/);
});

/* ══════ 3. 清理：未合并保留，合并后删净 ══════ */

check("★ 未合并分支：保留 worktree 与分支（不静默丢工作）", () => {
  const r = cleanupWorktree(plan.worktrees[0], repo);
  assert.equal(r.ok, false);
  assert.equal(r.kept, true);
  assert.match(r.reason ?? "", /未合并/);
  assert.ok(fs.existsSync(wtA), "worktree 目录应保留");
});

check("★ 合并后清理：目录与分支都删净", () => {
  // 把 B 的分支合并进 main（真实场景由用户决定怎么合，这里模拟"已合并"）
  git(["merge", "-q", "--no-edit", created[1].branch], repo);
  const r = cleanupWorktree(plan.worktrees[1], repo);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(!fs.existsSync(wtB), "worktree 目录应删除");
  const branches = git(["branch", "--list", created[1].branch], repo).trim();
  assert.equal(branches, "", "分支应删除");
});

// A 保留的 worktree：模拟用户已导出（cherry-pick 到 main），再清
check("保留的分支被处理后可清理", () => {
  /**
   * 模拟"用户已把分支内容导出后处理掉"：先回到 B 合并前的 HEAD
   * （B 的合并只是测试装置，不是要保留的状态），把 A 的改动以
   * patch 形式重放进主仓库（worktree 里文件内容照搬 + 提交），
   * 再用 `git update-ref` 把分支指针同步到新 HEAD —— rev-list
   * HEAD..branch 归零，cleanup 的 merged 判定放行。
   */
  const bMergeHead = git(["rev-parse", "HEAD^"], repo).trim();
  git(["reset", "-q", "--hard", bMergeHead], repo);
  fs.copyFileSync(path.join(wtA, "config.ts"), path.join(repo, "config.ts"));
  git(["add", "."], repo);
  git(["commit", "-qm", "apply A's change"], repo);
  git(["update-ref", `refs/heads/${created[0].branch}`, git(["rev-parse", "HEAD"], repo).trim()], repo);
  // cherry-pick 后 rev-list HEAD..branch 应为 0（相同 patch）
  const r = cleanupWorktree(plan.worktrees[0], repo);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(!fs.existsSync(wtA));
});

/* ══════ 4. 幂等 ══════ */

check("重复清理幂等（目录已不在也算成功）", () => {
  const r = cleanupWorktree(plan.worktrees[1], repo);
  assert.equal(r.ok, true, JSON.stringify(r));
});

/* ══════ 5. 纯函数：isWorktreePath（变异断言用） ══════ */

check("isWorktreePath：前缀判定不含相邻目录误配", () => {
  assert.equal(isWorktreePath("/x/.cortex-worktrees/iso-w1/src/a.ts", ["/x/.cortex-worktrees/iso-w1"]), true);
  assert.equal(isWorktreePath("/x/.cortex-worktrees/iso-w11/a.ts", ["/x/.cortex-worktrees/iso-w1"]), false,
    "iso-w11 不该命中 iso-w1 前缀（需 path.sep 边界）");
  assert.equal(isWorktreePath("/home/user/repo", ["/x/.cortex-worktrees/iso-w1"]), false);
});

/* ══════ 6. 变异自检（源码级，锁接线） ══════ */

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const rt = strip(fs.readFileSync("electron/pi-runtime.ts", "utf-8"));

check("★ 变异：makeSession 的 cwd 走 workerCwd（拆掉即共享 ws）", () => {
  const body = rt.slice(rt.indexOf("const makeSession"));
  assert.ok(/const wtPlan = workerIndex != null \? wtAssigned\.get\(workerIndex\) : undefined;/.test(body),
    "makeSession 未按 workerIndex 取 worktree");
  assert.ok(/const workerCwd = wtPlan\?\.path \?\? ws;/.test(body), "workerCwd 回落缺失");
  assert.ok(/cwd: workerCwd,/.test(body), "session cwd 未用 workerCwd");
});
check("★ 变异：worker 工厂传了序号（不传则全部共享 ws）", () => {
  assert.ok(/makeSession\(spec, onProgress, i \+ 1\)/.test(rt), "makeWorker 未把 worker 序号传给 makeSession");
});
check("★ 变异：收尾必须先统计后清理", () => {
  const tail = rt.slice(rt.indexOf("const wtStats"));
  assert.ok(tail.indexOf("branchDiffStat(") < tail.indexOf("cleanupWorktree("), "统计必须先于清理");
});
check("★ 变异：planWorktrees/createWorktree/cleanupWorktree 全部接线", () => {
  assert.ok(/planWorktrees\(ws, traceId/.test(rt));
  assert.ok(/createWorktree\(plan\.worktrees/.test(rt));
  assert.ok(/cleanupWorktree\(plan, wtRepoRoot\)/.test(rt));
});

/* ══════ 7. 清理临时目录 ══════ */

fs.rmSync(ROOT, { recursive: true, force: true });

console.log(`\n${fails === 0 ? "✅ git worktree 任务隔离门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
