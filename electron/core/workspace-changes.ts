/**
 * workspace-changes —— 轮次级工作区改动汇总（deliverables 思路，来自
 * deepseek-harness packages/deliverables/workspace-changes）。
 *
 * ## 做什么
 *
 * 每个 agent 轮次结束时，对工作目录跑一次 git 快照：
 *   · `git status --porcelain` → 本轮改动的文件清单；
 *   · `git diff --stat`（tracked）+ 新增文件计数 → 行数统计。
 * 结果 emit 成 `workspace-changes` 事件，渲染成"本轮改了这些文件"
 * 折叠卡（对齐 WorkBuddy 的 diff 统计展示）。
 *
 * ## 与 deepseek-harness 的差异（有意为之）
 *
 * 它把整文件捕获进会话存储供任意回放；Cortex 只记 stat 与 per-file
 * 行数，diff 内容按需现查（git diff 本身就是确定性来源，没必要再存
 * 一份）。也不是 git 快照对比（它对比的是 commit 树），而是工作树
 * 相对 HEAD 的状态——对"这一轮改了什么"这个语义已经足够，且零存储。
 *
 * ## fail-open
 *
 * 非 git 目录 / git 不存在 / 任何异常 → 返回 null，绝不阻塞轮次结束。
 */

import { execFile } from "node:child_process";
import * as path from "node:path";

export interface WorkspaceFileChange {
  path: string;
  /** M=modified A=added D=deleted R=renamed ?=untracked。 */
  status: string;
  /** +行数（删除文件为 0）。 */
  added: number;
  /** -行数（新增文件为 0）。 */
  removed: number;
}

export interface WorkspaceChangesSnapshot {
  files: WorkspaceFileChange[];
  totalAdded: number;
  totalRemoved: number;
  /** 相对 HEAD 之外是否有未跟踪文件（提示"还有新文件没被 git 看"）。 */
  hasUntracked: boolean;
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 8 * 1024 * 1024, timeout: 10_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout);
    });
  });
}

/** 解析 git status --porcelain 的 XY 状态 + 路径（含 rename 的 -> 语法）。 */
export function parsePorcelain(text: string): Array<{ status: string; path: string }> {
  const out: Array<{ status: string; path: string }> = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const xy = line.slice(0, 2);
    let rest = line.slice(3);
    // rename: "R  old -> new"（取 new）
    const arrow = rest.indexOf(" -> ");
    if (arrow >= 0) rest = rest.slice(arrow + 4);
    // quoted path（含空格/中文时 git 会加引号）
    if (rest.startsWith('"') && rest.endsWith('"')) {
      try {
        rest = JSON.parse(rest) as string;
      } catch {
        rest = rest.slice(1, -1);
      }
    }
    out.push({ status: xy.trim() || xy, path: rest });
  }
  return out;
}

/** 解析 git diff --stat 的末行汇总：" 3 files changed, 12 insertions(+), 4 deletions(-)"。 */
export function parseDiffStat(text: string): { added: number; removed: number; perFile: Map<string, { added: number; removed: number }> } {
  let added = 0;
  let removed = 0;
  const perFile = new Map<string, { added: number; removed: number }>();
  for (const line of text.split("\n")) {
    // per-file 行："<path> | 12 +-"
    const m = /^ (.+?)\s+\|\s+(\d+)\s+(\+*)(-*)\s*$/.exec(line);
    if (m) {
      const p = m[1].trim();
      perFile.set(p, { added: m[3].length, removed: m[4].length });
      continue;
    }
    const sum = /(\d+) insertions?\(\+\)/.exec(line);
    if (sum) added = Number(sum[1]);
    const del = /(\d+) deletions?\(-\)/.exec(line);
    if (del) removed = Number(del[1]);
  }
  return { added, removed, perFile };
}

/** 主入口：非 git 目录/异常 → null（fail-open）。 */
export async function captureWorkspaceChanges(cwd: string): Promise<WorkspaceChangesSnapshot | null> {
  try {
    const [porcelain, diffStat, numstat] = await Promise.all([
      git(cwd, ["status", "--porcelain"]),
      git(cwd, ["diff", "--stat", "HEAD"]),
      git(cwd, ["diff", "--numstat", "HEAD"]).catch(() => ""),
    ]);
    if (!porcelain.trim()) return null; // 工作区干净 = 本轮没有文件改动

    // numstat 给准确的 per-file 加减行（untracked 不在其中，补 0）
    const numstatMap = new Map<string, { added: number; removed: number }>();
    for (const line of numstat.split("\n")) {
      if (!line.trim()) continue;
      const [a, r, p] = line.split("\t");
      if (!p) continue;
      const file = p.includes(" -> ") ? p.split(" -> ").pop()! : p;
      numstatMap.set(file, { added: a === "-" ? 0 : Number(a), removed: r === "-" ? 0 : Number(r) });
    }
    const statParsed = parseDiffStat(diffStat);

    const files: WorkspaceFileChange[] = parsePorcelain(porcelain).map((e) => {
      const n = numstatMap.get(e.path);
      const s = statParsed.perFile.get(e.path);
      const added = e.status === "??" ? (n?.added ?? 0) : (n?.added ?? s?.added ?? 0);
      const removed = e.status === "??" ? (n?.removed ?? 0) : (n?.removed ?? s?.removed ?? 0);
      return { path: path.basename(e.path) === e.path ? e.path : e.path, status: e.status, added, removed };
    });
    // untracked 的行数 diff 拿不到（不在 HEAD 里）：给文件数即可，行数标 0
    return {
      files,
      totalAdded: files.reduce((acc, f) => acc + f.added, 0) || statParsed.added,
      totalRemoved: files.reduce((acc, f) => acc + f.removed, 0) || statParsed.removed,
      hasUntracked: files.some((f) => f.status === "??"),
    };
  } catch {
    return null;
  }
}
