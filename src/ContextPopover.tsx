/**
 * 上下文用量详情弹层 —— 点输入框右下角的 ctx chip 打开。
 *
 * 之前那个 chip 点一下直接触发压缩，用户完全不知道自己在压什么。
 * 现在改成：先看清楚（总量/窗口/按来源的分布/消息与工具条数），
 * 再决定要不要压。
 *
 * 数据口径必须诚实：总量是 SDK `getContextUsage()` 的真实值；
 * 分项 token 是按字符量估算后**等比缩放到真实总量**的，
 * 所以分项相加恰好等于总量，且每个分项标注「估算」。
 */
import { useEffect, useState } from "react";
import { RefreshCw, Minimize2, X, Check, AlertTriangle } from "lucide-react";
import type { ContextBreakdown } from "./bridge";
import type { Runtime } from "./usePiRuntime";

const TONE: Record<string, string> = {
  system: "#8b9dc4",
  user: "#4779f5",
  assistant: "#35a87c",
  thinking: "#a78bfa",
  toolCall: "#e5a341",
  toolResult: "#f0716f",
};

export function ContextPopover({ rt, notify, onClose }: {
  rt: Runtime; notify: (m: string) => void; onClose: () => void;
}) {
  const [data, setData] = useState<ContextBreakdown | null>(null);
  const [busy, setBusy] = useState(true);
  /** 压缩中 —— 期间按钮置灰，避免连点。 */
  const [compacting, setCompacting] = useState(false);
  /** 压缩结果就地显示：它是操作反馈，不该跑到聊天区当错误块。 */
  const [compactMsg, setCompactMsg] = useState<{ ok: boolean; text: string } | null>(null);
  /**
   * 压缩阈值与重读预算。
   *
   * 为什么要显示：这两个数字原本完全不可见。用户看到"我才用了 6 万就压缩了"
   * 会以为有问题，而其实是由 `窗口 - reserveTokens` 决定的；反过来若阈值
   * 算错（小窗口下会算出负数、导致一开会话就压缩），界面上同样看不出来。
   * 显示"到 N tok 会压缩"之后，这两类问题都能自己判断。
   */
  const [budget, setBudget] = useState<Awaited<ReturnType<Runtime["contextBudget"]>> | null>(null);

  const load = async () => {
    setBusy(true);
    setData(await rt.contextBreakdown());
    /* 预算查询失败不该让弹层卡在 loading —— 它是解释性信息 */
    try {
      setBudget(await rt.contextBudget());
    } catch {
      setBudget(null);
    }
    setBusy(false);
  };

  /**
   * 手动压缩。
   *
   * 之前这里只调 `rt.compact()`，失败时 SDK 的英文原文被塞进对话区，
   * 成功时又一点反馈都没有 —— 两种情形用户都"感觉按钮坏了"。
   * 现在：结果就地显示在按钮上方，成功报压缩前后 token，失败给中文原因。
   */
  const doCompact = async () => {
    setCompacting(true);
    setCompactMsg(null);
    const r = await rt.compact();
    setCompactMsg({ ok: r.ok, text: r.message });
    notify(r.message);
    await load();
    /* 压缩后会按预算重读关键文件；把结果也带出来，否则用户不知道
       压缩后上下文里多了什么（重读是静默的，失败也只打日志）。 */
    try {
      const rec = await rt.compactRecall();
      if (r.ok && rec) {
        setCompactMsg({
          ok: true,
          text: rec.injected
            ? `${r.message}；已重读 ${rec.picked.length} 个关键文件（约 ${rec.estimatedTokens} tok）`
            : `${r.message}；未重读文件${rec.error ? `（${rec.error}）` : ""}`,
        });
      }
    } catch {
      /* 查询失败不影响压缩结果展示 */
    }
    setCompacting(false);
  };

  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const total = data?.total ?? 0;
  const win = data?.window ?? 0;
  const percent = data?.percent ?? (win > 0 ? (total / win) * 100 : 0);
  // 只显示有内容的分类，避免一排 0 噪声
  const shown = (data?.buckets ?? []).filter((b) => b.tokens > 0).sort((a, b) => b.tokens - a.tokens);
  const biggest = shown[0];

  return (
    <div className="ctx-pop" onClick={(e) => e.stopPropagation()}>
      <div className="ctx-pop-head">
        <b>上下文用量</b>
        <div className="ctx-pop-actions">
          <button className="icon-button" title="刷新" onClick={() => void load()}>
            <RefreshCw size={13} className={busy ? "spin" : ""} />
          </button>
          <button className="icon-button" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
      </div>

      {data === null ? (
        <p className="muted-text">{busy ? "读取中…" : "读不到上下文用量（运行时未就绪）"}</p>
      ) : (
        <>
          <div className="ctx-pop-total">
            <span className="ctx-pop-pct">{percent.toFixed(0)}%</span>
            <span className="ctx-pop-num">
              {fmt(total)} / {fmt(win)} tok
            </span>
          </div>
          <div className="ctx-pop-bar">
            <span style={{ width: `${Math.min(100, percent)}%` }} />
          </div>

          {shown.length === 0 ? (
            <p className="muted-text">还没有内容进入上下文。</p>
          ) : (
            <>
              <div className="ctx-pop-stack">
                {shown.map((b) => (
                  <span
                    key={b.key}
                    style={{
                      width: `${total > 0 ? (b.tokens / total) * 100 : 0}%`,
                      background: TONE[b.key] ?? "#c8d4e8",
                    }}
                    title={`${b.label} ${fmt(b.tokens)} tok`}
                  />
                ))}
              </div>
              <div className="ctx-pop-legend">
                {shown.map((b) => (
                  <div className="ctx-legend-row" key={b.key}>
                    <span className="ctx-swatch" style={{ background: TONE[b.key] ?? "#c8d4e8" }} />
                    <span className="ctx-legend-label">{b.label}</span>
                    {b.count > 0 && <small>{b.count} 项</small>}
                    <b>{fmt(b.tokens)}</b>
                    <small className="ctx-approx">≈{total > 0 ? Math.round((b.tokens / total) * 100) : 0}%</small>
                  </div>
                ))}
              </div>
            </>
          )}

          <div className="ctx-pop-meta">
            <span>{data.messageCount} 条消息</span>
            <span>{data.toolResultCount} 个工具结果</span>
            <span>{data.compactionCount} 次压缩</span>
          </div>

          {/*
            压缩阈值随模型窗口缩放 —— 把它显示出来。
            "为什么这么早就压缩"是最容易被误认为 bug 的现象，
            而它其实由 窗口 - reserveTokens 决定。给出数字就能自证。
          */}
          {budget?.compaction && (
            <p className="ctx-pop-note">
              压缩阈值：
              <b>{fmt(budget.compaction.triggerTokens)}</b> tok
              （窗口 {fmt(budget.window)} − 预留 {fmt(budget.compaction.reserveTokens)}，
              保留最近 {fmt(budget.compaction.keepRecentTokens)}）
              {budget.compaction.scaled ? "" : "· 窗口未知，用默认值"}
            </p>
          )}
          {/*
            阈值与 SDK 实测不一致时必须显式报警。
            这种不一致意味着"界面说的"和"实际会发生的"不同，
            比不显示更危险 —— 用户会照着错的数字判断。
          */}
          {budget?.compaction && budget.sdk && budget.sdk.reserveTokens !== budget.compaction.reserveTokens && (
            <p className={`ctx-compact-msg warn`}>
              压缩阈值未生效：界面 {budget.compaction.reserveTokens}，
              实际 {budget.sdk.reserveTokens}（注入未生效，将按后者压缩）
            </p>
          )}
          {budget?.recall && (
            <p className="ctx-pop-note">
              压缩后重读预算：<b>{fmt(budget.recall.budgetTokens)}</b> tok
              （最多 {budget.recall.maxFiles} 个文件，单文件 ≤ {fmt(budget.recall.perFileTokens)}）
              {budget.recall.adaptive ? "" : "· 未取到压缩后用量，用固定值"}
            </p>
          )}

          {biggest && (
            <p className="ctx-pop-hint">
              占比最大的是<b>{biggest.label}</b>（{total > 0 ? Math.round((biggest.tokens / total) * 100) : 0}%）
              {biggest.key === "toolResult" ? "——压缩前可先看工具结果是否还能精简" : ""}
            </p>
          )}

          <p className="ctx-pop-note">
            总量为运行时真实值；分项 token 为按字符量估算后等比缩放到总量，故相加等于总量，非模型精确分词。
          </p>

          {/*
            压缩前先告诉用户"会保留什么"。
            摘要是有损的，用户点按钮前最该知道的不是"能省多少"，
            而是"哪些东西不会被省掉" —— 否则压完才发现验收标准没了。
            这里只列四类硬要求，不列全文：
            展开写满会把弹层变成文档，反而没人看。
          */}
          <p className="ctx-pop-note">
            压缩保留：验收标准（原样）· 失败方向与原因 · 未决问题 · 结论出处。其余细节会被摘要替换。
          </p>

          <div className="ctx-pop-foot">
            {compactMsg && (
              <p className={`ctx-compact-msg ${compactMsg.ok ? "ok" : "warn"}`}>
                {compactMsg.ok ? <Check size={12} /> : <AlertTriangle size={12} />}
                {compactMsg.text}
              </p>
            )}
            <button
              className="secondary-button"
              disabled={compacting || total === 0}
              title={total === 0 ? "还没有内容进入上下文" : "把历史对话压缩成摘要，腾出窗口空间"}
              onClick={() => void doCompact()}
            >
              <Minimize2 size={13} className={compacting ? "spin" : ""} />
              {compacting ? "压缩中…" : "立即压缩"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function fmt(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
