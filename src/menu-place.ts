/**
 * 会话三点菜单的落点。
 *
 * 侧栏只有约 236px，菜单宽 220px。从三点按钮的 right 往右铺，
 * 会盖住右侧对话面板，面板上的按钮就点不到。所以右缘对齐按钮，往左展开。
 *
 * 高度也不能写死。靠下的会话如果继续往下排，菜单会出窗口底边，
 * 「删除会话」出了可视区就点不到。放不下就从按钮上沿往上翻。
 * 窗口本身比菜单矮时贴顶，调用方用 max-height 滚动，不把项裁掉。
 */
export function placeConversationMenu(anchor: {
  right: number;
  top: number;
  bottom: number;
}, menu: { width: number; height: number }, viewport: { width: number; height: number }) {
  const margin = 8;
  const gap = 6;
  const width = menu.width;
  const room = Math.max(0, viewport.height - margin * 2);
  const used = Math.min(menu.height, room);
  const x = Math.max(margin, Math.min(anchor.right - width, viewport.width - width - margin));
  const below = anchor.bottom + gap;
  const y = below + used <= viewport.height - margin
    ? below
    : Math.max(margin, anchor.top - used - gap);
  return { x, y };
}
