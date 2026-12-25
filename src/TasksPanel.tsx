import { useMemo } from "react";

/**
 * 任务面板（多会话治理 P2，设计方案 §2.2）。
 *
 * 「多 agent 一屏总览」的一半（另一半是收件箱）：全部会话的后台任务
 * 一屏可见、可归因（每行带会话归属）、可停止。
 *
 * **面板只是视图（G4）**：停止走现有 cancelBackgroundTask 路由
 * （挂在审批上的任务由 abort 的 deny 结算兜底），不新造 kill 语义；
 * 点击条目 = 跳到归属会话。状态本体来自快照（cerebro:tasks:snapshot），
 * tasks:updated 广播只是"该刷新了"的信号。
 */

export type TaskRow = {
  convId: string;
  id: string;
  command: string;
  status: "running" | "done" | "failed" | "cancelled" | "interrupted";
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  exitCode: number | null;
  error?: string;
  bytes: number;
  cwd: string;
  retriedOf?: string;
  logFile: string;
  tail: string;
};

export type TaskSnapshot = {
  rows: TaskRow[];
  runningTotal: number;
  sessions: Array<{ convId: string; busy: boolean; waitingApprovals: number; runningTasks: number }>;
};

const STATUS_LABEL: Record<TaskRow["status"], string> = {
  running: "运行中",
  done: "完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
};

/** 耗时人话：60s 内按秒，1h 内按分，其余按小时。 */
function durationLabel(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.round(m / 60)}h`;
}

export default function TasksPanel(props: {
  open: boolean;
  snapshot: TaskSnapshot | null;
  busyIds: ReadonlySet<string>;
  onClose: () => void;
  /** 归属跳转：回到任务所在的那条会话。 */
  onOpenConversation: (convId: string) => void;
  /** 停止：走现有 cancelBackgroundTask 路由（不新造 kill 语义）。 */
  onCancel: (convId: string, id: string) => void;
}) {
  const { open, snapshot, busyIds, onClose, onOpenConversation, onCancel } = props;

  /** 按会话分组展示：归属是治理的最低要求。 */
  const groups = useMemo(() => {
    const m = new Map<string, TaskRow[]>();
    for (const r of snapshot?.rows ?? []) {
      const arr = m.get(r.convId) ?? [];
      arr.push(r);
      m.set(r.convId, arr);
    }
    return [...m.entries()];
  }, [snapshot]);

  if (!open) return null;

  const runningTotal = snapshot?.runningTotal ?? 0;

  return (
    <div className="inbox-scrim" onClick={onClose}>
      <div className="inbox-panel" role="dialog" aria-label="任务面板" onClick={(ev) => ev.stopPropagation()}>
        <header className="inbox-head">
          <b>任务面板</b>
          <span className="inbox-sub">
            {runningTotal > 0 ? `${runningTotal} 个任务运行中` : "没有运行中的任务"}
          </span>
          <button type="button" className="icon-button inbox-close" title="关闭" onClick={onClose}>
            ✕
          </button>
        </header>

        {groups.length === 0 && <div className="inbox-empty">所有会话都没有后台任务。长命令用「后台运行」发出后会出现在这里。</div>}

        {groups.map(([convId, list]) => {
          const summary = snapshot?.sessions.find((s) => s.convId === convId);
          return (
            <section key={convId} className="inbox-group">
              <div className="inbox-group-head">
                <button
                  type="button"
                  className="inbox-conv"
                  title="跳到该会话"
                  onClick={() => {
                    onClose();
                    onOpenConversation(convId);
                  }}
                >
                  会话 {convId.slice(0, 10)}
                  {summary?.busy ? " · 执行中" : ""}
                  {summary && summary.waitingApprovals > 0 ? ` · ${summary.waitingApprovals} 张待审批` : ""}
                  {" · "}
                  {list.length} 个任务
                </button>
              </div>
              {list.map((r) => (
                <div key={r.id} className="inbox-row tasks-row">
                  <span className={`tasks-status st-${r.status}`}>{STATUS_LABEL[r.status]}</span>
                  <button
                    type="button"
                    className="inbox-title"
                    title={`${r.command}\n（点击跳到该会话）`}
                    onClick={() => {
                      onClose();
                      onOpenConversation(r.convId);
                    }}
                  >
                    {r.command}
                  </button>
                  <span className="inbox-age">{durationLabel(r.durationMs)}</span>
                  {r.status === "running" && (
                    <button
                      type="button"
                      className="inbox-deny-one"
                      disabled={busyIds.has(r.id)}
                      title="停止任务（复用现有取消链路，不给审批开侧门）"
                      onClick={() => onCancel(r.convId, r.id)}
                    >
                      {busyIds.has(r.id) ? "…" : "停止"}
                    </button>
                  )}
                </div>
              ))}
              {list.some((r) => r.status === "failed" && r.error) && (
                <div className="tasks-errors">
                  {list
                    .filter((r) => r.status === "failed" && r.error)
                    .slice(0, 3)
                    .map((r) => (
                      <div key={r.id} className="tasks-error" title={r.error}>
                        失败：{r.error}
                      </div>
                    ))}
                </div>
              )}
            </section>
          );
        })}

        <footer className="inbox-foot">
          面板只是总览：点条目回到会话看上下文。停止复用现有取消链路，不给审批开侧门。
        </footer>
      </div>
    </div>
  );
}
