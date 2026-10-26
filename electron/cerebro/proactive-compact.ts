/**
 * L2：**阈值触发的主动摘要压缩**。
 *
 * ## 为什么必须有这一层（这是 Cortex 之前缺的那块）
 *
 * L1（session-prune）只清工具结果，它把每次请求的**体积**压住了，但压不住
 * 历史**条数**：SDK 要求 toolCall 与 toolResult 配对，占位符再短也得留一条
 * 消息。实测每轮仍有约 1.2k token 的底噪，几十轮之后照样撞满窗口。
 *
 * 真正给上下文装硬上限的是摘要压缩 —— 把整段历史换成一份摘要，长度归零。
 * 本机 WorkBuddy 的做法（`codebuddy-lite-wb.mjs` 里的
 * `PreMessageCompactInterceptor`，class `aw`）就是：
 *
 *   · 每次用户消息前算已用 token
 *   · 达到「有效窗口 × 80%」就整轮摘要压缩，再让本次请求带上摘要继续
 *   · 另有一条支路：缓存过期（1h）后门槛降到 50%（反正已经不省了）
 *   · 上次压缩后没有实质新内容就跳过（否则摘要会退化）
 *
 * Cortex 原来只把 SDK 的 reserve / keepRecent 按窗口等比缩放 —— 那是
 * "撞满之后怎么裁"，不是"快满之前先摘要"。所以这里把开关、阈值、
 * 冷却、退化保护做成纯函数，运行时只负责取数并调用。
 *
 * ## 为什么是纯函数
 *
 * 触发条件最容易出两类错，而两类都无法从"压缩条有没有出现"反推：
 *   · 阈值算错 → 永远不触发（用户以为功能坏了）
 *   · 冷却/退化保护写错 → 每轮都触发（每次都丢细节，比不压缩更糟）
 * 所以判定必须能脱离 Electron 直接跑单测。
 */

/** 默认在有效窗口的这个比例触发主动压缩（对齐 WorkBuddy 的 0.8）。 */
export const DEFAULT_COMPACT_THRESHOLD_PCT = 80;

/** 缓存失效后降到这个比例（对齐 WorkBuddy 的 `ab = .5`）。 */
export const CACHE_EXPIRED_THRESHOLD_PCT = 50;

/** 两次压缩之间的最小间隔：避免失败重试把模型调用打爆。 */
export const COMPACT_COOLDOWN_MS = 30_000;

/**
 * 缓存多久算过期。
 *
 * WorkBuddy 用 `av = 36e5`（1 小时）。这是主流隐式缓存的寿命量级，
 * 也与"用户离开一会儿回来"的实际节奏吻合。
 */
export const CACHE_EXPIRED_AFTER_MS = 60 * 60 * 1000;

/** 判定输入。 */
export interface CompactTriggerInput {
  /** 已用的输入 token（0 = 未知，此时不触发）。 */
  tokens: number;
  /** 有效窗口（已扣掉输出预算）。0 = 未知，此时不触发。 */
  window: number;
  /** 用户设定的触发百分比（1..100）。 */
  thresholdPct: number;
  /** 距上一次压缩结束的毫秒数（null = 从未压缩过）。 */
  msSinceLastCompact: number | null;
  /** 距上一次真实响应的毫秒数（null = 没有可用快照）。 */
  msSinceLastResponse: number | null;
  /** 上一次压缩后是否有实质新内容（false 时跳过，避免退化摘要）。 */
  hasNewContent: boolean;
}

/** 判定结果。`at` 与 `reason` 都要能直接展示给用户。 */
export interface CompactTriggerDecision {
  compact: boolean;
  /** 本次实际使用的触发 token 数（0 = 窗口未知）。 */
  triggerAt: number;
  /** 生效的百分比（缓存过期时会降档）。 */
  effectivePct: number;
  /** 一句话说明，写进 trace / 界面。 */
  reason: string;
}

/**
 * 把百分比夹到合法区间。
 *
 * 0 是**显式关闭**的语义（WorkBuddy 里 `p=0===c` 也是这么处理的），
 * 所以这里不把 0 抬到 1 —— 那会让"关掉它"变成"每 1% 就压缩"。
 */
export function normalizeThresholdPct(pct: number | null | undefined): number {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return DEFAULT_COMPACT_THRESHOLD_PCT;
  if (pct <= 0) return 0;
  return Math.min(100, Math.round(pct));
}

