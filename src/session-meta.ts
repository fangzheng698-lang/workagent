/**
 * 会话元数据：固定（pin）与归档（archive）。
 *
 * ## 为什么是客户端元数据，不动会话数据
 *
 * 会话是磁盘上的真实目录（消息、文件、trace 都在里面）。pin/archive 是
 * **视图层的组织动作**，不是数据操作：
 *
 *   · pin     —— 只是排序权重，钉在列表顶部
 *   · archive —— 只是默认隐藏，数据一个字节都不动
 *
 * 把这两种动作做进后端（改目录、加标记文件）意味着：归档要把会话搬去
 * 别的目录（恢复时再搬回来），中途任何一步失败，用户会话就散了。
 * 客户端元数据没有这个风险——最坏情况是元数据丢了，会话还在老位置。
 *
 * ## 两条规则
 *
 * 1. **不能归档当前会话**。归档后它从列表消失，而用户还在里面打字——
 *    下一次发送会发到一个"不存在"的会话上。要么拒绝（选这个），要么
 *    先帮他切走（替他做决定更糟）。
 * 2. **归档不是删除**。归档区可见、可一键恢复、有计数。静默隐藏会让
 *    用户以为会话丢了。
 */

export interface SessionMeta {
  /** 固定的会话 id（数组即集合；顺序不参与排序，见 orderConversations）。 */
  pinned: string[];
  /** 归档的会话 id。 */
  archived: string[];
  /**
   * 会话 → 专家 id。普通对话不记（回落 coding 底座）；用户在会话里
   * 切过专家才记。切会话时据此自动应用该会话的专家——与 qclaw 一致：
   * 每个会话卡有自己的专家身份，不是全局一刀切。
   */
  agents: Record<string, string>;
}

export const EMPTY_META: SessionMeta = { pinned: [], archived: [], agents: {} };

/** 会话专家的缺省：普通对话走 Cortex 编码底座。 */
export const BASE_AGENT_ID = "coding";

export function isPinned(meta: SessionMeta, id: string): boolean {
  return meta.pinned.includes(id);
}

export function isArchived(meta: SessionMeta, id: string): boolean {
  return meta.archived.includes(id);
}

export function togglePin(meta: SessionMeta, id: string): SessionMeta {
  return {
    ...meta,
    pinned: meta.pinned.includes(id) ? meta.pinned.filter((x) => x !== id) : [...meta.pinned, id],
  };
}

/**
 * 归档。当前会话拒绝——见规则 1。
 * 拒绝时返回原 meta 与原因，由调用方提示；不静默失败。
 */
export function archiveSession(
  meta: SessionMeta,
  id: string,
  activeId: string,
): { meta: SessionMeta; ok: boolean; reason?: string } {
  if (id === activeId) {
    return { meta, ok: false, reason: "先切换到其他会话，再归档这一个" };
  }
  if (meta.archived.includes(id)) return { meta, ok: true };
  return {
    meta: {
      pinned: meta.pinned.filter((x) => x !== id),
      archived: [...meta.archived, id],
      agents: meta.agents ?? {},
    },
    ok: true,
  };
}

/** 取消归档。固定状态不恢复——归档时清掉 pin 是有意的（回来时按最近活动排，而不是钉在顶部）。 */
export function unarchiveSession(meta: SessionMeta, id: string): SessionMeta {
  return { ...meta, archived: meta.archived.filter((x) => x !== id), agents: meta.agents ?? {} };
}

/**
 * 读会话绑定的专家。未记录 → 底座（coding）。
 * agents 里存的 id 可能已失效（预设被删），调用方要按当前专家表校验。
 */
export function agentOfConversation(meta: SessionMeta, id: string): string {
  return meta.agents[id] || BASE_AGENT_ID;
}

/** 记住会话的专家。切专家即写——这个会话从此就用这个专家打开。 */
export function setConversationAgent(meta: SessionMeta, id: string, agentId: string): SessionMeta {
  if (agentOfConversation(meta, id) === agentId) return meta;
  return { ...meta, agents: { ...meta.agents, [id]: agentId } };
}

export interface OrderableConv {
  id: string;
  updatedAt: string;
  activity?: "running" | "confirming" | "done";
}

/**
 * 侧栏四段互斥：运行中 / 置顶 / 项目 / 最近，同一条会话只出现一次。
 *
 * 置顶是视图动作，不是项目归属。钉在项目里的会话如果还留在项目展开里，
 * 侧栏会同时出现两行——删一行另一行还在，用户会以为没删掉。
 *
 * 运行中同理。曾经把它做成横切副本（原分组里还留一行），结果「运行中」
 * 和「最近会话」出现两条同名、同高亮、同状态点的行，看起来像两条会话
 * 在同时执行。运行中优先于置顶和归属分组：正在跑的会话只在「运行中」
 * 出现，任务结束后自动回到原来的项目 / 最近位置。
 */
