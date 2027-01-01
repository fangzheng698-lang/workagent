/**
 * 路由遥测（L2）：只记「哪条路真的答了、答了多久、成没成功」。
 *
 * ## 数据来源与边界
 *
 * 取自 Pi 的 assistant `message_end`：物理模型由虚拟路由器的 route() 决定，
 * 耗时从选路时刻到回复落盘（含流式输出，不含后续工具回路）。这是**响应
 * 全程耗时**，不是 TTFT —— 不假装测到了首 token。
 *
 * 只在本会话工作区的 outcomes.jsonl 里追加 `route_sample` 行，重启后从
 * 该文件恢复。跨会话的全局统计不做：Cortex 没有账号级的统一用量仓库，
 * 硬做会引入新的存储与隐私面。
 *
 * ## 为什么不用成功率做排序
 *
 * 失败样本数太少且高度相关（一条路坏了往往连续失败几条），拿它排序
 * 会让策略在少量噪声上抖动。这里只用它记录事实、给失败留审计，
 * fastest 只用成功样本的延迟；usage 只用调用次数。
 *
 * 纯逻辑，不碰 SDK、不碰磁盘。
 */

/** 每条路保留的最近成功延迟样本数。 */
export const ROUTE_TELEMETRY_SAMPLES = 8;
/** 同时追踪的路数上限（用户最多 8 组 × 8 成员，但只关心实际答过的）。 */
export const MAX_TELEMETRY_ROUTES = 64;
/** 延迟上限 5 分钟；超过视为脏数据，不参与排序。 */
export const MAX_LATENCY_MS = 300_000;

export interface RouteSample {
  /** 响应耗时；失败或没测到时省略。 */
  latencyMs?: number;
  /** 这一条回复是否成功（stopReason 非 error 且无 errorMessage）。 */
  ok: boolean;
  at?: number;
}

export interface RouteUsageStat {
  /** 观察到的回复总数（成功 + 失败）。 */
  calls: number;
  failures: number;
  /** 最近若干次成功回复的耗时，按时间先后。 */
  latencies: number[];
  /** 最近一次采样时间（毫秒）。 */
  lastAt: number;
}

/** 键是 `routeKey()` 的 providerId + 换行 + model。 */
export type RouteTelemetry = Record<string, RouteUsageStat>;

/** 空遥测。 */
export function emptyTelemetry(): RouteTelemetry {
  return {};
}

/** 读盘 / IPC 来的数据一律清洗：坏值宁可当成没测过，也不能污染排序。 */
export function sanitizeRouteTelemetry(raw: unknown): RouteTelemetry {
  if (!raw || typeof raw !== "object") return {};
  const out: RouteTelemetry = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key !== "string" || !key || !value || typeof value !== "object") continue;
    const row = value as Record<string, unknown>;
    const calls = finiteNonNegative(row.calls);
    const failures = Math.min(finiteNonNegative(row.failures), calls);
    const latencies = Array.isArray(row.latencies)
      ? row.latencies
        .map((v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_LATENCY_MS ? v : null))
        .filter((v): v is number => v !== null)
        .slice(-ROUTE_TELEMETRY_SAMPLES)
      : [];
    const lastAt = finiteNonNegative(row.lastAt);
    out[key] = { calls, failures, latencies, lastAt };
  }
  // 超限时按最近使用留出，防止老会话的长尾把新路挤出去。
  const keys = Object.keys(out);
  if (keys.length <= MAX_TELEMETRY_ROUTES) return out;
  keys.sort((a, b) => out[b].lastAt - out[a].lastAt);
  const kept: RouteTelemetry = {};
  for (const key of keys.slice(0, MAX_TELEMETRY_ROUTES)) kept[key] = out[key];
  return kept;
}

/** 追加一条采样。不可变返回，便于纯函数测试。 */
export function recordRouteSample(
  stats: RouteTelemetry,
  key: string,
  sample: RouteSample,
): RouteTelemetry {
  const cleanKey = String(key ?? "");
  if (!cleanKey) return stats;
  const prior = stats[cleanKey] ?? { calls: 0, failures: 0, latencies: [], lastAt: 0 };
  const latency = typeof sample?.latencyMs === "number" && Number.isFinite(sample.latencyMs)
    && sample.latencyMs >= 0 && sample.latencyMs <= MAX_LATENCY_MS
    ? sample.latencyMs
    : undefined;
  const next: RouteUsageStat = {
    calls: prior.calls + 1,
    failures: prior.failures + (sample?.ok ? 0 : 1),
    latencies: sample?.ok && latency !== undefined
      ? [...prior.latencies, latency].slice(-ROUTE_TELEMETRY_SAMPLES)
      : [...prior.latencies],
    lastAt: typeof sample?.at === "number" && Number.isFinite(sample.at) && sample.at > 0
      ? sample.at
      : Date.now(),
  };
  return { ...stats, [cleanKey]: next };
}

export interface RouteSummary {
  calls: number;
  failures: number;
  /** 成功样本的平均耗时；没测过就是 null（不是 0 —— 0 会被当成「最快」）。 */
  avgLatencyMs: number | null;
}

/** 排序用的只读摘要。 */
export function summarizeRoute(stats: RouteTelemetry, key: string): RouteSummary {
  const row = stats?.[key];
  if (!row) return { calls: 0, failures: 0, avgLatencyMs: null };
  const n = row.latencies.length;
  const avg = n === 0 ? null : row.latencies.reduce((a, b) => a + b, 0) / n;
  return { calls: row.calls, failures: row.failures, avgLatencyMs: avg };
}

function finiteNonNegative(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return 0;
  return Math.min(Math.floor(v), 1_000_000);
}
