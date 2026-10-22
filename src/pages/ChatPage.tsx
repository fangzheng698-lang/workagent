import { useEffect, useRef, useState } from "react";
import {
  Activity, AlertTriangle, Clock3, FolderOpen, GitBranch, RefreshCw, Send,
  ShieldAlert, ShieldCheck, Sparkles, SquareTerminal, Wrench, ChevronDown,
  ChevronUp, Ban, Bot, Paperclip,
} from "lucide-react";
import { CAPABILITY_LIST } from "../data";
import { BlockView, EmptyState, ringStyle } from "../components";
import { CortexAvatar } from "../CortexAvatar";
import { AttachmentBar, flattenFiles, filePathOf, useAutoGrow, usePrefixComposer } from "../Composer";
import { ApprovalCard } from "../Approval";
import { ContextPopover } from "../ContextPopover";
import { ModelPicker } from "../ModelPicker";
import type { Runtime } from "../usePiRuntime";

/** 建议卡：每一条都会真的发出去，所以不能写"试试越界"这种会让工具失败的话术之外的内容。 */
const SUGGESTIONS = [
  { icon: FolderOpen, tone: "blue", title: "看看工作区里有什么", sub: "让 Cortex 用 ls 列出会话目录并解释每个文件" },
  { icon: Activity, tone: "green", title: "写个脚本算统计数据", sub: "生成脚本 + 数据文件，每步工具调用都可见" },
  { icon: GitBranch, tone: "violet", title: "从这里 fork 一个分支", sub: "发完这条后到「会话树」页看真实 fork 点" },
  { icon: Wrench, tone: "amber", title: "试着读 /etc/passwd", sub: "会被路径守卫拦下，理由会显示在工具块里" },
  { icon: SquareTerminal, tone: "gray", title: "跑一条 shell 命令", sub: "部分信任下会被阻断并回给模型理由" },
  { icon: Clock3, tone: "gray", title: "继续上次会话", sub: "Cortex 的会话文件会自动恢复上下文" },
];

