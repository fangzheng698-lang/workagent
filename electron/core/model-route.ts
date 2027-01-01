/**
 * 模型可靠性路由：只在用户写明的链上换路，不按内容挑模型。
 *
 * ## 这一层做什么、不做什么
 *
 * Cortex 现在的「路由」只是选中一个端点。失败时 Pi 会在同一条路上重试，
 * 重试尽了就停。用户配了备用端点也用不上，除非自己去模型选择器里换。
 *
 * 这里补的是可靠性，不是语义分发：
 *   · 不因为题目看起来难就换模型
 *   · 先在选中的路上重试（那是 Pi 自己的事，本函数不提前跳）
 *   · 只有用户写了有序备用链，且本轮重试已经用尽，才换下一条
 *   · 换了必须给出一句可见说明
 *   · 上下文溢出交给压缩，不换模型
 *   · 钉死的子任务不继承父链
 *   · 供应商说很快就会恢复的限流，继续等，不换
 *
 * 纯函数，不碰 SDK、不碰磁盘。运行时只负责把返回值接到虚拟模型的 route()。
 */

import {
  type RouteTelemetry,
  sanitizeRouteTelemetry,
  summarizeRoute,
} from "./route-telemetry.js";

/** 一条可请求的路。身份是 provider + model，不是展示名。 */
export interface ModelRouteRef {
  providerId: string;
  model: string;
}

/** Pi 问路由器时的原因。与 SDK 的 ModelRouteReason 同名同义，这里不 import SDK。 */
export type RouteReason = "user" | "continuation" | "retry" | "direct";

/**
 * 组内备用策略。只决定「失败后选哪条备用」，不改主路、不按内容分发。
 * ordered 是默认值，与历史行为完全一致。
 */
export type RouteStrategy = "ordered" | "rotate" | "least-used" | "usage" | "fastest";

export type RouteFailureKind =
  | "none"
  | "context_overflow"
  | "rate_limit"
  | "transient"
  | "auth"
  | "billing"
  | "content_policy"
  | "unknown";

export interface RouteFailure {
  kind: RouteFailureKind;
  /**
   * 供应商声明的恢复等待（秒）。只在 rate_limit 上有意义。
   * 缺省表示不知道多久能恢复。
   */
  retryAfterSeconds?: number;
}

export interface RouteDecisionInput {
  reason: RouteReason;
  /** 用户选中的主路。空链时永远停在这里。 */
  selected: ModelRouteRef;
  /**
   * 用户写的有序备用链，不含主路。
   * 缺省 / 空数组 = 不换路。钉死的子任务必须传空数组，不能传父链。
   */
  chain?: readonly ModelRouteRef[];
  /** 组内备用策略。缺省 ordered，与历史行为一致。 */
  strategy?: RouteStrategy;
  /**
   * L2 遥测：本会话各路真实回复的耗时/次数。只有 usage / fastest 会读。
   * 由运行时从 outcomes.jsonl 恢复并随每次回复更新；不写进 RouteState，
   * 否则一份会话状态会塞满几十条历史样本。
   */
  telemetry?: RouteTelemetry;
  /** 本会话分支上一次路由器留下的状态。没有就是还在主路上。 */
  state?: RouteState;
  /** 只在 reason === "retry" 时有。 */
  failure?: RouteFailure;
  /**
   * 同一条路上已经用掉的重试次数（Pi 的 _retryAttempt，失败这次也算）。
   * 未传时按 0。必须达到 sameRouteRetries 才允许换路。
   */
  sameRouteAttempts?: number;
  /** 同一条路上先重试几次再考虑换。默认 2，与「先重试再换」一致。 */
  sameRouteRetries?: number;
  /**
   * 限流恢复声明短于这个秒数就继续等，不换路。默认 20。
   * 对齐 Hermes：供应商说马上好，跳走反而更差。
   */
  shortRateLimitSeconds?: number;
}

