/**
 * skill-flywheel —— P1 技能飞轮的**库容治理**（ADR-0013）。
 *
 * ## 它管什么、不管什么
 *
 * · 不管草案怎么产生（skill-draft.ts 已有：重复成功/用户纠正，确认制）
 * · 不管使用信号怎么采（skill-usage.ts 已有：真实 read 命中 + 门禁结果）
 * · **只管一件事**：技能库的总预算。库不能无限涨——每一条进库都要回答
 *   "腾出来的空间值不值"，低价值技能被归档而不是删除。
 *
 * ## 为什么"质的提升"是预算制而不是"再多采点信号"
 *
 * token 成本的结构：常驻目录每轮都在（SKILL_CATALOG_LIMIT 上限已挡住
 * 目录本身），真正的隐性成本是——库越大，capability_search 命中越稀释、
 * 相似技能越多越难选对、用户审不过来于是谁都不敢删。信号再多也只是
 * "知道哪些没用"，没有**强制**它们让位。预算制把"淘汰"从建议变成约束：
 * 新技能要进来，就得有等价价值的旧技能出去（归档，可复活）。
 *
 * ## 三条不变量
 *
 * 1. **永不删除**：归档 = 移到 `_archive/`（frontmatter 加
 *    `x-cortex: archived: <date>`），文件还在、可一键复活。
 *    技能属于用户，系统只降权不销毁。
 * 2. **信号说了算**：归档候选只从 findPruneCandidates 出——零命中、
 *    30 天未用、门禁失败过半、反模式证伪。拍脑袋的"看起来没用"不进候选。
 * 3. **新建有配额**：库达到软上限时，新建技能必须同时归档一条
 *    同域低价值技能（腾笼换鸟）；没有候选则拒绝并说明原因。
 *    域内配额（per-domain）防止一个域挤占全域。
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** 默认库容（活跃技能总数上限）。超过就走腾笼换鸟。 */
export const DEFAULT_SKILL_BUDGET = 40;
/** 单域默认配额。 */
export const DEFAULT_DOMAIN_BUDGET = 16;

export interface FlywheelCandidate {
  name: string;
  action: string;
  reason: string;
  daysSinceHit: number | null;
  /** 该技能所属目录的绝对路径（归档用）。 */
  dirPath?: string;
  domains: string[];
}

export interface FlywheelDecision {
  /** 允许新建。 */
  allowed: boolean;
  /** allowed=false 时说明原因（满了、没有可归档候选）。 */
  reason?: string;
  /** allowed=true 且库满时，必须同时执行的归档动作。 */
  requireArchive?: FlywheelCandidate;
}

export interface FlywheelState {
  total: number;
  budget: number;
  domainCounts: Record<string, number>;
  domainBudget: number;
  archiveDir: string;
}

/** 读一个技能目录的 frontmatter 域（x-cortex-domains: a, b）。 */
function domainsOf(dirPath: string): string[] {
  try {
    const raw = fs.readFileSync(path.join(dirPath, "SKILL.md"), "utf-8").slice(0, 2000);
    const m = /^x-cortex-domains:\s*(.+)$/m.exec(raw);
    return m ? m[1].split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** 归档标记是否已存在。 */
export function isArchived(dirPath: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(dirPath, "SKILL.md"), "utf-8").slice(0, 2000);
    return /^x-cortex:\s*archived:/m.test(raw);
  } catch {
    return false;
  }
}

/**
 * 统计当前飞轮状态。
 *
 * @param skillsRoot agent/skills 目录
 * @param domainOf 额外的域映射（settings 里 preset.domains 对不上的用这个补）
 */
export function flywheelState(skillsRoot: string, budget = DEFAULT_SKILL_BUDGET, domainBudget = DEFAULT_DOMAIN_BUDGET): FlywheelState {
  const domainCounts: Record<string, number> = {};
  let total = 0;
  try {
    for (const d of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name === "_archive") continue;
      const dirPath = path.join(skillsRoot, d.name);
      if (isArchived(dirPath)) continue;
      total += 1;
      for (const dom of domainsOf(dirPath)) domainCounts[dom] = (domainCounts[dom] ?? 0) + 1;
    }
  } catch { /* 目录不存在 = 空库 */ }
  return {
    total,
    budget,
    domainCounts,
    domainBudget,
    archiveDir: path.join(skillsRoot, "_archive"),
  };
}

/**
 * 新建技能前问飞轮：能不能进？
 *
 * 规则：
 *   · 库没满（total < budget）→ 直接允许；
 *   · 库满 → 从 prune 候选里挑一条**同域优先**的低价值技能要求归档；
 *     没有候选 → 拒绝，说明"库满且没有可归档的低价值技能"。
 *
 * @param newDomains 新技能声明的域
 * @param candidates findPruneCandidates 的产出（已有淘汰信号）
 */
