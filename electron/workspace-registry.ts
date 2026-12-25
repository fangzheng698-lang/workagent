/**
 * 工作区注册表 —— 写冲突检测的核心（多会话治理 P3，设计方案 §2.3）。
 *
 * 回答一个问题：「这条会话要写的仓库，是不是还有别的存活会话在里面？」
 *
 * ## 为什么不维护「仓库根 → 会话集合」的长存 Map
 *
 * 那样做就必须在 drop/dispose/reap/崩溃恢复每条路径上同步清理——
 * 少清一处就是幽灵条目（提示永远阴魂不散）。现在反过来：**名册不存**，
 * 调用方（main.ts）在审批事件到达时把当前全部存活会话实时递进来，
 * 冲突判定逐个解析仓库根比对。会话死了自然不在名册里，生命周期
 * 问题被结构性消除。唯一缓存的会话无关于会话存亡的东西：cwd → 仓库根。
 *
 * ## 成本
 *
 * 审批事件是稀疏的（人机决策点），git rev-parse 是本地毫秒级操作，
 * 加上缓存后近零开销——这是「提示挂在 ask 卡上」能成立的前提。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { GitRunner } from "./core/worktree.js";
import { defaultGitRunner } from "./core/worktree.js";

export interface WorkspaceSessionRef {
  /** 侧栏同款会话 id。 */
  convId: string;
  /** 会话工作区（runtime.workspace），空串表示取不到（按不可判定处理）。 */
  workspace: string;
}

export interface WriteConflict {
  /** 共持的 git 仓库根。 */
  repoRoot: string;
  /** 其他持有该仓库的存活会话 id（不含自身）。 */
  others: string[];
}

/** 单个 cwd 的仓库根解析缓存（含 null 负缓存：非 git 目录不再重复 fork git）。 */
const ROOT_CACHE_LIMIT = 512;

export class WorkspaceRegistry {
  private readonly rootCache = new Map<string, string | null>();

  constructor(private readonly runGit: GitRunner = defaultGitRunner) {}

  /**
   * 解析目录所在的 git 仓库根。非 git 目录 / git 失败返回 null。
   * LRU 式缓存：命中就挪到末尾，超限丢最旧的。
   *
   * 结果统一 realpath 规范化：git 返回的是解析过符号链接的路径
   * （macOS 上 /var/... → /private/var/...），而会话的 workspace 字符串
   * 未必是同一形式——不做这步，同一个仓库会被判成两个根，提示漏发。
   */
  repoRootOf(cwd: string): string | null {
    if (!cwd) return null;
    const hit = this.rootCache.get(cwd);
    if (hit !== undefined) {
      this.rootCache.delete(cwd);
      this.rootCache.set(cwd, hit);
      return hit;
    }
    const r = this.runGit(["rev-parse", "--show-toplevel"], cwd);
    let root: string | null = null;
    if (r.code === 0 && r.out) {
      try {
        root = fs.realpathSync(r.out);
      } catch {
        root = path.normalize(r.out);
      }
    }
    if (this.rootCache.size >= ROOT_CACHE_LIMIT) {
      const oldest = this.rootCache.keys().next().value;
      if (oldest !== undefined) this.rootCache.delete(oldest);
    }
    this.rootCache.set(cwd, root);
    return root;
  }

  /**
   * 写冲突判定：selfConvId 所在仓库根是否被其他存活会话持有。
   *
   * 非严格相等按 path.normalize 后比对（尾斜杠/相对形式的噪音）；
   * worktree 是独立根，派生后天然不再命中提示——这正是 P3 想要的出口。
   * 自身排除：自己持有自己的工作区不是冲突。
   */
  findConflict(
    selfConvId: string,
    cwd: string,
    sessions: readonly WorkspaceSessionRef[],
  ): WriteConflict | null {
    const selfRoot = this.repoRootOf(cwd);
    if (!selfRoot) return null;
    const others: string[] = [];
    for (const s of sessions) {
      if (!s || !s.convId || s.convId === selfConvId) continue;
      if (!s.workspace) continue;
      if (this.repoRootOf(s.workspace) === selfRoot) others.push(s.convId);
    }
    if (others.length === 0) return null;
    return { repoRoot: selfRoot, others };
  }
}
