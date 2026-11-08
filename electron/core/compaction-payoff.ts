/**
 * 压缩净收益度量 —— 这一次压缩到底值不值。
 *
 * ## 问题：只报"省了多少"是自欺
 *
 * 压缩的账面收益很容易算：`tokensBefore - tokensAfter`。但这个数字
 * **只说明腾出了空间**，不说明代价。真实代价有三块，且都发生在暗处：
 *
 *   1. **摘要本身要花一次完整请求**：要把整段待压缩历史作为输入重发一遍。
 *      一次压 10 万 token 的历史，光摘要请求的输入就是 10 万 tok ——
 *      这笔开销从不出现在任何界面上。
 *   2. **重读又把空间填回去**（上一轮做的功能）：预算是自适应的，
 *      但填回去的量仍然是净收益的减项。
 *   3. **信息损失**：这部分**无法计量**（见下）。
 *
 * 所以净收益 = 省下的 − 摘要成本 − 重读成本。只有这个数才是
 * "这次压缩让我多赚了多少可用空间"。
 *
 * ## 为什么不算"信息损失分数"（这条最重要）
 *
 * 我可以用摘要长度去猜"保留率"，但那个数字**没有意义**：
 *
 *   · 摘要 3000 字可能完整保住了验收标准，也可能全是废话而漏掉关键决策；
 *   · 长度与信息量不成正比，两份同样长的摘要价值可以差十倍。
 *
 * 给它一个 0~100 的分数会让人**过度信任** —— 看到"保留率 87%"就会
 * 认为"没问题"，而真实情况可能是最关键的 13% 丢了。这比不报更糟。
 *
 * 所以这里只报**可测量**的量，并把"不可测量"显式写进结果
 * （`notMeasurable`），让读者知道边界在哪。要判断信息是否丢，
 * 唯一可靠的办法是核对摘要正文里有没有那几类东西（验收标准 / 失败
 * 原因 / 未决问题 / 出处）—— 这属于内容判断，不是数字。
 *
 * ## 为什么保留率仍然给一个（但标注为参考）
 *
 * `summaryChars / compressedChars` 这个比值有**一个**可靠用途：
 * 发现异常。如果一次压缩的待压缩文本是 20 万字，摘要只有 200 字，
 * 那几乎必然丢了东西 —— 不是"压缩得好"，是"摘要没写全"。
 * 反之摘要比原文还长，说明压缩白做（该查 keepRecent 设错没）。
 *
 * 所以它被标成 `referenceOnly`，只用于识别极端情况，不用于判断质量。
 */

/** 一次压缩的原始事实（全部来自 SDK 事件与 compaction 条目，不做估算）。 */
export interface CompactionFacts {
  /** 压缩原因：manual / threshold / overflow … */
  reason: string;
  /** 压缩前的上下文 token 数（SDK `tokensBefore`）。 */
  tokensBefore: number | null;
  /** 压缩后的 token 数（SDK `estimatedTokensAfter`）。 */
  tokensAfter: number | null;
  /** 摘要正文（compaction 条目里的 `summary`）。null = 取不到。 */
  summaryText: string | null;
  /** 摘要请求的 usage（compaction 条目的 `usage`）。null = 未提供。 */
  summaryUsage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | null;
  /** 因预算被重读进来的 token 数（上一轮功能的实测值）。 */
  recallTokens?: number | null;
  /** 待压缩段落的字符数估算（用于保留率参考；null = 算不出）。 */
  compressedChars?: number | null;
  /** 压缩耗时（毫秒）。null = 未记录。 */
  durationMs?: number | null;
}

/** 净收益结果。 */
export interface CompactionPayoff {
  /** 账面腾出的 token（before - after）。 */
  reclaimedTokens: number | null;
  /** 摘要请求花掉的 token（输入 + 输出）。 */
  summaryCostTokens: number | null;
  /** 重读填回去的 token。 */
  recallCostTokens: number | null;
  /** 净收益 = 腾出 − 摘要成本 − 重读成本。 */
  netTokens: number | null;
  /** 净收益占腾出量的比例（0~1；负值表示得不偿失）。null = 无法计算。 */
  netRatio: number | null;
  /**
   * 保留率参考值（摘要字符 / 待压缩字符）。
   *
   * ⚠️ **不是质量指标**，只用于发现极端异常（摘要过短或反而更长）。
   * 详见文件头注释。
   */
  retentionRef: number | null;
  /** 压缩耗时。 */
  durationMs: number | null;
  /**
   * 这次压缩是否值得留存（净收益为正且腾出量不为零）。
   *
   * 注意：`false` 不一定意味着"不该压缩" —— 手动压缩常常是为了
   * 换话题、为了删除敏感内容，此时收益不是 token。所以它只描述
   * **token 账**，不评价动机。
   */
  worthIt: boolean;
  /** 一句话结论（直接可读）。 */
  summary: string;
  /** 明确写出哪些东西无法测量。 */
  notMeasurable: string[];
}