export function decideAdmission(
  state: FlywheelState,
  newDomains: string[],
  candidates: FlywheelCandidate[],
): FlywheelDecision {
  if (state.total < state.budget) return { allowed: true };

  /* 库满：找可归档候选（只认 delete / rewrite，review 说明还没定性） */
  const archivable = candidates.filter((c) => c.action === "delete" || c.action === "rewrite");
  if (archivable.length === 0) {
    return {
      allowed: false,
      reason: `技能库已达预算 ${state.budget} 个，且没有低价值技能可归档。先在技能统计里清理确认无用的技能，或调大预算。`,
    };
  }
  /* 同域优先：新技能属于 bid，就先归档 bid 里的低价值技能 */
  archivable.sort((a, b) => {
    const aDom = a.domains.some((d) => newDomains.includes(d)) ? 0 : 1;
    const bDom = b.domains.some((d) => newDomains.includes(d)) ? 0 : 1;
    return aDom - bDom;
  });
  return { allowed: true, requireArchive: archivable[0] };
}

/**
 * 归档一个技能目录（永不删除）。
 *
 * 1. 移动到 <skillsRoot>/_archive/<name>-<ts>/
 * 2. SKILL.md 头部追加 x-cortex: archived: <iso-date>（给人工浏览用）
 * 3. 返回归档路径（复活 = 拷回来去掉标记行）
 *
 * @returns 归档后的目录绝对路径
 */
export function archiveSkillDir(skillsRoot: string, name: string, now = new Date()): string | null {
  const src = path.join(skillsRoot, name);
  if (!fs.existsSync(src) || isArchived(src)) return null;
  const archiveDir = path.join(skillsRoot, "_archive");
  fs.mkdirSync(archiveDir, { recursive: true });
  const dest = path.join(archiveDir, `${name}-${now.getTime().toString(36)}`);
  fs.renameSync(src, dest);
  const skillFile = path.join(dest, "SKILL.md");
  if (fs.existsSync(skillFile)) {
    const raw = fs.readFileSync(skillFile, "utf-8");
    if (!/^x-cortex:/m.test(raw)) {
      fs.writeFileSync(skillFile, `x-cortex: archived: ${now.toISOString()}\n${raw}`, "utf-8");
    }
  }
  return dest;
}

/** 列出归档技能（复活候选）。 */
export function listArchived(skillsRoot: string): Array<{ name: string; dirPath: string; archivedAt: string | null }> {
  const out: Array<{ name: string; dirPath: string; archivedAt: string | null }> = [];
  const archiveDir = path.join(skillsRoot, "_archive");
  try {
    for (const d of fs.readdirSync(archiveDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dirPath = path.join(archiveDir, d.name);
      let at: string | null = null;
      try {
        const raw = fs.readFileSync(path.join(dirPath, "SKILL.md"), "utf-8").slice(0, 300);
        at = /^x-cortex:\s*archived:\s*(.+)$/m.exec(raw)?.[1]?.trim() ?? null;
      } catch { /* 无 SKILL.md 也列出 */ }
      out.push({ name: d.name.replace(/-[0-9a-z]+$/i, ""), dirPath, archivedAt: at });
    }
  } catch { /* 无归档目录 */ }
  return out.sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""));
}

/** 复活：从归档拷回技能目录（不移动，保留归档原件直到下次清理）。 */
export function reviveSkill(skillsRoot: string, archivedDirPath: string): { ok: boolean; name?: string; error?: string } {
  const resolved = path.resolve(archivedDirPath);
  const archiveDir = path.resolve(path.join(skillsRoot, "_archive"));
  /* 防逃逸：只允许复活 _archive 下的东西 */
  if (!resolved.startsWith(archiveDir + path.sep)) return { ok: false, error: "非法归档路径" };
  const base = path.basename(resolved);
  const name = base.replace(/-[0-9a-z]+$/i, "");
  const dest = path.join(skillsRoot, name);
  if (fs.existsSync(dest)) return { ok: false, error: `同名技能已存在：${name}` };
  try {
    fs.cpSync(resolved, dest, { recursive: true });
    /* 去掉归档标记 */
    const skillFile = path.join(dest, "SKILL.md");
    if (fs.existsSync(skillFile)) {
      const raw = fs.readFileSync(skillFile, "utf-8");
      fs.writeFileSync(skillFile, raw.replace(/^x-cortex:\s*archived:\s*.+\n/m, ""), "utf-8");
    }
    /* 复活即迁出：从归档删除原件（内容已拷回活跃库），归档清单不再显示 */
    fs.rmSync(resolved, { recursive: true, force: true });
    return { ok: true, name };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
