/**
 * 技能库的确定性整理。
 *
 * 只移动长期不用的技能，不调用模型，也不删除。
 * 归档目录可恢复。固定技能和从未用过的新技能不动。
 */

export interface SkillCurationInput {
  name: string;
  /** 技能目录。必须是绝对路径，归档时整体搬走。 */
  dir: string;
  lastHitAt?: string | null;
  pinned?: boolean;
}

export interface SkillCurationMove {
  name: string;
  from: string;
  to: string;
  reason: "stale" | "archive";
}

const DAY = 86_400_000;

export function planSkillCuration(
  skills: SkillCurationInput[],
  opts?: { now?: number; staleDays?: number; archiveDays?: number; archiveRoot?: string },
): { stale: string[]; moves: SkillCurationMove[] } {
  const now = opts?.now ?? Date.now();
  const staleDays = opts?.staleDays ?? 14;
  const archiveDays = opts?.archiveDays ?? 30;
  const archiveRoot = opts?.archiveRoot ?? "";
  const stale: string[] = [];
  const moves: SkillCurationMove[] = [];

  for (const skill of skills ?? []) {
    if (!skill.name || !skill.dir || skill.pinned) continue;
    if (!skill.lastHitAt) continue;
    const at = Date.parse(skill.lastHitAt);
    if (!Number.isFinite(at)) continue;
    const days = Math.floor((now - at) / DAY);
    if (days >= archiveDays && archiveRoot) {
      moves.push({
        name: skill.name,
        from: skill.dir,
        to: `${archiveRoot.replace(/\/+$/, "")}/${skill.name}`,
        reason: "archive",
      });
      continue;
    }
    if (days >= staleDays) stale.push(skill.name);
  }
  return { stale, moves };
}

export interface HistoryHit {
  file: string;
  line: number;
  text: string;
}

/**
 * 按计划搬目录。目标已存在则跳过，不覆盖。
 * 返回实际搬走的名字。调用方负责提供真实的 rename。
 */
export function applySkillCuration(
  moves: SkillCurationMove[],
  fsOps: {
    exists: (p: string) => boolean;
    mkdir: (p: string) => void;
    rename: (from: string, to: string) => void;
  },
): string[] {
  const archived: string[] = [];
  for (const move of moves ?? []) {
    if (!move.from || !move.to || move.from === move.to) continue;
    if (!fsOps.exists(move.from) || fsOps.exists(move.to)) continue;
    fsOps.mkdir(move.to.slice(0, move.to.lastIndexOf("/")));
    fsOps.rename(move.from, move.to);
    archived.push(move.name);
  }
  return archived;
}

/** 在日记里找过去说过的话。不摘要，不调用模型。 */
export function searchHistory(
  files: Array<{ file: string; text: string }>,
  query: string,
  limit = 8,
): HistoryHit[] {
  const q = String(query ?? "").trim().toLowerCase();
  if (q.length < 2) return [];
  const out: HistoryHit[] = [];
  for (const file of files ?? []) {
    const lines = String(file.text ?? "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].toLowerCase().includes(q)) continue;
      out.push({ file: file.file, line: i + 1, text: lines[i].trim().slice(0, 180) });
      if (out.length >= limit) return out;
    }
  }
  return out;
}