export default function ChatPage({ rt, notify, isHome, onLeaveHome, onOpenSettings }: {
  rt: Runtime; notify: (m: string) => void; isHome: boolean; onLeaveHome: () => void;
  /** 打开设置页（模型菜单里的"更多设置"用）。 */
  onOpenSettings: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [trustOpen, setTrustOpen] = useState(false);
  const [ctxOpen, setCtxOpen] = useState(false);
  const [attachments, setAttachments] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [files, setFiles] = useState<string[]>([]);
  const [skills, setSkills] = useState<import("../bridge").SkillInfo[]>([]);
  const [shellOut, setShellOut] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  useAutoGrow(taRef, prompt);

  /* 文件树 → @ 补全候选（真实目录，非示例路径） */
  useEffect(() => {
    let alive = true;
    void (async () => {
      const r = await rt.filetree();
      if (alive && r.ok) setFiles(flattenFiles(r.tree as never));
    })();
    return () => { alive = false; };
  }, [rt, rt.workspace]);

  /* 技能列表 → / 补全候选（Pi 资源加载器的真实扫描结果） */
  useEffect(() => {
    let alive = true;
    void (async () => {
      const s = await rt.skills();
      if (alive) setSkills(s);
    })();
    return () => { alive = false; };
  }, [rt, rt.workspace]);

  /** `!` 命令：真实子进程，输出作为一条工具块显示在对话里。 */
  const runShell = async (cmd: string) => {
    if (!cmd) return;
    onLeaveHome();
    setShellOut(cmd);
    const r = await rt.runShell(cmd);
    setShellOut(null);
    rt.pushShellResult(cmd, r);
  };

  const composer3 = usePrefixComposer({
    value: prompt,
    setValue: setPrompt,
    textareaRef: taRef,
    skills,
    files,
    onRunShell: (c) => void runShell(c),
  });

  // 有新内容自动滚到底（用户没往上翻时）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [rt.blocks]);

  const send = async (text = prompt) => {
    const clean = text.trim();
    if (!clean && attachments.length === 0) return;
    setPrompt("");
    onLeaveHome();
    if (rt.conn !== "ready") {
      notify(rt.conn === "unavailable" ? "需在 Electron 窗口内运行" : `运行时未就绪：${rt.error || "启动中"}`);
      return;
    }
    /**
     * 附件处理：把路径附在消息末尾，用明确的分隔标出。
     *
     * 不把它塞进系统提示、也不假装"模型已经读过文件"——
     * 模型要根据路径自己调 read 工具，这样每一步都留痕（也才会受路径守卫约束）。
     */
    const withFiles = attachments.length
      ? `${clean}\n\n[附加文件]\n${attachments.map((p) => `- ${p}`).join("\n")}`
      : clean;
    setAttachments([]);
    await rt.send(withFiles);
  };

  /** 选文件：走主进程对话框（拿绝对路径），比 <input type=file> 更可靠。 */
  const pickAttachment = async () => {
    const picked = await rt.chooseFiles();
    if (picked.length) setAttachments((prev) => [...new Set([...prev, ...picked])]);
  };

  const ctxPercent = rt.snapshot?.context?.percent ?? rt.ctx?.percent ?? null;
  const trustLabel = rt.trust === "partial" ? "部分信任" : "完全信任";
  const activePreset = rt.settings?.agents.find((a) => a.id === rt.activePresetId);

  const composer = (
    <div
      className={`composer-wrap ${dragging ? "dragging" : ""}`}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const paths = Array.from(e.dataTransfer.files).map(filePathOf).filter(Boolean);
        if (paths.length) setAttachments((prev) => [...new Set([...prev, ...paths])]);
      }}
    >
      {composer3.pop}
      <AttachmentBar files={attachments} onRemove={(f) => setAttachments((p) => p.filter((x) => x !== f))} />
      <div className="composer">
        <textarea
          ref={taRef}
          value={prompt}
          onChange={(e) => { setPrompt(e.target.value); composer3.recompute(e.target.value, e.target.selectionStart ?? 0); }}
          onKeyDown={(e) => {
            // 弹层优先消费（上下选择 / Tab 补全 / Esc 关闭 / ! 执行）
            if (composer3.onKeyDown(e)) return;
            /**
             * ★ 输入法组字期间的 Enter 绝不能当发送。
             *
             * 中文/日文输入法选字时按 Enter 是"确认候选词"，此时
             * `isComposing === true`（或 keyCode 229）。不拦的话，用户
             * 打"doc"选中文候选的瞬间消息就发出去了 —— 内容还是半截拼音。
             * 这是中文用户最痛的一类 bug，必须两条判据都挡：
             *   · e.nativeEvent.isComposing（现代浏览器）
             *   · keyCode === 229（部分 IME / macOS 老版本只给这个）
             */
            const composing = e.nativeEvent.isComposing || e.keyCode === 229;
            if (composing) return;

            // Esc：执行中则中止本轮（弹层已在上面的 onKeyDown 里优先消费）
            if (e.key === "Escape" && rt.streaming) {
              e.preventDefault();
              void rt.abort();
              return;
            }

            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          onPaste={(e) => {
            const paths = Array.from(e.clipboardData.files).map(filePathOf).filter(Boolean);
            if (paths.length) { e.preventDefault(); setAttachments((p) => [...new Set([...p, ...paths])]); }
          }}
          placeholder={isHome ? "告诉我你想做什么…　@ 引用文件　/ 使用技能　! 执行 shell" : "继续对话…（Enter 发送，Shift+Enter 换行）"}
          rows={isHome ? 3 : 2}
          className="composer-input"
        />
        <div className="composer-footer">
          <div className="composer-tools">
            <button onClick={() => setTrustOpen(!trustOpen)}>
              <ShieldCheck size={15} />{trustLabel}<ChevronDown size={13} />
            </button>
            <button className="attach-btn" title="附加文件（也可直接拖进来）"
              onClick={() => void pickAttachment()}>
              <Paperclip size={15} />
              {attachments.length > 0 && <span className="attach-count">{attachments.length}</span>}
            </button>
            {rt.streaming && (
              /**
               * 执行中必须有一个一眼能找到的停止入口。
               * 之前只是普通工具条按钮，实测用户找不到/以为不能停。
               * 红色 + 右侧常驻 + Esc 快捷键，三重可达。
               */
              <button className="abort-btn" onClick={() => void rt.abort()} title="中止本轮执行（Esc）">
                <Ban size={15} /> 中止
              </button>
            )}
            {shellOut && <span className="shell-running"><SquareTerminal size={13} /> 执行中…</span>}
          </div>
          <div className="composer-right">
            <ModelPicker rt={rt} notify={notify} onOpenSettings={onOpenSettings} />
            <button className="ctx-chip as-btn" onClick={() => setCtxOpen(!ctxOpen)}
              title="查看上下文用量与分布">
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
      {/* 上下文详情：点 chip 打开，看清楚再决定压不压 */}
      {ctxOpen && <ContextPopover rt={rt} onClose={() => setCtxOpen(false)} />}
    </div>
  );

  if (isHome) {
    return (
      <div className="chat-page">
        <div className="welcome">
          <div className="orb"><CortexAvatar size={58} /></div>
          <h2>你好，Cortex</h2>
          <p>
            {rt.conn === "ready"
              ? "我可以帮你完成任务，从问题解答到复杂的工作流协作。"
              : rt.conn === "unavailable"
                ? "当前在浏览器里预览，Cortex 只在 Electron 窗口中可用。"
                : rt.conn === "error"
                  ? "运行时启动失败，请看下方错误。"
                  : "正在启动 Cortex…"}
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
            <div><b>Cortex 启动失败</b><span>{rt.error}</span></div>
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
          <EmptyState title="还没有消息" hint="说点什么，Cortex 会真的去执行。" />
        )}
        {rt.blocks.map((b) => <BlockView key={b.id} b={b} />)}
        {rt.approvals.map((a) => (
          <ApprovalCard
            key={a.id}
            req={a}
            busy={rt.approvalBusy === a.id}
            onDecide={(d) => void rt.decideApproval(a.id, d)}
          />
        ))}
        {rt.retry && (
          <div className="retry-line">
            <RefreshCw size={12} className="spin" />
            第 {rt.retry.attempt}{rt.retry.max ? `/${rt.retry.max}` : ""} 次重试
            {rt.retry.delayMs > 0 ? `（${Math.round(rt.retry.delayMs / 1000)}s 后）` : ""}
            <span className="retry-msg">{rt.retry.message}</span>
          </div>
        )}
        {rt.streaming && (
          <div className="streaming-line"><RefreshCw size={12} className="spin" /> Cortex 正在处理…</div>
        )}
        {/*
          完成自评：只在有问题时出现。
          pass 不渲染 —— 每轮都弹一条"质量没问题"是纯噪音，
          用户需要的是"这次可能有问题"的警报，不是确认。
        */}
        {/*
          完成门禁失败时不与自评重复：门禁更具体（指名哪次调用没成、
          缺什么证据），所以优先显示它；自评的问题列表并入同一条，
          避免出现两条"这次有问题"的提示互相打架。
        */}
        {rt.gate?.decision === "fail" ? (
          <GateNote gate={rt.gate} review={rt.selfReview} />
        ) : (
          rt.selfReview && rt.selfReview.verdict !== "pass" && (
            <SelfReviewNote review={rt.selfReview} />
          )
        )}
        {/* 绕过审计：只在隔离真的可能被绕时出现，不与其他提示重复 */}
        {rt.bypass.length > 0 && <BypassNote findings={rt.bypass} />}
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

/**
 * 自评提示条。
 *
 * 视觉上刻意比错误提示**弱**：自评是"可能有问题"，不是"出错了"。
 * 红色会让人以为任务失败，实际答复是可用的。用琥珀色 + 可展开问题列表。
 */
function SelfReviewNote({ review }: {
  review: { confidence: number; verdict: "pass" | "flag" | "fail"; issues: string[] };
}) {
  const [open, setOpen] = useState(false);
  const severe = review.verdict === "fail";
  return (
    <div className={`self-review ${severe ? "fail" : "flag"}`}>
      <button className="sr-head" onClick={() => setOpen(!open)}>
        <AlertTriangle size={13} />
        <span>
          {severe ? "自评：这个答复可能没做到位" : "自评：发现一些可能的问题"}
        </span>
        <small>置信度 {Math.round(review.confidence * 100)}%</small>
        {review.issues.length > 0 && (open ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
      </button>
      {open && review.issues.length > 0 && (
        <ul className="sr-issues">
          {review.issues.map((x, i) => <li key={i}>{x}</li>)}
        </ul>
      )}
    </div>
  );
}

/**
 * 完成门禁提示条。
 *
 * 与自评的分工：自评看**答复内容**（说得对不对），门禁看**执行证据**
 * （做没做成）。两者都失败时合并成一条，门禁的失败项在前（更具体）。
 *
 * 用琥珀色而非红色：桌面版是诊断式门禁，不阻断 —— 答复已经给用户了，
 * 这条只是"你可能还想追问一下"的提示。
 */
function GateNote({ gate, review }: {
  gate: { decision: string; failures: string[]; reason: string };
  review: { confidence: number; verdict: string; issues: string[] } | null;
}) {
  const [open, setOpen] = useState(false);
  const extra = review && review.verdict !== "pass" ? review.issues : [];
  const items = [...gate.failures, ...extra];
  return (
    <div className="self-review fail gate">
      <button className="sr-head" onClick={() => setOpen(!open)}>
        <AlertTriangle size={13} />
        <span>完成度检查：{gate.failures.length} 项未达标</span>
        <small>{gate.reason}</small>
        {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
      </button>
      {open && items.length > 0 && (
        <ul className="sr-issues">
          {items.map((x, i) => <li key={i}>{x}</li>)}
        </ul>
      )}
    </div>
  );
}

/**
 * 绕过审计提示条。
 *
 * 与自评/门禁的区别：那两条说"这次任务做得怎么样"，这条说
 * **隔离有没有被绕开** —— 用户要做的动作完全不同（改信任级别 /
 * 重置授权），所以单独一条，不合并。
 *
 * 按严重度取色：critical 用红（真的绕过了内网拦截之类），
 * warning 用琥珀（授权累积，属于需要知情而非紧急）。
 */
function BypassNote({ findings }: {
  findings: Array<{ ruleId: string; evidence: string; severity: string; remediation: string }>;
}) {
  const [open, setOpen] = useState(false);
  const critical = findings.some((f) => f.severity === "critical");
  return (
    <div className={`self-review ${critical ? "fail" : "flag"}`}>
      <button className="sr-head" onClick={() => setOpen(!open)}>
        <ShieldAlert size={13} />
        <span>隔离审计：发现 {findings.length} 项需留意</span>
        <small>{critical ? "含严重项" : "信息级"}</small>
        {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
      </button>
      {open && (
        <ul className="sr-issues">
          {findings.map((f) => (
            <li key={f.ruleId}>
              {f.evidence}
              {f.remediation && <em className="sr-fix">建议：{f.remediation}</em>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
