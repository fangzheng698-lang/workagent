/**
 * 轨迹页 tab 行与各页签面板 —— 对齐 dsh-context 的会话多页签形态。
 *
 * ## 六个 tab 的数据源（全部真实链路，没有演示数据）
 *
 *   · 对话     —— ChatPage 的聊天流（trace-mode 不再隐藏 conversation）
 *   · 轨迹     —— TraceFullscreen 的事件链（tj-* 体系）
 *   · 上下文   —— contextBreakdown 的分来源 buckets + usage-metrics 聚合
 *   · 多智能体 —— blocks 里的 agent-run 块（worker 实时状态 + 成本）
 *   · 编队     —— rt.tasks（task 工具的结构化任务）
 *   · 审批     —— rt.approvals（待审批）+ trace 里 blocked 审计行
 */
import { useEffect, useMemo, useState } from "react";
import { Check, RefreshCw, ShieldX } from "lucide-react";
import type { Runtime } from "./usePiRuntime";
import { approvalRemainingMs, type ApprovalRequest } from "./Approval";
import { TraceFullscreen } from "./InspectorPanels";
import type { ContextBreakdown } from "./bridge";
import { aggregateUsage, pct, type UsageItem } from "./usage-metrics";

/** token 紧凑格式（1.2k / 34.5k / 1.2M）。 */
function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** 分来源配色（与 ContextPopover 的 TONE 同语义，独立声明保持零依赖）。 */
const TONE: Record<string, string> = {
  system: "#8b9dc4",
  user: "#4779f5",
  assistant: "#35a87c",
  thinking: "#a78bfa",
  toolCall: "#e5a341",
  toolResult: "#f0716f",
  toolsDef: "#d4a017",
  injections: "#5bc0be",
};

export type TraceTab = "轨迹" | "上下文" | "多智能体" | "编队" | "审批";

const TABS: TraceTab[] = ["轨迹", "上下文", "多智能体", "编队", "审批"];

export function TraceTabBar({ tab, onChange, rt }: {
  tab: TraceTab;
  onChange: (t: TraceTab) => void;
  rt: Runtime;
}) {
  /** 待审批数：tab 上打 badge（新任务打 badge 不抢 tab）。 */
  const approvalCount = rt.approvals.length;
  /** 进行中 worker 数：多智能体 tab 的 badge。 */
  const runningWorkers = rt.blocks.reduce((n, b) => {
    if (b.kind !== "agent-run" || !b.run) return n;
    return n + Object.values(b.run.workers).filter((w) => w.status === "running").length;
  }, 0);

  return (
    <div className="tj-tabbar">
      {TABS.map((t) => (
        <button
          key={t}
          type="button"
          className={`tj-tab ${tab === t ? "tj-tab-active" : ""}`}
          onClick={() => onChange(t)}
        >
          {t}
          {t === "审批" && approvalCount > 0 && <span className="tj-tab-badge tj-tab-badge-warn">{approvalCount}</span>}
          {t === "多智能体" && runningWorkers > 0 && <span className="tj-tab-badge tj-tab-badge-run">{runningWorkers}</span>}
        </button>
      ))}
      <span className="tj-tabbar-spacer" />
      <span className="tj-tabbar-conv">{rt.snapshot?.conversationId ?? ""}</span>
    </div>
  );
}

/* ══════════════ 上下文仪表盘 ══════════════ */

/**
 * 按 dsh-context 上下文页的高保真布局：
 *   指标卡行（轮次/步数/技能加载/模型调用 + 上下文文件行）
 *   → 三列计数条（输入输出 / 工具使用 / 命令执行）
 *   → Token 统计（环图 + 双列图例，中心总用量）
 *   → 当前上下文（大数字 + 堆叠条 + 分类占比）
 *   → 资源清单（逐分类 项数/≈token/占比）
 *   → 右列：Token 用量（缓存占比）+ 耗时统计环 + 资源树语义
 *
 * 数据全部真实：buckets（6 类）、snapshot.stats、trajectoryDeep 的
 * assistantRequests（逐请求 usage/duration → 耗时分布 + 工具计数）。
 */
