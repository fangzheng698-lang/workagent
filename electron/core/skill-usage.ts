/**
 * 技能使用信号 —— 让技能库能像记忆一样「淘汰」，而不只是不断增长。
 *
 * ## 为什么必须有这个模块
 *
 * 前两轮解决了「技能清单太大」和「记忆混在一起」两个问题，但技能库仍然是
 * **单调增长**的：写得越多、留得越多，没有任何机制说"这条没用了"。
 * 上一轮给记忆做的淘汰（精进去重 + 体积压力）在技能这边完全没有对应物。
 *
 * 结果就是技能库迟早重新变成噪音源 —— 只是换了个形式：不再是"别的域的技能"，
 * 而是"本域里没人用的技能"。
 *
 * ## 三个信号（全部来自真实链路，不靠模型自报）
 *
 * | 信号 | 采集点 | 判定 |
 * |---|---|---|
 * | **命中** | `read` 工具的 path 落在 `skills/<name>/` | 零命中 = 死重 |
 * | **有效性** | 命中后同一轮的门禁结论（pass/flag/fail） | 高命中+高 fail = 写错了方向 |
 * | **证伪** | 命中后本轮仍有失败的工具调用 | 反模式没生效，要改成前置检查 |
 *
 * ## 为什么不能在"技能加载时"自增计数
 *
 * 技能清单**每轮都注入**（`<available_skills>` 里那 16 条），模型看到它不等于
 * 用了它。把"注入"当"使用"会让每个技能都变成高频，信号彻底失效。
 * 唯一可信的命中是模型**真的 read 了那个文件**。
 */

/** 单个技能的使用统计。 */
export interface SkillUsage {
  /** 技能名（skillsOverride 里的 key，与目录名可能不同）。 */
  name: string;
  /** 被真实加载（read SKILL.md）的次数。 */
  hits: number;
  /** 最近一次命中时间（ISO）。 */
  lastHitAt: string | null;
  /** 命中后本轮门禁通过的次数。 */
  passAfterHit: number;
  /** 命中后本轮门禁失败（flag+fail）的次数。 */
  failAfterHit: number;
  /** 命中后本轮仍出现失败工具调用的次数（证伪信号）。 */
  contradicted: number;
}

/** 一条命中记录（append-only 落盘，便于回溯）。 */
export interface SkillHitRecord {
  at: string;
  turn: number;
  name: string;
  /** 触发加载的路径，便于排查"是不是被别的文件误判成技能"。 */
  path: string;
  /** 命中时的智能体域（用于判断"这个技能在该域从没被用过"）。 */
  domains: string[];
}

/**
 * 从 read 工具的路径参数里解析出技能名。
 *
 * ## 判据为什么必须包含 /SKILL.md 后缀
 *
 * 只看路径里有 `skills/` 会误判：模型读 `skills/foo/scripts/build.py`
 * 不是"在用技能 foo"，只是恰好翻了它的一个附件。
 * 真正的技能加载是读 SKILL.md 本身（Pi 的系统提示里明确写了
 * "Use the read tool to load a skill's file"）。
 *
 * @returns 技能名（目录名）；不是 SKILL.md 返回 null
 */
export function skillNameFromPath(readPath: string): string | null {
  const p = String(readPath ?? "").replace(/\\/g, "/");
  if (!/\/SKILL\.md$/i.test(p)) return null;
  const parts = p.split("/").filter(Boolean);
  // 形如 .../skills/<name>/SKILL.md → name 是倒数第二段
  if (parts.length < 2) return null;
  const idx = parts.findIndex((seg) => seg.toLowerCase() === "skills");
  if (idx < 0) return null;
  const name = parts[idx + 1];
  if (!name || name.toLowerCase() === "skill.md") return null;
  return name;
}

/** 累计单个技能统计（纯函数，便于单测）。 */
export function accumulateUsage(
  prev: SkillUsage | undefined,
  name: string,
  at: string,
): SkillUsage {
  const base: SkillUsage = prev ?? {
    name,
    hits: 0,
    lastHitAt: null,
    passAfterHit: 0,
    failAfterHit: 0,
    contradicted: 0,
  };
  return { ...base, name, hits: base.hits + 1, lastHitAt: at };
}

/**
 * 淘汰判定。
 *
 * ## 为什么只"标记"不"删除"
 *
 * 技能文件属于用户（甚至是别的工具克隆进来的仓库）。自动删等于把
 * "我认为没用"变成"事实"。所以这里只产出建议，删除由人确认 ——
 * 与记忆萃取只做 ADD/UPDATE/DELETE 而不动文件是同一个原则。
 *
 * ## 阈值怎么定的
 *
 *   · `minHitsForVerdict`：样本太少不下结论。命中 1 次就失败，可能只是任务难；
 *   · `staleDays`：长期零命中才算死重。刚建的技能不该被立刻判死。
 *
 * 两个条件都满足才建议淘汰，否则只是"观察中"。
 */
export interface PruneCandidate {
  name: string;
  hits: number;
  lastHitAt: string | null;
  /** 未命中天数（从未命中则为 null，单独按 neverUsed 处理）。 */
  daysSinceHit: number | null;
  reason: string;
  /** 建议动作。 */
  action: "delete" | "rewrite" | "review";
}

