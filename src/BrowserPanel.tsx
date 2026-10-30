/**
 * BrowserPanel —— 右侧内嵌浏览器面板（ADR-0011 P1 收尾）。
 *
 * ## 职责与边界
 *
 * 面板只是**控制壳**：tab 条 + 地址栏 + 状态条 + 接管按钮。页面本体是
 * 主进程的 WebContentsView（native，层级在 renderer 之上），面板通过
 * `browserRect` 把自己量出的区域告知主进程，主进程对位 view 的 bounds。
 * 视觉"洞"的位置就是页面显示的位置。
 *
 * ## 量取与对位
 *
 * ResizeObserver 监听容器尺寸变化（含面板收起 → 高度 0）→
 * getBoundingClientRect → 换算窗口内容区坐标 → browserRect(rect)。
 * 收起时传 null，主进程把 view 移出面板区。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { usePiRuntime } from "./usePiRuntime";
import type { BrowserTabSummary } from "./bridge";

type Rt = ReturnType<typeof usePiRuntime>;

interface BrowserPanelProps {
  rt: Rt;
  threadId: string;
  /** 面板是否展开（收起时通知主进程清掉 rect）。 */
  open: boolean;
  onClose: () => void;
}

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname === "/" ? "" : u.pathname.slice(0, 40)}`;
  } catch {
    return url.slice(0, 60);
  }
}

export function BrowserPanel({ rt, threadId, open, onClose }: BrowserPanelProps) {
  const [tabs, setTabs] = useState<BrowserTabSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [addressDraft, setAddressDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  /** 拉状态：面板打开时 + 每 3 秒轮询（agent 操作会改变 tab 集合）。 */
  const refresh = useCallback(async () => {
    try {
      const state = await rt.browserState(threadId);
      setTabs(state.tabs ?? []);
      setActiveId(state.active?.id ?? null);
      if (state.active) setAddressDraft((d) => (document.activeElement?.id !== "browser-address" ? state.active!.url : d));
    } catch {
      /* 主进程未就绪（浏览器关闭）时保持静默 */
    }
  }, [rt, threadId]);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [open, refresh]);

  /* ── 区域量取与对位（面板的生命线） ── */
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const report = () => {
      if (!open) {
        void rt.browserRect(null);
        return;
      }
      const rect = el.getBoundingClientRect();
      // 面板自身是 renderer 布局的一部分；内容区坐标 = 视口坐标（无滚动偏移）
      void rt.browserRect({
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    window.addEventListener("resize", report);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", report);
      void rt.browserRect(null);
    };
  }, [rt, open]);

  const openUrl = useCallback(async () => {
    if (!addressDraft.trim()) return;
    setBusy(true);
    try {
      await rt.browserOpen({ threadId, url: addressDraft.trim() });
      await refresh();
    } finally {
      setBusy(false);
    }
  }, [rt, threadId, addressDraft, refresh]);

  /** 地址栏回车：有 active tab 时在当前 tab 导航（host.navigate），否则开新 tab。 */
  const navigateActive = useCallback(async () => {
    if (!addressDraft.trim()) return;
    setBusy(true);
    try {
      if (activeId) {
        const res = await rt.browserNavigate({ threadId, tabId: activeId, url: addressDraft.trim() });
        if (!res.ok) await rt.browserOpen({ threadId, url: addressDraft.trim() }); // tab 已关等场景兜底
      } else {
        await rt.browserOpen({ threadId, url: addressDraft.trim() });
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  }, [rt, threadId, activeId, addressDraft, refresh]);

  /** 前进/后退/刷新（当前 tab）。 */
  const navDirection = useCallback(async (direction: "back" | "forward" | "reload") => {
    if (!activeId) return;
    setBusy(true);
    try {
      await rt.browserNavigate({ threadId, tabId: activeId, direction });
      await refresh();
    } finally {
      setBusy(false);
    }
  }, [rt, threadId, activeId, refresh]);

  const closeTab = useCallback(async (tabId: string) => {
    await rt.browserClose({ threadId, tabId });
    await refresh();
  }, [rt, threadId, refresh]);

  const toggleTakeover = useCallback(async (tabId: string, held: boolean) => {
    await rt.browserTakeover({ tabId, held });
    await refresh();
  }, [rt, refresh]);

  const active = tabs.find((t) => t.id === activeId) ?? null;

  return (
    <div
      ref={containerRef}
      data-testid="browser-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 320,
        borderLeft: "1px solid rgba(0,0,0,0.08)",
        background: "var(--bg-panel, #f7f8fa)",
      }}
    >
      {/* 头部：标题 + 收起 */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderBottom: "1px solid rgba(0,0,0,0.06)" }}>
        <strong style={{ fontSize: 12 }}>内置浏览器</strong>
        {active?.loading ? <span style={{ fontSize: 11, color: "#888" }}>加载中…</span> : null}
        {active && active.pendingOperations > 0 ? (
          <span style={{ fontSize: 11, color: "#b58900" }}>agent 操作中…</span>
        ) : null}
        <span style={{ flex: 1 }} />
        {active ? (
          <button
            type="button"
            title={active.id ? "接管此 tab（agent 工具将被拒绝）" : ""}
            onClick={() => active && void toggleTakeover(active.id, true)}
            style={{ fontSize: 11, padding: "2px 8px" }}
          >
            接管
          </button>
        ) : null}
        <button type="button" onClick={onClose} style={{ fontSize: 11, padding: "2px 8px" }}>
          收起
        </button>
      </div>

      {/* tab 条 */}
      {tabs.length > 0 ? (
        <div style={{ display: "flex", gap: 4, overflowX: "auto", padding: "4px 8px", borderBottom: "1px solid rgba(0,0,0,0.06)" }}>
          {tabs.map((tab) => (
            <span
              key={tab.id}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                padding: "2px 8px",
                borderRadius: 6,
                cursor: "pointer",
                background: tab.id === activeId ? "rgba(59,130,246,0.15)" : "transparent",
                border: tab.id === activeId ? "1px solid rgba(59,130,246,0.4)" : "1px solid transparent",
                whiteSpace: "nowrap",
              }}
              onClick={() => setActiveId(tab.id)}
              title={`${tab.url}${tab.openerTabId ? "（弹窗）" : ""}`}
            >
              {tab.popup ? "↗ " : ""}
              {tab.title || shortUrl(tab.url)}
              <button
                type="button"
                aria-label="关闭标签页"
                style={{ border: "none", background: "none", cursor: "pointer", padding: 0, lineHeight: 1 }}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(tab.id);
                }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {/* 地址栏 */}
      <div style={{ display: "flex", gap: 6, padding: "6px 10px", borderBottom: "1px solid rgba(0,0,0,0.06)" }}>
        <input
          id="browser-address"
          value={addressDraft}
          placeholder="输入网址（https://…）"
          onChange={(e) => setAddressDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void (activeId ? navigateActive() : openUrl());
          }}
          style={{ flex: 1, fontSize: 12, padding: "4px 8px", borderRadius: 6, border: "1px solid rgba(0,0,0,0.12)" }}
        />
        {activeId ? (
          <>
            <button type="button" title="后退" disabled={busy} onClick={() => void navDirection("back")} style={{ fontSize: 12, padding: "2px 8px" }}>‹</button>
            <button type="button" title="前进" disabled={busy} onClick={() => void navDirection("forward")} style={{ fontSize: 12, padding: "2px 8px" }}>›</button>
            <button type="button" title="刷新" disabled={busy} onClick={() => void navDirection("reload")} style={{ fontSize: 12, padding: "2px 8px" }}>⟳</button>
          </>
        ) : null}
        <button type="button" disabled={busy} onClick={() => void (activeId ? navigateActive() : openUrl())} style={{ fontSize: 12, padding: "2px 10px" }}>
          {tabs.length ? "前往" : "打开"}
        </button>
      </div>

      {/* 页面显示区：native WebContentsView 对位到这里（面板背景就是"洞"的边框） */}
      <div style={{ flex: 1, position: "relative", background: "transparent" }}>
        {tabs.length === 0 ? (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", color: "#9aa1ab", fontSize: 12, flexDirection: "column", gap: 6 }}>
            <span>在地址栏输入网址打开页面</span>
            <span style={{ fontSize: 11 }}>agent 也可以用 cortex_browser_open 自己打开</span>
          </div>
        ) : null}
        {/* active tab 的页面由 native view 渲染在这块区域之上 */}
      </div>

      {/* 状态条 */}
      {active ? (
        <div style={{ padding: "3px 10px", fontSize: 10, color: "#8b9199", borderTop: "1px solid rgba(0,0,0,0.05)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {active.url}
        </div>
      ) : null}
    </div>
  );
}