export interface RouteState {
  /** 当前落在链上的下标。0 = 主路，1 = 第一条备用。 */
  index: number;
  /** 本会话已经明确拒绝、不要跳回去的路（如资格/计费被拒）。 */
  rejected: ModelRouteRef[];
  /**
   * 上一次实际发出去的物理模型。
   *
   * Pi 重试时，失败消息记的是虚拟模型 id，不是物理模型。SDK 因此不把
   * failed 交给 route()，错误正文也到不了这里。路由器必须自己记住上次
   * 打出去的路，重试才能分类、才能换。
   */
  lastPhysical?: ModelRouteRef;
  /** 上一次请求失败的正文。只在重试、且 SDK 没带来 failed 时使用。 */
  lastError?: string;
  /** rotate：下次换路的起点下标。 */
  rotation?: number;
  /** least-used：每条路已经换过去的次数（routeKey 为键）。 */
  usage?: Record<string, number>;
  /** 本轮新请求以来试过的路（routeKey），防止 rotate/least-used 来回跳。 */
  tried?: string[];
  /** fastest：每条未测路距离「探测一次」还差几次换路。 */
  probes?: Record<string, number>;
}

export interface RouteDecision {
  route: ModelRouteRef;
  state: RouteState;
  /** 非空表示这次真的换了路，调用方必须把它显示给用户。 */
  notice: string;
  stayedBecause: StayReason;
}

export type StayReason =
  | "selected"
  | "not_retry"
  | "no_chain"
  | "pinned"
  | "overflow"
  | "not_fallback"
  | "short_rate_limit"
  | "retries_remaining"
  | "chain_exhausted"
  | "switched";

export const DEFAULT_SAME_ROUTE_RETRIES = 2;
export const DEFAULT_SHORT_RATE_LIMIT_SECONDS = 20;
/** fastest：延迟相差不超过最快路的这个倍数时，视为一样快，保持列表顺序。 */
export const FASTEST_ALIKE_RATIO = 1.1;
/** fastest：没测过的路每换路这么多次就探测一次，避免永远不被测到。 */
export const FASTEST_PROBE_EVERY = 5;

const MAX_CHAIN = 8;

/** 虚拟模型 id。不能与同一 provider 的物理模型 id 相同，否则 SDK 拒绝注册。 */
export const VIRTUAL_ROUTE_ID = "cerebro-route";

export function routeKey(route: ModelRouteRef): string {
  return `${route.providerId}\n${route.model}`;
}

export function sameRoute(a: ModelRouteRef, b: ModelRouteRef): boolean {
  return a.providerId === b.providerId && a.model === b.model;
}

/**
 * 清洗用户写的备用链。
 *
 * 缺字段、与主路相同、重复项都丢掉。空结果 = 不换路，不是「猜一条」。
 * 上限 8：再长也只是把失败摊开，用户看不清自己授权了什么。
 */
export function sanitizeFallbackChain(
  raw: unknown,
  selected?: ModelRouteRef,
): ModelRouteRef[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelRouteRef[] = [];
  const seen = new Set<string>();
  if (selected) seen.add(routeKey(selected));
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const providerId = typeof rec.providerId === "string" ? rec.providerId.trim() : "";
    const model = typeof rec.model === "string" ? rec.model.trim() : "";
    if (!providerId || !model) continue;
    const route = { providerId, model };
    const key = routeKey(route);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(route);
    if (out.length >= MAX_CHAIN) break;
  }
  return out;
}

/**
 * 把失败文案分成「该不该换路」的类。
 *
 * 顺序有意这样排：计费/资格先于限流（429 文案里常同时出现 quota），
 * 溢出先于一切换路，内容策略与鉴权都不跳。
 * 认不出来就当 unknown —— 不换。换路必须是明确的暂时故障。
 */
export function classifyRouteFailure(message: string | undefined | null): RouteFailure {
  const text = (message ?? "").trim();
  if (!text) return { kind: "unknown" };
  const lower = text.toLowerCase();

  if (isContextOverflowText(lower)) return { kind: "context_overflow" };
  if (isBillingText(lower)) return { kind: "billing" };
  if (isAuthText(lower)) return { kind: "auth" };
  if (isContentPolicyText(lower)) return { kind: "content_policy" };
  if (isRateLimitText(lower)) {
    return { kind: "rate_limit", retryAfterSeconds: parseRetryAfterSeconds(text) };
  }
  if (isTransientText(lower)) return { kind: "transient" };
  return { kind: "unknown" };
}

