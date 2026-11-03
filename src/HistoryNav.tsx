/**
 * 对话区右缘的历史会话导航。
 *
 * 对齐 WorkBuddy `conversation-history-navigation`（2026-11-01 从 asar 抠出）：
 *   · 收起：右缘一排短横线，当前项更深、更实
 *   · 悬停展开：右对齐标题 + 末尾短横线，毛玻璃面板
 *   · 当前项加粗、横线更长；悬停项文字变深、横线略长
 *   · 点一条切到那个会话
 *
 * 不在这里决定「切会话怎么做」——回调交给 App，和侧栏走同一条 switchConversation。
 */
import { useEffect, useRef, useState } from "react";
import { HISTORY_NAV_MIN, type HistoryNavItem } from "./history-nav";

export function HistoryNav({
  items,
  onOpen,
}: {
  items: HistoryNavItem[];
  onOpen: (id: string, projectId: string) => void;
}) {
  /** 默认收起。WorkBuddy 也是进会话后只见横线，悬停才展开标题。 */
  const [open, setOpen] = useState(false);
  const [hoverId, setHoverId] = useState("");
  const closeTimer = useRef<number | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const armClose = () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      setOpen(false);
      setHoverId("");
    }, 160);
  };
  const cancelClose = () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
    setOpen(true);
  };

  useEffect(() => () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
  }, []);

  /** 展开后把当前项滚进视口。列表是绝对定位的，浏览器不会自己做这件事。 */
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>("[data-active='1']");
    el?.scrollIntoView({ block: "nearest" });
  }, [open, items]);

  /** 与 historyNavVisible 同一门槛：超过 10 条才挂。 */
  if (items.length < HISTORY_NAV_MIN) return null;

  /**
   * WorkBuddy 收起态行距 GZ=14，不是把 26px 行高叠死。
   * 中线对齐当前项；当前项不在可见窗里时，以可见窗中线为轴。
   */
  const row = 12;
  const shown = Math.min(items.length, 14);
  const activeAt = items.findIndex((item) => item.active);
  const mid = activeAt >= 0 && activeAt < shown ? activeAt : (shown - 1) / 2;

  return (
    <nav
      className={`history-nav${open ? " open" : ""}`}
      data-history-nav=""
      aria-label="历史会话"
      onMouseEnter={cancelClose}
      onMouseLeave={armClose}
    >
      <div className="history-nav-panel">
        <div className="history-nav-surface" aria-hidden={!open} />
        <div className="history-nav-list" ref={listRef}>
          {items.map((item, i) => (
            <button
              key={item.id}
              type="button"
              className={`history-nav-item${item.active ? " active" : ""}${hoverId === item.id ? " hovered" : ""}`}
              data-history-id={item.id}
              data-active={item.active ? "1" : "0"}
              style={{ ["--hn-y" as string]: open ? "0px" : `${(i - mid) * row}px` }}
              title={item.label}
              onMouseEnter={() => setHoverId(item.id)}
              onMouseLeave={() => setHoverId("")}
              onClick={() => {
                if (item.active) return;
                onOpen(item.id, item.projectId);
                setOpen(false);
              }}
            >
              <span className="history-nav-text">{item.label}</span>
              <span className="history-nav-mark" aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
    </nav>
  );
}
