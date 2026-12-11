/**
 * 后台任务胶囊（对齐 WorkBuddy）。
 *
 * ## 形态为什么是"一个胶囊"而不是"一个列表"
 *
 * 输入框左下角是**常驻**区域，长期占位的元素必须极小。后台任务大多时候
 * 是 0~1 个，做成常驻列表会把输入区撑高；做成"N 个运行中"的胶囊，
 * 平时只占一个图标宽度，点开才是详情。图 3 反馈的正是这个形态。
 *
 * ## 为什么不显示进度条
 *
 * shell 命令没有可靠的进度来源 —— 想画进度条只能猜（按时间估），
 * 猜错比不显示更糟（用户以为快完了，实际还早）。所以只给
 * 数量 + 耗时 + 状态点，诚实。
 */
import { useEffect, useRef, useState } from "react";
import { Ban, ChevronDown, CircleDot, Loader2, RefreshCw, SquareTerminal, X } from "lucide-react";

interface BgTask {
  id: string;
  command: string;
  status: "running" | "done" | "failed" | "cancelled" | "interrupted";
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  logFile: string;
  tail: string;
  bytes: number;
  error?: string;
}

const fmtAgo = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? `${s % 60}s` : ""}`;
  return `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ""}`;
};

export function BackgroundTasks({ notify, onRunning }: { notify: (m: string) => void; onRunning?: (count: number) => void }) {
  const [tasks, setTasks] = useState<BgTask[]>([]);
  const [open, setOpen] = useState(false);
  const [, forceTick] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);

  /** 轮询：只要有运行中的任务就 1.5s 一刷（对话停顿期间不必刷）。 */
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;

    const poll = async () => {
      const list = (await window.cerebro?.bgList?.()) ?? [];
      if (!alive) return;
      setTasks(list as BgTask[]);
      const runningCount = (list as BgTask[]).filter((t) => t.status === "running").length;
      onRunning?.(runningCount);
      const hasRunning = runningCount > 0;
      timer = window.setTimeout(poll, hasRunning ? 1500 : 6000);
    };
    void poll();

    /* 耗时显示每秒走一格（不依赖轮询频率）。 */
    const ticker = window.setInterval(() => forceTick((n) => n + 1), 1000);

    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
      window.clearInterval(ticker);
    };
  }, [onRunning]);

  /** 点外面关掉。 */
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const running = tasks.filter((t) => t.status === "running");
  const recent = tasks.filter((t) => t.status !== "running").slice(0, 5);
  const bad = tasks.filter((t) => t.status === "failed" || t.status === "interrupted").length;

  /**
   * 没有任务且没有历史 → 完全不渲染。
   * 常驻一个"0 个后台任务"的胶囊是噪声（用户的要求是"极简"）。
   */
  if (tasks.length === 0) return null;

  const cancel = async (id: string) => {
    const r = await window.cerebro?.bgCancel?.(id);
    notify(r?.ok ? `已取消 ${id}` : `取消失败：任务可能已结束`);
  };

  /** 续跑被重启中断的任务：原命令 + 原目录，新任务 retriedOf 串链。 */
  const retry = async (id: string) => {
    const r = await window.cerebro?.bgRetry?.(id);
    if (r?.ok) notify(`已续跑 ${r.task?.id ?? ""}（原 ${id}）`);
    else notify(`续跑失败：${r?.error ?? "运行时未就绪"}`);
  };

  return (
    <div className="bg-tasks" ref={boxRef}>
      <button
        className={`bg-capsule ${running.length > 0 ? "live" : ""} ${bad > 0 ? "bad" : ""}`}
        onClick={() => setOpen(!open)}
        title={running.length > 0 ? `${running.length} 个后台任务运行中` : "后台任务记录"}
      >
        {running.length > 0
          ? <Loader2 size={12} className="spin" />
          : <SquareTerminal size={12} />}
        <span>
          {running.length > 0
            ? `${running.length} 个后台任务运行中`
            : `${tasks.length} 个后台任务`}
        </span>
        <ChevronDown size={11} style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform 140ms ease" }} />
      </button>

      {open && (
        <div className="bg-pop">
          <div className="bg-pop-head">
            <b>后台任务</b>
            <button className="icon-button" onClick={() => setOpen(false)} title="关闭"><X size={13} /></button>
          </div>

          {running.length === 0 && recent.length === 0 && (
            <p className="bg-empty">暂无任务。</p>
          )}

          {[...running, ...recent].map((t) => (
            <div className={`bg-row ${t.status}`} key={t.id}>
              <span className="bg-dot">
                {t.status === "running"
                  ? <Loader2 size={12} className="spin" />
                  : t.status === "done"
                    ? <CircleDot size={12} />
                    : <Ban size={12} />}
              </span>
              <div className="bg-row-main">
                <code className="bg-cmd">{t.command}</code>
                <div className="bg-meta">
                  <span className={`bg-status ${t.status}`}>
                    {t.status === "running" && "运行中"}
                    {t.status === "done" && `已完成 · 退出 ${t.exitCode ?? 0}`}
                    {t.status === "failed" && `失败${t.exitCode != null ? ` · 退出 ${t.exitCode}` : ""}`}
                    {t.status === "cancelled" && "已取消"}
                    {t.status === "interrupted" && "重启时中断"}
                  </span>
                  <em>{fmtAgo((t.endedAt ?? Date.now()) - t.startedAt)}</em>
                  {t.bytes > 0 && <em>{(t.bytes / 1024).toFixed(1)}KB</em>}
                </div>
                {t.error && <span className="bg-err">{t.error}</span>}
                {/* 失败/已完成都给一行输出尾巴，省一次点击 */}
                {t.status !== "running" && t.tail.trim() && (
                  <pre className="bg-tail">{t.tail.trim().split("\n").slice(-3).join("\n")}</pre>
                )}
              </div>
              {t.status === "running" && (
                <button className="bg-cancel" onClick={() => void cancel(t.id)} title="终止">
                  <Ban size={12} />
                </button>
              )}
              {t.status === "interrupted" && (
                <button className="bg-cancel" onClick={() => void retry(t.id)} title="续跑（原命令 + 原目录）">
                  <RefreshCw size={12} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
