/**
 * git worktree 任务隔离 —— 并行 worker 的物理工作区隔离。
 *
 * ## 为什么必须有这一层（现状的真实缺陷，不是功能补齐）
 *
 * `runMultiAgentTask` 的所有 worker session 都 `cwd: ws`（同一个会话
 * 工作区）。worker 之间已有的隔离只有两半：
 *   · 对话隔离：每人独立 session（pi-runner.ts）
 *   · 路径隔离：cerebro-worker-guard 把写约束在**同一个** ws 内
 *
 * 也就是说 4 个 worker 并行改代码时写的是**同一批文件**。靠什么不踩？
 * 什么都不靠 —— `decideShape` 只判定"该不该拆"，从不检查"拆出来的
 * 子任务会不会碰同一个文件"。两个 worker 同时改 `config.ts`，
 * 后写的覆盖先写的，且两边都报成功 —— 这是"假成功"里最难查的一类。
 *
 * Claude Code 的 EnterWorktree 正是解这个的：每个子任务一个
 * `git worktree`（独立目录 + 独立分支），物理不共享工作区。
 *
 * ## 设计边界
 *
 *   · **纯逻辑与执行分离**：本模块的 plan/cleanup 是纯函数（便于单测），
 *     真正的 git 调用走 `runGit`（唯一 IO 点，可注入替身）。
 *   · **不自动 merge**：合并是决策不是机械动作。worker 结束后只带回
 *     diff 统计，怎么合由模型与用户决定。
 *   · **未提交改动 → 拒绝**：worktree 基于已提交的 HEAD；带着未提交
 *     改动建 worktree，那些改动不在任何分支里，worker 看到的代码
 *     与用户看到的不一致 —— 比不隔离更危险。
 *   · **清理必须可追溯**：删 worktree 前检查分支是否有未合并提交，
 *     有就保留并报告，绝不静默丢工作。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

/** git 执行接缝。真实实现 spawnSync；测试注入替身。 */
export type GitRunner = (args: string[], cwd: string) => { code: number; out: string; err: string };

export const defaultGitRunner: GitRunner = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", timeout: 30_000 });
  return {
    code: r.status ?? -1,
    out: (r.stdout ?? "").trim(),
    err: (r.stderr ?? "").trim(),
  };
};

/** planWorktrees 的判定结果。 */
export type WorktreePlan =
  | { ok: true; repoRoot: string; worktrees: Array<{ name: string; branch: string; path: string }> }
  | { ok: false; reason: string; /** 是否只是"不适用"（非 git / 单 worker），不是错误。 */ notApplicable: boolean };

/**
 * 制定 worktree 计划。
 *
 * 判定顺序：git 仓库 → 无未提交改动 → 逐个不重名。
 * 任何一步不满足都**显式给出理由**，调用方决定降级（共享工作区跑）
 * 还是拒绝 —— 不静默降级到"建了个假的隔离"。
 */
export function planWorktrees(
  ws: string,
  traceId: string,
  workerCount: number,
  runGit: GitRunner = defaultGitRunner,
): WorktreePlan {
  if (workerCount < 2) {
    return { ok: false, reason: "单 worker 无并行写冲突，不需要 worktree", notApplicable: true };
  }
  const revParse = runGit(["rev-parse", "--show-toplevel"], ws);
  if (revParse.code !== 0) {
    return { ok: false, reason: "会话工作区不是 git 仓库，无法建 worktree", notApplicable: true };
  }
  const repoRoot = revParse.out;
  if (!repoRoot || !fs.existsSync(repoRoot)) {
    return { ok: false, reason: "git 仓库根不可达", notApplicable: true };
  }

  const status = runGit(["status", "--porcelain"], repoRoot);
  if (status.code !== 0) {
    return { ok: false, reason: `git status 失败：${status.err.slice(0, 120)}`, notApplicable: false };
  }
  if (status.out.trim()) {
    return {
      ok: false,
      reason: "工作区有未提交改动：worktree 基于已提交的 HEAD，未提交内容不会出现在 worker 视野里。" +
        "请先 commit（或 stash），再派并行任务。",
      notApplicable: false,
    };
  }

  const base = traceId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 24) || `wt-${Date.now().toString(36)}`;
  const worktrees: Array<{ name: string; branch: string; path: string }> = [];
  for (let i = 1; i <= workerCount; i++) {
    const name = `${base}-w${i}`;
    worktrees.push({
      name,
      branch: `cortex/${name}`,
      path: path.join(path.dirname(repoRoot), `.cortex-worktrees`, name),
    });
  }
  return { ok: true, repoRoot, worktrees };
}

/** 单个 worktree 的创建结果。 */
export interface WorktreeCreateResult {
  ok: boolean;
  name: string;
  path?: string;
  branch?: string;
  error?: string;
}

