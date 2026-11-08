/**
 * 重读预算自适应 —— 压缩后该花多少 token 把文件取回来。
 *
 * ## 问题：固定 8k 预算的含义随模型变化
 *
 * 上一轮把重读预算定在 8k（`DEFAULT_RECALL_OPTIONS`）。这个数字是在
 * 128k 窗口上定下的（6.25%），但代码里它是个**绝对值**，于是：
 *
 * | 窗口  | 8k 预算占比 | 后果                                   |
 * |-------|------------|----------------------------------------|
 * | 200k  | 4%         | 偏保守，明明有空间却只取回几个文件      |
 * | 128k  | 6.25%      | 原设计意图                             |
 * | 32k   | 25%        | 重读吃掉四分之一窗口，压缩等于白做      |
 * | 16k   | 50%        | 直接打穿，压缩后立刻又该压缩            |
 *
 * 更要紧的是**压缩后余量差别很大**：一次压缩可能腾出 80% 空间，
 * 也可能只腾出 5%（历史本来就短）。固定预算在后者会把刚腾出的空间
 * 又填回去 —— 这正是上一轮明确要避免的"压缩白做"。
 *
 * ## 解法：先看余量，再按比例分
 *
 * 输入是压缩**之后**的真实 token 数（`compaction_end` 事件里的
 * `estimatedTokensAfter`）与窗口大小。算出"还有多少空余"后，
 * 取其中一部分作为重读预算，再与绝对上下限取交集：
 *
 * ```
 *   spare   = window - tokensAfter                    // 压缩后空余
 *   budget  = clamp(spare × share, MIN_BUDGET, MAX_BUDGET)
 * ```
 *
 * ## 三个刻意的设计选择
 *
 * ### 1. 占比小（默认 10%），宁可少读
 *
 * 重读是**补细节**，不是主体内容。花掉压缩成果的 10% 换回关键文件
 * 是划算的；花 30% 就把压缩白做了。上一轮实测：一次压缩涉及的文件
 * 全读约 33k token，所以必须让预算真正起到"限制"作用。
 *
 * ### 2. 有下限（默认 2k），不能因为余量小就完全不读
 *
 * 余量很小时按比例算会得到几十个 token，等于"什么都不读"。而压缩后
 * 恰恰最需要知道关键文件现状 —— 完全不读比少读几个更糟。所以给一个
 * 下限，允许在小余量时**只取最关键的一两个小文件**。
 *
 * ### 3. 数据缺失时退回固定预算（fail-open）
 *
 * `tokensAfter` 可能是 null（SDK 在某些路径下不提供，例如压缩被取消、
 * 或旧版本事件不带该字段）。此时退回调用方给的固定预算，而不是
 * "算不出来就不读" —— 后者会让功能在旧数据上静默失效。
 */

import { DEFAULT_RECALL_OPTIONS, type RecallOptions } from "./recall-plan.js";

/** 自适应参数。 */
export interface AdaptiveRecallOptions {
  /**
   * 压缩后空余的多少比例可以用于重读（默认 0.10）。
   *
   * 这个值刻意偏小：重读是补细节，占太多就等于把压缩省下的又填回去。
   */
  shareOfSpare?: number;
  /** 预算绝对下限（默认 2000 tok）—— 余量再小也要能读一两个小文件。 */
  minBudgetTokens?: number;
  /** 预算绝对上限（默认 24000 tok）—— 防止大窗口下无限重读。 */
  maxBudgetTokens?: number;
  /** 拿不到压缩后 token 数时使用的固定预算（默认沿用 recall-plan 的 8000）。 */
  fallbackBudgetTokens?: number;
}

export const DEFAULT_ADAPTIVE_RECALL: Required<AdaptiveRecallOptions> = {
  shareOfSpare: 0.1,
  minBudgetTokens: 2_000,
  maxBudgetTokens: 24_000,
  fallbackBudgetTokens: DEFAULT_RECALL_OPTIONS.budgetTokens,
};

/** 自适应结果。 */
export interface AdaptiveBudgetPlan {
  /** 最终总预算（token）。 */
  budgetTokens: number;
  /** 单文件上限 —— 总预算的一部分，避免一个大文件吃光全部预算。 */
  perFileTokens: number;
  /** 最多读几个文件。 */
  maxFiles: number;
  /** 压缩后空余（null = 拿不到 tokensAfter）。 */
  spareTokens: number | null;
  /** 是否走了自适应（false = 用的固定预算）。 */
  adaptive: boolean;
  /** 一句话说明，用于日志/界面 —— 让预算数字可解释。 */
  reason: string;
}

