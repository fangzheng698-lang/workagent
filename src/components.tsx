import {
  AlertTriangle, ArrowRight, Check, ChevronDown, ChevronUp, CircleDot, FileText,
  FolderOpen, Inbox, Minimize2, RefreshCw, Search, ShieldAlert, ShieldX, SquareTerminal, Wrench,
  FileDiff,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentRunState, ChatBlock, ToolInvocation } from "./usePiRuntime";
import { attachmentKind, splitUserAttachments, type VisibleAttachment } from "./attachment-note";
import { MessageBody } from "./Markdown";
import { userBubblePreview } from "./queue";
import { compactionStillRunning, compactionView } from "./compaction";
import {
  countDiffLines, diffSummary, hasRealChanges, parseDiff,
} from "./diff-parse";
import {
  disclosureKey,
  resolveOpen,
  setChoice,
  type DisclosureState,
} from "./disclosure-choice";

export function Dot({ tone }: { tone: string }) {
  return <span className={`status-dot ${tone}`} />;
}

export function ToolIcon({ id, size = 15 }: { id: string; size?: number }) {
  const map: Record<string, typeof FileText> = {
    read: FileText, write: FileText, edit: FileText, ls: FolderOpen,
    grep: Search, find: Search, bash: SquareTerminal, powershell: SquareTerminal,
  };
  const Icon = map[id] ?? Wrench;
  return <Icon size={size} />;
}

/** 空态：统一说清"为什么是空的"，不允许用假数据把页面填满。 */
export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="empty-state">
      <Inbox size={22} />
      <b>{title}</b>
      {hint ? <span>{hint}</span> : null}
    </div>
  );
}

/**
 * 单个工具调用 —— WorkBuddy 式**单行**形态。
 *
 * ## 为什么不再是整宽卡片
 *
 * 之前每个调用都是一张带边框、白底、阴影的整宽卡片（实测 876px 宽，
 * 带结果时高 168px），而助手正文是**无边框纯文本**。两种视觉重量差得太远，
 * 交错出现时（实测序列 `MTToTTToTToTTToTTTToMToT`）观感是"被反复打断"——
 * 用户说的"割裂感、不连续"就是这个。
 *
 * WorkBuddy 的做法是把动作压成**一行**：图标 + 动词 + 文件名 + 变化量，
 * 紧贴正文，读起来像一条连续的叙述。
 *
 * ## 折叠策略（顺势对齐）
 *
 * 结果默认**不显示**。工具输出动辄几千字，铺开就是把对话顶走十几屏；
 * 真正要看时点一下。报错和拦截仍然直接展开 —— 那是用户必须看见的信息，
 * 藏起来等于让错误静默。
 *
 * ## 动词而非工具名
 *
 * `read`/`write` 是 API 名字，`已读取`/`已修改` 是人话。信息量一样，
 * 但前者让每一行都像日志，后者才像"它在做事"。
 */
