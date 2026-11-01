/**
 * 右侧历史会话导航的纯逻辑。
 *
 * WorkBuddy 的 conversation-history-navigation：收起时右缘只有一排短横线，
 * 悬停展开成右对齐标题。当前项加粗、横线更长。点一条就切过去。
 *
 * 这里不碰 DOM。门禁可以直接 import 验证「谁出现、谁是当前、空会话怎么收」。
 */

import { conversationListLabel } from "./conversation-label";
import { isArchived, orderConversations, type SessionMeta } from "./session-meta";

export interface HistoryNavConv {
  id: string;
  title?: string;
  updatedAt: string;
  path?: string;
  active?: boolean;
}

export interface HistoryNavItem {
  id: string;
  label: string;
  projectId: string;
  active: boolean;
}

/** 展开面板最多列这么多。再多就滚动，不把主区盖满。 */
export const HISTORY_NAV_LIMIT = 24;

/**
 * WorkBuddy `ConversationHistoryNavigation`：`totalCount >= 5` 才挂。
 *
 * 少于这个数，右缘横线只是装饰，首页和短会话都不该出现。
 */
export const HISTORY_NAV_MIN = 5;

export function historyNavVisible(count: number): boolean {
  return count >= HISTORY_NAV_MIN;
}

/**
 * 右缘列表。
 *
 * 归档默认不进这条窄轨——侧栏已有「已归档」开关，这里再列会和主列表抢注意力。
 * 排序复用侧栏同一套：置顶在前，其余按更新时间新的在前。
 * 当前会话即使标题为空也留下，否则人正在看的那条会从导航里消失。
 */
export function buildHistoryNav(
  convs: HistoryNavConv[],
  meta: SessionMeta,
  opts: { activeId?: string; now?: number; limit?: number } = {},
): HistoryNavItem[] {
  const activeId = opts.activeId ?? "";
  const now = opts.now ?? Date.now();
  const limit = opts.limit ?? HISTORY_NAV_LIMIT;
  const visible = convs.filter((c) => c.id === activeId || !isArchived(meta, c.id));
  const ordered = orderConversations(visible, meta);
  return ordered.slice(0, Math.max(0, limit)).map((c) => ({
    id: c.id,
    label: conversationListLabel(c.id, c.title, now),
    projectId: projectIdOf(c.path),
    active: c.id === activeId || c.active === true,
  }));
}

/** 从会话目录反推项目 id。无项目段则空串（切会话时不带 projectId）。 */
export function projectIdOf(convPath: string | undefined): string {
  const norm = String(convPath ?? "").replace(/\\/g, "/");
  const m = /\/_projects\/([^/]+)\/_conversations\//.exec(norm);
  const id = m?.[1] ?? "";
  if (!id || id === "_conversations") return "";
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return "";
  return id;
}
