/**
 * 技能草案确认卡。
 *
 * 草案不是已安装技能。这张卡只负责让用户看见步骤并选择。
 * 写入发生在主进程确认之后；更新还要再过安装审查。
 */
import { Check, Sparkles, X } from "lucide-react";
import type { SkillDraftCard as Draft } from "./usePiRuntime";

export function SkillDraftCard({
  draft,
  busy,
  onConfirm,
}: {
  draft: Draft;
  busy?: boolean;
  onConfirm: (confirmed: boolean) => void;
}) {
  const updating = draft.action === "update";
  return (
    <div className="approval-card" role="alertdialog" aria-label="技能草案确认">
      <div className="approval-head">
        <span className="approval-ic"><Sparkles size={16} /></span>
        <div>
          <b>{updating ? "更新已有技能？" : "保存为技能？"}</b>
          <span>
            {draft.reason === "user-correction"
              ? "这套做法被纠正过，且已有一次成功对照。"
              : "同一套步骤已经稳定成功过两次。"}
            {updating
              ? `点「审查并更新」才会写入「${draft.name}」。`
              : `点「保存技能」才会写入「${draft.name}」。只看这张黄卡不会落盘。`}
          </span>
        </div>
      </div>
      <ol className="skill-draft-steps">
        {draft.preview.split("\n").filter(Boolean).map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <div className="approval-actions">
        <button className="approve-btn primary" disabled={busy} onClick={() => onConfirm(true)}>
          <Check size={14} /> {updating ? "审查并更新" : "保存技能"}
        </button>
        <button className="approve-btn" disabled={busy} onClick={() => onConfirm(false)}>
          <X size={14} /> 不用保存
        </button>
      </div>
      <p className="approval-note">未确认不会写入任何技能。</p>
    </div>
  );
}
