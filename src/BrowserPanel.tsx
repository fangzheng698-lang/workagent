/**
 * BrowserPanel —— 右侧内嵌浏览器面板（豆包风格视觉重构）。
 *
 * 这是 cortex_browser_* 的画面，不是外部 Chrome。外部窗口由
 * cortex_chrome_* 单独拉起，不画在这个面板里，登录态也不共享。
 *
 * ## 布局（对齐豆包浏览器截图的要点）
 *
 *   · tab 行：胶囊 tab（favicon 点 + 标题 + hover 才出现的 ×）、
 *     末尾一个圆形 + 新开 tab 按钮，行高 44、无下边框分隔——
 *     tab 和工具栏之间靠背景明度差分层，不靠线；
 *   · 工具行：前进/后退/刷新三个圆形 ghost 按钮居左，
 *     地址栏占中间（浅灰胶囊、聚焦白底描边），右侧接管/弹出/收起；
 *   · 页面区：native WebContentsView 只对位这一块（控制条永远可见可点）；
 *   · 状态条：只保留域名 + agent 状态，10.5px 弱化。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Grip, Loader2, PanelRightClose, RotateCw, X } from "lucide-react";
import type { usePiRuntime } from "./usePiRuntime";
import type { BrowserTabSummary } from "./bridge";

type Rt = ReturnType<typeof usePiRuntime>;

interface BrowserPanelProps {
  rt: Rt;
  threadId: string;
  /** 面板是否展开（收起时通知主进程清掉 rect）。 */
  open: boolean;
  /** 嵌在右侧栏里时不再画自己的左边框，关闭交给栏头标签。 */
  embedded?: boolean;
  onClose: () => void;
}

/**
 * 地址栏输入归一。
 *
 * 没写协议的按 https 补上，和主进程 normalizeBrowserUrl 同一口径。
 * 这里先补，是为了回车后栏里立刻变成可打开的地址，而不是等失败再猜。
 */
function normalizeAddress(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  return `https://${value}`;
}

const HOST_OF = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url.slice(0, 60);
  }
};

/** favicon 色（无网络请求：按 host 哈希取一组柔和底色 + 首字母）。 */
const FAVICOLORS = ["#60a5fa", "#34d399", "#f472b6", "#fbbf24", "#a78bfa", "#fb923c", "#4ade80"];
function faviconOf(url: string): { letter: string; color: string } {
  const host = HOST_OF(url);
  let h = 0;
  for (let i = 0; i < host.length; i += 1) h = (h * 31 + host.charCodeAt(i)) >>> 0;
  return { letter: (host[0] ?? "?").toUpperCase(), color: FAVICOLORS[h % FAVICOLORS.length] };
}

