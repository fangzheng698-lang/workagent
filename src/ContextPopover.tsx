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
import { useEffect, useRef, useState } from "react";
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
  /**
   * 压缩净收益（单次 + 趋势）。
   *
   * 为什么要显示摘要成本：那是一次**完整请求**（整段待压历史作为输入），
   * 常常比压缩省下的空间还大。不显示它的话，"压缩有效"永远只是个感觉。
   */
  const [payoff, setPayoff] = useState<Awaited<ReturnType<Runtime["contextPayoff"]>> | null>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const load = async () => {
    setBusy(true);
    setData(await rt.contextBreakdown());
    /* 预算查询失败不该让弹层卡在 loading —— 它是解释性信息 */
    try {
      setBudget(await rt.contextBudget());
    } catch {
      setBudget(null);
    }
    try {
      setPayoff(await rt.contextPayoff());
    } catch {
      setPayoff(null);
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

  /**
   * 弹层从输入框向上长。压缩后多出收益、损失、累计三段，
   * 高度会超过对话区，而 `.conversation-page` 是 overflow:hidden，
   * 顶部就被窗口裁掉。这里按裁剪祖先的上沿封顶，正文在弹层内滚。
   */
  useEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const fit = () => {
      const page = el.closest(".chat-page");
      const limitTop = (page?.getBoundingClientRect().top ?? 0) + 8;
      const available = Math.floor(el.getBoundingClientRect().bottom - limitTop);
      if (available < 80) return;
      const next = `${available}px`;
      if (el.style.maxHeight !== next) el.style.maxHeight = next;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [data, payoff, budget, compactMsg]);

  const total = data?.total ?? 0;
  const win = data?.window ?? 0;
  const percent = data?.percent ?? (win > 0 ? (total / win) * 100 : 0);
  // 只显示有内容的分类，避免一排 0 噪声
  const shown = (data?.buckets ?? []).filter((b) => b.tokens > 0).sort((a, b) => b.tokens - a.tokens);
  const biggest = shown[0];

  return (
    <div className="ctx-pop" ref={popRef} onClick={(e) => e.stopPropagation()}>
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
        <div className="ctx-pop-scroll">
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

          {/*
            压缩净收益：把"账面腾出"与"真实成本"并列。
            摘要请求是一次完整请求（整段历史作为输入），这笔开销原本
            完全不可见 —— 只报"省了多少"会系统性高估收益。
          */}
          {payoff?.last && (
            <div className="payoff-block">
              <p className="ctx-pop-note">
                上次压缩：腾出 <b>{fmtOr(payoff.last.reclaimedTokens)}</b>
                {" − "}摘要 {payoff.last.summaryCostTokens === null ? "未提供" : fmt(payoff.last.summaryCostTokens)}
                {" − "}重读 {fmtOr(payoff.last.recallCostTokens, "0")}
                {" = "}净收益 <b className={payoff.last.netTokens !== null && payoff.last.netTokens < 0 ? "payoff-bad" : "payoff-good"}>
                  {fmtOr(payoff.last.netTokens)}
                </b> tok
                {payoff.last.durationMs !== null ? `（耗时 ${(payoff.last.durationMs / 1000).toFixed(1)}s）` : ""}
              </p>
              {payoff.last.netTokens !== null && payoff.last.netTokens <= 0 && (
                <p className="ctx-pop-note payoff-bad">
                  这次压缩账面没赚：摘要请求本身的开销接近甚至超过腾出的空间。
                  {payoff.last.reason === "manual" ? "手动压缩若不是为了换话题，收益通常在 token 账上不成立。" : ""}
                </p>
              )}
              {/*
                明确写出"算不出什么"。
                不给信息损失分数，是因为摘要长度与信息量不成正比 ——
                给个 87% 会让人以为没问题，而真实情况可能是最关键的 13% 丢了。
              */}
              <details className="payoff-details">
                <summary>还有哪些算不出来</summary>
                <ul>
                  {payoff.last.notMeasurable.map((x) => (
                    <li key={x}>{x}</li>
                  ))}
                </ul>
              </details>
            </div>
          )}
          {/*
            趋势：单次回答"这一次如何"，趋势回答"阈值设对没"。
            只给单次的话，用户看到一次负收益会以为坏了，而它可能正常。
          */}
          {/*
            压缩信息损失：按 SDK 的真实规则核算，三类流向分开列。

            为什么不给一个「保真度」数字：摘要长度与信息量不成正比，
            给 87% 会让人以为没问题，而最关键的 13% 可能正是被压掉的。
            这里只报信息流向 —— 哪些字节逐字保留、哪些经摘要、
            哪些确定丢弃（thinking / 图片 / 超长工具结果）。
          */}
          {payoff?.loss && (
            <div className="payoff-block">
              <p className="ctx-pop-note">
                <b>这次压缩丢了什么</b>
              </p>
              <p className="ctx-pop-note">
                · 逐字保留 <b>{fmt(payoff.loss.verbatim.tokens)}</b> tok（切点之后，零损失）
              </p>
              <p className="ctx-pop-note">
                · 经摘要 {fmt(payoff.loss.summarized.sentChars)} 字符
                {payoff.loss.summarized.summaryRatio !== null
                  ? ` → 摘要 ${fmt(payoff.loss.summarized.summaryChars ?? 0)} 字符（压缩比 ${(payoff.loss.summarized.summaryRatio * 100).toFixed(1)}%）`
                  : "（摘要长度未知）"}
              </p>
              {(payoff.loss.dropped.thinkingChars > 0 ||
                payoff.loss.dropped.toolResultOverflowChars > 0 ||
                payoff.loss.dropped.imageCount > 0) && (
                <p className="ctx-pop-note payoff-bad">
                  · 确定丢弃：
                  {payoff.loss.dropped.thinkingChars > 0
                    ? `thinking ${fmt(payoff.loss.dropped.thinkingChars)} 字符 `
                    : ""}
                  {payoff.loss.dropped.toolResultOverflowChars > 0
                    ? `工具结果溢出 ${fmt(payoff.loss.dropped.toolResultOverflowChars)} 字符（${payoff.loss.dropped.truncatedToolResults} 条超限）`
                    : ""}
                  {payoff.loss.dropped.imageCount > 0 ? ` 图片 ${payoff.loss.dropped.imageCount} 个` : ""}
                </p>
              )}
              {/*
                把"压缩比 ≠ 保真度"写进界面，而不是只写在代码注释里。
                用户看到 12% 会本能地当成"保住了 12%"，这个误解必须当场纠正。
              */}
              <p className="ctx-pop-note">
                压缩比只说明压掉了多少，<b>不说明丢掉的部分重不重要</b>。
                摘要 3000 字可能完整保住验收标准，也可能全是废话而漏掉关键决策 —— 代码无法判断。
              </p>
              {payoff.loss.dropped.notes.length > 0 && (
                <details className="payoff-details">
                  <summary>为什么 thinking 和部分工具结果完全没进摘要</summary>
                  <ul>
                    {payoff.loss.dropped.notes.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}

          {payoff?.trend && payoff.trend.count > 0 && (
            <p className="ctx-pop-note">
              累计 {payoff.trend.count} 次压缩 · 腾出 {fmtOr(payoff.trend.totalReclaimed)} · 净收益{" "}
              <b>{fmtOr(payoff.trend.totalNet)}</b>
              {payoff.trend.summaryCostShare !== null
                ? `（摘要成本占腾出量 ${Math.round(payoff.trend.summaryCostShare * 100)}%）`
                : ""}
              <br />
              <span className={payoff.trend.summaryCostShare !== null && payoff.trend.summaryCostShare > 0.5 ? "payoff-bad" : ""}>
                {payoff.trend.verdict}
              </span>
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
        </div>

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

/**
 * 可空数字的格式化。
 *
 * 净收益相关字段大量是 `number | null`（拿不到就是 null）。
 * 不能直接传给 `fmt`，也不能显示 "null" —— 后者会让人以为是错误值，
 * 而实际含义是"这次没取到数据"。
 */
function fmtOr(n: number | null | undefined, fallback = "—"): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return fallback;
  return fmt(n);
}

function fmt(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
