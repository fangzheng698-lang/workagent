import { useMemo } from "react";

/**
 * 统一审批收件箱（设计方案 P1）。
 *
 * **条目只是指针**：点击 = 跳到对应会话，卡仍由会话内审批卡渲染——
 * 这里绝不复制卡面（两份卡面 = 两份状态源 = 范围闸吞卡死锁的教训）。
 * 决策入口唯一：单条拒绝与「全部拒绝」最终都走 resolveApproval。
 * 本组件只允许 deny——allow/always 必须回到会话内那张卡上点
 * （批量允许是安全反模式，连 API 面都不留）。
 */

export type InboxEntry = {
  convId: string;
  id: string;
  kind: "scope" | "command" | "file" | "network" | "other";
  title: string;
  at: number;
  ageMs: number;
};

const KIND_LABEL: Record<InboxEntry["kind"], string> = {
  scope: "范围授权",
  command: "命令",
  file: "文件",
  network: "网络",
  other: "操作",
};

/** 一行摘要 + 命中规则兜底，截断交给 CSS。 */
function entryLabel(e: InboxEntry): string {
  return e.title || e.id;
}

/** age 人话：60s 内按秒，1h 内按分，其余按小时。 */
function ageLabel(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒前挂起`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟前挂起`;
  return `${Math.round(m / 60)} 小时前挂起`;
}

export default function InboxPanel(props: {
  open: boolean;
  entries: InboxEntry[];
  busyIds: ReadonlySet<string>;
  onClose: () => void;
  /** 指针语义：跳到那条会话处理（卡在会话内等着）。 */
  onOpenConversation: (convId: string) => void;
  /** 单条拒绝：走 approve(id, "deny", convId) 同一条决策路径。 */
  onDenyOne: (convId: string, id: string) => void;
  /** 该会话名下全部拒绝：逐条独立转发与审计。 */
  onDenyAll: (convId: string) => void;
}) {
  const { open, entries, busyIds, onClose, onOpenConversation, onDenyOne, onDenyAll } = props;

  /** 按会话分组：同一会话的多张卡共享一个「全部拒绝」。 */
  const groups = useMemo(() => {
    const m = new Map<string, InboxEntry[]>();
    for (const e of entries) {
      const arr = m.get(e.convId) ?? [];
      arr.push(e);
      m.set(e.convId, arr);
    }
    return [...m.entries()];
  }, [entries]);

  if (!open) return null;

  return (
    <div className="inbox-scrim" onClick={onClose}>
      <div className="inbox-panel" role="dialog" aria-label="审批收件箱" onClick={(ev) => ev.stopPropagation()}>
        <header className="inbox-head">
          <b>审批收件箱</b>
          <span className="inbox-sub">{entries.length > 0 ? `${entries.length} 张卡等你处理` : "没有挂起的审批"}</span>
          <button type="button" className="icon-button inbox-close" title="关闭" onClick={onClose}>
            ✕
          </button>
        </header>

        {groups.length === 0 && <div className="inbox-empty">所有会话都没有等你点头的操作。</div>}

        {groups.map(([convId, list]) => (
          <section key={convId} className="inbox-group">
            <div className="inbox-group-head">
              <button
                type="button"
                className="inbox-conv"
                title="跳到该会话处理"
                onClick={() => {
                  onClose();
                  onOpenConversation(convId);
                }}
              >
                会话 {convId.slice(0, 10)} · {list.length} 张卡
              </button>
              <button
                type="button"
                className="inbox-deny-all"
                disabled={list.every((e) => busyIds.has(e.id))}
                title="逐条拒绝该会话名下全部卡（各自独立留审计）"
                onClick={() => onDenyAll(convId)}
              >
                全部拒绝
              </button>
            </div>
            {list.map((e) => (
              <div key={e.id} className="inbox-row">
                <span className={`inbox-kind kind-${e.kind}`}>{KIND_LABEL[e.kind]}</span>
                <button
                  type="button"
                  className="inbox-title"
                  title="跳到该会话处理"
                  onClick={() => {
                    onClose();
                    onOpenConversation(e.convId);
                  }}
                >
                  {entryLabel(e)}
                </button>
                <span className="inbox-age">{ageLabel(e.ageMs)}</span>
                <button
                  type="button"
                  className="inbox-deny-one"
                  disabled={busyIds.has(e.id)}
                  onClick={() => onDenyOne(e.convId, e.id)}
                >
                  {busyIds.has(e.id) ? "…" : "拒绝"}
                </button>
              </div>
            ))}
          </section>
        ))}

        <footer className="inbox-foot">
          收件箱只是入口：点条目回到会话里那张卡才能「允许」。这里只提供拒绝。
        </footer>
      </div>
    </div>
  );
}
