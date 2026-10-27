/**
 * 审批卡。
 *
 * ## 为什么需要它
 *
 * 旧的"部分信任 = bash 一律阻断"是**一刀切**：模型偶尔真的需要跑一条命令
 * （比如 `git status`），用户只能整体切到"完全信任"，然后所有命令都放行。
 * 安全性和可用性被绑在一起，两个都做不好。
 *
 * 现在改成逐次审批：一次命令一张卡，三个选项
 *   · 允许本次   —— 最常用的默认动作
 *   · 本会话总是允许 —— 用户在做批量任务时的省事选项（只对该工具生效）
 *   · 拒绝       —— 让模型改用文件工具，并把理由交回给它
 *
 * ## 视觉优先级
 *
 * 命令原文必须**最显眼**。审批的核心是"我看到我要放行什么"，
 * 把命令埋在灰字里等于让人闭眼签字。
 */
import { useEffect, useState } from "react";
import { AlertTriangle, Check, FolderOpen, ShieldCheck, ShieldX, Terminal } from "lucide-react";

export interface ApprovalRequest {
  id: string;
  tool: string;
  target: string;
  /**
   * 是否为「会话外路径」审批。
   *
   * 与命令审批的区别：路径是**文件级**的，读写删都落在你本机的真实文件上，
   * 而且「总是允许」的粒度是**目录**不是工具 —— 这两点必须在卡上讲清楚，
   * 否则用户以为自己只批准了"用 read 工具"这种无害的事。
   */
  external?: boolean;
  /** codemode 等父工具发出的内层调用。卡上必须写明，不能看起来像模型直接调的。 */
  parentToolCallId?: string;
  /**
   * 主进程发卡时刻与等待上限。
   *
   * 倒计时必须用这两个数，不能在渲染层另起一个 60s。
   * 两套时钟会漂移：界面还显示"还剩 10 秒"，后端已经按超时拒绝了，
   * 用户点「允许」得到的就是"我明明点了却失败"。
   */
  timeoutMs?: number;
  issuedAt?: number;
}

/** 剩余毫秒。缺时钟时返回 null —— 不假装还剩多少。 */
export function approvalRemainingMs(req: Pick<ApprovalRequest, "timeoutMs" | "issuedAt">, now = Date.now()): number | null {
  if (!req.timeoutMs || !req.issuedAt) return null;
  return Math.max(0, req.issuedAt + req.timeoutMs - now);
}

function formatRemain(ms: number): string {
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
}

export function ApprovalCard({
  req,
  onDecide,
  busy,
}: {
  req: ApprovalRequest;
  onDecide: (decision: "allow" | "always" | "deny") => void;
  busy?: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!req.issuedAt || !req.timeoutMs) return;
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [req.issuedAt, req.timeoutMs]);
  const remain = approvalRemainingMs(req, now);
  const expired = remain === 0;
  const urgent = remain != null && remain > 0 && remain <= 20_000;

  return (
    <div className={`approval-card${urgent ? " urgent" : ""}${expired ? " expired" : ""}`} role="alertdialog" aria-label="命令执行审批">
      <div className="approval-head">
        <span className="approval-ic"><AlertTriangle size={16} /></span>
        <div>
          <b>需要你确认</b>
          {req.parentToolCallId ? (
            <span>
              这是脚本里的内层调用，不是模型直接调的 <b>{req.tool}</b>。
              父调用 <b>{req.parentToolCallId}</b>。脚本可以一次发出多次写操作。
            </span>
          ) : req.external ? (
            <span>
              模型想用 <b>{req.tool}</b> 访问<b>会话目录之外</b>的路径。
              它会直接作用在你本机的真实文件上（可能是读、写或删除）。
            </span>
          ) : (
            <span>模型想执行一条 {req.tool} 命令。它不受会话目录约束，可触达本机任意路径。</span>
          )}
        </div>
      </div>

      <div className="approval-cmd">
        {req.external ? <FolderOpen size={13} /> : <Terminal size={13} />}
        <code>{req.target}</code>
      </div>

      <div className="approval-actions">
        <button className="approve-btn primary" disabled={busy || expired} onClick={() => onDecide("allow")}>
          <Check size={14} /> 允许本次
        </button>
        <button className="approve-btn" disabled={busy || expired} onClick={() => onDecide("always")}>
          <ShieldCheck size={14} />
          {req.external ? "本会话总是允许该目录" : `本会话总是允许 ${req.tool}`}
        </button>
        <button className="approve-btn danger" disabled={busy || expired} onClick={() => onDecide("deny")}>
          <ShieldX size={14} /> 拒绝
        </button>
      </div>

      <p className={`approval-note${urgent ? " urgent" : ""}`}>
        {expired ? (
          "这一张已经超时，正在按拒绝收尾。请等模型重新发起后再点「允许本次」。"
        ) : remain != null ? (
          <>还剩 <b>{formatRemain(remain)}</b> 未确认将自动拒绝。点「总是允许」只对 <b>{req.tool}</b> 生效，切会话后失效。</>
        ) : (
          <>未确认将自动拒绝。选择「总是允许」只对 <b>{req.tool}</b> 生效，切会话后失效。</>
        )}
      </p>
    </div>
  );
}