/** 摘要 usage 里算作"这次请求的 token 成本"的字段。 */
function usageTokens(u: CompactionFacts["summaryUsage"]): number | null {
  if (!u) return null;
  const pick = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  /*
   * 输入侧的四个字段**相加**，不是取最大：
   *   · input 是未命中缓存的输入；
   *   · cacheRead / cacheWrite 是缓存命中/写入的部分。
   * 它们在同一次请求里互斥（一个 token 要么命中要么未命中），
   * 所以相加就是总输入量。
   *
   * 摘要请求特意设置了 `cacheRetention: "none"`（见 SDK 的
   * completeSummarization），所以正常情况下 cache* 都是 0；
   * 仍然相加是为了不依赖那个假设。
   */
  const input = pick(u.input) + pick(u.cacheRead) + pick(u.cacheWrite);
  const output = pick(u.output);
  if (input === 0 && output === 0) return null;
  return input + output;
}

/** 人类可读的 token 数（带千分位，负数显式带符号）。 */
function tok(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "?";
  const sign = n < 0 ? "-" : "";
  return `${sign}${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
}

/**
 * 算一次压缩的净收益。
 *
 * 所有输入都来自真实事件或落盘条目，**不做任何猜测性补全**：
 * 拿不到就给 null，并在 `summary` 里说明缺什么。
 */
export function computeCompactionPayoff(facts: CompactionFacts): CompactionPayoff {
  const before = typeof facts.tokensBefore === "number" && Number.isFinite(facts.tokensBefore) ? facts.tokensBefore : null;
  const after = typeof facts.tokensAfter === "number" && Number.isFinite(facts.tokensAfter) ? facts.tokensAfter : null;

  /* 腾出量：两者都拿到才算。负数说明"压缩后反而更大"，是异常，保留原样上报。 */
  const reclaimed = before !== null && after !== null ? before - after : null;

  const summaryCost = usageTokens(facts.summaryUsage);
  const recallCost =
    typeof facts.recallTokens === "number" && Number.isFinite(facts.recallTokens) ? facts.recallTokens : null;

  /**
   * 净收益的算法。
   *
   * ## 为什么重读成本要减掉，而且必须减
   *
   * 重读是压缩**之后**才发生的（`compaction_end` 里触发），所以
   * `tokensAfter` 里**不含**它。如果把重读当成压缩的一部分来衡量收益，
   * 就必须把它算进成本 —— 否则会出现"压缩省了 5 万、净赚 5 万"的
   * 假象，而实际上其中 8 千马上又被读回来了。
   *
   * ## 为什么摘要成本也要减
   *
   * 摘要是一次**完整的 LLM 请求**：整段待压缩历史作为输入再发一遍。
   * 这是压缩的必然代价，且往往不小（压 10 万历史就要 10 万输入 token）。
   * 不减掉它会系统性高估收益。
   */
  let net: number | null = null;
  if (reclaimed !== null) {
    net = reclaimed - (summaryCost ?? 0) - (recallCost ?? 0);
  }

  const netRatio = net !== null && reclaimed !== null && reclaimed > 0 ? net / reclaimed : null;

  /* 保留率参考值 */
  const summaryChars =
    typeof facts.summaryText === "string" ? facts.summaryText.length : null;
  const compressedChars =
    typeof facts.compressedChars === "number" && Number.isFinite(facts.compressedChars) && facts.compressedChars > 0
      ? facts.compressedChars
      : null;
  const retentionRef = summaryChars !== null && compressedChars !== null ? summaryChars / compressedChars : null;

  const durationMs =
    typeof facts.durationMs === "number" && Number.isFinite(facts.durationMs) ? Math.round(facts.durationMs) : null;

  /*
   * `worthIt` 只在腾出量 > 0 且有净收益时才算 true。
   *
   * 腾出量 = 0 或负数时（压缩后反而更大），不管净收益算出来是几，
   * 都不能算"值得" —— 那是异常情形，界面该显式提示而不是给个绿灯。
   */
  const worthIt = reclaimed !== null && reclaimed > 0 && (net ?? Number.NEGATIVE_INFINITY) > 0;

  /* ── 构造结论 ── */
  const parts: string[] = [];
  if (reclaimed === null) {
    parts.push("拿不到压缩前后 token 数，无法计算净收益");
  } else {
    parts.push(
      `${tok(before)} → ${tok(after)} tok，腾出 ${tok(reclaimed)}` +
        `；摘要花费 ${summaryCost === null ? "未提供" : tok(summaryCost)}` +
        (recallCost !== null ? `、重读填回 ${tok(recallCost)}` : "") +
        ` → 净收益 ${tok(net)}`,
    );
    if (netRatio !== null) {
      parts.push(`（保留 ${Math.round(netRatio * 100)}% 的腾出量${netRatio < 0 ? "，**得不偿失**" : ""}）`);
    }
    if (reclaimed <= 0) {
      parts.push("⚠️ 压缩后没有变小，属异常：可能 keepRecent 设置过大，或待压段落为空");
    }
  }
  if (durationMs !== null) parts.push(`耗时 ${(durationMs / 1000).toFixed(1)}s`);

  /* 保留率异常提示：只提示极端情形，不给"质量分" */
  if (retentionRef !== null) {
    if (retentionRef < 0.005) {
      parts.push(`⚠️ 摘要仅为待压缩文本的 ${(retentionRef * 100).toFixed(1)}%，很可能漏掉关键内容（需人工核对）`);
    } else if (retentionRef > 1) {
      parts.push(`⚠️ 摘要比待压缩文本还长（${(retentionRef * 100).toFixed(0)}%），压缩没有意义`);
    }
  }

  const notMeasurable = [
    "信息损失：摘要长度与信息量不成正比，不给分数（会给读者错误的确定性）",
    "质量：摘要是否漏掉验收标准/失败原因/未决问题，只能读正文判断",
    "后续影响：压缩后模型是否因此多走弯路，需要看后续轮次表现",
  ];
  if (facts.summaryUsage === null) {
    notMeasurable.push("摘要成本：本次未提供 usage（部分网关不回 token 计数）");
  }
  if (recallCost === null) {
    notMeasurable.push("重读成本：本次压缩未触发重读，或重读结果未记录");
  }

  return {
    reclaimedTokens: reclaimed,
    summaryCostTokens: summaryCost,
    recallCostTokens: recallCost,
    netTokens: net,
    netRatio,
    retentionRef,
    durationMs,
    worthIt,
    summary: parts.join(""),
    notMeasurable,
  };
}

/**
 * 把多次压缩汇总成趋势判断。
 *
 * ## 为什么需要这个（单次净收益回答不了的问题）
 *
 * 单次净收益能说"这一次赚了多少"，但阈值调得对不对，要看的是
 * **反复压缩是否把开销摊薄**：
 *
 *   · 压得太频繁（阈值太低）→ 每次压掉的段落都短，而摘要请求的固定
 *     开销（系统提示 + 指令）不变 → 平均净收益率下降；
 *   · 压得太晚（阈值太高）→ 每次腾出很多，但中途可能撞溢出重试。
 *
 * 所以这里额外算「平均每次净收益」和「摘要成本占腾出量的比例」。
 * 后者上升是压缩过频的直接信号。
 */
export interface CompactionTrend {
  /** 参与统计的压缩次数。 */
  count: number;
  /** 累计腾出 / 净收益。 */
  totalReclaimed: number;
  totalNet: number;
  /** 平均每次净收益（0 次时为 null）。 */
  avgNet: number | null;
  /** 摘要成本占腾出总量的比例（> 0.5 表示压缩基本白做）。null = 无数据。 */
  summaryCostShare: number | null;
  /** 一句话判断。 */
  verdict: string;
}

export function summarizeTrend(items: CompactionPayoff[]): CompactionTrend {
  const valid = (items ?? []).filter((x) => x && typeof x.reclaimedTokens === "number");
  const count = valid.length;
  if (count === 0) {
    return {
      count: 0,
      totalReclaimed: 0,
      totalNet: 0,
      avgNet: null,
      summaryCostShare: null,
      verdict: "还没有可统计的压缩记录",
    };
  }

  const totalReclaimed = valid.reduce((s, x) => s + (x.reclaimedTokens ?? 0), 0);
  const totalNet = valid.reduce((s, x) => s + (x.netTokens ?? x.reclaimedTokens ?? 0), 0);
  const totalSummaryCost = valid.reduce((s, x) => s + (x.summaryCostTokens ?? 0), 0);

  /* 摘要成本占比只在"真的报过 usage"时算 —— 拿 0 当分母会得到假 0% */
  const hasUsage = valid.some((x) => typeof x.summaryCostTokens === "number");
  const summaryCostShare =
    hasUsage && totalReclaimed > 0 ? totalSummaryCost / totalReclaimed : null;

  let verdict: string;
  if (totalReclaimed <= 0) {
    verdict = "压缩没有腾出空间，需检查 keepRecent 设置";
  } else if (summaryCostShare !== null && summaryCostShare > 0.5) {
    verdict = `摘要成本已占腾出量的 ${Math.round(summaryCostShare * 100)}%，压缩基本白做：阈值偏低（压得太频繁）`;
  } else if (summaryCostShare !== null && summaryCostShare > 0.25) {
    verdict = `摘要成本占 ${Math.round(summaryCostShare * 100)}%，偏高，可考虑调高 keepRecent 或阈值`;
  } else {
    verdict = `共压缩 ${count} 次，累计腾出 ${tok(totalReclaimed)} tok、净收益 ${tok(totalNet)} tok，开销合理`;
  }

  return {
    count,
    totalReclaimed,
    totalNet,
    avgNet: totalNet / count,
    summaryCostShare,
    verdict,
  };
}
