import { useEffect, useMemo, useState } from "react";
import {
  Bot, ChevronRight, GitBranch, ListTodo, MessageSquare, MoreHorizontal, PanelLeftClose,
  PanelLeftOpen, PanelRightClose, PanelRightOpen, Plus, RefreshCw, Settings, ShieldCheck,
  Wrench, X, FolderTree, CircleHelp, Plug,
} from "lucide-react";
import type { Page } from "./data";
import { usePiRuntime } from "./usePiRuntime";
import { CortexAvatar } from "./CortexAvatar";
import { Dot, ToolIcon, fmtTime, shortenPath } from "./components";
import ChatPage from "./pages/ChatPage";
import AgentsPage from "./pages/AgentsPage";
import TreePage from "./pages/TreePage";
import TasksPage from "./pages/TasksPage";
import ToolsPage from "./pages/ToolsPage";
import ExtensionsPage from "./pages/ExtensionsPage";
import WorkspacePage from "./pages/WorkspacePage";
import SettingsPage from "./pages/SettingsPage";

/**
 * id 是给自动化用的稳定锚点（e2e 靠 [data-nav] 驱动导航）。
 * 中文 label 是给人看的，会随文案调整 —— 两者不能混用同一个字段。
 */
const NAV: { id: string; label: Page; icon: typeof MessageSquare }[] = [
  { id: "chat", label: "对话", icon: MessageSquare },
  { id: "agents", label: "智能体", icon: Bot },
  { id: "tree", label: "会话树", icon: GitBranch },
  { id: "tasks", label: "任务中心", icon: ListTodo },
  { id: "tools", label: "工具箱", icon: Wrench },
  { id: "extensions", label: "扩展", icon: Plug },
  { id: "workspace", label: "工作区", icon: FolderTree },
  { id: "settings", label: "设置", icon: Settings },
];