export function decideModelRoute(input: RouteDecisionInput): RouteDecision {
  const selected = input.selected;
  const chain = sanitizeFallbackChain(input.chain, selected);
  const rejected = sanitizeFallbackChain(input.state?.rejected);
  const index = clampIndex(input.state?.index, chain.length);
  const current = index === 0 ? selected : chain[index - 1];
  const carried = carriedFailure(input.state);
  // 新的一轮用户请求清空 tried：上一轮试过哪条不该限制这一轮。
  const tried = input.reason === "user" ? [] : (input.state?.tried ?? []).filter(
    (k) => typeof k === "string" && k.length > 0,
  );
  const base: RouteState = {
    index, rejected,
    rotation: clampIndex(input.state?.rotation, Math.max(1, chain.length)),
    usage: sanitizeUsage(input.state?.usage),
    probes: sanitizeUsage(input.state?.probes),
    tried,
    ...carried,
  };

  const stay = (reason: StayReason, state: RouteState = base): RouteDecision => ({
    route: current,
    state,
    notice: "",
    stayedBecause: reason,
  });

  // 钉死：调用方显式传空数组。与「没配链」在结果上一样，原因分开，便于门禁区分。
  if (input.chain && input.chain.length === 0) return stay("pinned");
  if (input.reason !== "retry") return stay("not_retry");
  if (chain.length === 0) return stay("no_chain");

  // SDK 在失败消息仍叫虚拟模型时会丢掉 failed。此时用上一次请求自己记下的正文。
  const failure = input.failure ?? classifyRouteFailure(input.state?.lastError);
  if (failure.kind === "context_overflow") return stay("overflow");
  if (failure.kind === "auth" || failure.kind === "billing" || failure.kind === "content_policy") {
    return stay("not_fallback", rememberRejection(base, current, failure.kind));
  }
  if (failure.kind !== "transient" && failure.kind !== "rate_limit") return stay("not_fallback");

  const shortLimit = input.shortRateLimitSeconds ?? DEFAULT_SHORT_RATE_LIMIT_SECONDS;
  if (
    failure.kind === "rate_limit" &&
    typeof failure.retryAfterSeconds === "number" &&
    failure.retryAfterSeconds >= 0 &&
    failure.retryAfterSeconds < shortLimit
  ) {
    return stay("short_rate_limit");
  }

  const need = input.sameRouteRetries ?? DEFAULT_SAME_ROUTE_RETRIES;
  const used = input.sameRouteAttempts ?? 0;
  if (used < need) return stay("retries_remaining");

  const next = nextEligible(
    selected, chain, index, rejected, input.strategy ?? "ordered", base,
    sanitizeRouteTelemetry(input.telemetry),
  );
  if (!next) return stay("chain_exhausted");

  return {
    route: next.route,
    state: { index: next.index, rejected, lastPhysical: next.route, ...next.patch },
    notice: fallbackNotice(current, next.route),
    stayedBecause: "switched",
  };
}

/**
 * 把这次实际发出去的物理模型写进路由状态。
 *
 * 必须在 route() 返回前调用。Pi 会把这份 state 存进会话；下一次重试
 * 即使拿不到 failed，也能知道上次打的是哪条物理路。
 */
export function rememberPhysicalRoute(state: RouteState, physical: ModelRouteRef): RouteState {
  return { ...state, lastPhysical: physical, lastError: undefined };
}

/** 请求失败后记下正文，供下一次被 SDK 丢掉 failed 的重试分类。 */
export function rememberRouteError(state: RouteState | undefined, errorMessage: string): RouteState {
  const base = state ?? { index: 0, rejected: [] };
  const text = errorMessage.trim();
  return text ? { ...base, lastError: text.slice(0, 500) } : base;
}

