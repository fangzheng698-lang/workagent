import { useEffect, useRef, useState } from "react";
import {
  Activity, Clock3, FolderOpen, GitBranch, RefreshCw, Send, ShieldAlert,
  ShieldCheck, Sparkles, SquareTerminal, Wrench, ChevronDown, Ban, Bot,
} from "lucide-react";
import { CAPABILITY_LIST } from "../data";
import { BlockView, EmptyState, ringStyle } from "../components";
import type { Runtime } from "../usePiRuntime";

/** 建议卡：每一条都会真的发出去，所以不能写"试试越界"这种会让工具失败的话术之外的内容。 */
const SUGGESTIONS = [
  { icon: FolderOpen, tone: "blue", title: "看看工作区里有什么", sub: "让 Pi 用 ls 列出会话目录并解释每个文件" },
  { icon: Activity, tone: "green", title: "写个脚本算统计数据", sub: "生成脚本 + 数据文件，每步工具调用都可见" },
  { icon: GitBranch, tone: "violet", title: "从这里 fork 一个分支", sub: "发完这条后到「会话树」页看真实 fork 点" },
  { icon: Wrench, tone: "amber", title: "试着读 /etc/passwd", sub: "会被路径守卫拦下，理由会显示在工具块里" },
  { icon: SquareTerminal, tone: "gray", title: "跑一条 shell 命令", sub: "部分信任下会被阻断并回给模型理由" },
  { icon: Clock3, tone: "gray", title: "继续上次会话", sub: "Pi 的会话文件会自动恢复上下文" },
];

export default function ChatPage({ rt, notify, isHome, onLeaveHome }: {
  rt: Runtime; notify: (m: string) => void; isHome: boolean; onLeaveHome: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [trustOpen, setTrustOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  // 有新内容自动滚到底（用户没往上翻时）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [rt.blocks]);

  const send = async (text = prompt) => {
    const clean = text.trim();
    if (!clean) return;
    setPrompt("");
    onLeaveHome();
    if (rt.conn !== "ready") {
      notify(rt.conn === "unavailable" ? "需在 Electron 窗口内运行" : `运行时未就绪：${rt.error || "启动中"}`);
      return;
    }
    await rt.send(clean);
  };

  const ctxPercent = rt.snapshot?.context?.percent ?? rt.ctx?.percent ?? null;
  const trustLabel = rt.trust === "partial" ? "部分信任" : "完全信任";
  const activePreset = rt.settings?.agents.find((a) => a.id === rt.activePresetId);

  const composer = (
    <div className="composer-wrap">
      <div className="composer">
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
          }}
          placeholder={isHome ? "告诉我你想做什么…　@ 引用文件　/ 使用技能　! 执行 shell" : "继续对话…（Enter 发送，Shift+Enter 换行）"}
          rows={isHome ? 3 : 2}
        />
        <div className="composer-footer">
          <div className="composer-tools">
            <button onClick={() => setTrustOpen(!trustOpen)}>
              <ShieldCheck size={15} />{trustLabel}<ChevronDown size={13} />
            </button>
            {rt.streaming && (
              <button onClick={() => void rt.abort()}><Ban size={15} /> 中止</button>
            )}
          </div>
          <div className="composer-right">
            <button className="ctx-chip as-btn" onClick={() => void rt.compact()} title="手动压缩上下文">
              <span className="ctx-ring" style={ringStyle(ctxPercent)} />
              ctx {ctxPercent != null ? `${Math.round(ctxPercent)}%` : "—"}
            </button>
            <button className="send-button" title="发送" onClick={() => void send()}><Send size={17} /></button>
          </div>
        </div>
      </div>
      {trustOpen && (
        <TrustPopover
          trust={rt.trust}
          onPick={(t) => { void rt.setTrust(t); setTrustOpen(false); }}
          onClose={() => setTrustOpen(false)}
        />
      )}
    </div>
  );

  if (isHome) {
    return (
      <div className="chat-page">
        <div className="welcome">
          <div className="orb"><Sparkles size={30} /></div>
          <h2>你好，我是 Pi</h2>
          <p>
            {rt.conn === "ready"
              ? "真实的 Pi agent 已就绪，工作区已隔离。"
              : rt.conn === "unavailable"
                ? "当前在浏览器里预览，Pi Runtime 只在 Electron 窗口中可用。"
                : rt.conn === "error"
                  ? "运行时启动失败，请看下方错误。"
                  : "正在启动 Pi agent…"}
          </p>
          <div className="capability-row">
            {CAPABILITY_LIST.map(({ id, label }) => (
              <span key={id} title={CAPABILITY_LIST.find((c) => c.id === id)?.detail}>
                <Sparkles size={13} /> {label}
              </span>
            ))}
          </div>
        </div>

        {rt.error && (
          <div className="startup-error">
            <ShieldAlert size={16} />
            <div><b>Pi Runtime 启动失败</b><span>{rt.error}</span></div>
            <button className="secondary-button" onClick={() => void rt.start()}>重试</button>
          </div>
        )}

        {composer}

        <div className="suggestions">
          <div className="section-title">你可以试试 <span>点击直接发送</span></div>
          <div className="suggestion-grid">
            {SUGGESTIONS.map(({ icon: Icon, tone, title, sub }) => (
              <button className="suggestion-card" key={title} onClick={() => void send(title)}>
                <span className={`suggest-icon ${tone}`}><Icon size={18} /></span>
                <div><b>{title}</b><small>{sub}</small></div>
              </button>
            ))}
          </div>
        </div>

        {activePreset && (
          <div className="preset-hint">
            <Bot size={14} />
            当前配置「{activePreset.name}」：{activePreset.tools.length} 个工具 · {activePreset.trust === "full" ? "完全信任" : "部分信任"}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="chat-page conversation-page">
      <div className="conversation" ref={scrollRef}>
        {rt.blocks.length === 0 && (
          <EmptyState title="还没有消息" hint="说点什么，Pi 会真的去执行。" />
        )}
        {rt.blocks.map((b) => <BlockView key={b.id} b={b} />)}
        {rt.streaming && (
          <div className="streaming-line"><RefreshCw size={12} className="spin" /> Pi 正在处理…</div>
        )}
      </div>
      {composer}
    </div>
  );
}

function TrustPopover({ trust, onPick, onClose }: {
  trust: "partial" | "full";
  onPick: (t: "partial" | "full") => void;
  onClose: () => void;
}) {
  return (
    <div className="trust-pop" onMouseLeave={onClose}>
      <button className={`trust-opt ${trust === "partial" ? "current" : ""}`} onClick={() => onPick("partial")}>
        <b>部分信任</b>
        <span>常规操作自动执行，bash / powershell 会被真的阻断。</span>
      </button>
      <button className={`trust-opt ${trust === "full" ? "current" : ""}`} onClick={() => onPick("full")}>
        <b>完全信任</b>
        <span>文件修改和命令自动执行，跳过常规权限确认。</span>
      </button>
      <p className="trust-note">
        部分信任下 bash / powershell 命令会被阻断（它们不受会话目录约束）。
        文件写入始终受会话目录约束。
      </p>
    </div>
  );
}