export function ToolCallCard({
  call,
  onOpenFile,
}: {
  call: ToolInvocation;
  onOpenFile?: (path: string, changedLines?: Set<number>) => void;
}) {
  /**
   * 从 diff 抽主文件路径与改动行号（WorkBuddy 式可点 +N −M）。
   * diff 首个 "+++ b/xxx" 是目标文件；+/- 行号按 hunk 头 @@ -a,b +c,d @@ 推算。
   */
  const diffFile = (() => {
    if (!call.diff) return null;
    const plus = /^\+\+\+ b\/(.+)$/m.exec(call.diff);
    if (!plus) return null;
    const changed = new Set<number>();
    let cur = 0;
    for (const line of call.diff.split("\n")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) { cur = Number(hunk[1]); continue; }
      if (cur === 0) continue;
      if (line.startsWith("+")) { changed.add(cur); cur += 1; }
      else if (line.startsWith("-")) { /* 旧行不计新行号 */ }
      else cur += 1;
    }
    return { path: plus[1], changed };
  })();
  /**
   * 点击目标优先级：事件带的 file 字段（edit/write/read 等一切带 path
   * 参数的工具都有——不止 .ts，任何文本文件都能看）> diff 抽取兜底。
   * 无 file 且无 diff（如 bash）不可点。
   */
  const targetFile = call.file ?? diffFile?.path ?? null;
  const changed = call.file ? diffFile?.changed : diffFile?.changed;
  const clickable = Boolean(onOpenFile && targetFile);
  const phase = call.blocked ? "blocked" : call.phase;
  /**
   * 有输出可看才给展开箭头，否则那一行不该有"点了没反应"的交互。
   *
   * `diff` 也要算进去：一次 edit 的 result 可能被 summarizeResult 压成
   * 很短的一句，但 diff 里有真正的内容 —— 只看 result 会让"改了文件"
   * 这一行变成不可展开，而用户最想看的就是改了什么。
   */
  const hasDetail = Boolean(
    call.result?.trim() || call.error?.trim() || call.blocked || call.rewrite || call.diff?.trim(),
  );
  const [open, setOpen] = useState(false);
  /** 报错/拦截默认展开：这类信息不该要求用户再点一次才看得到。 */
  const showDetail = open || phase === "blocked" || phase === "error";

  return (
    <div className={`tool-line ${phase}`}>
      <button
        className="tool-line-head"
        onClick={() => hasDetail && setOpen(!open)}
        disabled={!hasDetail}
      >
        <span className={`tool-line-ic ${phase}`}>
          {phase === "running" ? <RefreshCw size={12} className="spin" /> : <ToolIcon id={call.tool} size={12} />}
        </span>
        <span className="tool-line-verb">{toolVerb(call, phase)}</span>
        <CommandPeek
          tool={call.tool}
          arg={call.arg || "—"}
          pathHint={targetFile}
          onOpen={clickable ? () => onOpenFile?.(targetFile!, changed) : undefined}
        />
        {call.diffStat && clickable ? (
          <button
            type="button"
            className="tool-line-diff"
            title={`在右侧打开 ${targetFile}`}
            onClick={(e) => {
              e.stopPropagation();
              onOpenFile?.(targetFile!, changed);
            }}
            style={{ border: 0, background: "transparent", cursor: "pointer", padding: "0 2px" }}
          >
            {call.diffStat.added > 0 && <em className="add">+{call.diffStat.added}</em>}
            {call.diffStat.removed > 0 && <em className="del">−{call.diffStat.removed}</em>}
          </button>
        ) : clickable && !call.diffStat ? (
          /* read 等无 diff 但带 path 的工具：给"查看"入口（用户点开看文件内容） */
          <button
            type="button"
            className="tool-line-diff"
            title={`在右侧打开 ${targetFile}`}
            onClick={(e) => {
              e.stopPropagation();
              onOpenFile?.(targetFile!);
            }}
            style={{ border: 0, background: "transparent", cursor: "pointer", padding: "0 2px", color: "#8b98ac", fontSize: 10.5 }}
          >
            查看
          </button>
        ) : call.diffStat ? (
          <span className="tool-line-diff">
            {call.diffStat.added > 0 && <em className="add">+{call.diffStat.added}</em>}
            {call.diffStat.removed > 0 && <em className="del">−{call.diffStat.removed}</em>}
          </span>
        ) : null}
        {call.durationMs != null && call.durationMs > 0 && (
          <em className="tool-line-dur">{fmtDuration(call.durationMs)}</em>
        )}
        {phase === "error" && !call.blocked && <span className="tool-line-tag bad">失败</span>}
        {phase === "blocked" && <span className="tool-line-tag warn">已拦截</span>}
        {hasDetail && (open ? <ChevronUp size={11} /> : <ChevronDown size={11} />)}
      </button>

      {showDetail && (
        <div className="tool-line-detail">
          {call.rewrite && (
            <div className="rewrite">
              <span className="rw-label">路径改写</span>
              <span className="rw-from">{call.rewrite.from}</span>
              <ArrowRight size={11} />
              <span className="rw-to">{call.rewrite.to}</span>
            </div>
          )}

          {call.blocked && (
            <div className="block-reason">
              <AlertTriangle size={13} />
              <div>
                <b>{call.blocked.reason}</b>
                <span>如需访问会话内文件，请改用相对路径或会话目录下的绝对路径。</span>
              </div>
            </div>
          )}

          <ToolResultBlock text={call.result} />
          <ToolResultBlock text={call.error} isError />

          {/*
            改动视图放在结果**之后**：先看"它说做了什么"，再看"到底改了什么"。
            反过来会让人先读代码再读结论，顺序是反的。
          */}
          {call.diff?.trim() ? (
            <DiffView
              diff={call.diff}
              truncated={call.diffTruncated}
              totalLines={call.diffTotalLines}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * 工具动词 —— 说"它做了什么"，而不是"它调了哪个 API"。
 *
 * 拿不到对应动词时退回工具名：宁可技术上精确，也不要编一个不准确的动词。
 */
/**
 * 工具行只露动作对象，不把脚本铺进对话。
 *
 * 多行命令取第一行有内容的部分，并截到一行能放下的长度。
 * 全文仍在 hover 卡片里，点开详情也能看到。
 */
export function toolArgPreview(arg: string, limit = 72): string {
  const first = arg.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  if (!first) return "—";
  return first.length > limit ? `${first.slice(0, limit)}…` : first;
}

/**
 * 命令被省略时，停在这一行上看全文。
 *
 * 不用原生 title：它又慢、又单行，长脚本会被压成一行。
 * 卡片挂到 body 上，避免被对话滚动区裁掉。
 */
function CommandPeek({
  tool, arg, pathHint, onOpen,
}: {
  tool: string;
  arg: string;
  /** 文件类工具的真实路径。有它时，悬停始终露出位置，不等文本被截断。 */
  pathHint?: string | null;
  /** 点文件名在右侧打开。命令行不传，避免把 bash 当成文件。 */
  onOpen?: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const [box, setBox] = useState<{ left: number; top: number; width: number } | null>(null);
  const first = toolArgPreview(arg);
  const fileish = Boolean(pathHint);
  const show = (el: HTMLElement) => {
    const clipped = el.scrollWidth > el.clientWidth + 1 || arg.includes("\n");
    if (!clipped && !fileish) { setBox(null); return; }
    const r = el.getBoundingClientRect();
    const width = Math.min(560, window.innerWidth - 24);
    const left = Math.max(12, Math.min(r.left, window.innerWidth - width - 12));
    const top = r.bottom + 280 > window.innerHeight ? Math.max(12, r.top - 8) : r.bottom + 6;
    setBox({ left, top, width });
  };
  return (
    <>
      <code
        ref={ref}
        className={`tool-line-arg${onOpen ? " openable" : ""}`}
        title={pathHint || undefined}
        onMouseEnter={(e) => show(e.currentTarget)}
        onMouseLeave={() => setBox(null)}
        onClick={onOpen ? (e) => { e.stopPropagation(); onOpen(); } : undefined}
      >{first}</code>
      {box && createPortal(
        <div
          className={`cmd-peek${box.top < (ref.current?.getBoundingClientRect().top ?? 0) ? " above" : ""}`}
          style={{ left: box.left, width: box.width, top: box.top }}
        >
          <b>{fileish ? pathHint : `${tool} · ${first}`}</b>
          {!fileish || arg !== pathHint ? <pre>{arg}</pre> : null}
        </div>,
        document.body,
      )}
    </>
  );
}

function toolVerb(call: ToolInvocation, phase: string): string {
  if (phase === "running") {
    const live: Record<string, string> = {
      read: "正在读取", write: "正在写入", edit: "正在修改",
      ls: "正在列出", grep: "正在搜索", find: "正在查找",
      bash: "正在执行", powershell: "正在执行",
    };
    return live[call.tool] ?? `正在调用 ${call.tool}`;
  }
  if (phase === "blocked") return "已拦截";
  if (phase === "error") return "执行失败";
  const done: Record<string, string> = {
    read: "已读取", write: "已写入", edit: "已修改",
    ls: "已列出", grep: "已搜索", find: "已查找",
    bash: "已执行", powershell: "已执行",
  };
  return done[call.tool] ?? `已调用 ${call.tool}`;
}

/**
 * 工具结果块：超过 12 行自动折叠，点击展开/收起。
 *
 * 为什么默认折叠：工具一吐几 KB 日志，直接铺开会把对话流顶出十几屏，
 * 用户真正要的结论在模型回复里。折叠态给前 12 行 + "还有 N 行，点击展开"
 * —— 用户要的"可以展开缩放"就是这个，而不是永远糊在脸上。
 */
function ToolResultBlock({ text, isError }: { text?: string; isError?: boolean }) {
  const LIMIT = 12;
  const [expanded, setExpanded] = useState(false);
  if (!text || !text.trim()) return null;
  const lines = text.split("\n");
  const tooLong = lines.length > LIMIT;
  const shown = tooLong && !expanded ? lines.slice(0, LIMIT).join("\n") : text;

  return (
    <div className={`tool-result ${isError ? "error" : ""} ${tooLong && !expanded ? "folded" : ""}`}>
      <pre>{shown}</pre>
      {tooLong && (
        <button className="tool-result-toggle" onClick={() => setExpanded(!expanded)}>
          {expanded ? (
            <>收起 <ChevronUp size={12} /></>
          ) : (
            <>展开全部 {lines.length} 行 <ChevronDown size={12} /></>
          )}
        </button>
      )}
    </div>
  );
}

/**
 * 推理过程块：折叠态只显示一行摘要，展开看全文。
 *
 * ## 交互约定（对齐 WorkBuddy / Claude 的 reasoning 展示）
 *
 *   · 流式中：只留一行「正在思考」，正文不往对话里摊
 *   · 结束后：一行「思考过程 · N 行」，点开才看全文
 *   · 折叠态不预览推理正文。模型常把下一步计划写进思考，
 *     摊开后会和下面的正式答复重复，对话就变成日志
 *   · 用户手动展开后，不再被自动折叠打断（用户意图优先）
 *
 * 文案用「思考过程」而非「过程」：后者太泛，用户不知道展开的是什么。
 *
 * ## `hidden`：用户关掉了"显示思考"
 *
 * 已完成的行整行不渲染；仍在流式的保留一个"正在思考"指示器 —— 那是
 * "它在动"的唯一信号，全关掉会让长任务看起来像卡死。
 * 存储不动，重开开关即可恢复。
 */
function ProcessBlock({
  text, done, hidden, blockId, disclosure, onDisclosureChange,
}: {
  text: string;
  done: boolean;
  hidden?: boolean;
  /** 稳定 id。没有披露状态时退回本地开关（挂载页/只读场景）。 */
  blockId?: string;
  disclosure?: DisclosureState;
  onDisclosureChange?: (updater: (prev: DisclosureState) => DisclosureState) => void;
}) {
  const [localOpen, setLocalOpen] = useState(!done);
  const key = blockId ? disclosureKey("thinking", blockId) : "";
  /**
   * 自动默认：流式中展开，结束后收成摘要。
   * 显式选择压过这个默认 —— 用户点开全文后，后续重渲染不会再把它折回去。
   * 这和旧的 `touched` 不同：`touched` 把"看过"永久化，连外层轮次结束
   * 也不再允许这一层回到摘要。选择只记这一层、只记这一次点击。
   */
  const automaticOpen = !done;
  const open = disclosure && key
    ? resolveOpen(key, automaticOpen, disclosure)
    : localOpen;
  const choose = (next: boolean) => {
    if (disclosure && key && onDisclosureChange) {
      onDisclosureChange((prev) => setChoice(prev, key, next));
      return;
    }
    setLocalOpen(next);
  };

  /** 关掉推理时：已完成的整行消失，流式中的退化成纯指示器 */
  if (hidden && done) return null;
  if (!text.trim() && !hidden) return null;

  const lines = text.split("\n").filter((l) => l.trim()).length;
  const chars = text.trim().length;
  const indicatorOnly = Boolean(hidden);
  return (
    <div className={`process-block ${done ? "done" : "live"}${indicatorOnly ? " indicator-only" : ""}`}>
      <button
        className="process-head"
        onClick={() => {
          if (indicatorOnly) return;
          choose(!open);
        }}
        title={indicatorOnly ? undefined : open ? "收起思考过程" : "展开查看完整思考过程"}
      >
        {done ? <Check size={12} /> : <span className="run-dot thinking" aria-hidden />}
        <span>
          {indicatorOnly
            ? "正在思考…"
            : done
              ? `思考过程 · ${lines} 行 / ${chars} 字`
              : "正在思考…"}
        </span>
        {indicatorOnly ? null : open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
      </button>
      {open && !indicatorOnly && (
        <pre className="process-body">{text}</pre>
      )}
    </div>
  );
}

/**
 * 多 Agent 实时进度：按 worker 归组显示。
 *
 * ## 为什么需要它
 *
 * worker 跑在独立 session 里（隔离是必须的），代价是**中间过程完全
 * 不可见** —— 一次协作要几分钟，用户只看到"发送了然后什么都不动"，
 * 会以为卡死。这个块把那几分钟填上：哪个 worker 在调什么工具、
 * 正在写什么。
 *
 * ## 为什么不做成流式正文
 *
 * worker 是**配角**。把它的中间步骤铺进对话正文，会让"模型对我说的话"
 * 和"某个 worker 的自言自语"混成一片 —— 这正是单行工具调用花了很大
 * 力气才解决的那类问题。所以它单独成块、有边界、可折叠。
 *
 * ## 为什么全部结束后自动折叠
 *
 * 任务结束时用户要的是**结论**（下面那条 notice 块），不是过程。
 * 过程留在原地可展开回看，但不占屏。
 */
export function AgentRunBlock({ run }: { run: AgentRunState }) {
  const workers = run.order.map((id) => run.workers[id]).filter(Boolean);
  const running = workers.filter((w) => w.status === "running").length;
  const failed = workers.filter((w) => w.status === "failed").length;
  const [open, setOpen] = useState(running > 0);
  const autoRef = useRef(false);

  /**
   * 首次从"有 worker 在跑"变为"全部结束"时自动收一次。
   *
   * 用 ref 记住已经自动收过：否则用户手动展开后会被下一次渲染强行收掉 ——
   * 那是"我明明点开了它自己又闭上"的典型恼人行为。
   */
  useEffect(() => {
    if (running === 0 && !autoRef.current) {
      autoRef.current = true;
      setOpen(false);
    }
  }, [running]);

  if (workers.length === 0) return null;

  return (
    <div className={`agent-run ${running > 0 ? "live" : failed > 0 ? "bad" : ""}`}>
      <button className="agent-run-head" onClick={() => setOpen(!open)}>
        <span className={`agent-run-ic ${running > 0 ? "live" : failed > 0 ? "bad" : ""}`}>
          {running > 0 ? <RefreshCw size={12} className="spin" /> : <Check size={12} />}
        </span>
        <b>
          {running > 0
            ? `${running} 个 agent 工作中`
            : failed > 0
              ? `多 Agent 完成（${failed} 个失败）`
              : "多 Agent 已完成"}
        </b>
        <span className="agent-run-count">{workers.length} 个</span>
        {/**
          * 成本徽标 —— 只在一轮结束后才出现（`run.cost` 由
          * `attachAgentCost` 在 `multiAgent` 返回后回填）。
          *
          * 放在头部而不是展开区里：用户判断"这次值不值"是**决策级**信息，
          * 不该逼他点开才看得到。展开区里是过程细节，那是另一回事。
          */}
        {run.cost && (
          <span
            className={`agent-run-cost ${run.cost.hint ? "warn" : ""}`}
            title={run.cost.hint ?? run.cost.text}
          >
            {run.cost.text}
          </span>
        )}
        {open ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
      </button>

      {open && (
        <div className="agent-run-rows">
          {workers.map((w) => {
            /* 只显示 start 阶段，避免 start/end 成对刷屏。 */
            const starts = w.steps.filter((s) => s.phase === "start");
            const last = starts.slice(-1)[0];
            return (
              <div className={`agent-worker ${w.status}`} key={w.id}>
                <div className="agent-worker-head">
                  <span className={`agent-worker-dot ${w.status}`}>
                    {w.status === "running"
                      ? <RefreshCw size={10} className="spin" />
                      : w.status === "ok" ? <Check size={10} /> : <AlertTriangle size={10} />}
                  </span>
                  <b>{w.id}</b>
                  {w.title && <span className="agent-worker-title">{w.title}</span>}
                  {last && w.status === "running" && (
                    <code className="agent-worker-now">{last.tool} {last.arg}</code>
                  )}
                </div>
                {starts.slice(-3).map((s, i) => (
                  <div className="agent-worker-step" key={`${w.id}-s${i}`}>
                    <ToolIcon id={s.tool} size={10} />
                    <span>{s.tool}</span>
                    <code>{s.arg || "—"}</code>
                  </div>
                ))}
                {w.error && <div className="agent-worker-err">{w.error}</div>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * 已发出的附件。只显示文件名和类型，不显示路径，也不显示给模型的读法。
 *
 * 点卡片在右侧打开。打不开时（浏览器预览、目录）保持静默，不把技术说明写回气泡。
 */
export function SentFileChips({
  files,
  onOpen,
  reveal,
}: {
  files: VisibleAttachment[];
  onOpen?: (path: string) => void;
  /** 生成文件才显示「在访达中显示」。用户自己发的附件不带这个按钮。 */
  reveal?: boolean;
}) {
  if (!files.length) return null;
  const revealOne = (path: string) => {
    const api = window.cerebro;
    if (api?.revealPath) void api.revealPath(path);
    else {
      const slash = path.lastIndexOf("/");
      const dir = slash > 0 ? path.slice(0, slash) : path;
      if (dir) void api?.openPath(dir);
    }
  };
  return (
    <div className="sent-files">
      {files.map((f) => {
        const name = f.path.split("/").filter(Boolean).pop() || f.path;
        const kind = attachmentKind(f.path, f.isDir);
        return (
          <span className="sent-file-row" key={f.path}>
            <button
              type="button"
              className="sent-file"
              title={name}
              disabled={!onOpen || f.isDir}
              onClick={() => { if (!f.isDir) onOpen?.(f.path); }}
            >
              <span className={`attach-kind k-${kind.toLowerCase()}`}>
                {f.isDir ? <FolderOpen size={13} /> : <FileText size={13} />}
                <em>{kind}</em>
              </span>
              <span className="sent-file-name">{name}</span>
            </button>
            {reveal && !f.isDir ? (
              <button
                type="button"
                className="sent-file-reveal"
                title="在访达中显示"
                onClick={() => revealOne(f.path)}
              >
                <FolderOpen size={13} />
              </button>
            ) : null}
          </span>
        );
      })}
    </div>
  );
}

export function BlockView({
  b,
  showThinking = true,
  disclosure,
  onDisclosureChange,
  onOpenFile,
}: {
  b: ChatBlock;
  showThinking?: boolean;
  disclosure?: DisclosureState;
  onDisclosureChange?: (updater: (prev: DisclosureState) => DisclosureState) => void;
  /** 点工具行 +N −M 在右侧打开文件查看器。 */
  onOpenFile?: (path: string, changedLines?: Set<number>) => void;
}) {
  switch (b.kind) {
    case "user": {
      // 用户消息保持纯文本：他敲什么就该看到什么，不做格式解释。
      // 附件块从原文拆出来画卡片。长补充默认折叠，避免一条气泡撑出视口。
      const shown = splitUserAttachments(b.text ?? "");
      const { preview, folded } = userBubblePreview(shown.text);
      return (
        <div className="message user">
          <div className="message-content">
            {shown.text ? (
              <span className={folded ? "user-bubble-clip" : undefined}>{folded ? preview : shown.text}</span>
            ) : null}
            <SentFileChips files={shown.files} onOpen={onOpenFile} />
            {b.steerNote ? <span className="steer-note">{b.steerNote}</span> : null}
          </div>
        </div>
      );
    }
    case "assistant":
      /**
       * 助手消息走 markdown 渲染。
       *
       * 这里不能再用 `{b.text}` —— 模型 90% 的输出是 markdown，
       * 纯文本渲染会把代码块、列表、表格全糊成一坨，代码块也没有复制按钮。
       *
       * 空文本直接不渲染：历史回填时纯 toolCall 轮次会产出空 assistant
       * 块，渲染出来就是一个只有边框和空行的壳（用户截图里那块"横线"）。
       */
      if (!b.text?.trim()) return null;
      /**
       * 这里不挂助手头像。
       *
       * 身份行在 `TurnView` 里，一轮一个，挂在助手区开头。这条路径渲染的是
       * 折叠体里的中间正文，以及 user 之前的历史残片 —— 再挂一次，一段回复
       * 里就会出现两个机器人。2026-11-04 曾把图标拿掉，11-12 按用户要求加回，
       * 但只加在轮次上，不回到「每条消息一个头像」。
       */
      return (
        <div className="message assistant">
          <div className="message-content plain"><MessageBody text={b.text ?? ""} rich /></div>
        </div>
      );
    case "tool":
      return b.call ? <ToolCallCard call={b.call} onOpenFile={onOpenFile} /> : null;
    case "compaction":
      return <CompactionDivider text={b.text ?? ""} />;
    case "error":
      return (
        <div className="error-note">
          <ShieldAlert size={14} />
          <div>
            <b>运行时错误</b>
            <span>{b.text}</span>
          </div>
        </div>
      );
    case "thinking":
      return (
        <ProcessBlock
          text={b.text ?? ""}
          done={Boolean(b.done)}
          hidden={!showThinking}
          blockId={b.id}
          disclosure={disclosure}
          onDisclosureChange={onDisclosureChange}
        />
      );
    case "agent-run":
      return b.run ? <AgentRunBlock run={b.run} /> : null;
    case "notice":
      /**
       * 旁注块。多行内容（多 Agent 结果）必须保留换行 ——
       * 原先一律单行渲染，结果段落会被压成一长条，完全没法读。
       *
       * `quiet`（审批结果）渲染成**一行灰字**：允许/拒绝都是一次性动作，
       * 画成卡片会在轮次尾部堆成一片，把答案顶走。拒绝带 ShieldX 图标，
       * 让"这条是被拦下来的"在一个像素级差异上就能认出来。
       */
      const fade = b.ephemeral ? " ephemeral" : "";
      if (b.quiet) {
        return (
          <div className={`compaction-note quiet${fade}`}>
            {b.deny ? <ShieldX size={12} /> : <CircleDot size={12} />} <span>{b.text}</span>
          </div>
        );
      }
      return (
        <div className={`compaction-note${(b.text ?? "").includes("\n") ? " multiline" : ""}${fade}`}>
          <CircleDot size={13} /> <span>{b.text}</span>
        </div>
      );
    default:
      return null;
  }
}

/**
 * 改动视图：把 diff 文本渲染成可读的增删行。
 *
 * ## 为什么不能只显示 `+12 −3`
 *
 * 那是"改了多少"，不是"改了什么"。用户看到「已修改 app.ts +12 −3」
 * 之后仍然不知道动了哪几行，得自己开文件对照 —— 而 diff 早就已经在
 * 手里了。等于算了不用。
 *
 * ## 为什么默认收起
 *
 * 一次改动可能几百行。展开状态铺在对话里会把后续内容顶走，
 * 而多数时候用户只需要知道"改了哪个文件、大概多少"。
 *
 * ## 裁剪必须如实说
 *
 * `diffTruncated` 为真时显示「还有 N 行未显示」。静默截断会让用户
 * 以为改动只有这么点，进而误判这次修改的规模。
 */
export function DiffView({
  diff,
  truncated,
  totalLines,
}: {
  diff: string;
  truncated?: boolean;
  totalLines?: number;
}) {
  const parsed = useMemo(() => parseDiff(diff), [diff]);
  const [open, setOpen] = useState(false);

  /**
   * 没有真实增删就不渲染。
   *
   * 全是上下文的 diff（改了行尾符之类）展开后是一堆"没变的内容"，
   * 用户会以为功能坏了。这种情况直接不给入口。
   */
  if (!hasRealChanges(parsed.hunks)) return null;

  const sum = diffSummary(parsed.hunks);
  /** 本次实际渲染的行数（增删 + 上下文），用于算裁剪剩余量。 */
  const shownLines = countDiffLines(parsed.hunks).added
    + countDiffLines(parsed.hunks).removed
    + countContext(parsed.hunks);

  return (
    <div className="diff-view">
      <button
        className="diff-head"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        title={open ? "收起改动" : "查看改动"}
      >
        <FileDiff size={12} />
        <span className="dv-label">改动</span>
        {parsed.files.length > 0 && (
          <code className="dv-file">{parsed.files[0]}{parsed.files.length > 1 ? ` 等 ${parsed.files.length} 个文件` : ""}</code>
        )}
        <span className="dv-stat">
          {sum.added > 0 && <em className="add">+{sum.added}</em>}
          {sum.removed > 0 && <em className="del">−{sum.removed}</em>}
        </span>
        {sum.hunks > 1 && <span className="dv-hunks">{sum.hunks} 处</span>}
        {open ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
      </button>

      {open && (
        <div className="diff-body">
          {parsed.hunks.map((h, hi) => (
            <div className="dv-hunk" key={`${h.header}-${hi}`}>
              {/*
                hunk 头只在有上下文提示时显示。纯 `@@ -1,5 +1,7 @@`
                对用户没有信息量，只会占掉一行高度。
              */}
              {h.context ? <div className="dv-hunk-head">{h.context}</div> : null}
              {h.lines.map((l, li) => (
                <div className={`dv-line ${l.kind}`} key={li}>
                  <span className="dv-no" aria-hidden>{l.kind === "add" ? "" : l.oldNo ?? ""}</span>
                  <span className="dv-no" aria-hidden>{l.kind === "del" ? "" : l.newNo ?? ""}</span>
                  <span className="dv-mark" aria-hidden>
                    {l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}
                  </span>
                  {/*
                    用 <span> 不用 <code>：diff 里常有缩进和特殊字符，
                    code 的默认样式（等宽 + 背景）会和我们的行色冲突。
                    等宽字体通过 CSS 指定即可。
                    另外这里刻意**不做语法高亮** —— diff 的价值在"哪里变了"，
                    不在"这段代码长什么样"，为高亮引语法解析器不划算。
                  */}
                  <span className="dv-text">{l.text || " "}</span>
                </div>
              ))}
            </div>
          ))}

          {truncated ? (
            <div className="dv-trunc">
              {/*
                如实说明被裁掉多少。静默截断会让用户以为改动只有这么点，
                进而误判这次修改的规模。
                已显示行数 = 本次解析到的行（含上下文），剩余 = 总数 − 已显示。
              */}
              还有 {Math.max(0, (totalLines ?? parsed.totalLines) - shownLines)} 行未显示
              {totalLines ? `（原始共 ${totalLines} 行）` : ""}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** 数上下文行，用于裁剪提示里的"剩余行数"估算。 */
function countContext(hunks: { lines: { kind: string }[] }[]): number {
  let n = 0;
  for (const h of hunks) for (const l of h.lines) if (l.kind === "context") n += 1;
  return n;
}

/**
 * 上下文压缩分隔行。
 *
 * ## 为什么它必须看起来像一条分界线
 *
 * 原来它和旁注（notice）共用 `.compaction-note`，都是一行灰色小字。
 * 但两者语义完全不同：
 *
 *   · notice 是旁注 —— 读不读都不影响对上下文的理解
 *   · 压缩是**分界** —— 它上方的详细内容已被摘要替换，模型从此记不清细节
 *
 * 用户看到一行灰字滑过去，之后发现模型忘了三轮前说过的事，却不知道
 * **从哪一刻开始忘的**。所以这里用贯穿横线 + 居中标签，视觉上明确
 * "上面一段结束了"。
 *
 * 进行中不画分界（`barrier=false`）：那时上下文还完整，画线等于撒谎。
 */
function CompactionDivider({ text }: { text: string }) {
  const view = compactionView(text, compactionStillRunning(text));
  return (
    <div
      className={`compaction-divider${view.running ? " running" : ""}`}
      role="separator"
      aria-label={view.title}
    >
      <span className="cp-line" aria-hidden />
      <span className="cp-badge">
        {view.running ? <RefreshCw size={11} className="spin" /> : <Minimize2 size={11} />}
        <span className="cp-title">{view.title}</span>
        {view.detail ? <span className="cp-detail">{view.detail}</span> : null}
      </span>
      <span className="cp-line" aria-hidden />
    </div>
  );
}

/** ctx 圆环：按真实百分比上色。 */export function ringStyle(percent: number | null): React.CSSProperties {
  const p = Math.max(0, Math.min(100, percent ?? 0));
  return { background: `conic-gradient(#4779f5 0 ${p}%, #e3e9f2 ${p}% 100%)` };
}

export function shortenPath(p: string): string {
  if (p.startsWith("/Users/")) {
    const parts = p.split("/");
    if (parts.length > 4) return "…/" + parts.slice(-2).join("/");
  }
  return p;
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m${Math.floor((ms % 60_000) / 1000)}s`;
}

export function fmtTime(ts: number | string): string {
  const d = typeof ts === "string" ? new Date(ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
