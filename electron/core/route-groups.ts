/**
 * 路由组（L1）：把用户配过的模型编成命名组，失败时按策略选下一条。
 *
 * ## 这一层做什么、不做什么
 *
 * 借鉴 magpie 的路由组，但只取「可靠性路由」这一半：
 *   · 主路仍是用户当前选中的模型，会话钉住语义完全不动；
 *   · 组内成员只在**失败换路**时参与选择，不在每轮开头换主模型
 *     （那会让界面显示 A、实际请求 B，正是 session-model.ts 禁止的串号）；
 *   · 意图路由、额度感知、缓存亲和属于 L2/L3，这里刻意不做。
 *
 * 五组模板对应 magpie 的静态模板（后两组是 L2）：
 *   never-stuck  ≈ ordered    永不卡住
 *   spread-evenly≈ rotate     均匀分担
 *   balanced-use ≈ least-used 最省优先（按本会话换路次数）
 *   least-called ≈ usage      调用最少（按真实回复次数）
 *   fastest-first≈ fastest    响应最快（按实测回复耗时）
 *
 * 「便宜/强」的判定需要价格元数据，Cortex 的 CustomModel 没有这个字段；
 * 与其按模型名硬猜强弱（magpie 明确避免的做法），不提供 smart 模板。
 *
 * 纯逻辑，不碰 SDK、不碰磁盘。
 */

import { type ModelRouteRef, type RouteStrategy, routeKey } from "./model-route.js";

export { type RouteStrategy } from "./model-route.js";

export const ROUTE_STRATEGIES: readonly RouteStrategy[] = [
  "ordered", "rotate", "least-used", "usage", "fastest",
];

/** 一组最多 8 个成员，与 fallbackChain 的 MAX_CHAIN 对齐。 */
export const MAX_ROUTE_MEMBERS = 8;
/** 用户最多存 8 个组，防止模板一键添加把配置撑爆。 */
export const MAX_ROUTE_GROUPS = 8;

export interface RouteGroup {
  id: string;
  name: string;
  strategy: RouteStrategy;
  /** 有序成员，不含主路；主路由 gateway/会话覆盖单独决定。 */
  members: ModelRouteRef[];
  enabled: boolean;
  template?: string;
}

export interface ModelLike extends ModelRouteRef {
  name?: string;
}

export interface RouteGroupTemplate {
  kind: string;
  name: string;
  description: string;
  group: RouteGroup | null;
  /** 生成不了时说明缺什么，UI 据此置灰并给出原因。 */
  need?: "models";
}

function dedupe(models: readonly ModelLike[], selected?: ModelRouteRef): ModelRouteRef[] {
  const seen = new Set<string>();
  if (selected) seen.add(routeKey(selected));
  const out: ModelRouteRef[] = [];
  for (const m of models ?? []) {
    const providerId = String(m?.providerId ?? "").trim();
    const model = String(m?.model ?? "").trim();
    if (!providerId || !model) continue;
    const route = { providerId, model };
    const key = routeKey(route);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(route);
    if (out.length >= MAX_ROUTE_MEMBERS) break;
  }
  return out;
}

function make(
  kind: string,
  name: string,
  description: string,
  strategy: RouteStrategy,
  models: readonly ModelLike[],
  selected?: ModelRouteRef,
): RouteGroupTemplate {
  const members = dedupe(models, selected);
  if (members.length === 0) return { kind, name, description, group: null, need: "models" };
  return {
    kind, name, description,
    group: { id: kind, name, strategy, members, enabled: true, template: kind },
  };
}

/** 从用户已配模型生成模板。成员只取「不是当前主路」的端点，不凭名字猜强弱。 */
export function buildRouteGroupTemplates(
  models: readonly ModelLike[],
  selected?: ModelRouteRef,
): RouteGroupTemplate[] {
  return [
    make("never-stuck", "永不卡住", "主路失败时按你配的顺序依次换路，直到有一条能答。",
      "ordered", models, selected),
    make("spread-evenly", "均匀分担", "失败后从上次换到的下一位开始找，备用机会轮着来。",
      "rotate", models, selected),
    make("balanced-use", "最省优先", "失败后优先选换路次数最少的那条，把机会摊平。",
      "least-used", models, selected),
    make("least-called", "调用最少", "失败后优先换到本会话真实回复次数最少的端点。",
      "usage", models, selected),
    make("fastest-first", "响应最快", "失败后优先换到实测回复最快的端点；没测过的轮流探测。",
      "fastest", models, selected),
  ];
}

/** 清洗用户编辑过的组。坏数据宁可丢掉，不猜。 */
export function sanitizeRouteGroup(raw: unknown, selected?: ModelRouteRef): RouteGroup | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const id = String(rec.id ?? "").trim();
  const name = String(rec.name ?? "").trim();
  if (!id || !name) return null;
  const strategy = String(rec.strategy ?? "") as RouteStrategy;
  if (!ROUTE_STRATEGIES.includes(strategy)) return null;
  const members = dedupe(Array.isArray(rec.members) ? rec.members as ModelLike[] : [], selected);
  if (members.length === 0) return null;
  const template = typeof rec.template === "string" ? rec.template : undefined;
  return {
    id, name, strategy, members,
    enabled: rec.enabled !== false,
    ...(template ? { template } : {}),
  };
}

export function sanitizeRouteGroups(
  raw: unknown,
  selected?: ModelRouteRef,
): RouteGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: RouteGroup[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    const g = sanitizeRouteGroup(item, selected);
    if (!g || ids.has(g.id)) continue;
    ids.add(g.id);
    out.push(g);
    if (out.length >= MAX_ROUTE_GROUPS) break;
  }
  return out;
}

/** 当前生效组；关闭或找不到都返回 null（不是回退到第一组）。 */
export function activeRouteGroup(
  groups: readonly RouteGroup[],
  activeId: string | undefined | null,
): RouteGroup | null {
  const id = String(activeId ?? "").trim();
  if (!id) return null;
  const hit = groups.find((g) => g.id === id);
  return hit?.enabled ? hit : null;
}

/** 组 → 备用链。组的 enabled 由 activeRouteGroup 判定，这里只做投影。 */
export function groupFallbackChain(group: RouteGroup | null, selected?: ModelRouteRef): ModelRouteRef[] {
  if (!group?.enabled) return [];
  return dedupe(group.members, selected);
}

export interface RouteProjectionInput {
  gateway?: { providerId: string; model: string } | null;
  fallbackChain?: readonly ModelRouteRef[];
  routeGroups?: readonly RouteGroup[];
  activeRouteGroupId?: string | null;
}

/**
 * 设置 → 运行时投影：生效组优先，没有则用旧的 fallbackChain。
 * 只产出「备用链 + 策略」，主路由调用方自己决定 —— 不碰会话钉住语义。
 */
export function resolveRouteProjection(input: RouteProjectionInput): {
  chain: ModelRouteRef[];
  strategy: RouteStrategy;
} {
  const selected = input.gateway
    ? { providerId: input.gateway.providerId, model: input.gateway.model }
    : undefined;
  const group = activeRouteGroup(input.routeGroups ?? [], input.activeRouteGroupId);
  if (group) return { chain: groupFallbackChain(group, selected), strategy: group.strategy };
  return {
    chain: (input.fallbackChain ?? []).map((r) => ({ providerId: r.providerId, model: r.model })),
    strategy: "ordered",
  };
}