/** 触发点 token 数（有效窗口 × 百分比）。窗口未知返回 0。 */
export function compactTriggerAt(window: number, pct: number): number {
  if (!Number.isFinite(window) || window <= 0) return 0;
  const p = normalizeThresholdPct(pct);
  if (p === 0) return 0;
  return Math.ceil((window * p) / 100);
}

/**
 * 该不该主动压缩。
 *
 * 判定顺序刻意固定，因为每个前置条件对应一类真实故障：
 *   1. 关闭 / 窗口未知 / 用量未知 → 不压缩（不能瞎猜一个阈值）
 *   2. 冷却期内 → 不压缩（失败重试会连环触发）
 *   3. 没有实质新内容 → 不压缩（会生成退化摘要）
 *   4. 达到触发点 → 压缩
 */
export function shouldProactiveCompact(input: CompactTriggerInput): CompactTriggerDecision {
  const pct = normalizeThresholdPct(input.thresholdPct);

  if (pct === 0) {
    return { compact: false, triggerAt: 0, effectivePct: 0, reason: "阈值设为 0，主动压缩已关闭" };
  }
  if (!Number.isFinite(input.window) || input.window <= 0) {
    return { compact: false, triggerAt: 0, effectivePct: pct, reason: "窗口未知，不猜阈值" };
  }
  if (!Number.isFinite(input.tokens) || input.tokens <= 0) {
    return { compact: false, triggerAt: 0, effectivePct: pct, reason: "用量未知，暂不判定" };
  }

  /**
   * 缓存过期降档：反正这次请求已经不会命中缓存，压缩不再额外损失，
   * 于是提前到 50% 做掉，避免余下几轮里先撞满再被动裁。
   *
   * ⚠️ 这一段必须在**冷却判断之前**算出来。
   * 曾经把它放在冷却 return 之后，结果是"冷却期内 effectivePct 永远是
   * 旧值"—— 用户在界面上看到 80%，而实际判据已经降到 50%，
   * 两个数字对不上，且无法从任何日志反推。
   */
  const cacheExpired =
    typeof input.msSinceLastResponse === "number" &&
    input.msSinceLastResponse >= CACHE_EXPIRED_AFTER_MS;
  const effectivePct = cacheExpired ? Math.min(pct, CACHE_EXPIRED_THRESHOLD_PCT) : pct;
  const triggerAt = compactTriggerAt(input.window, effectivePct);
  const where = cacheExpired ? `缓存已过期降档到 ${effectivePct}%` : `阈值 ${effectivePct}%`;

  if (
    typeof input.msSinceLastCompact === "number" &&
    input.msSinceLastCompact < COMPACT_COOLDOWN_MS
  ) {
    return {
      compact: false,
      triggerAt,
      effectivePct,
      reason: `距上次压缩 ${Math.round(input.msSinceLastCompact / 1000)}s，冷却中（< ${COMPACT_COOLDOWN_MS / 1000}s）；${where}`,
    };
  }

  if (!input.hasNewContent) {
    return {
      compact: false,
      triggerAt,
      effectivePct,
      reason: "上次压缩后没有实质新内容，跳过以免生成退化摘要",
    };
  }

  if (input.tokens >= triggerAt) {
    return {
      compact: true,
      triggerAt,
      effectivePct,
      reason: `已用 ${input.tokens} tok ≥ 触发点 ${triggerAt}（${where}）`,
    };
  }
  return {
    compact: false,
    triggerAt,
    effectivePct,
    reason: `已用 ${input.tokens} tok < 触发点 ${triggerAt}（${where}）`,
  };
}

/**
 * 压缩后是否有"实质新内容"。
 *
 * ## 为什么不能只看条数
 *
 * 压缩本身会往历史里写摘要条目。如果只数条目，压缩刚结束就会判定
 * "有新内容"，于是下一轮又压一次 —— 无限压缩、每次都丢细节。
 * 所以这里要求新增条目里**至少有一条不是压缩产物**（不是 summary、
 * 不是 isCompacted 标记、不是内部注入）。
 *
 * @param items 压缩**之后**新增的历史条目（调用方负责只传增量）
 */
export function hasMeaningfulNewContent(items: unknown[]): boolean {
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const it = raw as { type?: string; providerData?: Record<string, unknown> };
    const pd = it.providerData ?? {};
    if (pd.isCompacted === true || pd.isSummary === true) continue;
    if (pd.isCompactInternal === true) continue;
    if (pd.isSkipRun === true) continue;
    /* summary 条目本身就是压缩产物，不算新内容 */
    if (it.type === "summary" || it.type === "compaction") continue;
    return true;
  }
  return false;
}
