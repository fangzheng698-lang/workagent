/**
 * 检查点的磁盘层 —— 拍快照、按计划还原、清理。
 *
 * 与 `checkpoint.ts` 的分工：那边是纯逻辑（算什么），这边是副作用（动磁盘）。
 * 分开是为了让"该做什么"能被单测钉死，不用靠跑一遍看结果。
 *
 * ## 目录布局
 *
 *   userData/checkpoints/<tenant>/<sessionKey>/<entryId>/<n>-<basename>
 *
 * 按 sessionKey 分目录：不同会话的检查点互不干扰，删会话时能整目录清掉。
 * `<n>-` 前缀解决同名文件冲突（同一检查点里可能改了两个不同目录下的
 * `config.json`）。
 *
 * ## 为什么不用 auto-backup
 *
 * `auto-backup.ts` 已经存在，但它按**时间戳**命名、没有检查点归属，
 * 无法回答"这个检查点之前是什么样"。而且它同一秒内多次改同名文件会
 * 撞名覆盖。检查点需要的是**按归属寻址**，语义不同，不能复用。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  CheckpointIndex,
  planRestore,
  shouldSnapshot,
  type Checkpoint,
  type FileSnapshot,
  type RestoreAction,
} from "./checkpoint.js";

/** 还原结果，逐文件给结论（不能只说"成功/失败"）。 */
export interface RewindOutcome {
  restored: string[];
  deleted: string[];
  skipped: Array<{ path: string; why: string }>;
  failed: Array<{ path: string; why: string }>;
}

function safe(s: string): string {
  return (s || "default").replace(/[^a-zA-Z0-9_-]/g, "_") || "default";
}

export function checkpointRoot(userData: string, tenantId: string, sessionKey: string): string {
  return path.join(userData, "checkpoints", safe(tenantId), safe(sessionKey));
}

/** 索引文件路径（随会话存，resume 后仍可回退）。 */
export function indexPath(userData: string, tenantId: string, sessionKey: string): string {
  return path.join(checkpointRoot(userData, tenantId, sessionKey), "index.json");
}

/**
 * 读索引。文件不存在或损坏时返回**空索引**而不是抛。
 *
 * 为什么 fail-open：索引坏了应该"没有可回退的点"，而不是让整个会话
 * 打不开。用户还能靠 git，但打不开就什么都干不了。
 */
export function loadIndex(userData: string, tenantId: string, sessionKey: string, cap = 100): CheckpointIndex {
  const p = indexPath(userData, tenantId, sessionKey);
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf-8"));
    return CheckpointIndex.fromJSON(raw, cap);
  } catch {
    return new CheckpointIndex(cap);
  }
}

/** 写索引（原子替换，避免半截 JSON 让下次读不出来）。 */
export function saveIndex(
  userData: string,
  tenantId: string,
  sessionKey: string,
  idx: CheckpointIndex,
): void {
  const p = indexPath(userData, tenantId, sessionKey);
  const dir = path.dirname(p);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${p}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(idx.toJSON()), "utf-8");
    fs.renameSync(tmp, p);
  } catch {
    /* 索引写不进去不该阻断对话 —— 回退能力降级，但聊天照常 */
  }
}

/**
 * 为一个文件拍快照，并记进索引的当前检查点。
 *
 * @returns 记入成功返回 true；不需要/失败返回 false（调用方不关心原因时）
 */
