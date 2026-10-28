/**
 * 多智能体的**成本汇总** —— 把零散的 worker 用量折成一句可直接显示的话。
 *
 * ## 为什么这件事必须做成纯函数
 *
 * 用户点出的问题是"拆完后任务完不成，还不停消耗 token"。要回答
 * "这次到底花了多少"，得把三处数字拼起来：
 *
 *   1. 子任务的 token 用量（`details[].usage.totalTokens`，来自 SDK 的
 *      `getSessionStats().tokens.total`）
 *   2. 形态判定的成本口径（`shape.costFactor`，如 "3–10×"）
 *   3. 实际子任务数 vs 成功数
 *
 * 这三样东西分散在不同层级、单位也不同（token 数 / 倍数 / 个），
 * 拼在 JSX 里会变成一坨难以测试的表达式。抽成纯函数之后可以：
 *   · 单测各种边界（全 0、部分缺失、超大数）
 *   · 让 UI 只负责画，不负责算
 *
 * ## 一条硬规则：拿不到就说拿不到
 *
 * 早期版本把缺失的用量当 0 处理，界面上显示 "0 tok" ——
 * 那和"真的没花 token"看起来一模一样，而实际是**统计没拿到**。
 * 这种"看起来是好消息的错误"最危险：用户会以为省钱了。
 * 所以这里区分 `null`（未知）与 `0`（确实是零），绝不混用。
 */

/** 单个子任务的用量（来自 `multiAgent` 返回的 details）。 */
export interface AgentUsageInput {
  ok: boolean;
  /** token 总量；缺失表示未统计到，不是 0。 */
  totalTokens?: number;
}

export interface AgentCostSummary {
  /** 已统计到的 token 总数；全部未统计时为 null。 */
  tokens: number | null;
  /** 有几个子任务拿到了用量数据（用于判断"部分统计"）。 */
  covered: number;
  /** 子任务总数。 */
  total: number;
  /** 形态口径（"3–10×"），可为空。 */
  factor?: string;
  /**
   * 是否可信：全部子任务都拿到了用量才算完整。
   * 部分统计时 UI 要标注"部分"，否则用户会把它当成总数。
   */
  complete: boolean;
}

/**
 * 汇总子任务用量。
 *
 * ## 为什么要单独返回 `covered` 与 `complete`
 *
 * 实际数据经常是"部分有、部分没有"——比如某个 worker 失败，
 * 它的 usage 不一定会被回填（失败路径没走到统计那一步）。
 * 此时报一个总数会**系统性偏低**，而用户看不出来。
 * 所以这里给出覆盖率，UI 必须显式标注"部分统计"。
 */
export function summarizeAgentCost(details: AgentUsageInput[], factor?: string): AgentCostSummary {
  const total = details.length;
  let sum = 0;
  let covered = 0;

  for (const d of details) {
    const t = d.totalTokens;
    /* 只认有限非负数 —— NaN / Infinity 混进来会让总和变成 NaN。 */
    if (typeof t === "number" && Number.isFinite(t) && t >= 0) {
      sum += t;
      covered += 1;
    }
  }

  if (covered === 0) {
    return {
      tokens: null,
      covered: 0,
      total,
      ...(factor ? { factor } : {}),
      complete: false,
    };
  }

  return {
    tokens: sum,
    covered,
    total,
    ...(factor ? { factor } : {}),
    complete: covered === total && total > 0,
  };
}

/**
 * 把 token 数折成**一眼能读**的短形式。
 *
 * 为什么不用 `toLocaleString` 加千分位：`40,834` 在窄面板里仍然占地方，
 * 而用户要看的是量级（4 万还是 40 万），不是精确到个位。
 *
 * 取舍：
 *   · < 1000        → 原样（小数字精确更有用）
 *   · < 10000       → 一位小数 k（4.1k）
 *   · >= 10000      → 整数 k（41k）
 *   · >= 1000000    → 一位小数 M（1.2M）
 */
export function formatTokens(n: number | null): string {
  if (n == null) return "—";
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/**
 * 组装给用户看的一句话成本说明。
 *
 * ## 为什么要带上"折合单干"的对比
 *
 * 只说"花了 8 万 token"，用户没有参照系 —— 不知道这算多还是少。
 * 而改动本身的正当性就是"多智能体贵 3–10 倍"，所以把倍数一起说，
 * 用户才能判断"这次多花的钱值不值"。
 *
 * 注意：倍数来自**官方口径**（Anthropic 的 3–10×），不是我们实测的
 * 这个任务的真实倍数 —— 所以措辞用"约"，不假装精确。
 */
export function describeCost(s: AgentCostSummary): string {
  if (s.total === 0) return "";

  const parts: string[] = [];

  if (s.tokens == null) {
    /* 拿不到就明说，不显示 0 —— 那会被误读成"没花钱"。 */
    parts.push("用量未统计");
  } else {
    const scope = s.complete ? "" : `（${s.covered}/${s.total} 个已统计）`;
    parts.push(`${formatTokens(s.tokens)} tok${scope}`);
  }

  if (s.factor) {
    parts.push(`约单干的 ${s.factor}`);
  }

  return parts.join(" · ");
}

/**
 * 判断这次多智能体是否"不值" —— 用于给出可行动的提示。
 *
 * ## 判据
 *
 * 全部失败 + 有消耗 → 纯亏损，要么重试要么回退单干。
 * 部分失败 + 消耗较大 → 提示用户看未完成原因。
 *
 * 阈值 5 万：低于这个数不值得打扰用户（一次普通长对话也会到这个量级）。
 * 这个数字取的是"约一个 worker 的预算"（PER_WORKER_TOKEN_BUDGET = 60k），
 * 低于它说明整体还在正常范围。
 */
export function wastefulHint(s: AgentCostSummary, okCount: number): string | null {
  if (s.total === 0 || s.tokens == null) return null;
  if (s.tokens < 50_000) return null;

  if (okCount === 0) {
    return `全部子任务失败但已消耗 ${formatTokens(s.tokens)} tok —— 建议换说法重试，或直接用单智能体。`;
  }
  const failed = s.total - okCount;
  if (failed > 0) {
    return `${failed} 个子任务未完成，已消耗 ${formatTokens(s.tokens)} tok —— 未完成原因可在上方展开查看。`;
  }
  return null;
}