export function findPruneCandidates(
  usages: SkillUsage[],
  opts: {
    /** 当前存在的全部技能名（未出现在 usages 里的算从未命中）。 */
    existing: string[];
    /** 零命中多少天算死重。 */
    staleDays?: number;
    /** 至少命中多少次才敢对"失败率高"下结论。 */
    minHitsForVerdict?: number;
    now?: number;
  },
): PruneCandidate[] {
  const staleDays = opts.staleDays ?? 30;
  const minHits = opts.minHitsForVerdict ?? 3;
  const now = opts.now ?? Date.now();
  const byName = new Map(usages.map((u) => [u.name, u]));
  const out: PruneCandidate[] = [];

  for (const name of opts.existing) {
    const u = byName.get(name);
    if (!u || u.hits === 0) {
      out.push({
        name,
        hits: 0,
        lastHitAt: null,
        daysSinceHit: null,
        reason: "从未被真实加载（零命中）",
        action: "delete",
      });
      continue;
    }
    const last = u.lastHitAt ? Date.parse(u.lastHitAt) : NaN;
    const days = Number.isFinite(last) ? Math.floor((now - last) / 86_400_000) : null;

    /**
     * 有效性：命中足够多次后，失败率过半说明技能方向错了。
     * 用 failAfterHit 而不是"本轮有没有失败工具"——后者会把
     * 任务本身的困难算到技能头上。
     */
    if (u.hits >= minHits && u.failAfterHit > u.passAfterHit) {
      out.push({
        name,
        hits: u.hits,
        lastHitAt: u.lastHitAt,
        daysSinceHit: days,
        reason: `命中 ${u.hits} 次，但门禁失败 ${u.failAfterHit} 次 > 通过 ${u.passAfterHit} 次 —— 技能可能写错了方向`,
        action: "rewrite",
      });
      continue;
    }

    /**
     * 证伪：命中后本轮仍出现失败工具调用，且次数明显多于通过。
     * 典型形态是"技能里写了反模式，但没被前置检查拦住"。
     */
    if (u.hits >= minHits && u.contradicted > u.hits / 2) {
      out.push({
        name,
        hits: u.hits,
        lastHitAt: u.lastHitAt,
        daysSinceHit: days,
        reason: `命中 ${u.hits} 次中有 ${u.contradicted} 次仍踩了反模式 —— 反模式应改成前置检查`,
        action: "review",
      });
      continue;
    }

    if (days !== null && days >= staleDays) {
      out.push({
        name,
        hits: u.hits,
        lastHitAt: u.lastHitAt,
        daysSinceHit: days,
        reason: `${days} 天未被加载（阈值 ${staleDays} 天）`,
        action: "delete",
      });
    }
  }
  return out;
}

/**
 * 合并多份命中流水为一份统计（**跨会话聚合的核心**）。
 *
 * ## 为什么必须跨会话
 *
 * 技能库是**全局**资产（`agent/skills/`），但命中流水按会话落盘
 * （每个会话一个 `.cerebro/skill-usage.jsonl`）。按单会话统计的后果：
 *   · 你在 A 会话用了 20 次某技能，B 会话里它显示"从未命中"，
 *     于是被建议删除 —— 删完下次 A 会话又需要它；
 *   · "30 天未命中"几乎必然成立（任何新会话都没有历史）。
 * 换句话说，不聚合的淘汰建议基本是错的。
 *
 * ## 名字归一：目录名与 frontmatter 名可能不同
 *
 * 命中采集记的是**目录名**（`skills/<dir>/SKILL.md`），而 Pi 的
 * `skill.name` 来自 frontmatter。实测 `prd-writing/` 里的 name 是
 * 「Agent PRD撰写辅助Skill」—— 同一技能两个名字。
 *
 * 若不归一：`existing` 里有 frontmatter 名、统计里只有目录名，
 * 于是该技能被算成"零命中"→ 建议删除一个天天在用的技能。
 * 所以聚合时按 `aliases` 把两者并到同一个 key（取目录名为主键，
 * 因为它稳定、可预测、不随作者改文案而变）。
 *
 * @param records   全部命中记录（来自所有会话）
 * @param aliases   frontmatter 名 → 目录名 的映射（用于归并）
 */
export function aggregateHitRecords(
  records: Array<{ name: string; at: string }>,
  aliases: Record<string, string> = {},
): SkillUsage[] {
  const byKey = new Map<string, SkillUsage>();
  for (const r of records) {
    if (!r?.name) continue;
    // 统一到目录名（主键）；没有映射的原样使用
    const key = aliases[r.name] ?? r.name;
    const at = typeof r.at === "string" ? r.at : "";
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, {
        name: key,
        hits: 1,
        lastHitAt: at || null,
        passAfterHit: 0,
        failAfterHit: 0,
        contradicted: 0,
      });
      continue;
    }
    prev.hits++;
    /**
     * lastHitAt 取**最晚**而不是"最后遍历到的那条"。
     *
     * 会话文件的遍历顺序不保证按时间（目录 readdir 顺序取决于文件系统），
     * 直接覆盖会让 lastHitAt 回退 —— 于是"最近命中"变旧，
     * 一个刚用过的技能被判成 30 天未使用。这个错误只在多会话时出现。
     */
    if (at && (!prev.lastHitAt || at > prev.lastHitAt)) prev.lastHitAt = at;
  }
  return [...byKey.values()];
}

/** 汇总成一个可读摘要（设置页/日志用）。 */
export function summarizeUsage(usages: SkillUsage[], existing: string[]): string {
  const used = usages.filter((u) => u.hits > 0).length;
  const totalHits = usages.reduce((s, u) => s + u.hits, 0);
  return `技能 ${existing.length} 个，有命中 ${used} 个，累计命中 ${totalHits} 次，从未命中 ${Math.max(0, existing.length - used)} 个`;
}