export function snapshotFile(
  userData: string,
  tenantId: string,
  sessionKey: string,
  idx: CheckpointIndex,
  filePath: string,
  opts: { capBytes: number; force?: boolean },
): boolean {
  const cpId = idx.current;
  if (!cpId) return false;
  /* 同一检查点已记过就不再拍 —— 保留最早的原始状态 */
  const existing = idx.find(cpId)?.files.some((f) => f.path === filePath);
  if (existing) return false;

  const check = shouldSnapshot(filePath, {
    isAbsolute: path.isAbsolute(filePath),
    isFile: (() => {
      try {
        return fs.statSync(filePath).isFile();
      } catch {
        return false;
      }
    })(),
    sizeBytes: (() => {
      try {
        return fs.statSync(filePath).size;
      } catch {
        return 0;
      }
    })(),
    capBytes: opts.capBytes,
    insideWorkspace: true,
  });

  const dirFor = path.join(checkpointRoot(userData, tenantId, sessionKey), safe(cpId));
  fs.mkdirSync(dirFor, { recursive: true });
  const seq = (idx.find(cpId)?.files.length ?? 0) + 1;
  const snapPath = path.join(dirFor, `${seq}-${path.basename(filePath)}`);

  if (!check.ok) {
    /**
     * 拍不了内容快照时，仍然记一条 `absent`？
     *
     * **不能。** `absent` 的语义是"这个检查点之前它不存在"，回退会去
     * 删掉它。文件明明存在却记成 absent，回退就会误删用户文件 ——
     * 这是最坏的一种错。所以这里只记录"存在但不快照"，即 kind=file
     * 且 snapshotPath 缺省，回退时会被 planRestore 判成 skip（不碰）。
     */
    const isRealFile = (() => {
      try {
        return fs.statSync(filePath).isFile();
      } catch {
        return false;
      }
    })();
    if (isRealFile) {
      idx.record({ path: filePath, kind: "file" });
      return true;
    }
    return false;
  }

  try {
    fs.copyFileSync(filePath, snapPath);
    idx.record({ path: filePath, kind: "file", snapshotPath: snapPath });
    return true;
  } catch {
    idx.record({ path: filePath, kind: "file" });
    return false;
  }
}

/**
 * 记录一个**原本不存在**的路径（工具即将新建它）。
 *
 * 与 `snapshotFile` 分开是刻意的：把"存在"和"不存在"混在一个函数里，
 * 很容易在 stat 失败时误判成 absent，然后回退时删掉一个真实文件。
 */
export function recordAbsent(idx: CheckpointIndex, filePath: string): boolean {
  if (!idx.current) return false;
  return idx.record({ path: filePath, kind: "absent" });
}

/** 执行回退计划。逐文件 try/catch，一个失败不影响其余。 */
export function applyRestore(plan: RestoreAction[]): RewindOutcome {
  const out: RewindOutcome = { restored: [], deleted: [], skipped: [], failed: [] };
  for (const a of plan) {
    if (a.op === "skip") {
      out.skipped.push({ path: a.path, why: a.why });
      continue;
    }
    try {
      if (a.op === "restore") {
        fs.mkdirSync(path.dirname(a.path), { recursive: true });
        fs.copyFileSync(a.from, a.path);
        out.restored.push(a.path);
      } else {
        fs.rmSync(a.path, { force: true });
        out.deleted.push(a.path);
      }
    } catch (e) {
      out.failed.push({ path: a.path, why: (e as Error).message });
    }
  }
  return out;
}

/** 回退到某个检查点。返回逐文件结论；找不到检查点时 ok=false。 */
export function rewindTo(
  idx: CheckpointIndex,
  entryId: string,
  existsNow: (p: string) => boolean = (p) => fs.existsSync(p),
): { ok: boolean; reason?: string; outcome?: RewindOutcome; checkpoint?: Checkpoint } {
  const cp = idx.find(entryId);
  if (!cp) return { ok: false, reason: "找不到该检查点（可能已被淘汰）" };
  const plan = planRestore(cp.files, existsNow);
  return { ok: true, outcome: applyRestore(plan), checkpoint: cp };
}

/** 清掉某个会话的全部检查点目录（删会话时调）。 */
export function purgeSession(userData: string, tenantId: string, sessionKey: string): void {
  try {
    fs.rmSync(checkpointRoot(userData, tenantId, sessionKey), { recursive: true, force: true });
  } catch {
    /* 清不掉不阻断：残留下次启动时按 mtime 清 */
  }
}

/**
 * 总量上限：超限按**检查点整体**淘汰最旧的。
 *
 * 为什么整检查点淘汰而不是单文件：检查点的价值在于"退回到那一刻"，
 * 只删其中几个文件的快照会让它变成一个**看起来能退、实际退不全**的
 * 陷阱。宁可整点作废。
 */
export function pruneOldCheckpoints(idx: CheckpointIndex, keep: number): void {
  const all = idx.all();
  if (all.length <= keep) return;
  const drop = all.slice(0, all.length - keep);
  for (const cp of drop) {
    for (const f of cp.files) {
      if (f.snapshotPath) {
        try {
          fs.rmSync(f.snapshotPath, { force: true });
        } catch {
          /* 删不掉就留着，不阻断 */
        }
      }
    }
  }
}