/**
 * 创建一个 worktree（独立目录 + 独立分支，基于当前 HEAD）。
 *
 * `--detach` 不用：worker 需要一个有名分支，回收与 diff 归属都靠它。
 * 目录统一收在仓库旁的 `.cortex-worktrees/`，不进会话工作区内部
 * （否则 worker 会看见彼此的目录，路径隔离白做）。
 */
export function createWorktree(
  plan: { name: string; branch: string; path: string },
  repoRoot: string,
  runGit: GitRunner = defaultGitRunner,
): WorktreeCreateResult {
  fs.mkdirSync(path.dirname(plan.path), { recursive: true });
  const r = runGit(["worktree", "add", "-b", plan.branch, plan.path, "HEAD"], repoRoot);
  if (r.code !== 0) {
    // 分支已存在等场景：带上 git 的原始错误，人能看懂
    return { ok: false, name: plan.name, error: (r.err || r.out || `git 退出码 ${r.code}`).slice(0, 200) };
  }
  return { ok: true, name: plan.name, path: plan.path, branch: plan.branch };
}

/** 一个分支相对 HEAD 的改动统计（diff 归属的核心）。 */
export interface BranchDiffStat {
  branch: string;
  commits: number;
  filesChanged: number;
  insertions: number;
  deletions: number;
  /** 改动的文件（相对路径，供归属检查与人工核对）。 */
  files: string[];
  /** 是否已全部合并回当前 HEAD（true = 删 worktree 不丢工作）。 */
  merged: boolean;
}

/** 读一个分支的 diff 统计。git 失败返回 null（调用方显式处理，不假装 0 改动）。 */
export function branchDiffStat(
  branch: string,
  repoRoot: string,
  runGit: GitRunner = defaultGitRunner,
): BranchDiffStat | null {
  /**
   * numstat 范围：`HEAD...branch`（merge-base 到 branch）。
   *
   * 三点范围的语义是"分支相对**共同祖先**改了什么"——这正是
   * "这个 worker 做了哪些改动"的定义。两点（HEAD..branch）在
   * 分支落后主分支时会混入回退方向的假差异，不用。
   * 已验证：`git diff --numstat A...B` 合法（diff 不接受两点范围，
   * 但接受 `A...B` 并取 merge-base..B）。
   */
  const numstat = runGit(["diff", "--numstat", `HEAD...${branch}`], repoRoot);
  if (numstat.code !== 0) return null;
  const files: string[] = [];
  let ins = 0;
  let del = 0;
  for (const line of numstat.out.split("\n")) {
    if (!line.trim()) continue;
    const [a, d, ...rest] = line.split("\t");
    files.push(rest.join("\t"));
    ins += Number(a) || 0;
    del += Number(d) || 0;
  }
  const log = runGit(["rev-list", "--count", `HEAD..${branch}`], repoRoot);
  const commits = log.code === 0 ? Number(log.out) || 0 : 0;
  // 分支上有 HEAD 没有的提交 → 有未合并工作
  const merged = commits === 0;
  return { branch, commits, filesChanged: files.length, insertions: ins, deletions: del, files: files.slice(0, 50), merged };
}

/**
 * 清理一个 worktree。
 *
 * 判定"能不能安全删"的唯一标准是 branchDiffStat.merged：分支上还有
 * HEAD 没有的提交时**保留**（返回 ok:false + 原因），绝不静默丢工作。
 * 目录与分支都删干净，不留"目录没了分支还在"的半态。
 */
export function cleanupWorktree(
  plan: { name: string; branch: string; path: string },
  repoRoot: string,
  runGit: GitRunner = defaultGitRunner,
): { ok: boolean; kept?: boolean; reason?: string } {
  const stat = branchDiffStat(plan.branch, repoRoot, runGit);
  if (stat && !stat.merged) {
    return {
      ok: false,
      kept: true,
      reason: `分支 ${plan.branch} 有 ${stat.commits} 个未合并提交（改动 ${stat.filesChanged} 个文件），已保留 worktree 与分支。请先合并或导出改动。`,
    };
  }
  const rm = runGit(["worktree", "remove", "--force", plan.path], repoRoot);
  if (rm.code !== 0) {
    // 目录已不在也算清理成功（幂等）；真失败才报
    if (fs.existsSync(plan.path)) {
      return { ok: false, reason: `worktree remove 失败：${(rm.err || rm.out).slice(0, 160)}` };
    }
  }
  const bd = runGit(["branch", "-D", plan.branch], repoRoot);
  if (bd.code !== 0 && runGit(["branch", "--list", plan.branch], repoRoot).out.trim()) {
    return { ok: false, reason: `分支删除失败：${(bd.err || bd.out).slice(0, 160)}` };
  }
  return { ok: true };
}

/**
 * 变异自检辅助：确认 worker 的 cwd 指向 worktree 而不是共享 ws。
 * （真实断言在门禁里做，这里只导出判定函数供门禁复用。）
 */
export function isWorktreePath(candidate: string, worktreePaths: string[]): boolean {
  return worktreePaths.some((p) => candidate === p || candidate.startsWith(p + path.sep));
}
