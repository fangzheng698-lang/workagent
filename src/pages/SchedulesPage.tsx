/**
 * 定时任务页 —— 布局与能力对齐 WorkBuddy 的 automation 页。
 *
 * 结构（对照 WorkBuddy 截图 2026-11-01）：
 *   · 标题行：页名 +「运行记录」切换；右侧 搜索 / 批量管理 / 新建
 *   · 筛选行：全部 (N) / 已启用 (N) / 已暂停 (N)
 *   · 卡片区：双列网格。每张卡 = 名称 + 启停开关、两行内容摘要、
 *     底部触发描述 + 下次执行倒计时（暂停的显示「已暂停」）
 *   · 运行记录：最近触发的 start/done 流水（主进程 fire log）
 *
 * 批量管理：勾选后可批量启用 / 停用 / 删除，逐条调用既有 IPC
 * （条目数级规模，不需要新的事务接口）。
 */
import { useEffect, useMemo, useState, useCallback } from "react";
import { AlarmClock, Play, History, Search } from "lucide-react";
import type { Runtime } from "../usePiRuntime";

interface ScheduleEntry {
  id: string;
  name: string;
  prompt: string;
  tenantId: string;
  conversationId: string;
  trigger: { kind: string; at?: string; hour?: number; minute?: number; minutes?: number };
  enabled: boolean;
  lastRunAt?: string;
  lastResult?: string;
  createdAt: string;
}

interface HistoryRow {
  at: string;
  id: string;
  name: string;
  phase: string;
  result?: string;
  manual?: boolean;
}

type Filter = "all" | "on" | "off";

/** 「13小时后执行」—— WorkBuddy 同款倒计时文案。 */
function countdownLabel(iso: string | null, now: number): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const diff = t - now;
  if (diff <= 0) return "即将执行";
  const min = Math.round(diff / 60_000);
  if (min < 1) return "1分钟内执行";
  if (min < 60) return `${min}分钟后执行`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 24) return m ? `${h}小时${m}分后执行` : `${h}小时后执行`;
  const d = Math.floor(h / 24);
  return `${d}天后执行`;
}

