/**
 * 逐请求用量聚合 —— 纯函数，给轨迹视图的「缓存命中率 / 本次 / 累计」供数。
 *
 * ## 为什么单独一个文件
 *
 * 门禁必须能直接 import 真代码验证（esbuild 打包真跑，不是手抄判据）。
 * 聚合规则（命中率分母、累计口径、成本估算）是"算错的数字比没有数字
 * 更害人"的那类——必须可测试。
 *
 * ## 口径（对齐 DSH TrajectoryTable 的 TrajectoryUsage）
 *
 *   · 输入侧 = input + cacheRead + cacheWrite（DSH inputTotal 同款）
 *   · 命中率 = cacheRead / 输入侧总量。文章里"缓存命中 96%"就是它。
 *     分母为 0（无 usage / 全新请求无缓存字段）时返回 null，不显示——
 *     显示"0%"会被误读为"缓存失效"。
 *   · 成本 = Σ(分项 token × 单价)。单价来自网关配置（每百万 token），
 *     拿不到单价时返回 null——宁可空着，不编数字。
 *   · 累计 = 全部请求逐项相加（与 DSH「会话累计」同口径），跳过无 usage
 *     的请求。
 */

/** 与 bridge.ts 的 TrajectoryRequestUsage 镜像（此处独立声明保持零依赖）。 */
export interface UsageItem {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  totalTokens?: number;
  cost?: number;
}

/** 每百万 token 单价（CNY）。null 表示该分项无单价。 */
export interface UsagePrice {
  /** 普通输入（未命中缓存部分）。 */
  input?: number | null;
  /** 缓存读取。 */
  cacheRead?: number | null;
  /** 缓存写入。 */
  cacheWrite?: number | null;
  /** 输出（含推理）。 */
  output?: number | null;
}

export interface UsageMetrics {
  /** 缓存命中率（0..1）。无分母时 null。 */
  cacheHitRate: number | null;
  /** 输入侧总量（input + cacheRead + cacheWrite）。 */
  inputTotal: number;
  /** 输出 token 总量。 */
  outputTotal: number;
  /** 推理 token（output 的子集）。 */
  reasoningTotal: number;
  /** 成本估算（CNY）。任一分项缺单价时 null。 */
  costEstimate: number | null;
}

/** DSH inputTotal 同款：输入侧三分项之和。 */
function inputTotalOf(u: UsageItem): number {
  if (u.input === undefined && u.cacheRead === undefined && u.cacheWrite === undefined) return 0;
  return (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
}

/** 单条请求的指标。 */
export function metricsOf(u: UsageItem): UsageMetrics {
  const inputTotal = inputTotalOf(u);
  const outputTotal = u.output ?? 0;
  const cacheHitRate = inputTotal > 0 && (u.cacheRead ?? 0) > 0
    ? (u.cacheRead ?? 0) / inputTotal
    : null;
  return {
    cacheHitRate,
    inputTotal,
    outputTotal,
    reasoningTotal: u.reasoning ?? 0,
    costEstimate: null,
  };
}

/** 多条请求累计（跳过无 usage 的项）。接受请求对象数组，取其 `usage` 字段。 */
export function aggregateUsage<T extends { usage?: UsageItem }>(items: T[]): UsageMetrics {
  const acc: UsageItem = {};
  for (const r of items) {
    const u = r?.usage;
    if (!u || (u.input === undefined && u.output === undefined && u.totalTokens === undefined)) continue;
    acc.input = (acc.input ?? 0) + (u.input ?? 0);
    acc.cacheRead = (acc.cacheRead ?? 0) + (u.cacheRead ?? 0);
    acc.cacheWrite = (acc.cacheWrite ?? 0) + (u.cacheWrite ?? 0);
    acc.output = (acc.output ?? 0) + (u.output ?? 0);
    acc.reasoning = (acc.reasoning ?? 0) + (u.reasoning ?? 0);
  }
  return metricsOf(acc);
}

/**
 * 成本估算（CNY）：Σ(分项 token / 1e6 × 单价)。
 *
 * 任何需要的分项缺单价 → null（不编数字）。
 * `existing` 是 session usage 里已带的 provider 成本（有则优先用它，
 * 它是权威值；我们的估算只做兜底）。
 *
 * ⚠️ existing=0 不算"有成本"：真实 session 的 cost 全是
 * { total: 0, totalFromProvider: false }——那是"没接计费"，
 * 不是"免费"。信任 0 会把真实花费显示成 ¥0.00。所以
 * existing 必须是**严格正数**才采信，0/null/非有限值都回退估算。
 */
export function estimateCost(u: UsageItem, price: UsagePrice | null, existing?: number): number | null {
  if (typeof existing === "number" && Number.isFinite(existing) && existing > 0) return existing;
  if (!price) return null;
  const parts: Array<[number | undefined, number | null | undefined]> = [
    [u.input, price.input],
    [u.cacheRead, price.cacheRead],
    [u.cacheWrite, price.cacheWrite],
    [u.output, price.output],
  ];
  let sum = 0;
  let counted = false;
  for (const [tokens, unit] of parts) {
    if (tokens === undefined) continue;
    if (unit === null || unit === undefined) return null;
    sum += (tokens / 1_000_000) * unit;
    counted = true;
  }
  return counted ? sum : null;
}

/** 百分比格式化（整数化；null → "—"）。 */
export function pct(rate: number | null): string {
  return rate === null ? "—" : `${Math.round(rate * 100)}%`;
}
