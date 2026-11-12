/**
 * 技能试用期（probation）—— 沉淀 ≠ 生效。
 *
 * ## 为什么必须有这一层
 *
 * skill_manage 主路径原来是零复用价值校验：模型第一次成功就能把做法
 * 写成技能，落盘三关（结构 / 质量 / 安全）只评"写得好不好"，没有一关
 * 问"这套做法重复出现过吗、下次真的会用吗"。每个对话都可能沉淀一个
 * 技能，技能库单调膨胀，而技能 description 是每轮注入的常驻成本。
 *
 * 兜底路径（skill-draft）反而有 MIN_PRIOR_SAME_STEPS=2 的门槛——倒挂了。
 *
 * ## 规则
 *
 * · skill_manage create 落盘的技能带 `x-cortex-probation` 标记（试用期）；
 * · 试用期**不进** `<available_skills>` 常驻目录（省每轮 token），
 *   但 capability_search 仍能搜到（否则永远没有命中、永远无法转正）；
 * · 转正信号（任一即转正）：
 *     1. 被真实 read 复用 ≥ PROBATION_PROMOTE_HITS 次（跨会话累计）；
 *     2. 用户在技能面板手动转正（pin 语义，立即生效）；
 * · 试用期超过 PROBATION_EXPIRY_DAYS 天且零命中 → 启动整理时归档
 *   （进 .archive，可复活，不删除）。
 *
 * 标记放 frontmatter 里（而不是旁挂 json）：跟随文件走，归档/复活/
 * 手工拷贝都不会丢状态，也不引入第二份需要同步的真源。
 */

/** frontmatter 里的试用期标记键。值是进入试用期的 ISO 时间。 */
export const PROBATION_KEY = "x-cortex-probation";

/** 被真实 read 复用这么多次就自动转正（含跨会话累计）。 */
export const PROBATION_PROMOTE_HITS = 2;

/** 试用期最长天数。到期仍零命中 → 归档。 */
export const PROBATION_EXPIRY_DAYS = 14;

export interface ProbationStatus {
  probation: boolean;
  /** 进入试用期的时间（ISO）；非试用期恒为 null。 */
  since: string | null;
}

/**
 * 从 SKILL.md 原文里读试用期状态。
 *
 * 只看 frontmatter 里的一行标记，不解析整个 YAML。标记行的形态固定为
 * `x-cortex-probation: <iso>`（由 injectProbationMark 写入，格式受控）。
 */
export function readProbationStatus(markdown: string): ProbationStatus {
  const text = String(markdown ?? "");
  const front = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!front) return { probation: false, since: null };
  const m = new RegExp(`^${PROBATION_KEY}:\\s*(\\S+)\\s*$`, "m").exec(front[1]);
  if (!m) return { probation: false, since: null };
  const at = Date.parse(m[1]);
  return { probation: true, since: Number.isFinite(at) ? m[1] : null };
}

/**
 * 把试用期标记注入 frontmatter（紧跟开头的 `---` 之后）。
 *
 * 已经带标记就原样返回（幂等）。没有 frontmatter 的正文不注入——
 * 那种内容过不了结构准入，轮不到试用期。
 */
export function injectProbationMark(markdown: string, now = new Date()): string {
  const text = String(markdown ?? "").replace(/^\uFEFF/, "");
  if (readProbationStatus(text).probation) return text;
  const line = `${PROBATION_KEY}: ${now.toISOString()}`;
  if (!/^---\n/.test(text)) return text;
  return text.replace(/^---\n/, `---\n${line}\n`);
}

/** 摘掉试用期标记（转正）。没标记就原样返回。 */
export function removeProbationMark(markdown: string): string {
  const text = String(markdown ?? "");
  const re = new RegExp(`^${PROBATION_KEY}:\\s*\\S+\\s*\\n`, "m");
  if (!re.test(text)) return text;
  return text.replace(re, "");
}

/** 复用次数够不够转正。 */
export function shouldPromoteProbation(hits: number): boolean {
  return Number.isFinite(hits) && hits >= PROBATION_PROMOTE_HITS;
}

/**
 * 试用期是否已过期（且从未被复用过）。
 *
 * 注意：过期只对"零命中"成立。哪怕命中 1 次（还不到转正线）也说明
 * 有人真的回来找过它，再观察一轮，不急着收走。
 */
export function probationExpired(
  since: string | null,
  hits: number,
  now = Date.now(),
): boolean {
  if (!since) return false;
  const at = Date.parse(since);
  if (!Number.isFinite(at)) return false;
  if (hits > 0) return false;
  const DAY = 86_400_000;
  return now - at >= PROBATION_EXPIRY_DAYS * DAY;
}