function carriedFailure(state: RouteState | undefined): Pick<RouteState, "lastPhysical" | "lastError"> {
  if (!state?.lastPhysical && !state?.lastError) return {};
  return {
    ...(state.lastPhysical ? { lastPhysical: state.lastPhysical } : {}),
    ...(state.lastError ? { lastError: state.lastError } : {}),
  };
}

function sanitizeUsage(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key !== "string" || !key) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
    out[key] = Math.min(Math.floor(value), 1_000_000);
  }
  return out;
}

/** 换路说明。Hermes 的口径：说清从哪条换成哪条，不假装没换。 */
export function fallbackNotice(from: ModelRouteRef, to: ModelRouteRef): string {
  return `模型备用：${labelOf(from)} 暂不可用，已改用 ${labelOf(to)}。`;
}

function labelOf(route: ModelRouteRef): string {
  return route.providerId === route.model ? route.model : `${route.providerId}/${route.model}`;
}

function clampIndex(index: number | undefined, chainLength: number): number {
  if (typeof index !== "number" || !Number.isFinite(index) || index < 0) return 0;
  return Math.min(Math.floor(index), chainLength);
}

function rememberRejection(state: RouteState, current: ModelRouteRef, kind: RouteFailureKind): RouteState {
  if (kind !== "billing") return state;
  if (state.rejected.some((r) => sameRoute(r, current))) return state;
  return { ...state, rejected: [...state.rejected, current] };
}

type NextPatch = Pick<RouteState, "rotation" | "usage" | "tried" | "probes">;

function nextEligible(
  selected: ModelRouteRef,
  chain: readonly ModelRouteRef[],
  index: number,
  rejected: readonly ModelRouteRef[],
  strategy: RouteStrategy,
  state: RouteState,
  telemetry: RouteTelemetry,
): { route: ModelRouteRef; index: number; patch: NextPatch } | null {
  const tried = new Set(state.tried ?? []);
  // 非 ordered 才记 tried —— ordered 保持历史行为，不受本轮尝试影响。
  if (strategy !== "ordered" && state.lastPhysical) tried.add(routeKey(state.lastPhysical));

  const eligible = (route: ModelRouteRef): boolean =>
    !sameRoute(route, selected) &&
    !rejected.some((r) => sameRoute(r, route)) &&
    !tried.has(routeKey(route));

  const pool = chain.map((route, i) => ({ route, i })).filter((row) => eligible(row.route));
  if (pool.length === 0) return null;

  if (strategy === "least-used" || strategy === "usage") {
    // least-used 数的是「本会话换过去的次数」，usage 数的是「真实答过的次数」
    // （从遥测恢复，跨轮累计）。两者都不猜价格，只按观测到的次数排。
    const countOf = (route: ModelRouteRef): number => strategy === "usage"
      ? summarizeRoute(telemetry, routeKey(route)).calls
      : (state.usage?.[routeKey(route)] ?? 0);
    pool.sort((a, b) => {
      const ua = countOf(a.route);
      const ub = countOf(b.route);
      return ua !== ub ? ua - ub : a.i - b.i;
    });
    const pick = pool[0];
    const patch: NextPatch = { tried: [...tried] };
    if (strategy === "least-used") {
      const key = routeKey(pick.route);
      const usage = { ...(state.usage ?? {}) };
      usage[key] = (usage[key] ?? 0) + 1;
      patch.usage = usage;
    }
    return { route: pick.route, index: pick.i + 1, patch };
  }

  if (strategy === "fastest") {
    const rows = pool.map((row) => {
      const key = routeKey(row.route);
      return { ...row, key, avg: summarizeRoute(telemetry, key).avgLatencyMs };
    });
    const probes: Record<string, number> = { ...(state.probes ?? {}) };
    for (const row of rows) {
      probes[row.key] = Math.min((probes[row.key] ?? 0) + 1, FASTEST_PROBE_EVERY);
    }
    const measured = rows.filter((row) => row.avg !== null) as Array<(typeof rows)[number] & { avg: number }>;
    let pick: (typeof rows)[number];
    if (measured.length === 0) {
      // 一条都没测过：按列表顺序试，第一条的回复就会给出样本。
      pick = rows[0];
    } else {
      // 相差不到一成的算一样快，保持列表顺序 —— 不为几十毫秒来回跳。
      const best = Math.min(...measured.map((row) => row.avg));
      const alike = measured.filter((row) => row.avg <= best * FASTEST_ALIKE_RATIO);
      // 没测过的路不能永远排在后面（那样永远不会得到测量）；到探测轮次就让它一次。
      const probing = rows.filter(
        (row) => row.avg === null && (probes[row.key] ?? 0) >= FASTEST_PROBE_EVERY,
      );
      pick = probing[0] ?? alike[0] ?? measured[0];
    }
    probes[pick.key] = 0;
    return { route: pick.route, index: pick.i + 1, patch: { probes, tried: [...tried] } };
  }

  if (strategy === "rotate") {
    const start = state.rotation ?? 0;
    for (let off = 0; off < chain.length; off += 1) {
      const i = (start + off) % chain.length;
      if (!eligible(chain[i])) continue;
      return {
        route: chain[i],
        index: i + 1,
        patch: { rotation: (i + 1) % chain.length, tried: [...tried] },
      };
    }
    return null;
  }

  // ordered：从当前下标往后找，与历史行为完全一致。
  for (let i = index; i < chain.length; i++) {
    if (!eligible(chain[i])) continue;
    return { route: chain[i], index: i + 1, patch: {} };
  }
  return null;
}

