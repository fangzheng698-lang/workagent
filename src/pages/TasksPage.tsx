import { useMemo, useState } from "react";
import { Ban, Download, RefreshCw } from "lucide-react";
import { EmptyState, fmtDuration, fmtTime } from "../components";
import type { Runtime } from "../usePiRuntime";

/**
 * 任务中心。
 *
 * 之前这里是 4 条硬编码的演示任务（"重构 data_pipeline"之类），刷新按钮也只弹
 * 一个 toast。现在：
 *   · 任务 = 一次真实的用户提问，工具调用数 / 拦截数 / 耗时从对话块里数出来
 *   · 证据链 = 主进程落盘的 `.cerebro/trace.jsonl`，逐条可读
 *   · 导出 = Pi SDK 原生 `exportToJsonl()`
 * 没有运行时就是空态，不会拿演示数据把表格填满。
 */
export default function TasksPage({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const [filter, setFilter] = useState("全部");
  const tasks = rt.tasks;
  const filtered = useMemo(
    () => (filter === "全部" ? tasks : tasks.filter((t) => t.status === filter)),
    [tasks, filter],
  );
  /**
   * 会话清单和「一次提问 = 一行」不是同一份数据。
   * 模型用 task_list 拆开的多项，只存在 rt.taskList。
   * 不画在这里，任务页在清单进行中也会显示「还没有任务」。
   */
  const listAll = rt.taskList;
  const listDone = listAll.filter((it) => it.status === "done").length;
  const listItems = listAll.filter((it) => {
    if (filter === "全部") return true;
    if (filter === "已完成") return it.status === "done";
    if (filter === "运行中") return it.status === "doing";
    return false;
  });

  const exportSession = async () => {
    const r = await window.cerebro?.exportSession();
    notify(r?.ok ? `已导出：${r.path}` : `导出失败：${r?.error ?? "无桥接"}`);
  };

  return (
    <section className="content-page" data-page="tasks">
      <div className="content-title">
        <div>
          <h2>任务中心</h2>
          <p>每个任务 = 一次真实提问；统计来自运行时，证据链来自落盘的 trace</p>
        </div>
        <div className="title-actions">
          <button className="secondary-button" onClick={() => void rt.refresh()}><RefreshCw size={15} /> 刷新</button>
          <button className="secondary-button" onClick={() => void exportSession()}><Download size={15} /> 导出会话</button>
        </div>
      </div>

      <div className="live-stats">
        <div className="live-cell"><span>用户消息</span><b>{rt.snapshot?.stats?.userMessages ?? 0}</b></div>
        <div className="live-cell"><span>助手消息</span><b>{rt.snapshot?.stats?.assistantMessages ?? 0}</b></div>
        <div className="live-cell"><span>工具调用</span><b>{rt.snapshot?.stats?.toolCalls ?? 0}</b></div>
        <div className="live-cell"><span>累计 token</span><b>{rt.snapshot?.stats?.tokens.total ?? 0}</b></div>
        <div className="live-cell"><span>上下文</span>
          <b>{rt.snapshot?.context?.percent != null ? `${Math.round(rt.snapshot.context.percent)}%` : "—"}</b>
        </div>
      </div>

      <div className="filter-tabs">
        {["全部", "运行中", "已完成", "失败"].map((f) => (
          <button key={f} className={filter === f ? "selected" : ""} onClick={() => setFilter(f)}>{f}</button>
        ))}
      </div>

      {filtered.length === 0 && listItems.length === 0 && !(filter === "全部" && listAll.length > 0) ? (
        <EmptyState title="还没有任务" hint="在对话里发一条消息，或让智能体用任务清单拆开多件事，都会出现在这里。" />
      ) : (
        <>
        <div className="table-card">
          <table>
            <thead>
              <tr>
                <th>任务</th><th>状态</th><th>工具调用</th><th>拦截</th><th>耗时</th><th>开始</th>
              </tr>
            </thead>
            <tbody>
              {listItems.map((it) => (
                <tr key={`list-${it.id}`}>
                  <td><b>{it.text}</b><br /><code className="row-id">清单 · {listDone} / {listAll.length}</code></td>
                  <td>
                    <span className={`task-status ${it.status === "done" ? "已完成" : it.status === "doing" ? "运行中" : ""}`}>
                      {it.status === "done" ? "已完成" : it.status === "doing" ? "进行中" : "待办"}
                    </span>
                  </td>
                  <td>—</td>
                  <td>—</td>
                  <td>—</td>
                  <td>—</td>
                </tr>
              ))}
              {filtered.map((t) => (
                <tr key={t.id}>
                  <td><b>{t.title.slice(0, 80)}</b><br /><code className="row-id">{t.id} · {t.startedAt ? fmtTime(t.startedAt) : "—"}</code></td>
                  <td><span className={`task-status ${t.status}`}>{t.status}</span></td>
                  <td>{t.tools} 次</td>
                  <td>{t.blocked > 0 ? <span className="bad-text">{t.blocked} 次</span> : "—"}</td>
                  <td>{t.endedAt ? fmtDuration(t.endedAt - t.startedAt) : "进行中"}</td>
                  <td>{fmtTime(t.startedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        </>
      )}

      <div className="pcard" style={{ marginTop: 14 }}>
        <div className="phead">
          执行证据链
          <span className="muted-text">{rt.snapshot?.trace.file ? rt.snapshot.trace.file : "未落盘"} · {rt.trace.length} 条</span>
        </div>
        {rt.trace.length === 0 ? (
          <EmptyState title="还没有证据记录" hint="每次工具调用都会往会话目录的 .cerebro/trace.jsonl 追加一行。" />
        ) : (
          <div className="trace-list">
            {rt.trace.slice().reverse().slice(0, 40).map((r, i) => (
              <div className={`trace-row ${r.blocked ? "blocked" : ""}`} key={`${r.ts}-${i}`}>
                <span className="trace-ts">{fmtTime(r.ts)}</span>
                <span className={`trace-type ${r.type}`}>{r.type}</span>
                <span className="trace-tool">{r.tool ?? "—"}</span>
                <span className="trace-arg" title={r.reason ?? r.message ?? ""}>
                  {r.requested ? `${r.requested}${r.resolved ? ` → ${r.resolved}` : ""}` : (r.message ?? "—")}
                </span>
                <span className="trace-state">
                  {r.blocked ? <><Ban size={11} /> 拦截</> : r.ok === false ? "失败" : r.durationMs != null ? fmtDuration(r.durationMs) : "—"}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
