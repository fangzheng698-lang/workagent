/**
 * 回退菜单（`/rewind`）。
 *
 * ## 对标 Claude Code 的 `/rewind`
 *
 * 它列出「发过的每条 prompt」，选中后让你选恢复什么：
 * `Restore code and conversation` / `Restore conversation` / `Restore code`。
 * 这里对齐同一套语义，只是文案中文化。
 *
 * ## 三个设计决定
 *
 * 1. **不能退的档位要显式说明原因，而不是隐藏**
 *    没改过文件的轮次只能退对话。直接不显示"文件"选项会让用户以为
 *    功能坏了；显示但禁用 + 说明"这一轮没改文件"才解释得清。
 *
 * 2. **默认选中"两者"但不默认执行**
 *    回退会改磁盘文件，属于破坏性操作。必须先选范围再点确认，
 *    不能列表项一点就动手。
 *
 * 3. **结果逐文件报告**
 *    只说"已回退"是骗人的：可能 3 个文件还原、1 个失败、1 个跳过。
 *    用户需要知道**具体哪几个没回来**。
 */
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, FileCode2, Loader2, MessageSquare, RotateCcw, X } from "lucide-react";

export interface RewindItem {
  /** 会话树里的节点 id —— 对话回退用它。 */
  entryId: string;
  /** 文件检查点 id —— 文件回退用它（与 entryId 不同，见 runtime 的说明）。 */
  codeId?: string;
  label: string;
  /** 这一轮改过几个文件。0 表示只能退对话。 */
  files: number;
  /** 这一轮是否动过代码（= files > 0）。 */
  hasCode: boolean;
}

export type RewindScope = "both" | "code" | "conversation";

export interface RewindOutcomeView {
  restored: string[];
  deleted: string[];
  skipped: Array<{ path: string; why: string }>;
  failed: Array<{ path: string; why: string }>;
}

interface Props {
  items: RewindItem[];
  /** 正在载入列表。 */
  loading?: boolean;
  /** 执行中（按钮转圈、防重复点击）。 */
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (entryId: string, scope: RewindScope) => void;
  /** 上一次执行的结果。有值时就地展示，不再回消息流。 */
  result?: {
    ok: boolean;
    reason?: string;
    code?: RewindOutcomeView;
    conversation?: { rewound: boolean; reason?: string };
  } | null;
}