export default function SchedulesPage({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const [entries, setEntries] = useState<ScheduleEntry[] | null>(null);
  const [view, setView] = useState<"tasks" | "history">("tasks");
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [showSearch, setShowSearch] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [nextRuns, setNextRuns] = useState<Record<string, string>>({});
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [creating, setCreating] = useState(false);
  /* 新建弹层表单 */
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [kind, setKind] = useState<"once" | "daily" | "interval">("daily");
  const [at, setAt] = useState("");
  const [hour, setHour] = useState(9);
  const [minute, setMinute] = useState(0);
  const [minutes, setMinutes] = useState(30);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const list = (await window.cerebro?.schedulesList?.()) ?? [];
      setEntries(Array.isArray(list) ? list : []);
      const next: Record<string, string> = {};
      for (const e of Array.isArray(list) ? (list as ScheduleEntry[]) : []) {
        if (!e.enabled) continue;
        const iso = await window.cerebro?.schedulesNextRun?.(e.id).catch(() => null);
        if (iso) next[e.id] = iso;
      }
      setNextRuns(next);
    } catch {
      setEntries([]);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /* 挂载与每次切回本页时都拉一次；主进程列表是共享状态，别处改过也要跟上 */
  useEffect(() => {
    const t = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(t);
  }, [refresh]);

  /* 倒计时每半分钟自走 */
  const [nowTick, setNowTick] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);

  const openHistory = async () => {
    setView("history");
    setHistory((await window.cerebro?.schedulesHistory?.(80).catch(() => [])) ?? []);
  };

  const counts = useMemo(() => {
    const all = entries ?? [];
    return {
      all: all.length,
      on: all.filter((e) => e.enabled).length,
      off: all.filter((e) => !e.enabled).length,
    };
  }, [entries]);

  const visible = useMemo(() => {
    let list = entries ?? [];
    if (filter === "on") list = list.filter((e) => e.enabled);
    if (filter === "off") list = list.filter((e) => !e.enabled);
    const q = query.trim().toLowerCase();
    if (q) list = list.filter((e) => `${e.name} ${e.prompt}`.toLowerCase().includes(q));
    /* 启用的在前，同组内下次执行近的在前 */
    return [...list].sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      const ta = nextRuns[a.id] ? new Date(nextRuns[a.id]).getTime() : Infinity;
      const tb = nextRuns[b.id] ? new Date(nextRuns[b.id]).getTime() : Infinity;
      return ta - tb;
    });
  }, [entries, filter, query, nextRuns]);

  const describeTrigger = (t: ScheduleEntry["trigger"]): string => {
    if (t.kind === "once") return t.at ? `一次 · ${new Date(t.at).toLocaleString()}` : "一次";
    if (t.kind === "daily") return `每天 ${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`;
    return `每 ${t.minutes} 分钟`;
  };

  /** 卡片内容摘要：压掉换行和多余空白，两行截断交给 CSS。 */
  const snippet = (s: string): string => s.replace(/\s+/g, " ").trim();

  const toggle = async (id: string, enabled: boolean) => {
    await window.cerebro?.schedulesSetEnabled?.({ id, enabled });
    await refresh();
  };

  const runNow = async (id: string, title: string) => {
    const r = await window.cerebro?.schedulesRunNow?.(id);
    notify(r?.ok ? `「${title}」已开始执行` : `执行失败：${r?.error ?? "未知"}`);
    await refresh();
  };

  const remove = async (id: string, title: string) => {
    await window.cerebro?.schedulesRemove?.(id);
    notify(`已删除「${title}」`);
    setSelected((prev) => prev.filter((x) => x !== id));
    await refresh();
  };

  const batch = async (action: "enable" | "disable" | "delete") => {
    if (!selected.length) return;
    for (const id of selected) {
      if (action === "delete") await window.cerebro?.schedulesRemove?.(id);
      else await window.cerebro?.schedulesSetEnabled?.({ id, enabled: action === "enable" });
    }
    notify(`已${action === "delete" ? "删除" : action === "enable" ? "启用" : "停用"} ${selected.length} 个任务`);
    setSelected([]);
    setBatchMode(false);
    await refresh();
  };

  const triggerOf = (): Record<string, unknown> => {
    if (kind === "once") return { kind, at: new Date(at).toISOString() };
    if (kind === "daily") return { kind, hour, minute };
    return { kind, minutes };
  };

  const add = async () => {
    if (!prompt.trim()) { notify("任务内容不能为空"); return; }
    if (kind === "once" && Number.isNaN(new Date(at).getTime())) { notify("时间格式不对"); return; }
    setBusy(true);
    try {
      const r = await window.cerebro?.schedulesAdd?.({
        name: name.trim() || "定时任务",
        prompt: prompt.trim(),
        tenantId: rt.settings?.tenantId ?? "",
        conversationId: rt.snapshot?.session?.id ?? "",
        trigger: triggerOf(),
      });
      if (r?.ok) {
        notify("定时任务已创建");
        setCreating(false);
        setName("");
        setPrompt("");
        await refresh();
      } else {
        notify(`创建失败：${r?.error ?? "未知"}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const head = (
    <div className="sched-head">
      <div className="sched-tabs">
        <button className={view === "tasks" ? "active" : ""} onClick={() => setView("tasks")}>定时任务</button>
        <button className={view === "history" ? "active" : ""} onClick={() => void openHistory()}>运行记录</button>
      </div>
      {view === "tasks" && (
        <div className="sched-actions">
          {showSearch && (
            <input
              autoFocus
              className="sched-search"
              placeholder="搜索任务"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onBlur={() => { if (!query) setShowSearch(false); }}
            />
          )}
          <button type="button" className="icon-button" title="搜索" onClick={() => setShowSearch((v) => !v)}>
            <Search size={14} />
          </button>
          <button type="button" className={"sched-secondary" + (batchMode ? " on" : "")} onClick={() => { setBatchMode((v) => !v); setSelected([]); }}>
            {batchMode ? "退出批量" : "批量管理"}
          </button>
          <button type="button" className="sched-primary" onClick={() => setCreating(true)}>
            <Play size={12} /> 新建
          </button>
        </div>
      )}
    </div>
  );

  const tasksView = (
    <>
      <div className="sched-filters">
        {([["all", `全部 (${counts.all})`], ["on", `已启用 (${counts.on})`], ["off", `已暂停 (${counts.off})`]] as Array<[Filter, string]>).map(([key, label]) => (
          <button key={key} className={"sched-filter" + (filter === key ? " active" : "")} onClick={() => setFilter(key)}>
            {label}
          </button>
        ))}
      </div>

      {batchMode && (
        <div className="sched-batch-bar">
          <span>
            <input
              type="checkbox"
              checked={visible.length > 0 && selected.length === visible.length}
              onChange={(e) => setSelected(e.target.checked ? visible.map((x) => x.id) : [])}
            />
            已选 {selected.length} 项
          </span>
          <button type="button" disabled={!selected.length} onClick={() => void batch("enable")}>启用</button>
          <button type="button" disabled={!selected.length} onClick={() => void batch("disable")}>停用</button>
          <button type="button" className="danger" disabled={!selected.length} onClick={() => void batch("delete")}>删除</button>
        </div>
      )}

      {entries === null ? (
        <p className="muted-text">加载中…</p>
      ) : visible.length === 0 ? (
        <div className="sched-empty">
          <AlarmClock size={22} />
          <b>{filter === "all" && !query ? "还没有定时任务" : "没有符合条件的任务"}</b>
          <small>到点自动把任务内容发进目标会话；审批与沙箱策略照常生效</small>
          {filter === "all" && !query && (
            <button type="button" className="sched-primary" onClick={() => setCreating(true)}>新建第一个任务</button>
          )}
        </div>
      ) : (
        <div className="sched-grid">
          {visible.map((e) => (
            <div key={e.id} className={"sched-card" + (e.enabled ? "" : " paused") + (selected.includes(e.id) ? " picked" : "")}>
              <div className="sched-card-head">
                {batchMode && (
                  <input
                    type="checkbox"
                    checked={selected.includes(e.id)}
                    onChange={(ev) => setSelected((prev) => ev.target.checked ? [...prev, e.id] : prev.filter((x) => x !== e.id))}
                  />
                )}
                <b className="sched-card-title" title={e.name}>{e.name}</b>
                <button
                  type="button"
                  role="switch"
                  aria-checked={e.enabled}
                  className={"sched-switch" + (e.enabled ? " on" : "")}
                  onClick={() => void toggle(e.id, !e.enabled)}
                >
                  <span />
                </button>
              </div>
              <p className="sched-card-body">{snippet(e.prompt)}</p>
              <div className="sched-card-foot">
                <span className="sched-trigger">
                  <AlarmClock size={12} /> {describeTrigger(e.trigger)}
                </span>
                <span className="sched-when">
                  {e.enabled ? countdownLabel(nextRuns[e.id] ?? null, nowTick) : "已暂停"}
                </span>
              </div>
              <div className="sched-card-ops">
                <button type="button" onClick={() => void runNow(e.id, e.name)}>
                  <Play size={11} /> 马上执行
                </button>
                <button type="button" className="danger" onClick={() => void remove(e.id, e.name)}>删除</button>
              </div>
              {e.lastResult && (
                <div className="sched-card-last" title={e.lastResult}>上次：{e.lastResult}</div>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );

  const historyView = (
    <>
      <div className="sched-filters">
        <button className="sched-filter active">最近 {history.length} 条</button>
      </div>
      {history.length === 0 ? (
        <div className="sched-empty">
          <History size={22} />
          <b>还没有运行记录</b>
          <small>任务到点触发后，这里会留下每次执行的流水</small>
        </div>
      ) : (
        <div className="sched-history">
          {history.map((h, i) => (
            <div key={h.at + "-" + i} className={"sched-history-row " + h.phase}>
              <span className="sched-history-dot" />
              <div className="sched-history-main">
                <b>{h.name}{h.manual ? "（手动）" : ""}</b>
                <small>
                  {new Date(h.at).toLocaleString()}
                  {h.phase === "done" && h.result ? ` · ${h.result}` : ""}
                </small>
              </div>
              <span className={"sched-history-state" + (h.phase === "done" ? " ok" : "")}>
                {h.phase === "start" ? "触发" : "完成"}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  );

  return (
    <section className="content-page" data-page="schedules">
      {head}
      {view === "tasks" ? tasksView : historyView}

      {creating && (
        <>
          <div className="menu-backdrop conv-menu-backdrop" onClick={() => setCreating(false)} />
          <div className="sched-dialog" role="dialog" aria-label="新建定时任务">
            <div className="sched-dialog-head">
              <b>新建定时任务</b>
              <button type="button" className="icon-button" onClick={() => setCreating(false)}>✕</button>
            </div>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="任务名（如：每天早上看构建）" />
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="到点要发送给 agent 的完整指令（自包含：目标、约束、验收）"
              rows={4}
            />
            <div className="sched-dialog-row">
              <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
                <option value="daily">每天</option>
                <option value="interval">每隔</option>
                <option value="once">指定时间一次</option>
              </select>
              {kind === "daily" ? (
                <>
                  <input type="number" min={0} max={23} value={hour} onChange={(e) => setHour(Number(e.target.value))} /> 时
                  <input type="number" min={0} max={59} value={minute} onChange={(e) => setMinute(Number(e.target.value))} /> 分
                </>
              ) : kind === "interval" ? (
                <>
                  <input type="number" min={1} max={1440} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} /> 分钟
                </>
              ) : (
                <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
              )}
            </div>
            <div className="sched-dialog-hint">
              将发进当前会话：{rt.snapshot?.session?.id ?? "（先开一个会话）"}。审批与沙箱策略照常生效。
            </div>
            <div className="sched-dialog-foot">
              <button type="button" onClick={() => setCreating(false)}>取消</button>
              <button type="button" className="sched-primary" disabled={busy || !rt.snapshot?.session?.id} onClick={() => void add()}>
                创建
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