/**
 * 按压缩后余量算重读预算。
 *
 * @param window        模型上下文窗口（0 = 未知）
 * @param tokensAfter   压缩后的 token 数（null = 未知）
 * @param opts          自适应参数
 */
export function planAdaptiveRecall(
  window: number,
  tokensAfter: number | null | undefined,
  opts?: AdaptiveRecallOptions,
): AdaptiveBudgetPlan {
  const o = { ...DEFAULT_ADAPTIVE_RECALL, ...(opts ?? {}) };
  const fixed = (why: string): AdaptiveBudgetPlan => {
    const budget = o.fallbackBudgetTokens;
    return {
      budgetTokens: budget,
      perFileTokens: Math.min(DEFAULT_RECALL_OPTIONS.perFileTokens, budget),
      maxFiles: DEFAULT_RECALL_OPTIONS.maxFiles,
      spareTokens: null,
      adaptive: false,
      reason: why,
    };
  };

  const w = Number.isFinite(window) && window > 0 ? Math.floor(window) : 0;
  if (w === 0) return fixed("窗口未知，用固定预算");

  /**
   * `tokensAfter` 为 0 与 null 要区别对待：
   *   · null/undefined → 未提供，退回固定预算；
   *   · 0 → 真的几乎空了（压缩到极短摘要），此时余量就是整个窗口，
   *     按比例会给出很大的预算 —— 但那是对的，因为确实空。
   *
   * 不过 0 也可能是"估算失败"的表现。用 `spare === w`（满额）这个
   * 特征识别：真的空了也只会到 MAX_BUDGET 上限，不会失控，故不必特判。
   */
  if (tokensAfter === null || tokensAfter === undefined || !Number.isFinite(tokensAfter)) {
    return fixed("拿不到压缩后 token 数，用固定预算");
  }

  const after = Math.max(0, Math.floor(tokensAfter as number));
  /* 压缩后估算值若比窗口还大（理论不该发生），按"没余量"处理，不给假希望 */
  const spare = Math.max(0, w - after);

  const raw = Math.round(spare * o.shareOfSpare);
  const budget = Math.max(o.minBudgetTokens, Math.min(o.maxBudgetTokens, raw));

  /**
   * 单文件上限取总预算的一半，但不低于 1024。
   *
   * 为什么是"一半"而不是固定 4k：总预算 2k 时，"单文件 4k"是矛盾的
   * （永远读不到任何文件）。让单文件上限跟着总预算走，小预算才能真的
   * 读出东西 —— 否则下限设了也没用，症状是"预算 2000 却一个都没读"。
   *
   * 不低于 1024 是因为再小就只能读几百字节，连一个函数都装不下。
   */
  const perFile = Math.max(1_024, Math.min(DEFAULT_RECALL_OPTIONS.perFileTokens, Math.floor(budget / 2)));

  /**
   * 文件数：预算越小越该少而精。
   *
   * 2k 预算读 5 个文件 = 平均每个 400 tok，几乎每个都会被单文件上限挡掉，
   * 结果是一个都没读（因为每个都超限）。所以按预算分档，保证
   * `maxFiles × perFile` 与总预算大致自洽。
   */
  const maxFiles = Math.max(1, Math.min(DEFAULT_RECALL_OPTIONS.maxFiles, Math.floor(budget / perFile)));

  const clampedLow = raw < o.minBudgetTokens;
  const clampedHigh = raw > o.maxBudgetTokens;
  const reason =
    `压缩后约 ${after} tok / 窗口 ${w}（余量 ${spare}），` +
    `按 ${(o.shareOfSpare * 100).toFixed(0)}% 得 ${raw} tok` +
    (clampedLow ? `，已抬到下限 ${o.minBudgetTokens}` : clampedHigh ? `，已压到上限 ${o.maxBudgetTokens}` : "");

  return {
    budgetTokens: budget,
    perFileTokens: perFile,
    maxFiles,
    spareTokens: spare,
    adaptive: true,
    reason,
  };
}

/**
 * 把自适应结果合并成 `RecallOptions`。
 *
 * 抽出来是因为运行时要同时接受"自适应预算"与"用户在设置里的固定覆盖"：
 * 显式配置优先，没配置才自适应。合并逻辑只写一次，避免两处判定漂移。
 */
export function toRecallOptions(
  plan: AdaptiveBudgetPlan,
  explicit?: RecallOptions | null,
): RecallOptions {
  return {
    budgetTokens: explicit?.budgetTokens ?? plan.budgetTokens,
    perFileTokens: explicit?.perFileTokens ?? plan.perFileTokens,
    maxFiles: explicit?.maxFiles ?? plan.maxFiles,
  };
}