function baseName(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

export function RewindMenu({ items, loading, busy, onCancel, onConfirm, result }: Props) {
  /**
   * 默认选**最新**的一项 —— 用户按 `/rewind` 多半是"刚才那步搞错了"。
   * 选最旧的会让一次回车退回很久之前，这个默认值太危险。
   */
  const [picked, setPicked] = useState<string | null>(null);
  const [scope, setScope] = useState<RewindScope>("both");

  useEffect(() => {
    if (!picked && items.length > 0) setPicked(items[items.length - 1].entryId);
  }, [items, picked]);

  const selected = useMemo(() => items.find((i) => i.entryId === picked) ?? null, [items, picked]);

  /**
   * 这一项能不能退对话。
   *
   * fallback 出来的检查点（只有文件索引、没有真实会话消息）其
   * `entryId === codeId` —— 它不在会话树里，`navigateTree` 找不到。
   * 这种点位上必须**禁用**对话选项并说明，而不是让用户点了之后
   * 看到"对话未回退（Entry cp-xxx not found）"这种内部报错。
   */
  const canRewindConv = Boolean(selected && selected.entryId !== selected.codeId);

  /**
   * 选中的这一轮没改文件时，`both` / `code` 都得降级成 `conversation`。
   *
   * 不降级的话，后端会返回"找不到该检查点"—— 用户看到的是失败，
   * 而实际上是"这一轮本来就没文件可退"。在 UI 侧就纠正更清楚。
   */
  const effective: RewindScope = !selected
    ? scope
    : !selected.hasCode
      ? "conversation"
      : !canRewindConv && scope !== "code"
        ? "code"
        : scope;

  return (
    <div className="rewind-backdrop" role="dialog" aria-modal="true" aria-label="回退到检查点">
      <div className="rewind-panel" onClick={(e) => e.stopPropagation()}>
        <header className="rewind-head">
          <span className="rewind-title">
            <RotateCcw size={14} /> 回退到检查点
          </span>
          <button className="rewind-x" onClick={onCancel} title="关闭（Esc）" aria-label="关闭">
            <X size={13} />
          </button>
        </header>

        {loading ? (
          <div className="rewind-loading">
            <Loader2 size={14} className="spin" /> 正在读取检查点…
          </div>
        ) : items.length === 0 ? (
          <div className="rewind-empty">
            还没有可回退的检查点。
            <span className="rewind-empty-sub">每发一条消息都会自动记录一次，改过文件才能连代码一起退。</span>
          </div>
        ) : (
          <>
            <div className="rewind-list" role="listbox" aria-label="选择检查点">
              {items
                .slice()
                .reverse()
                .map((it) => (
                  <button
                    key={it.entryId}
                    role="option"
                    aria-selected={picked === it.entryId}
                    className={`rewind-item${picked === it.entryId ? " is-on" : ""}`}
                    onClick={() => setPicked(it.entryId)}
                  >
                    <span className="rewind-item-label">{it.label}</span>
                    <span className="rewind-item-meta">
                      {it.hasCode ? (
                        <>
                          <FileCode2 size={11} /> {it.files} 个文件
                        </>
                      ) : (
                        <>
                          <MessageSquare size={11} /> 仅对话
                        </>
                      )}
                    </span>
                  </button>
                ))}
            </div>

            <div className="rewind-scopes">
              <ScopeOption
                value="both"
                current={effective}
                onPick={setScope}
                disabled={!selected?.hasCode && !canRewindConv}
                icon={<RotateCcw size={12} />}
                title="文件 + 对话"
                hint={
                  selected?.hasCode
                    ? canRewindConv
                      ? "把改过的文件还原，并回到这条消息之前"
                      : "把改过的文件还原（这一项没有会话记录，无法退对话）"
                    : "这一轮没改文件，无法选此项"
                }
              />
              <ScopeOption
                value="code"
                current={effective}
                onPick={setScope}
                disabled={!selected?.hasCode}
                icon={<FileCode2 size={12} />}
                title="只回滚文件"
                hint={selected?.hasCode ? "对话保持不动，只把磁盘改动撤回去" : "这一轮没改文件，无法选此项"}
              />
              <ScopeOption
                value="conversation"
                current={effective}
                onPick={setScope}
                disabled={!canRewindConv}
                icon={<MessageSquare size={12} />}
                title="只回滚对话"
                hint={
                  canRewindConv
                    ? "文件保持现状，只把对话退到这条消息之前"
                    : "这一项没有对应的会话记录，只能回滚文件"
                }
              />
            </div>

            {selected && !selected.hasCode && scope !== "conversation" ? (
              <p className="rewind-note">
                <AlertTriangle size={12} /> 这一轮没有文件改动，将只回退对话。
              </p>
            ) : null}

            {result ? <RewindResult result={result} /> : null}

            <footer className="rewind-foot">
              <button className="rewind-btn ghost" onClick={onCancel}>
                取消
              </button>
              <button
                className="rewind-btn primary"
                disabled={busy || !picked}
                onClick={() => picked && onConfirm(picked, effective)}
              >
                {busy ? <Loader2 size={12} className="spin" /> : null}
                {busy ? "回退中…" : "确认回退"}
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}

function ScopeOption(props: {
  value: RewindScope;
  current: RewindScope;
  onPick: (s: RewindScope) => void;
  disabled?: boolean;
  icon: React.ReactNode;
  title: string;
  hint: string;
}) {
  const on = props.current === props.value;
  return (
    <button
      className={`rewind-scope${on ? " is-on" : ""}`}
      disabled={props.disabled}
      onClick={() => props.onPick(props.value)}
      title={props.hint}
      aria-pressed={on}
    >
      {props.icon}
      <span>{props.title}</span>
    </button>
  );
}

function RewindResult({ result }: { result: NonNullable<Props["result"]> }) {
  if (!result.ok) {
    return (
      <p className="rewind-note is-bad">
        <AlertTriangle size={12} /> 回退失败：{result.reason ?? "未知原因"}
      </p>
    );
  }
  const c = result.code;
  const restored = c?.restored.length ?? 0;
  const deleted = c?.deleted.length ?? 0;
  const failed = c?.failed ?? [];
  const skipped = c?.skipped ?? [];

  return (
    <div className="rewind-result">
      <div className="rewind-result-line">
        {restored > 0 ? <span className="ok">还原 {restored} 个文件</span> : null}
        {deleted > 0 ? <span className="ok">删除 {deleted} 个新建文件</span> : null}
        {result.conversation ? (
          <span className={result.conversation.rewound ? "ok" : "bad"}>
            对话{result.conversation.rewound ? "已回退" : "未回退"}
            {result.conversation.reason ? `（${result.conversation.reason}）` : ""}
          </span>
        ) : null}
        {restored === 0 && deleted === 0 && !result.conversation ? <span>没有需要改动的文件</span> : null}
      </div>

      {/*
        失败与跳过必须逐个列出。
        只报"成功 N 个"会让用户以为全退回去了 —— 实际上可能有文件
        因为快照丢失而没还原，那才是他真正需要知道的信息。
      */}
      {failed.length > 0 ? (
        <ul className="rewind-detail is-bad">
          {failed.map((f) => (
            <li key={f.path}>
              {baseName(f.path)}：{f.why}
            </li>
          ))}
        </ul>
      ) : null}
      {skipped.length > 0 ? (
        <ul className="rewind-detail">
          {skipped.map((f) => (
            <li key={f.path}>
              {baseName(f.path)}：{f.why}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