function isContextOverflowText(lower: string): boolean {
  return (
    lower.includes("context length") ||
    lower.includes("context window") ||
    lower.includes("context_length_exceeded") ||
    lower.includes("maximum context") ||
    lower.includes("too many tokens") ||
    lower.includes("prompt is too long") ||
    lower.includes("input is too long") ||
    (lower.includes("token") && lower.includes("exceed"))
  );
}

function isBillingText(lower: string): boolean {
  return (
    lower.includes("insufficient_quota") ||
    lower.includes("quota exceeded") ||
    lower.includes("out of budget") ||
    lower.includes("billing") ||
    lower.includes("payment required") ||
    lower.includes("credit balance") ||
    lower.includes("subscription_sharing_usage_limit")
  );
}

function isAuthText(lower: string): boolean {
  return (
    lower.includes("invalid api key") ||
    lower.includes("invalid_api_key") ||
    lower.includes("incorrect api key") ||
    lower.includes("authentication") ||
    lower.includes("unauthorized") ||
    lower.includes("permission denied") ||
    /\b401\b/.test(lower) ||
    /\b403\b/.test(lower)
  );
}

function isContentPolicyText(lower: string): boolean {
  return (
    lower.includes("content_policy") ||
    lower.includes("content policy") ||
    lower.includes("content filter") ||
    lower.includes("safety") ||
    lower.includes("moderation")
  );
}

function isRateLimitText(lower: string): boolean {
  return (
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("too many requests") ||
    /\b429\b/.test(lower)
  );
}

function isTransientText(lower: string): boolean {
  return (
    lower.includes("overloaded") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("econnreset") ||
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("enetunreach") ||
    lower.includes("ehostunreach") ||
    lower.includes("fetch failed") ||
    lower.includes("network") ||
    lower.includes("socket hang up") ||
    lower.includes("bad gateway") ||
    lower.includes("service unavailable") ||
    lower.includes("internal server error") ||
    /\b(?:500|502|503|504)\b/.test(lower)
  );
}

function parseRetryAfterSeconds(text: string): number | undefined {
  const sec = text.match(/retry[- ]after[^0-9]{0,12}(\d+(?:\.\d+)?)\s*s/i);
  if (sec) return Number(sec[1]);
  const bare = text.match(/retry[- ]after[^0-9]{0,8}(\d+)/i);
  if (bare) return Number(bare[1]);
  const ms = text.match(/(\d+(?:\.\d+)?)\s*ms/i);
  if (ms && /retry|reset|rate/i.test(text)) return Number(ms[1]) / 1000;
  return undefined;
}
