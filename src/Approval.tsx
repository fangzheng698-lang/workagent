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
  return (
    <div className="approval-card" role="alertdialog" aria-label="命令执行审批">
      <div className="approval-head">
        <span className="approval-ic"><AlertTriangle size={16} /></span>
        <div>
          <b>需要你确认</b>
          {req.external ? (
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
        <button className="approve-btn primary" disabled={busy} onClick={() => onDecide("allow")}>
          <Check size={14} /> 允许本次
        </button>
        <button className="approve-btn" disabled={busy} onClick={() => onDecide("always")}>
          <ShieldCheck size={14} />
          {req.external ? "本会话总是允许该目录" : `本会话总是允许 ${req.tool}`}
        </button>
        <button className="approve-btn danger" disabled={busy} onClick={() => onDecide("deny")}>
          <ShieldX size={14} /> 拒绝
        </button>
      </div>

      <p className="approval-note">
        60 秒内未确认将自动拒绝（fail-closed）。选择「总是允许」只对 <b>{req.tool}</b> 生效，切会话后失效。
      </p>
    </div>
  );
}
