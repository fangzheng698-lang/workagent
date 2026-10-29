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
            {draft.reason === "user-correction" ? "这次做法被纠正过。" : "同类任务已经成功过一次。"}
            {updating
              ? `确认后会审查并更新「${draft.name}」，不会直接覆盖。`
              : `确认后只建立「${draft.name}」的骨架，正文仍可再改。`}
          </span>
        </div>
      </div>
      <div className="approval-cmd">
        <code>{draft.preview}</code>
      </div>
      <div className="approval-actions">
        <button className="approve-btn primary" disabled={busy} onClick={() => onConfirm(true)}>
          <Check size={14} /> {updating ? "审查并更新" : "建立骨架"}
        </button>
        <button className="approve-btn" disabled={busy} onClick={() => onConfirm(false)}>
          <X size={14} /> 不用保存
        </button>
      </div>
      <p className="approval-note">未确认不会写入任何技能。</p>
    </div>
  );
}