/** 胶囊 tab（豆包式：圆角 10、hover 浮出 ×、激活白底浮起）。 */
function TabChip({
  tab,
  active,
  onSelect,
  onClose,
}: {
  tab: BrowserTabSummary;
  active: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  const fav = faviconOf(tab.url);
  return (
    <div
      onClick={onSelect}
      title={`${tab.url}${tab.openerTabId ? "（弹窗）" : ""}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 7,
        height: 32,
        padding: "0 8px 0 10px",
        maxWidth: 180,
        minWidth: 0,
        borderRadius: 10,
        cursor: "pointer",
        fontSize: 12,
        color: active ? "#1f2937" : "#6b7280",
        background: active ? "#ffffff" : "transparent",
        boxShadow: active ? "0 1px 3px rgba(15,23,42,0.08), 0 0 0 1px rgba(15,23,42,0.04)" : "none",
        flexShrink: 0,
        transition: "background 120ms ease",
      }}
    >
      <span
        style={{
          width: 16,
          height: 16,
          borderRadius: 5,
          flexShrink: 0,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 9,
          fontWeight: 600,
          color: "#fff",
          background: fav.color,
        }}
      >
        {tab.loading ? <Loader2 size={10} className="spin" /> : fav.letter}
      </span>
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {tab.title || tab.url}
      </span>
      <button
        type="button"
        aria-label="关闭标签页"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        style={{
          border: 0,
          background: "transparent",
          cursor: "pointer",
          padding: 2,
          borderRadius: 5,
          lineHeight: 0,
          color: "#9ca3af",
          opacity: 0,
          flexShrink: 0,
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.opacity = "1";
          e.currentTarget.style.background = "#f3f4f6";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.opacity = "0";
          e.currentTarget.style.background = "transparent";
        }}
      >
        <X size={12} />
      </button>
    </div>
  );
}

/** 圆形 ghost 工具按钮（豆包式：32px、hover 浅灰底、禁用降透明）。 */
function CircleButton({
  title,
  disabled,
  onClick,
  children,
}: {
  title: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      style={{
        width: 30,
        height: 30,
        borderRadius: 999,
        border: 0,
        background: "transparent",
        color: disabled ? "#d1d5db" : "#4b5563",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: disabled ? "default" : "pointer",
        flexShrink: 0,
        padding: 0,
      }}
      onMouseEnter={(e) => {
        if (!disabled) e.currentTarget.style.background = "#f3f4f6";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "transparent";
      }}
    >
      {children}
    </button>
  );
}

export function BrowserPanel({ rt, threadId, open, embedded, onClose }: BrowserPanelProps) {
  const [tabs, setTabs] = useState<BrowserTabSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [addressDraft, setAddressDraft] = useState("");
  const [busy, setBusy] = useState(false);
  /** 上次打开/导航失败。空表示没失败。轮询成功拿到页面后清掉。 */
  const [openError, setOpenError] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);
  /**
   * native WebContentsView 只对位**页面显示区**（工具行下方的 flex 块）。
   * 若量整个面板容器，view 会盖住 tab 条/地址栏/收起按钮——native 层
   * 在 renderer 之上，被盖住的按钮永远点不到（实测：面板关不掉）。
   */
  const pageAreaRef = useRef<HTMLDivElement | null>(null);

  /** 拉状态：面板打开时 + 每 3 秒轮询（agent 操作会改变 tab 集合）。 */
  const refresh = useCallback(async () => {
    try {
      const state = await rt.browserState(threadId);
      setTabs(state.tabs ?? []);
      setActiveId(state.active?.id ?? null);
      if (state.active) {
        setOpenError("");
        setAddressDraft((d) => (document.activeElement?.id !== "browser-address" ? state.active!.url : d));
      } else if (state.enabled === false) {
        setOpenError("内置浏览器宿主没起来，回车打不开页面");
      }
    } catch (err) {
      setOpenError((err as Error).message || "读不到浏览器状态");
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
      const pageEl = pageAreaRef.current;
      if (!open || !pageEl) {
        void rt.browserRect(null);
        return;
      }
      const rect = pageEl.getBoundingClientRect();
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
    if (pageAreaRef.current) observer.observe(pageAreaRef.current);
    window.addEventListener("resize", report);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", report);
      void rt.browserRect(null);
    };
  }, [rt, open]);

  /**
   * 地址栏回车：有当前 tab 就在里面导航，否则开新 tab。
   *
   * 失败必须写到栏下。以前 `ok: false` 被吞掉，宿主没起来或 URL 被拒时
   * 回车看起来完全没反应。
   */
  const submitAddress = useCallback(async () => {
    const url = normalizeAddress(addressDraft);
    if (!url) return;
    setAddressDraft(url);
    setBusy(true);
    setOpenError("");
    try {
      if (activeId) {
        const nav = await rt.browserNavigate({ threadId, tabId: activeId, url });
        if (!nav.ok) {
          const opened = await rt.browserOpen({ threadId, url });
          if (!opened.ok) {
            setOpenError(opened.error || nav.error || "打不开这个地址");
            return;
          }
        }
      } else {
        const opened = await rt.browserOpen({ threadId, url });
        if (!opened.ok) {
          setOpenError(opened.error || "打不开这个地址");
          return;
        }
      }
      await refresh();
    } catch (err) {
      setOpenError((err as Error).message || "打不开这个地址");
    } finally {
      setBusy(false);
    }
  }, [rt, threadId, activeId, addressDraft, refresh]);

  const navDirection = useCallback(
    async (direction: "back" | "forward" | "reload") => {
      if (!activeId) return;
      setBusy(true);
      try {
        await rt.browserNavigate({ threadId, tabId: activeId, direction });
        await refresh();
      } finally {
        setBusy(false);
      }
    },
    [rt, threadId, activeId, refresh],
  );

  const closeTab = useCallback(
    async (tabId: string) => {
      await rt.browserClose({ threadId, tabId });
      // 豆包语义：关掉最后一个 tab = 收起整个浏览器侧栏
      // （panel 会话内只剩这一个 tab 时，关闭即无页面可显示，留着空壳没有意义）
      if (tabs.length <= 1) {
        onClose();
        await refresh();
        return;
      }
      await refresh();
    },
    [rt, threadId, refresh, tabs.length, onClose],
  );

  const toggleTakeover = useCallback(
    async (tabId: string, held: boolean) => {
      await rt.browserTakeover({ tabId, held });
      await refresh();
    },
    [rt, refresh],
  );

  const active = tabs.find((t) => t.id === activeId) ?? null;
  const agentBusy = active && active.pendingOperations > 0;

  return (
    <div
      ref={containerRef}
      data-testid="browser-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: embedded ? 0 : 340,
        width: "100%",
        background: embedded ? "transparent" : "#f6f7f9",
        borderLeft: embedded ? "0" : "1px solid rgba(15,23,42,0.06)",
      }}
    >
      {/* ── tab 行：胶囊 tab + 新开按钮（豆包式，无下边框，靠明度差分层） ── */}
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 10px 4px", overflowX: "auto" }}>
        {tabs.map((tab) => (
          <TabChip
            key={tab.id}
            tab={tab}
            active={tab.id === activeId}
            onSelect={() => setActiveId(tab.id)}
            onClose={() => void closeTab(tab.id)}
          />
        ))}
        <CircleButton
          title="新开标签页"
          onClick={() => {
            void rt.browserOpen({ threadId, url: "https://www.bing.com" }).then(() => refresh());
          }}
        >
          <span style={{ fontSize: 15, lineHeight: 1 }}>+</span>
        </CircleButton>
        <span style={{ flex: 1, minWidth: 8 }} />
        {active ? (
          <CircleButton title="接管此 tab（agent 工具将被拒绝）" onClick={() => void toggleTakeover(active.id, true)}>
            <Grip size={15} />
          </CircleButton>
        ) : null}
        {embedded ? null : (
          <CircleButton title="收起面板" onClick={onClose}>
            <PanelRightClose size={16} />
          </CircleButton>
        )}
      </div>

      {/* ── 工具行：导航按钮 + 地址栏胶囊 ── */}
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 10px 8px" }}>
        <CircleButton title="后退" disabled={busy || !activeId} onClick={() => void navDirection("back")}>
          <ChevronLeft size={17} />
        </CircleButton>
        <CircleButton title="前进" disabled={busy || !activeId} onClick={() => void navDirection("forward")}>
          <ChevronRight size={17} />
        </CircleButton>
        <CircleButton title="刷新" disabled={busy || !activeId} onClick={() => void navDirection("reload")}>
          <RotateCw size={14} />
        </CircleButton>
        <input
          id="browser-address"
          value={addressDraft}
          placeholder="搜索或输入网址"
          onChange={(e) => setAddressDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            void submitAddress();
          }}
          style={{
            flex: 1,
            minWidth: 0,
            height: 32,
            fontSize: 12.5,
            padding: "0 14px",
            borderRadius: 999,
            border: "1px solid rgba(15,23,42,0.07)",
            background: active ? "#ffffff" : "#eceef1",
            color: "#374151",
            outline: "none",
          }}
          onFocus={(e) => {
            e.currentTarget.style.borderColor = "rgba(59,130,246,0.5)";
            e.currentTarget.style.background = "#fff";
          }}
          onBlur={(e) => {
            e.currentTarget.style.borderColor = "rgba(15,23,42,0.07)";
            if (!active) e.currentTarget.style.background = "#eceef1";
          }}
        />
        {agentBusy ? (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, color: "#b45309", flexShrink: 0 }}>
            <Loader2 size={12} className="spin" />
            agent 操作中
          </span>
        ) : null}
      </div>
      {openError ? (
        <div role="alert" style={{ padding: "0 14px 6px", fontSize: 11.5, color: "#b45309", lineHeight: 1.4 }}>
          {openError}
        </div>
      ) : null}

      {/* ── 页面显示区：native view 对位这里 ── */}
      <div
        ref={pageAreaRef}
        style={{
          flex: 1,
          position: "relative",
          background: "#fff",
          borderTop: "1px solid rgba(15,23,42,0.06)",
        }}
      >
        {tabs.length === 0 ? (
          <div
            style={{
              height: "100%",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              color: "#9ca3af",
            }}
          >
            <div
              style={{
                width: 44,
                height: 44,
                borderRadius: 12,
                background: "#f3f4f6",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                marginBottom: 4,
              }}
            >
              <Grip size={20} color="#c7ccd4" />
            </div>
            <div style={{ fontSize: 13, color: "#6b7280" }}>在上方输入网址，打开一个页面</div>
            <div style={{ fontSize: 11.5 }}>
              agent 也可以用 <code style={{ background: "#f3f4f6", padding: "1px 5px", borderRadius: 4 }}>cortex_browser_open</code> 自己打开
            </div>
          </div>
        ) : null}
      </div>

      {/* ── 状态条：域名 + URL（弱化） ── */}
      {active ? (
        <div
          style={{
            padding: "4px 12px",
            fontSize: 10.5,
            color: "#9ca3af",
            borderTop: "1px solid rgba(15,23,42,0.05)",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            background: "#fbfbfc",
          }}
        >
          {HOST_OF(active.url)} · {active.url}
        </div>
      ) : null}
    </div>
  );
}