export interface SidebarBuckets<T> {
  /** 正在跑或等确认。按更新时间新的在前，已从下面三段摘走。 */
  live: T[];
  /** 用户钉住的、且没在跑。按更新时间新的在前。归档的不进这里。 */
  pinned: T[];
  /** 项目内、没被钉住、没在跑的。 */
  project: T[];
  /** 未归属项目、没被钉住、没在跑的。 */
  recent: T[];
}

export function isLiveActivity(activity: OrderableConv["activity"]): boolean {
  return activity === "running" || activity === "confirming";
}

/**
 * 把已经按路径分好的会话再切成侧栏区块。
 *
 * 输入顺序不重要：各区块内部自己按更新时间倒序。
 * 优先级 运行中 > 置顶 > 项目归属——一条会话不能同时出现在两段里，
 * 否则侧栏会有两行同名行，删一行另一行还在，状态点也看着像两条在跑。
 */
export function bucketSidebar<T extends OrderableConv>(
  loose: T[],
  projectConvs: T[],
  meta: SessionMeta,
  opts: { showArchived?: boolean } = {},
): SidebarBuckets<T> {
  const pinned = new Set(meta.pinned);
  const archived = new Set(meta.archived);
  const visible = (c: T) => opts.showArchived || !archived.has(c.id);
  const byFresh = (a: T, b: T) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
  const all = [...projectConvs, ...loose].filter(visible);
  const live = all.filter((c) => isLiveActivity(c.activity)).sort(byFresh);
  const liveIds = new Set(live.map((c) => c.id));
  return {
    live,
    pinned: all.filter((c) => pinned.has(c.id) && !liveIds.has(c.id)).sort(byFresh),
    project: projectConvs.filter((c) => visible(c) && !pinned.has(c.id) && !liveIds.has(c.id)),
    recent: loose.filter((c) => visible(c) && !pinned.has(c.id) && !liveIds.has(c.id)),
  };
}

/**
 * 列表排序：**固定的在前，其余按更新时间新的在前**；归档的默认隐藏。
 *
 * 同组内按 updatedAt 而不是按 pin 的先后——"固定的哪个最近活跃哪个
 * 在最上"比"先钉的更上"更符合直觉，也少维护一份顺序状态。
 */
export function orderConversations<T extends OrderableConv>(
  convs: T[],
  meta: SessionMeta,
  opts: { showArchived?: boolean } = {},
): T[] {
  const pinned = new Set(meta.pinned);
  const archived = new Set(meta.archived);
  const visible = convs.filter((c) => opts.showArchived || !archived.has(c.id));
  return [...visible].sort((a, b) => {
    const ra = pinned.has(a.id) ? 0 : 1;
    const rb = pinned.has(b.id) ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
  });
}

/** 归档计数（侧栏"已归档 (N)"开关用）。 */
export function archivedCount(convs: OrderableConv[], meta: SessionMeta): number {
  const archived = new Set(meta.archived);
  return convs.filter((c) => archived.has(c.id)).length;
}

/* ── 持久化 ── */

type Store = Pick<Storage, "getItem" | "setItem">;

/** 键带租户：同一 userData 下切租户时，两边的固定/归档不串味。 */
export const sessionMetaKey = (tenantId: string) => `cortex.sessionMeta.${tenantId || "default"}`;

function sanitize(v: unknown): SessionMeta {
  const arr = (x: unknown): string[] =>
    Array.isArray(x) ? [...new Set(x.filter((s): s is string => typeof s === "string" && s.length > 0))] : [];
  if (!v || typeof v !== "object") return EMPTY_META;
  const o = v as Record<string, unknown>;
  const agents: Record<string, string> = {};
  if (o.agents && typeof o.agents === "object") {
    for (const [k, val] of Object.entries(o.agents as Record<string, unknown>)) {
      if (typeof k === "string" && k && typeof val === "string" && val) agents[k] = val;
    }
  }
  return { pinned: arr(o.pinned), archived: arr(o.archived), agents };
}

export function saveMeta(store: Store, key: string, meta: SessionMeta): void {
  try {
    store.setItem(key, JSON.stringify(meta));
  } catch {
    /* 配额满就只在内存里留 */
  }
}

export function loadMeta(store: Store, key: string): SessionMeta {
  try {
    const raw = store.getItem(key);
    if (!raw) return EMPTY_META;
    return sanitize(JSON.parse(raw));
  } catch {
    return EMPTY_META;
  }
}
