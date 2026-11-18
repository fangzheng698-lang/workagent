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
import type { RuleOrigin } from "../electron/core/rule-origin.ts";
import { explainApprovalOrigin } from "../electron/core/rule-origin.ts";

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
   * 命中的询问规则原文（如 `ask bash(/bin/ps:*)`）。
   * 有值时卡片标题写明"命中询问规则"，并提供「查看拦截规则」跳转。
   */
  matchedRule?: string;
  /** 主进程定位的规则来源。缺省时渲染层按卡上已有字段补一份，不能空白。 */
  ruleOrigin?: RuleOrigin;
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

  /*
   * M6（安全审计）：放行命令的这一刻，必须让用户看到这条命令到底在
   * 沙箱里跑还是在宿主裸跑。默认 mode=off，用户常以为"我有沙箱保护"，
   * 实际命令直接落在宿主上——认知落差本身就是风险。沙箱状态是审批
   * 决策的一部分，和"命令原文""会话外路径"同等重要。
   *
   * 只探测命令类工具（bash/shell/powershell/exec）：沙箱管的是命令执行，
   * 文件审批显示隔离状态只会制造噪音。探测失败就静默不显示——审批卡
   * 的可用性优先于这条提示，绝不能因为 probe 挂了挡住用户在回路。
   */
  const isCommand = /^(bash|shell|powershell|exec)$/i.test(req.tool);
  const [isolation, setIsolation] = useState<{ mode: string; text: string } | null>(null);
  useEffect(() => {
    if (!isCommand) return;
    let alive = true;
    void window.cerebro?.sandboxProbe?.()
      .then((p) => {
        if (alive && p) setIsolation({ mode: p.mode, text: p.isolation });
      })
      .catch(() => { /* probe 失败不影响审批 */ });
    return () => { alive = false; };
  }, [isCommand]);

  /**
   * 标题：命中询问规则时写明是哪条规则在问（对齐 WorkBuddy
   * 「删除文件命中询问规则，需要确认。」），让用户知道这是自己
   * 配的规则在起作用，不是系统随机拦。
   */
  const title = req.matchedRule
    ? `命中询问规则，需要确认。`
    : req.parentToolCallId
      ? "需要你确认"
      : req.external
        ? "需要你确认会话外访问"
        : "需要你确认";
  /* 文件类审批拆出路径行（WorkBuddy 同款「文件：」「当前命令：」两行结构） */
  const isFileTool = req.external || /^(read|write|edit|ls|find|grep)$/i.test(req.tool);
  const filePath = isFileTool && !req.target.includes(" ") ? req.target : null;

  /*
   * 第二行只留一句，把「为什么要你点」说完。风险细节（会话外、内层调用、
   * 命中哪条规则）挪到命令框的脚注，不跟标题抢同一行——标题行要能在
   * 不读完说明的情况下做决定。
   */
  const subtitle = req.external
    ? "这条会直接作用在会话目录之外的真实文件上"
    : req.parentToolCallId
      ? "这是脚本里的内层调用，不是模型直接调的"
      : "这条不受会话目录约束，可触达本机任意路径";

  return (
    <div className={`approval-card${urgent ? " urgent" : ""}${expired ? " expired" : ""}`} role="alertdialog" aria-label="命令执行审批">
      <div className="approval-head">
        <span className="approval-ic"><AlertTriangle size={15} /></span>
        <div className="approval-head-main">
          <b className="approval-title">{title}</b>
          <span>{subtitle}</span>
        </div>
        {remain != null && !expired ? (
          <b className={`approval-clock${urgent ? " urgent" : ""}`} title="超时将自动拒绝">{formatRemain(remain)}</b>
        ) : null}
        {/* 直接落到设置页那一项，不先停在说明窗。 */}
        <button
          className="approval-rules-link"
          title="打开设置里的这一项"
          onClick={() => {
            const origin = req.ruleOrigin ?? explainApprovalOrigin(req);
            window.dispatchEvent(new CustomEvent("cortex:nav-settings", {
              detail: { tab: "安全中心", anchor: origin.anchor || "security-center" },
            }));
          }}
        >
          查看拦截规则
        </button>
      </div>

      <div className="approval-cmd">
        <div className="approval-cmd-row">
          {req.external || filePath ? <FolderOpen size={13} /> : <Terminal size={13} />}
          <code>{req.target}</code>
        </div>
        {req.matchedRule || req.parentToolCallId ? (
          <div className="approval-cmd-meta">
            {req.matchedRule ? <><span>命中规则</span><code className="approval-rule">{req.matchedRule}</code></> : null}
            {req.parentToolCallId ? <span>父调用 {req.parentToolCallId}</span> : null}
          </div>
        ) : null}
        {isCommand && isolation ? (
          <div className={`approval-isolation ${isolation.mode === "off" ? "bare" : "sandboxed"}`}
            title="这条命令的执行隔离级别（来自主进程实时配置）">
            {isolation.mode === "off"
              ? <AlertTriangle size={12} />
              : <ShieldCheck size={12} />}
            <span>
              {isolation.mode === "off"
                ? "宿主裸跑：无沙箱隔离，命令直接执行在本机（路径守卫/规则/审批仍生效）"
                : `沙箱隔离：${isolation.text}`}
            </span>
          </div>
        ) : null}
      </div>

      <div className="approval-actions">
        <button className="approve-btn danger" disabled={busy || expired} onClick={() => onDecide("deny")}>
          <ShieldX size={13} /> 拒绝
        </button>
        <span className="approval-actions-gap" />
        <button
          className="approve-btn"
          disabled={busy || expired}
          title={req.external ? "只对本会话、该目录生效，切会话后失效" : `只对本会话的 ${req.tool} 生效，切会话后失效`}
          onClick={() => onDecide("always")}
        >
          <ShieldCheck size={13} />
          {req.external ? "本会话总是允许该目录" : `本会话总是允许 ${req.tool}`}
        </button>
        <button className="approve-btn primary" disabled={busy || expired} onClick={() => onDecide("allow")}>
          <Check size={13} /> {req.matchedRule ? "允许执行" : "允许本次"}
        </button>
      </div>

      {expired ? (
        <p className="approval-note urgent">这一张已经超时，正在按拒绝收尾。请等模型重新发起后再点「允许本次」。</p>
      ) : null}
    </div>
  );
}
