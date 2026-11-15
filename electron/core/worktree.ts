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
/**
 * 给一个会改文件的子代理准备独立 worktree。
 *
 * 与 planWorktrees 的差别只有人数：子代理是一次委派一个写入者，
 * 不是「少于 2 个就没有冲突」。它仍然基于已提交的 HEAD。
 * 父目录有未提交改动时拒绝，不降级回父目录——降级就是这次要堵住的洞。
 */
export function planEditWorktree(
  ws: string,
  traceId: string,
  runGit: GitRunner = defaultGitRunner,
  opts?: { rootExists?: (root: string) => boolean },
): WorktreePlan {
  return planWorktrees(ws, traceId, 2, runGit, { minWorkers: 1, rootExists: opts?.rootExists });
}

export function planWorktrees(
  ws: string,
  traceId: string,
  workerCount: number,
  runGit: GitRunner = defaultGitRunner,
  opts?: { minWorkers?: number; rootExists?: (root: string) => boolean },
): WorktreePlan {
  const minWorkers = opts?.minWorkers ?? 2;
  if (workerCount < minWorkers) {
    return { ok: false, reason: "单 worker 无并行写冲突，不需要 worktree", notApplicable: true };
  }
  const revParse = runGit(["rev-parse", "--show-toplevel"], ws);
  if (revParse.code !== 0) {
    return { ok: false, reason: "会话工作区不是 git 仓库，无法建 worktree", notApplicable: true };
  }
  const repoRoot = revParse.out;
  if (!repoRoot || (opts?.rootExists ? !opts.rootExists(repoRoot) : !fs.existsSync(repoRoot))) {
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
  if (!runGit || runGit === defaultGitRunner) fs.mkdirSync(path.dirname(plan.path), { recursive: true });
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

/** 一条会话对一个外部 git 仓库的隔离落点。 */
export interface SessionWorktree {
  repoRoot: string;
  branch: string;
  path: string;
  /** 复用了上次留下的 worktree。没有它，重启会把未合并改动留在旧目录里。 */
  reused: boolean;
}

function sessionSlug(conversationId: string): string {
  const slug = conversationId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 40);
  return slug || `s-${Date.now().toString(36)}`;
}

/**
 * 为一条会话准备外部仓库的独立 worktree。
 *
 * 两条会话同时改同一个 linkedDir，审批只证明「用户允许碰这个仓库」，
 * 不证明它们不会互相覆盖。这里按会话建独立目录和分支：
 * 写进 worktree，不写进用户正在看的那棵树。
 * 同键再进来复用原目录，避免重启后改动还在、会话却另开一棵空树。
 */
export function ensureSessionWorktree(
  repoDir: string,
  conversationId: string,
  runGit: GitRunner = defaultGitRunner,
): { ok: true; worktree: SessionWorktree } | { ok: false; reason: string } {
  const rev = runGit(["rev-parse", "--show-toplevel"], repoDir);
  if (rev.code !== 0 || !rev.out) {
    return { ok: false, reason: "不是 git 仓库，无法按会话隔离" };
  }
  const repoRoot = fs.realpathSync(rev.out);
  const slug = sessionSlug(conversationId);
  const branch = `cortex/session-${slug}`;
  const wtPath = path.join(path.dirname(repoRoot), ".cortex-worktrees", `session-${slug}`);
  if (fs.existsSync(path.join(wtPath, ".git"))) {
    return { ok: true, worktree: { repoRoot, branch, path: wtPath, reused: true } };
  }
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const added = runGit(["worktree", "add", "-b", branch, wtPath, "HEAD"], repoRoot);
  if (added.code === 0) {
    return { ok: true, worktree: { repoRoot, branch, path: wtPath, reused: false } };
  }
  /* 分支已在、目录被清掉：挂回原分支，不新开一棵丢掉旧提交的树。 */
  const reused = runGit(["worktree", "add", wtPath, branch], repoRoot);
  if (reused.code !== 0) {
    return { ok: false, reason: (added.err || added.out || reused.err || reused.out || "worktree add 失败").slice(0, 200) };
  }
  return { ok: true, worktree: { repoRoot, branch, path: wtPath, reused: true } };
}

/**
 * 把已批准的外部仓库路径改写到这条会话自己的 worktree。
 * 不在任何已分配根下就原样返回，不假装隔离。
 */
/** 一条会话对一个非 git 外部目录的隔离落点。只复制被写到的文件，不复制整棵树。 */
export interface SessionOverlay {
  root: string;
  path: string;
  reused: boolean;
}

/**
 * 非 git 外部目录没有 worktree 可用。
 * 按会话建一个旁路目录：写落到这里，用户正在看的树不动。
 * 同键再进来复用原目录，避免重启后改动还在、会话却另开一份。
 */
export function ensureSessionOverlay(
  rootDir: string,
  conversationId: string,
): { ok: true; overlay: SessionOverlay } | { ok: false; reason: string } {
  const root = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  if (!root || root === path.parse(root).root) {
    return { ok: false, reason: "不能把磁盘根目录当隔离根" };
  }
  const slug = sessionSlug(conversationId);
  const overlayPath = path.join(path.dirname(root), ".cortex-overlays", `session-${slug}`, path.basename(root));
  const reused = fs.existsSync(overlayPath);
  fs.mkdirSync(overlayPath, { recursive: true });
  return { ok: true, overlay: { root, path: overlayPath, reused } };
}

/**
 * 把已批准的非 git 路径改写到这条会话自己的旁路目录。
 * edit 先把原文件复制进去，用户原件保持不动。
 */
export function rewriteIntoSessionOverlay(
  absPath: string,
  overlays: SessionOverlay[],
  toolName: string,
): string {
  const abs = fs.existsSync(absPath) ? fs.realpathSync(absPath) : path.resolve(absPath);
  for (const overlay of overlays) {
    const root = fs.existsSync(overlay.root) ? fs.realpathSync(overlay.root) : path.resolve(overlay.root);
    if (abs !== root && !abs.startsWith(root + path.sep)) continue;
    const landed = path.join(overlay.path, path.relative(root, abs));
    if (toolName === "edit" && fs.existsSync(abs) && !fs.existsSync(landed)) {
      fs.mkdirSync(path.dirname(landed), { recursive: true });
      fs.copyFileSync(abs, landed);
    } else {
      fs.mkdirSync(path.dirname(landed), { recursive: true });
    }
    return landed;
  }
  return abs;
}

export function rewriteIntoSessionWorktree(
  absPath: string,
  trees: SessionWorktree[],
): string {
  const abs = fs.existsSync(absPath) ? fs.realpathSync(absPath) : path.resolve(absPath);
  for (const tree of trees) {
    const root = fs.existsSync(tree.repoRoot) ? fs.realpathSync(tree.repoRoot) : path.resolve(tree.repoRoot);
    if (abs === root || abs.startsWith(root + path.sep)) {
      return path.join(tree.path, path.relative(root, abs));
    }
  }
  return abs;
}
