/**
 * 对话区右缘导航的纯逻辑。
 *
 * 这里列的是**当前这一条会话里的用户消息**，不是别的会话。
 *
 * 2026-11-03 用户截图：右缘出现 `mode-179…`、别的会话标题。那是把全部
 * 会话列表挂进了正在看的窗口，等于把别的对话内容展示在当前窗口里。
 * 侧栏已经负责切会话。右缘只回答「我在这条对话里说过什么」。
 *
 * 助手回复不进这条列表。点一条滚到那句用户消息，不切会话。
 */

export interface TurnNavBlock {
  id: string;
  kind: string;
  text?: string;
}

export interface TurnNavItem {
  id: string;
  label: string;
  active: boolean;
}

/** 展开面板最多列这么多。再多就滚动，不把主区盖满。 */
export const HISTORY_NAV_LIMIT = 24;

/**
 * 右缘横线不是装饰。当前会话的用户消息不够多时整条导航不挂。
 *
 * 用户口径（2026-11-03）：超过 10 条才展示。10 条及以下右缘空着。
 */
export const HISTORY_NAV_MIN = 11;

export function historyNavVisible(count: number): boolean {
  return count >= HISTORY_NAV_MIN;
}

/** 一条用户消息在右缘上的短标题。空消息不列。 */
export function turnNavLabel(text: string | undefined, limit = 48): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit).trimEnd()}…`;
}

/**
 * 当前会话的用户消息大纲。
 *
 * 只认 `kind === "user"`。助手、工具、思考都不进。
 * 顺序跟对话一致：旧的在上，新的在下。最后一条标成当前。
 * 超过 limit 时留最近的，不把最早的挤掉当前句。
 */
export function buildTurnNav(
  blocks: TurnNavBlock[],
  opts: { limit?: number } = {},
): TurnNavItem[] {
  const limit = opts.limit ?? HISTORY_NAV_LIMIT;
  const users = blocks.flatMap((b) => {
    if (b.kind !== "user") return [];
    const label = turnNavLabel(b.text);
    if (!label || !b.id) return [];
    return [{ id: b.id, label, active: false }];
  });
  const shown = users.slice(Math.max(0, users.length - Math.max(0, limit)));
  if (shown.length > 0) shown[shown.length - 1].active = true;
  return shown;
}
