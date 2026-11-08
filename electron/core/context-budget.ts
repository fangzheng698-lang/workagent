/**
 * 上下文预算 —— 让压缩阈值与重读预算**跟着模型窗口走**。
 *
 * ## 问题：SDK 的压缩阈值是绝对值，与窗口大小无关
 *
 * Pi 的默认压缩设置（`SETTINGS_DEFAULTS.compaction`）是：
 *
 *     reserveTokens:     16384
 *     keepRecentTokens:  20000
 *
 * 触发条件是 `shouldCompact()`：
 *
 *     contextTokens > contextWindow - reserveTokens
 *
 * 这两个数字看起来是为 128k 窗口挑的（16384/128000 = 12.8%，
 * 20000/128000 = 15.6%）。换成小窗口就立刻出问题：
 *
 * | 窗口   | 触发点 = 窗口 - 16384 | 实际含义                     |
 * |--------|----------------------|------------------------------|
 * | 128k   | 111,616              | 87% 才压，合理               |
 * | 32k    | 15,616               | **48% 就压**，压缩过于频繁   |
 * | 16k    | **-384**             | 负数 → **第 0 个 token 就触发** |
 *
 * 第三行是真事故：判定式左边任何正数都大于负数，于是**刚开新会话就压缩**，
 * 而会话里没东西可压 → "Nothing to compact (session too small)"。
 * 这个报错看起来像内容不够，实际是阈值算错了。
 *
 * 换成大窗口也不对：200k 窗口下 reserve 只占 8%，模型回复被截断的风险上升。
 *
 * ## 解法：按比例算，并把 128k 作为基准锚点
 *
 * 用比例而不是另选一套魔数，有一个很实际的好处：**128k 时结果精确等于
 * SDK 默认值**，所以对当前配置（注册时 contextWindow: 128000）行为完全不变，
 * 不存在"顺手改了现有表现"的风险。比例就是默认值除以基准窗口反推出来的。
 *
 * 比例法还必须加一条硬约束：`keepRecent + reserve` 不能逼近窗口本身。
 * 否则压缩后立刻又超阈值 → 再压 → 没内容可压 → 报错。这个死循环在
 * 小窗口 + 大比例组合下真实可达（例如 8k 窗口按原比例算出 2.3k 之和虽
 * 小于窗口，但压缩目标段会缩到几十个 token，压缩变得毫无意义）。
 */

/** 基准窗口：上面两个默认值就是按它挑的。 */
export const BASELINE_WINDOW = 128_000;

/** SDK 默认 reserveTokens（留给模型回复与工具结果的空余）。 */
export const DEFAULT_RESERVE_TOKENS = 16_384;

/** SDK 默认 keepRecentTokens（压缩时原样保留最近这么多个 token）。 */
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;

/** 由基准值反推的比例 —— 不做二次取整，保证 128k 时精确回到默认值。 */
const RESERVE_RATIO = DEFAULT_RESERVE_TOKENS / BASELINE_WINDOW; // 0.128
const KEEP_RECENT_RATIO = DEFAULT_KEEP_RECENT_TOKENS / BASELINE_WINDOW; // 0.15625

/**
 * keepRecent + reserve 最多占窗口的比例。
 *
 * 60% 是一个保守上限：剩下 40% 必须是"可压缩段 + 压缩后新增内容"的空间。
 * 若这条线被突破，压缩会变成"压完立刻又超"，反复触发且每次只能在
 * 很小的段落上做摘要，摘要质量崩坏（几十个 token 的摘要有害无益）。
 */
const MAX_FIXED_RATIO = 0.6;

/** reserveTokens 的下限：低于这个值，模型回复很容易被挤断。 */
const MIN_RESERVE = 1_024;

/** keepRecentTokens 的下限：低于这个值，压缩后几乎丢掉全部上下文。 */
const MIN_KEEP_RECENT = 2_048;

/**
 * keepRecentTokens 的绝对上限：100k。
 *
 * ## 为什么比例法还需要上限
 *
 * 比例法保证"触发点在窗口的 87%"这个**相对**关系，但绝对量会随窗口
 * 线性膨胀。100 万窗口按比例会算出「保留最近约 15.6 万 token 原文」——
 * 那时候一次压缩实际只压掉了顶部一小段，压缩耗时（要读完整段内容做摘要）
 * 与收益（腾出的空间）严重不匹配。而且保留十几万原文通常远超"接着干
 * 活需要知道的东西"，那些内容本来就应该被摘要掉。
 *
 * 100k 是一个保守夹子：主流代码任务单轮真正的"最近上下文"很少超过这个量。
 * 超过时宁可少保留（压缩更彻底），也不要让一次压缩变成十分钟的等待。
 */
const MAX_KEEP_RECENT = 100_000;