export default function App() {
  const [page, setPage] = useState<Page>("对话");
  const [navOpen, setNavOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [toast, setToast] = useState("");
  const [isHome, setIsHome] = useState(true);
  const [busy, setBusy] = useState("");

  const rt = usePiRuntime();

  const notify = (m: string) => {
    setToast(m);
    window.setTimeout(() => setToast(""), 2800);
  };

  /** 启动时拉起 Pi Runtime（真实会话目录 + 真 pi agent）。 */
  useEffect(() => {
    void (async () => {
      const ok = await rt.start();
      /**
       * 有历史就直接进对话页，不要停在欢迎页。
       *
       * 之前的行为：恢复成功、历史也读出来了，但界面停在 isHome=true 的
       * 欢迎页，blocks 一条都不渲染 —— 用户会以为记录丢了（实测踩到）。
       * 判据用"历史里有没有消息"，不用 blocks（blocks 可能还在异步回填中）。
       */
      if (!ok) return;
      const hist = await rt.historyCount();
      if (hist > 0) setIsHome(false);
    })();
    // 只跑一次；身份变化由设置页/侧边栏显式重启
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 落盘的外观偏好：设置里改完、下次启动保持。 */
  const ui = rt.settings?.ui;
  useEffect(() => {
    if (!ui) return;
    setNavOpen(ui.navOpen);
    setInspectorOpen(ui.inspectorOpen);
  }, [ui]);

  const switchConversation = async (id: string) => {
    setBusy(id);
    const ok = await rt.switchConversation(id);
    notify(ok ? `已切换到会话 ${id}` : `切换失败：${rt.error || "未知错误"}`);
    setIsHome(false);
    setBusy("");
  };

  const newConversation = async () => {
    setBusy("new");
    const ok = await rt.newConversation();
    notify(ok ? "已新建会话" : `新建失败：${rt.error || "未知错误"}`);
    setIsHome(true);
    setPage("对话");
    setBusy("");
  };

  const connBadge = useMemo(() => {
    switch (rt.conn) {
      case "ready": return { tone: "green", text: "Cortex 已连接" };
      case "starting": return { tone: "amber", text: "启动中" };
      case "error": return { tone: "red", text: "启动失败" };
      case "unavailable": return { tone: "gray", text: "非 Electron 环境" };
      default: return { tone: "gray", text: "未启动" };
    }
  }, [rt.conn]);

  const ctxPercent = rt.snapshot?.context?.percent ?? rt.ctx?.percent ?? null;
  const bashBlocked = rt.snapshot?.bash === "blocked";
  const compact = rt.settings?.ui.compact ?? false;

  /** 会话沉淀统计：从真实 blocks/trace 里算，不是编的数字。 */
  const deposit = useMemo(() => {
    const userMsgs = rt.blocks.filter((b) => b.kind === "user");
    const toolCalls = rt.blocks.filter((b) => b.kind === "tool" && b.call);
    const toolOk = toolCalls.filter((b) => b.call!.phase === "ok" && !b.call!.blocked).length;
    const writtenFiles = new Set<string>();
    for (const b of toolCalls) {
      const c = b.call!;
      if ((c.tool === "write" || c.tool === "edit") && typeof c.arg === "string" && c.arg.trim()) {
        // arg 形如 "path=<相对路径>" 或裸路径，取末段做展示
        writtenFiles.add(c.arg.trim().split(/\s+/).pop() as string);
      }
    }
    const firstUser = userMsgs[0]?.text ?? "";
    return {
      topic: firstUser ? (firstUser.length > 42 ? `${firstUser.slice(0, 42)}…` : firstUser) : "",
      userCount: userMsgs.length,
      assistantCount: rt.blocks.filter((b) => b.kind === "assistant").length,
      toolTotal: toolCalls.length,
      toolOk,
      files: [...writtenFiles].slice(0, 4),
      traceCount: rt.snapshot?.trace.count ?? 0,
    };
  }, [rt.blocks, rt.snapshot]);

  const activePreset = rt.settings?.agents.find((a) => a.id === rt.activePresetId);

  return (
    <div className={`app-shell ${compact ? "compact" : ""}`}>
      {/* ══════ 左侧栏 ══════ */}
      <aside className={`sidebar ${navOpen ? "" : "collapsed"}`}>
        <div className="brand-row">
          <div className="brand-mark">C</div>
          {navOpen && (
            <div>
              <div className="brand-name">Cortex</div>
              <div className="brand-sub">你的 AI 生产力伙伴</div>
            </div>
          )}
          <button className="icon-button collapse-button" title={navOpen ? "收起" : "展开"}
            onClick={() => setNavOpen(!navOpen)}>
            {navOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
          </button>
        </div>

        <nav className="nav-list">
          {NAV.map(({ id, label, icon: Icon }) => (
            <button key={id} data-nav={id} className={`nav-item ${page === label ? "active" : ""}`}
              title={label}
              onClick={() => {
                /**
                 * 「对话」是唯一有"回到起点"语义的入口：再点一次回到欢迎页
                 * 开新对话。这样侧栏就不需要单独一个"新建对话"按钮 ——
                 * 之前两个入口并排（新建对话 / 对话），语义重叠，用户会困惑。
                 */
                if (label === "对话" && page === "对话") setIsHome(true);
                setPage(label);
              }}>
              {/* 图标包在圆角底座里 —— 对照设计稿的图标风格（浅蓝方块 + 蓝色线性图标） */}
              <span className="nav-ic"><Icon size={15} /></span>
              {navOpen && <span>{label}</span>}
              {navOpen && label === "任务中心" && rt.snapshot?.stats?.toolCalls ? (
                <span className="nav-count">{rt.snapshot.stats.toolCalls}</span>
              ) : null}
            </button>
          ))}
        </nav>

        {navOpen && (
          <>
            <div className="section-label">
              最近会话
              <button className="icon-button" title="新建会话" onClick={() => void newConversation()}>
                <Plus size={14} />
              </button>
              <MoreHorizontal size={15} />
            </div>

            {rt.conversations.length === 0 ? (
              <div className="recent-empty">
                {rt.conn === "ready" ? "这个租户还没有会话目录" : "运行时未就绪，读不到会话"}
              </div>
            ) : (
              rt.conversations.slice(0, 12).map((c) => (
                <button key={c.id}
                  className={`recent-item ${c.active ? "selected" : ""} ${busy === c.id ? "busy" : ""}`}
                  title={c.path}
                  onClick={() => void switchConversation(c.id)}>
                  <MessageSquare size={15} />
                  <span>{c.id}</span>
                  <small>{c.files} 个文件</small>
                </button>
              ))
            )}

            <div className="sidebar-spacer" />
            <div className="profile">
              <div className="avatar">TE</div>
              <div className="profile-copy">
                <b>会话工作区</b>
                <small title={rt.workspace || "未就绪"}>
                  {rt.workspace ? shortenPath(rt.workspace) : "未就绪"}
                </small>
              </div>
              <ChevronRight size={15} />
            </div>
          </>
        )}
      </aside>

      {/* ══════ 主区域 ══════ */}
      <main className="main-area">
        <header className="topbar">
          <div className="page-heading">
            <span className="eyebrow">CORTEX WORKSPACE</span>
            <h1>{page === "对话" ? (isHome ? "Cortex" : "对话") : page}</h1>
          </div>
          <div className="top-actions">
            {rt.snapshot?.model && (
              <span className="connection" title={`${rt.snapshot.model.provider}/${rt.snapshot.model.id}`}>
                <Bot size={13} /> {rt.snapshot.model.id}
              </span>
            )}
            <span className={`connection ${connBadge.tone === "green" ? "" : "warn"}`}>
              <Dot tone={connBadge.tone} /> {connBadge.text}
            </span>
            <span className="connection"><Dot tone="green" /> 文件工具已隔离</span>
            <span className="connection warn">
              <Dot tone={bashBlocked ? "green" : "amber"} /> bash {bashBlocked ? "已阻断" : "未隔离"}
            </span>
            <button className="icon-button" title="执行面板" onClick={() => setInspectorOpen(!inspectorOpen)}>
              {inspectorOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
            </button>
          </div>
        </header>

        {page === "对话" && (
          <ChatPage rt={rt} notify={notify} isHome={isHome} onLeaveHome={() => setIsHome(false)} />
        )}
        {page === "智能体" && <AgentsPage rt={rt} notify={notify} />}
        {page === "会话树" && <TreePage rt={rt} notify={notify} />}
        {page === "任务中心" && <TasksPage rt={rt} notify={notify} />}
        {page === "工具箱" && <ToolsPage rt={rt} notify={notify} />}
        {page === "扩展" && <ExtensionsPage rt={rt} notify={notify} />}
        {page === "工作区" && <WorkspacePage rt={rt} notify={notify} />}
        {page === "设置" && <SettingsPage rt={rt} notify={notify} />}

        <footer className="app-footer">
          <span><span className="footer-mark">C</span> Cortex <span className="footer-muted">· 让 AI 成为你的生产力伙伴</span></span>
          <span>
            {rt.conn === "ready" ? "运行时已连接" : connBadge.text}
            {rt.snapshot ? ` · 证据 ${rt.snapshot.trace.count} 条` : ""} · Electron · React
          </span>
        </footer>
      </main>

      {/* ══════ 右侧执行面板 ══════ */}
      {inspectorOpen && (
        <aside className="inspector">
          <div className="inspector-header">
            <div><span className="eyebrow">RUNTIME</span><h2>执行面板</h2></div>
            <button className="icon-button" onClick={() => setInspectorOpen(false)}><X size={17} /></button>
          </div>

          <div className="inspector-section">
            <div className="section-title">运行状态</div>
            <div className="current-agent">
              <div className="agent-icon blue"><CortexAvatar size={24} /></div>
              <div>
                <b>{rt.conn === "ready" ? "Cortex" : connBadge.text}</b>
                <small title={rt.workspace}>{rt.workspace ? shortenPath(rt.workspace) : "工作区未解析"}</small>
              </div>
              <Dot tone={connBadge.tone} />
            </div>
            {rt.settings && (
              <div className="mini-row">
                <span>配置</span>
                <b>{rt.settings.agents.find((a) => a.id === rt.activePresetId)?.name ?? "未应用"}</b>
              </div>
            )}
          </div>

          {/* 专家画像：当前生效的智能体配置（工具/信任/画像），对照 qclaw 的专家信息展示 */}
          {activePreset && (
            <div className="inspector-section">
              <div className="section-title">专家画像</div>
              <div className="expert-card">
                <div className="expert-head">
                  <CortexAvatar size={20} />
                  <b>{activePreset.name}</b>
                  <span className={`tag ${activePreset.trust === "full" ? "ok" : ""}`}>
                    {activePreset.trust === "full" ? "完全信任" : "部分信任"}
                  </span>
                </div>
                <small>{activePreset.desc}</small>
                <div className="expert-tools">
                  {activePreset.tools.map((t) => <code key={t}>{t}</code>)}
                </div>
                {activePreset.persona && (
                  <p className="expert-persona">
                    {activePreset.persona.length > 72 ? `${activePreset.persona.slice(0, 72)}…` : activePreset.persona}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* 会话沉淀：本轮对话的真实统计（主题/消息/工具/产出文件/证据条数） */}
          <div className="inspector-section">
            <div className="section-title">会话沉淀</div>
            {rt.blocks.length === 0 ? (
              <p className="muted-text">还没有对话内容。</p>
            ) : (
              <>
                {deposit.topic && (
                  <div className="mini-row"><span>主题</span><b className="deposit-topic">{deposit.topic}</b></div>
                )}
                <div className="mini-row"><span>消息</span><b>{deposit.userCount} 问 / {deposit.assistantCount} 答</b></div>
                <div className="mini-row">
                  <span>工具调用</span>
                  <b>{deposit.toolOk}/{deposit.toolTotal} 成功</b>
                </div>
                <div className="mini-row">
                  <span>产出文件</span>
                  <b>{deposit.files.length === 0 ? "—" : deposit.files.length}</b>
                </div>
                {deposit.files.length > 0 && (
                  <div className="deposit-files">
                    {deposit.files.map((f) => <code key={f}>{f}</code>)}
                  </div>
                )}
                <div className="mini-row"><span>证据链</span><b>{deposit.traceCount} 条</b></div>
              </>
            )}
          </div>

          <div className="inspector-section">
            <div className="section-title">
              最近工具调用
              <button onClick={() => void rt.refresh()} title="刷新"><RefreshCw size={12} /></button>
            </div>
            {rt.blocks.filter((b) => b.kind === "tool").length === 0 ? (
              <p className="muted-text">还没有工具调用。</p>
            ) : (
              rt.blocks
                .filter((b) => b.kind === "tool" && b.call)
                .slice(-6)
                .reverse()
                .map((b) => {
                  const call = b.call!;
                  return (
                    <div className="mini-call" key={b.id}>
                      <span className={`mini-call-ic ${call.blocked ? "bad" : call.phase === "ok" ? "ok" : "warn"}`}>
                        <ToolIcon id={call.tool} size={12} />
                      </span>
                      <span>{call.tool} {call.arg}</span>
                      <small className={call.blocked ? "bad" : call.phase === "ok" ? "ok" : ""}>
                        {call.blocked ? "拦截 ✕" : call.phase === "running" ? "…" : call.phase === "ok" ? "✓" : "失败"}
                      </small>
                    </div>
                  );
                })
            )}
          </div>

          <div className="inspector-section">
            <div className="section-title">上下文 <button onClick={() => void rt.compact()}>压缩</button></div>
            <div className="ctx-bar">
              <span style={{ width: `${Math.min(100, ctxPercent ?? 0)}%` }} />
            </div>
            <div className="mini-row">
              <span>{rt.snapshot?.context?.tokens != null ? `${rt.snapshot.context.tokens} tok` : "—"}</span>
              <b>{ctxPercent != null ? `${Math.round(ctxPercent)}%` : "—"}</b>
            </div>
            <div className="mini-row"><span>70% 自动压缩</span><b className="good">Cortex 内置</b></div>
          </div>

          <div className="inspector-section">
            <div className="section-title">证据链</div>
            <div className="mini-row">
              <span>{rt.snapshot?.trace.file ? ".cerebro/trace.jsonl" : "未落盘"}</span>
              <b>{rt.snapshot ? `${rt.snapshot.trace.count} 条` : "—"}</b>
            </div>
            {rt.trace.length > 0 && (
              <div className="mini-row">
                <span>最近</span>
                <b>{fmtTime(rt.trace[rt.trace.length - 1].ts)}</b>
              </div>
            )}
          </div>

          <div className="inspector-bottom">
            <div className="security-title"><ShieldCheck size={16} /> 隔离边界</div>
            <p>
              文件工具受会话目录约束，越界拦截并给出纠正提示。<br />
              <b className={bashBlocked ? "good" : "bad"}>
                bash {bashBlocked ? "已按部分信任阻断" : "未接入 sandbox，可触达任意路径"}
              </b>
            </p>
            <button className="secondary-button full" onClick={() => setPage("设置")}>
              查看设置 <ChevronRight size={15} />
            </button>
          </div>
        </aside>
      )}

      {toast && <div className="toast"><CircleHelp size={16} />{toast}</div>}
    </div>
  );
}