export function ContextDashboard({ rt }: { rt: Runtime }) {
  const [data, setData] = useState<ContextBreakdown | null>(null);
  const [busy, setBusy] = useState(true);
  const [budget, setBudget] = useState<Awaited<ReturnType<Runtime["contextBudget"]>> | null>(null);
  /** 逐请求 usage + 耗时（deep 直读，算耗时分布与缓存占比）。 */
  const [deep, setDeep] = useState<{
    requests: Array<{ usage?: UsageItem; durationMs?: number; at: string; model?: string; turn?: number }>;
    toolCounts: Array<{ name: string; count: number }>;
  } | null>(null);

  const load = async () => {
    setBusy(true);
    setData(await rt.contextBreakdown());
    try { setBudget(await rt.contextBudget()); } catch { setBudget(null); }
    try {
      const b = typeof window !== "undefined" ? window.cerebro : undefined;
      const d = await b?.trajectoryDeep?.();
      if (d) {
        /** trace 里按工具名计数（真实调用分布，对应截图"工具使用 bash 271"）。 */
        const toolMap = new Map<string, number>();
        for (const e of rt.trace) {
          if (e.type === "tool" && e.tool) toolMap.set(e.tool, (toolMap.get(e.tool) ?? 0) + 1);
        }
        setDeep({
          requests: d.assistantRequests.map((r) => ({ usage: r.usage, durationMs: r.durationMs, at: r.at, model: r.model, turn: r.turn })),
          toolCounts: [...toolMap.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
        });
      }
    } catch { /* deep 缺席不影响主仪表盘 */ }
    setBusy(false);
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const total = data?.total ?? 0;
  const win = data?.window ?? 0;
  const percent = data?.percent ?? (win > 0 ? (total / win) * 100 : 0);
  const shown = useMemo(
    () => (data?.buckets ?? []).filter((b) => b.tokens > 0).sort((a, b) => b.tokens - a.tokens),
    [data],
  );

  /** 环图分段（SVG stroke-dasharray）。 */
  const donut = (() => {
    const R = 52;
    const C = 2 * Math.PI * R;
    let offset = 0;
    return shown.map((b) => {
      const frac = total > 0 ? b.tokens / total : 0;
      const seg = {
        key: b.key,
        color: TONE[b.key] ?? "#c8d4e8",
        dash: `${frac * C} ${C}`,
        offset: -offset * C,
      };
      offset += frac;
      return seg;
    });
  })();

  /** 耗时分布（deep 逐请求 durationMs → 模型等待占比），无数据时不画。 */
  const timing = (() => {
    const withDur = (deep?.requests ?? []).filter((r) => typeof r.durationMs === "number" && r.durationMs > 0);
    if (withDur.length === 0) return null;
    const totalMs = withDur.reduce((n, r) => n + (r.durationMs ?? 0), 0);
    const avgMs = Math.round(totalMs / withDur.length);
    return { count: withDur.length, totalMs, avgMs };
  })();

  /** 会话累计用量（缓存占比核心）。 */
  const sessionUsage = useMemo(() => {
    const reqs = (deep?.requests ?? []).filter((r) => r.usage);
    return reqs.length > 0 ? aggregateUsage(reqs) : null;
  }, [deep]);

  /**
   * 上下文趋势（dsh「DNA 面积图」的 Cortex 版）：
   * X = 请求序号，Y = 累计输入侧（堆叠：未命中/缓存读）+ 输出。
   * 每个请求一条竖带 —— 直观看到"上下文随任务推进的爬坡"与压缩后的骤降。
   */
  const trend = useMemo(() => {
    const reqs = (deep?.requests ?? []).filter((r) => r.usage);
    if (reqs.length < 2) return null;
    type Pt = { i: number; input: number; cacheRead: number; plain: number; output: number; cum: number; turn?: number; at: string };
    let cum = 0;
    const pts: Pt[] = reqs.map((r, i) => {
      const u = r.usage!;
      const plain = u.input ?? 0;
      const cacheRead = u.cacheRead ?? 0;
      const output = u.output ?? 0;
      cum += plain + cacheRead + output;
      return { i: i + 1, input: plain + cacheRead, cacheRead, plain, output, cum, turn: r.turn, at: r.at };
    });
    const maxY = Math.max(...pts.map((p) => p.cum)) || 1;
    return { pts, maxY };
  }, [deep]);

  /** 轮次分组（轮次详情卡：按轮聚合请求数/token/耗时）。 */
  const turnCards = useMemo(() => {
    const byTurn = new Map<number, { turn: number; count: number; tokens: number; ms: number; at: string }>();
    for (const r of deep?.requests ?? []) {
      if (r.turn === undefined) continue;
      const cur = byTurn.get(r.turn) ?? { turn: r.turn, count: 0, tokens: 0, ms: 0, at: r.at };
      cur.count += 1;
      cur.tokens += (r.usage?.totalTokens ?? 0);
      cur.ms += (r.durationMs ?? 0);
      byTurn.set(r.turn, cur);
    }
    return [...byTurn.values()].sort((a, b) => a.turn - b.turn);
  }, [deep]);

  const stats = rt.snapshot?.stats;
  return (
    <div className="tj-dash">
      <div className="tj-dash-refresh">
        <button type="button" className="icon-button" title="刷新" onClick={() => void load()}>
          <RefreshCw size={13} className={busy ? "spin" : ""} />
        </button>
      </div>

      {/* ── 指标卡行：大数字 + 标签（dsh 16 轮次 / 516 步数 形态） ── */}
      <div className="tj-cards tj-cards-big">
        <div className="tj-card"><b>{stats?.userMessages ?? data?.messageCount ?? 0}</b><span>用户消息</span></div>
        <div className="tj-card"><b>{stats?.assistantMessages ?? 0}</b><span>模型回复</span></div>
        <div className="tj-card"><b>{stats?.toolCalls ?? 0}</b><span>工具调用</span></div>
        <div className="tj-card"><b>{data?.toolResultCount ?? 0}</b><span>工具结果</span></div>
        <div className="tj-card"><b>{data?.compactionCount ?? 0}</b><span>压缩次数</span></div>
      </div>

      {data === null ? (
        <p className="tj-empty">{busy ? "读取中…" : "读不到上下文用量（运行时未就绪）"}</p>
      ) : (
        <div className="tj-dash-cols">
          {/* ══════ 左列（主区） ══════ */}
          <div className="tj-dash-main">
            {/* Token 统计：环图 + 双列图例（dsh 0.5% 系统提示词 形态） */}
            <section className="tj-panel">
              <div className="tj-panel-head">
                <h3 className="tj-panel-title">Token 统计</h3>
                <span className="tj-panel-note">估算占比 · 分项按字符量缩放到真实总量</span>
              </div>
              {shown.length === 0 ? (
                <p className="tj-empty">还没有内容进入上下文。</p>
              ) : (
                <div className="tj-donut-wrap">
                  <svg viewBox="0 0 130 130" className="tj-donut" role="img" aria-label="Token 构成环图">
                    <circle cx="65" cy="65" r="52" fill="none" stroke="var(--surface-panel)" strokeWidth="14" />
                    {donut.map((d) => (
                      <circle key={d.key} cx="65" cy="65" r="52" fill="none"
                        stroke={d.color} strokeWidth="14"
                        strokeDasharray={d.dash} strokeDashoffset={d.offset}
                        transform="rotate(-90 65 65)" />
                    ))}
                    <text x="65" y="61" textAnchor="middle" className="tj-donut-num">{fmtTok(total)}</text>
                    <text x="65" y="77" textAnchor="middle" className="tj-donut-label">总用量</text>
                  </svg>
                  <div className="tj-legend tj-legend-cols">
                    {shown.map((b) => (
                      <div key={b.key} className="tj-legend-row">
                        <span className="tj-swatch" style={{ background: TONE[b.key] ?? "#c8d4e8" }} />
                        <span className="tj-legend-label">{b.label}</span>
                        <b className="tj-legend-pct-big">{total > 0 ? `${Math.round((b.tokens / total) * 100)}%` : "0%"}</b>
                        <span className="tj-legend-approx">≈{fmtTok(b.tokens)}</span>
                        <span className="tj-legend-count">{b.count} 项</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>

            {/* 当前上下文：大数字 + 堆叠条 + 分类占比（dsh 145.1k / 14.5% 形态） */}
            <section className="tj-panel">
              <div className="tj-panel-head">
                <h3 className="tj-panel-title">当前上下文</h3>
                <span className="tj-panel-note">{data.messageCount} 条消息</span>
              </div>
              <div className="tj-stack-head">
                <b className="tj-stack-num">{fmtTok(total)}</b>
                <span className="tj-stack-win">/ {fmtTok(win)} tokens</span>
                <span className="tj-stack-pct">{percent.toFixed(1)}%</span>
              </div>
              <div className="tj-stack tj-stack-big">
                {shown.map((b) => (
                  <span key={b.key}
                    style={{ width: `${total > 0 ? (b.tokens / total) * 100 : 0}%`, background: TONE[b.key] ?? "#c8d4e8" }}
                    title={`${b.label} ${fmtTok(b.tokens)} tok`} />
                ))}
              </div>
              <div className="tj-stack-legend">
                {shown.map((b) => (
                  <span key={b.key} className="tj-stack-chip">
                    <span className="tj-swatch" style={{ background: TONE[b.key] ?? "#c8d4e8" }} />
                    {b.label} <b>≈{total > 0 ? Math.round((b.tokens / total) * 100) : 0}%</b>
                    <em>{fmtTok(b.tokens)}</em>
                  </span>
                ))}
              </div>
            </section>

            {/* 工具使用分布（dsh bash 271 / edit 138 形态） */}
            {deep && deep.toolCounts.length > 0 ? (
              <section className="tj-panel">
                <div className="tj-panel-head">
                  <h3 className="tj-panel-title">工具使用</h3>
                  <span className="tj-panel-note">{deep.toolCounts.reduce((n, x) => n + x.count, 0)} 次调用</span>
                </div>
                <div className="tj-tool-counts">
                  {deep.toolCounts.slice(0, 12).map((tc) => (
                    <span key={tc.name} className="tj-tool-count">
                      <span className="tj-swatch" style={{ background: TONE.toolCall }} />
                      {tc.name} <b>{tc.count}</b>
                    </span>
                  ))}
                </div>
              </section>
            ) : null}

            {/* 上下文趋势（dsh DNA 面积图形态：堆叠面积 + 轮次分隔） */}
            {trend ? (
              <section className="tj-panel">
                <div className="tj-panel-head">
                  <h3 className="tj-panel-title">上下文趋势</h3>
                  <span className="tj-panel-note">按请求 · 累计 {fmtTok(trend.pts[trend.pts.length - 1].cum)} tok</span>
                </div>
                <svg viewBox="0 0 600 160" className="tj-trend" role="img" aria-label="上下文趋势面积图">
                  {/* 网格横线（4 档） */}
                  {[0.25, 0.5, 0.75, 1].map((f) => (
                    <line key={f} x1="0" x2="600" y1={150 - f * 135} y2={150 - f * 135}
                      stroke="var(--border-line)" strokeWidth="0.5" />
                  ))}
                  {trend.pts.map((p) => {
                    const bw = 600 / trend.pts.length;
                    const x = (p.i - 1) * bw;
                    const hPlain = (p.plain / trend.maxY) * 135;
                    const hCache = (p.cacheRead / trend.maxY) * 135;
                    const hOut = (p.output / trend.maxY) * 135;
                    return (
                      <g key={p.i}>
                        {/* 堆叠条：缓存读（蓝紫）+ 未命中（品牌蓝）+ 输出（绿） */}
                        <rect x={x} y={150 - hCache} width={bw - 1} height={hCache} fill="#a78bfa" opacity="0.75">
                          <title>{`#${p.i} 缓存读 ${fmtTok(p.cacheRead)}`}</title>
                        </rect>
                        <rect x={x} y={150 - hCache - hPlain} width={bw - 1} height={hPlain} fill="#4779f5" opacity="0.8">
                          <title>{`#${p.i} 未命中 ${fmtTok(p.plain)}`}</title>
                        </rect>
                        <rect x={x} y={150 - hCache - hPlain - hOut} width={bw - 1} height={hOut} fill="#35a87c" opacity="0.85">
                          <title>{`#${p.i} 输出 ${fmtTok(p.output)} · 累计 ${fmtTok(p.cum)}${p.turn ? ` · 第${p.turn}轮` : ""}`}</title>
                        </rect>
                      </g>
                    );
                  })}
                  {/* 轮次分隔虚线 */}
                  {trend.pts.filter((p, i, a) => p.turn !== undefined && (i === 0 || a[i - 1].turn !== p.turn)).slice(1).map((p) => (
                    <line key={`sep-${p.i}`} x1={(p.i - 1) * (600 / trend.pts.length)} x2={(p.i - 1) * (600 / trend.pts.length)}
                      y1="10" y2="150" stroke="var(--text-soft)" strokeWidth="0.5" strokeDasharray="3 3" opacity="0.6" />
                  ))}
                  <line x1="0" x2="600" y1="150" y2="150" stroke="var(--border-strong)" strokeWidth="0.5" />
                </svg>
                <div className="tj-trend-legend">
                  <span><span className="tj-swatch" style={{ background: "#4779f5" }} />未命中输入</span>
                  <span><span className="tj-swatch" style={{ background: "#a78bfa" }} />缓存读</span>
                  <span><span className="tj-swatch" style={{ background: "#35a87c" }} />输出</span>
                  <span className="tj-dim">虚线 = 轮次边界</span>
                </div>
              </section>
            ) : null}

            {/* 轮次详情（dsh 第 16 轮 8 步 卡片形态） */}
            {turnCards.length > 0 ? (
              <section className="tj-panel">
                <div className="tj-panel-head">
                  <h3 className="tj-panel-title">轮次详情</h3>
                  <span className="tj-panel-note">{turnCards.length} 轮</span>
                </div>
                <div className="tj-turncards">
                  {turnCards.map((t) => (
                    <div key={t.turn} className="tj-turncard">
                      <b>第 {t.turn} 轮</b>
                      <span className="tj-turncard-meta">{t.count} 次请求</span>
                      <span className="tj-turncard-meta">{fmtTok(t.tokens)} tok</span>
                      <span className="tj-turncard-meta">{t.ms > 0 ? `${(t.ms / 1000).toFixed(1)}s` : "—"}</span>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}
          </div>

          {/* ══════ 右列（侧面板） ══════ */}
          <div className="tj-dash-side">
            {/* Token 用量（dsh 缓存中 76.8M / 1127.78 形态） */}
            <section className="tj-panel">
              <h3 className="tj-panel-title">Token 用量</h3>
              {sessionUsage ? (
                <div className="tj-usage-rows">
                  <div className="tj-usage-row">
                    <span>输入侧</span>
                    <b>{fmtTok(sessionUsage.inputTotal)}</b>
                  </div>
                  {sessionUsage.reasoningTotal > 0 && (
                    <div className="tj-usage-row tj-usage-sub">
                      <span>推理</span>
                      <b>{fmtTok(sessionUsage.reasoningTotal)}</b>
                    </div>
                  )}
                  <div className="tj-usage-row">
                    <span>输出</span>
                    <b>{fmtTok(sessionUsage.outputTotal)}</b>
                  </div>
                  {sessionUsage.cacheHitRate !== null && (
                    <div className="tj-usage-row tj-usage-hl">
                      <span>缓存命中率</span>
                      <b>{pct(sessionUsage.cacheHitRate)}</b>
                    </div>
                  )}
                  {timing && (
                    <>
                      <div className="tj-usage-row">
                        <span>模型耗时</span>
                        <b>{(timing.totalMs / 1000).toFixed(1)}s</b>
                      </div>
                      <div className="tj-usage-row tj-usage-sub">
                        <span>平均 / 请求</span>
                        <b>{(timing.avgMs / 1000).toFixed(1)}s × {timing.count}</b>
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <p className="tj-empty">还没有请求用量数据。</p>
              )}
            </section>

            {/* 上下文资源（dsh 右侧资源树形态：逐分类 项数/≈token/占比） */}
            <section className="tj-panel">
              <h3 className="tj-panel-title">上下文资源</h3>
              {shown.length === 0 ? (
                <p className="tj-empty">暂无。</p>
              ) : (
                <div className="tj-res-list">
                  {shown.map((b) => (
                    <div key={b.key} className="tj-res-row">
                      <span className="tj-swatch" style={{ background: TONE[b.key] ?? "#c8d4e8" }} />
                      <span className="tj-legend-label">{b.label}</span>
                      <span className="tj-legend-count">{b.count} 项</span>
                      <b>≈{fmtTok(b.tokens)}</b>
                      <span className="tj-legend-pct">{total > 0 ? Math.round((b.tokens / total) * 100) : 0}%</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* 压缩预算（阈值/保留——预算语义在右列收尾） */}
            {budget?.compaction ? (
              <section className="tj-panel">
                <h3 className="tj-panel-title">压缩预算</h3>
                <div className="tj-usage-rows">
                  <div className="tj-usage-row">
                    <span>触发阈值</span>
                    <b>{fmtTok(budget.compaction.triggerTokens)}</b>
                  </div>
                  <div className="tj-usage-row tj-usage-sub">
                    <span>保留余量</span>
                    <b>{fmtTok(budget.compaction.reserveTokens)}</b>
                  </div>
                  <div className="tj-usage-row tj-usage-sub">
                    <span>近期保留</span>
                    <b>{fmtTok(budget.compaction.keepRecentTokens)}</b>
                  </div>
                </div>
              </section>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

/* ══════════════ 多智能体 ══════════════ */

export function MultiAgentPanel({ rt }: { rt: Runtime }) {
  const runs = rt.blocks.filter((b) => b.kind === "agent-run" && b.run);
  if (runs.length === 0) {
    return <p className="tj-empty tj-lane-pad">这个会话还没有多智能体协作记录。用「多 Agent 协作」发起一次委派后，worker 的实时状态会出现在这里。</p>;
  }
  return (
    <div className="tj-lane">
      {runs.map((b) => {
        const run = b.run!;
        const workers = run.order.map((id) => run.workers[id]).filter(Boolean);
        const done = workers.filter((w) => w.status === "ok").length;
        const failed = workers.filter((w) => w.status === "failed").length;
        const running = workers.filter((w) => w.status === "running").length;
        return (
          <section key={b.id} className="tj-panel">
            <h3 className="tj-panel-title">
              协作运行 {run.traceId.slice(0, 8)}
              <em className="tj-run-stats">
                {workers.length} worker{running > 0 ? ` · ${running} 运行中` : ""}{failed > 0 ? ` · ${failed} 失败` : ""}
                {run.cost ? ` · ${fmtTok(run.cost.tokens ?? 0)} tok` : ""}
              </em>
            </h3>
            <div className="tj-worker-grid">
              {workers.map((w) => (
                <div key={w.id} className={`tj-worker tj-worker-${w.status}`}>
                  <div className="tj-worker-head">
                    <span className={`tl-dot ${w.status === "running" ? "run" : w.status === "ok" ? "ok" : "bad"}`} />
                    <b>{w.title}</b>
                    <span className="tj-worker-status">
                      {w.status === "running" ? "运行中" : w.status === "ok" ? "完成" : "失败"}
                    </span>
                  </div>
                  {w.steps.length > 0 && (
                    <div className="tj-worker-steps">
                      {w.steps.slice(-4).map((s, i) => (
                        <div key={i} className="tj-worker-step">
                          <code>{s.tool}</code>
                          <span>{s.arg.slice(0, 60)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {w.error && <div className="tj-worker-error">{w.error}</div>}
                  {w.text && <div className="tj-worker-text">{w.text.slice(0, 200)}{w.text.length > 200 ? "…" : ""}</div>}
                </div>
              ))}
            </div>
            <div className="tj-cumrow">
              <span>{done}/{workers.length} 完成</span>
              {run.cost && <span>· 成本 {fmtTok(run.cost.tokens ?? 0)} tok</span>}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/* ══════════════ 编队（任务） ══════════════ */

export function SquadPanel({ rt }: { rt: Runtime }) {
  if (rt.tasks.length === 0) {
    return <p className="tj-empty tj-lane-pad">还没有任务。agent 用 task 工具创建的任务会出现在这里（状态点：灰=待处理、琥珀=进行中、绿=完成、红=失败）。</p>;
  }
  return (
    <div className="tj-lane">
      <div className="tj-panel">
        <h3 className="tj-panel-title">任务 {rt.tasks.length} 项</h3>
        <div className="tj-task-list">
          {rt.tasks.map((t) => (
            <div key={t.id} className="tj-task">
              <span className={`tl-dot ${t.status === "运行中" ? "run" : t.status === "已完成" ? "ok" : t.status === "失败" ? "bad" : "info"}`} />
              <b className="tj-task-title">{t.title}</b>
              <span className="tj-task-status">{t.status}</span>
              {t.tools > 0 && <span className="tj-task-meta">{t.tools} 次工具</span>}
              {t.blocked > 0 && <span className="tj-task-meta tj-bad-text">{t.blocked} 拦截</span>}
              <span className="tj-task-meta">
                {t.endedAt && t.startedAt ? `${Math.round((t.endedAt - t.startedAt) / 1000)}s` : t.status === "运行中" ? "进行中" : ""}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ══════════════ 审批 ══════════════ */

/** 单张待审批卡：面板内直接处理（三键 + 倒计时 + 命中规则），不必切回对话区。 */
function ApprovalCardRow({ req, onDecide, busyId }: {
  req: ApprovalRequest;
  onDecide: (id: string, d: "allow" | "always" | "deny") => void;
  busyId: string | null;
}) {
  /** 1s tick 驱动倒计时重渲染（与 ApprovalCard 同策略）。 */
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const remain = approvalRemainingMs(req);
  const busy = busyId === req.id;
  const external = Boolean(req.external);

  return (
    <div className="tj-approval-card">
      <div className="tj-approval-head">
        <code>{req.tool}</code>
        <span className="tj-approval-target">{req.target}</span>
        {remain !== null && (
          <span className={`tj-approval-timer ${remain < 30_000 ? "tj-approval-timer-low" : ""}`}>
            {remain < 60_000 ? `${Math.ceil(remain / 1000)}s` : `${Math.floor(remain / 60000)}:${String(Math.ceil(remain / 1000) % 60).padStart(2, "0")}`}
          </span>
        )}
      </div>
      {req.matchedRule && (
        <div className="tj-approval-rule">命中规则 {req.matchedRule}</div>
      )}
      {external && (
        <div className="tj-approval-rule tj-approval-rule-ext">会话外路径 · 「总是允许」按目录记</div>
      )}
      <div className="tj-approval-actions">
        <button type="button" className="tj-approval-btn tj-approval-allow" disabled={busy}
          onClick={() => onDecide(req.id, "allow")} title="Enter 同义：只放行这一次">
          <Check size={13} /> 允许本次
        </button>
        <button type="button" className="tj-approval-btn tj-approval-always" disabled={busy}
          onClick={() => onDecide(req.id, "always")}
          title={external ? "按目录放行（本会话）" : "按工具放行（本会话）"}>
          总是允许
        </button>
        <button type="button" className="tj-approval-btn tj-approval-deny" disabled={busy}
          onClick={() => onDecide(req.id, "deny")} title="拒绝并把理由交回模型">
          <ShieldX size={13} /> 拒绝
        </button>
        {busy && <span className="tj-approval-busy">处理中…</span>}
      </div>
    </div>
  );
}

export function ApprovalPanel({ rt }: { rt: Runtime }) {
  /**
   * 待审批卡**面板内直接处理**（三键 + 倒计时 + 命中规则），不再是
   * "只做汇总展示"——轨迹页打开时正好是长任务观察窗口，此时审批
   * 弹卡在对话区反而要切走。历史审计行（trace 的 blocked）在下方。
   */
  const auditRows = useMemo(
    () => rt.trajectory.events.filter(
      (e) => e.type === "blocked" || e.type === "approval_requested" || e.type === "approval_resolved",
    ),
    [rt.trajectory.events],
  );

  return (
    <div className="tj-lane">
      <section className="tj-panel">
        <h3 className="tj-panel-title">待审批 {rt.approvals.length > 0 ? <span className="tj-bad-text">{rt.approvals.length}</span> : ""}</h3>
        {rt.approvals.length === 0 ? (
          <p className="tj-empty">没有等待处理的审批。</p>
        ) : (
          rt.approvals.map((a) => (
            <ApprovalCardRow key={a.id} req={a} onDecide={rt.decideApproval} busyId={rt.approvalBusy} />
          ))
        )}
      </section>

      <section className="tj-panel">
        <h3 className="tj-panel-title">拦截记录 {auditRows.length} 条</h3>
        {auditRows.length === 0 ? (
          <p className="tj-empty">这个会话没有拦截/审批拒绝记录 —— 安全策略没有拦过任何操作。</p>
        ) : (
          <div className="tj-rows">
            {auditRows.map((e) => (
              <div key={`a-${e.seq}-${e.at}`} className={`tj-row ${e.status === "fail" ? "tj-row-bad" : ""}`}>
                <span className="tj-row-seq">{e.seq}</span>
                <span className={`tj-tag ${e.type === "blocked" ? "tj-tag-warn" : "tj-tag-tool"}`}>{e.type === "blocked" ? "拦截" : "审批"}</span>
                <span className="tj-row-text">
                  {e.tool && <code>{e.tool}</code>}
                  <span className="tj-row-sum">{e.summary ?? ""}</span>
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/* ══════════════ TraceShell：tab 行 + 内容切换 ══════════════ */

/**
 * 轨迹页外壳。
 *
 * ## "对话" tab 怎么显示聊天流
 *
 * 聊天流（conversation + composer）是 ChatPage 的 JSX，无法整体搬进
 * 这里 —— 所以用 children 通道：ChatPage 把它原有的对话区 JSX 作为
 * children 传入，activeTab === "对话" 时渲染 children，其余 tab 渲染
 * 各自面板。trace-mode 的 CSS 改成按 data-tab 隐藏：
 *   · 非对话 tab → 隐藏 conversation/composer（与旧行为一致）
 *   · 对话 tab   → 全部显示（等于没进轨迹模式，只是多了 tab 行）
 *
 * ## 切会话时 tab 重置回"轨迹"
 *
 * 进入轨迹模式的入口就是"查看轨迹"，默认页签理应是轨迹本身；用户
 * 切到对话 tab 后点别的会话，重新落回轨迹 —— 这是可预期的复位。
 */
export function TraceShell({ rt, title, onExit }: {
  rt: Runtime;
  title: string;
  onExit: () => void;
}) {
  const [activeTab, setActiveTab] = useState<TraceTab>("轨迹");
  return (
    <div
      className="trace-fullscreen tj-shell"
      data-tab={activeTab}
      style={{
        display: "flex", flexDirection: "column",
        flex: 1, minHeight: 0, height: "auto",
      }}
    >
      {/* 第一行：返回 + 标题 + 退出（与旧轨迹页头一致） */}
      <div className="tj-shell-head">
        <button type="button" className="tj-shell-back" onClick={onExit}>‹ 对话</button>
        <h2 className="tj-shell-title">轨迹 · {title}</h2>
        <span className="tj-shell-spacer" />
        <button type="button" className="tj-shell-exit" onClick={onExit}>退出轨迹</button>
      </div>

      {/* 第二行：六个 tab */}
      <TraceTabBar tab={activeTab} onChange={setActiveTab} rt={rt} />

      {/* 内容区：五个数据面板（返回对话走左上角"‹ 对话"按钮） */}
      {activeTab === "轨迹" ? (
        <TraceFullscreen rt={rt} title={title} onExit={onExit} />
      ) : activeTab === "上下文" ? (
        <ContextDashboard rt={rt} />
      ) : activeTab === "多智能体" ? (
        <MultiAgentPanel rt={rt} />
      ) : activeTab === "编队" ? (
        <SquadPanel rt={rt} />
      ) : (
        <ApprovalPanel rt={rt} />
      )}
    </div>
  );
}