/** 压缩设置（与 SDK 的同名结构一致）。 */
export interface CompactionSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

/** 算法输出：设置 + 为什么这么算（便于界面/日志解释，不让数字凭空出现）。 */
export interface CompactionSettingsPlan extends CompactionSettings {
  /** 实际使用的窗口（0 = 未知，走默认值）。 */
  window: number;
  /** 是否按窗口缩放过（false = 用的是 SDK 原默认值）。 */
  scaled: boolean;
  /** 一句话说明，写进日志/界面。 */
  reason: string;
}

/**
 * 按模型窗口算压缩阈值。
 *
 * ## 什么时候返回原默认值
 *
 * `window <= 0`（拿不到模型信息）→ **原样返回 SDK 默认值**。
 * 不猜、不编一个"看起来合理"的数字：阈值算小了会让压缩过于频繁，
 * 算大了会撞溢出，两者都比"保持 SDK 默认"更糟。
 */
export function planCompactionSettings(
  window: number,
  enabled = true,
): CompactionSettingsPlan {
  const w = Number.isFinite(window) && window > 0 ? Math.floor(window) : 0;
  if (w === 0) {
    return {
      enabled,
      reserveTokens: DEFAULT_RESERVE_TOKENS,
      keepRecentTokens: DEFAULT_KEEP_RECENT_TOKENS,
      window: 0,
      scaled: false,
      reason: "窗口未知，沿用 SDK 默认阈值",
    };
  }

  let reserve = Math.round(w * RESERVE_RATIO);
  let keepRecent = Math.round(w * KEEP_RECENT_RATIO);

  /* 下限：小窗口按比例算会得到很小的值，但语义上不能低于可用下限 */
  reserve = Math.max(reserve, MIN_RESERVE);
  keepRecent = Math.max(keepRecent, MIN_KEEP_RECENT);
  /* 上限：超大窗口下按比例会算出十几万，压缩会失去意义（见 MAX_KEEP_RECENT） */
  keepRecent = Math.min(keepRecent, MAX_KEEP_RECENT);

  /**
   * 硬约束：两者之和不超过窗口的 MAX_FIXED_RATIO。
   *
   * ## 为什么必须在这里收口
   *
   * 前面两个 `Math.max` 是**下限**，在小窗口下会把两者都顶到下限。
   * 例如窗口 4096：reserve=1024、keepRecent=2048，和 = 3072，
   * 占窗口 75% —— 超过 60%。此时留给"可压缩段"的只有 1024，
   * 压缩几乎整理不出东西，而触发点又极低，于是**反复压缩、反复没什么可压**。
   *
   * 收口的顺序是**先压 keepRecent、再压 reserve**：
   * reserve 是模型回复的安全底线，动它更容易导致输出被截断；
   * keepRecent 短一点只是"压缩后保留的最近上下文少一些"，后果更轻。
   * 但 keepRecent 不低于 MIN_KEEP_RECENT，所以极小窗口下最终仍可能
   * 略超比例 —— 那是物理限制，此时 reason 里会写明。
   */
  const maxFixed = Math.floor(w * MAX_FIXED_RATIO);
  if (reserve + keepRecent > maxFixed) {
    keepRecent = Math.max(MIN_KEEP_RECENT, maxFixed - reserve);
    if (reserve + keepRecent > maxFixed) {
      reserve = Math.max(MIN_RESERVE, maxFixed - keepRecent);
    }
  }

  const exact = reserve === DEFAULT_RESERVE_TOKENS && keepRecent === DEFAULT_KEEP_RECENT_TOKENS;
  const overPhysical = reserve + keepRecent >= w;

  return {
    enabled,
    reserveTokens: reserve,
    keepRecentTokens: keepRecent,
    window: w,
    scaled: true,
    reason: exact
      ? `窗口 ${w} 与基准一致，阈值等于 SDK 默认值`
      : overPhysical
        ? `窗口 ${Math.max(w, 0)} 过小（< ${reserve + keepRecent}），阈值已顶到下限；压缩可能频繁且收益有限`
        : `按窗口 ${w} 等比缩放（reserve ${(RESERVE_RATIO * 100).toFixed(1)}%、keepRecent ${(KEEP_RECENT_RATIO * 100).toFixed(1)}%）`,
  };
}

/**
 * 触发压缩的 token 数（与 `shouldCompact` 同一判据）。
 *
 * 单独导出是为了让界面能说清"多少 token 时会压缩"，而不是让用户
 * 去猜一个看不到的阈值。这里等于 `window - reserveTokens`，
 * 并保证**永不为负** —— 负数会让调用方误以为"任何时刻都该压缩"。
 */
export function compactionTriggerTokens(plan: CompactionSettingsPlan): number {
  if (plan.window <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(1, plan.window - plan.reserveTokens);
}
