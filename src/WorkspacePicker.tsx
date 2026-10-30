/**
 * 工作空间选择器（对齐 WorkBuddy 首页输入框下方的「选择工作空间」）。
 *
 * ## 为什么做成弹层而不是导航页
 *
 * 项目（工作空间）是会话的**归属维度**，不是与「对话/任务中心」并列的
 * 一种功能页 —— 用户的心智是"我要在哪个上下文里干活"，这个决定发生在
 * 开始干活的那一刻（首页输入框旁），而不是浏览导航时。WorkBuddy 把它
 * 放在输入框左下角正是这个原因；占一个主导航位反而让人误以为里面
 * 有独立的功能。
 *
 * ## 交互
 *
 *   · 点一个项目 = 进入它（最近的会话原地续聊；没有会话就建一个）
 *   · 「新建工作空间」走一轮问答拿名字，真建目录
 *   · 「打开本地文件夹」在文件管理器里打开工作卷（真实 shell.openPath）
 *
 * 数据全部真实：清单来自 `cerebro:projects`（磁盘 _projects.json），
 * 当前归属由会话路径反推（_projects/{id}/_conversations/...）。
 */
import { useMemo, useRef, useState, useEffect } from "react";
import { Check, ChevronDown, ChevronUp, Folder, FolderOpen, FolderPlus, Search } from "lucide-react";
import type { ProjectInfo } from "./bridge";
import type { usePiRuntime } from "./usePiRuntime";
import { projectIdFromPath } from "./project-group";
import { conversationListLabel } from "./conversation-label";

type Rt = ReturnType<typeof usePiRuntime>;

export default function WorkspacePicker({
  rt, projects, tenantId, busy, onPick, onCreate, onOpenConversation,
}: {
  rt: Rt;
  projects: ProjectInfo[];
  tenantId: string;
  busy: boolean;
  onPick: (projectId: string) => void;
  onCreate: () => void;
  /** 弹层内展开某个项目的会话直接续聊。 */
  onOpenConversation: (convId: string, projectId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [expanded, setExpanded] = useState<string>("");
  const boxRef = useRef<HTMLDivElement>(null);

  /* 点外面关闭（与头像菜单同款交互）。 */
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  /** 当前会话归属的项目（路径反推，不查表）。 */
  const currentId = useMemo(() => {
    const active = rt.conversations.find((c) => c.active);
    return active ? projectIdFromPath(tenantId, active.path) : null;
  }, [rt.conversations, tenantId]);

  const shown = useMemo(() => {
    const kw = q.trim().toLowerCase();
    const list = kw ? projects.filter((p) => p.name.toLowerCase().includes(kw) || p.id.toLowerCase().includes(kw)) : projects;
    return list.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [projects, q]);

  return (
    <div className="ws-picker" ref={boxRef}>
      <button className="ws-trigger" data-testid="ws-trigger"
        onClick={() => { setOpen(!open); setQ(""); setExpanded(""); }}
        title="选择工作空间（项目的会话与共享记忆）">
        <Folder size={14} />
        <span>选择工作空间</span>
        {currentId && (
          <em className="ws-current">{projects.find((p) => p.id === currentId)?.name ?? currentId}</em>
        )}
        {/* 收起时朝下（与 WorkBuddy 一致）、展开时朝上：弹层向上打开 */}
        {open ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
      </button>

      {open && (
        <div className="ws-pop" role="dialog" aria-label="选择工作空间">
          <div className="ws-search">
            <Search size={14} />
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)}
              placeholder="搜索工作空间" aria-label="搜索工作空间" />
          </div>

          <div className="ws-list">
            {shown.length === 0 ? (
              <div className="ws-empty">
                {projects.length === 0
                  ? (rt.conn === "ready" ? "还没有工作空间。新建一个，把同一件事的多个会话收在一起。"
                     : "运行时未就绪，读不到工作空间")
                  : "没有匹配的工作空间"}
              </div>
            ) : (
              shown.map((p) => {
                const convs = rt.conversations
                  .filter((c) => projectIdFromPath(tenantId, c.path) === p.id)
                  .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
                const isCur = p.id === currentId;
                return (
                  <div key={p.id} className="ws-row-wrap">
                    <button className={`ws-row ${isCur ? "current" : ""}`}
                      title={p.root}
                      onClick={() => { if (!isCur) { setOpen(false); onPick(p.id); } }}>
                      <Folder size={15} />
                      <span className="ws-row-name">{p.name}</span>
                      {isCur && <Check size={14} className="ws-check" />}
                      <small>{p.conversationCount} 会话</small>
                      {convs.length > 0 && (
                        <span role="button" tabIndex={0} className="ws-expand"
                          title="展开会话列表"
                          onClick={(e) => { e.stopPropagation(); setExpanded(expanded === p.id ? "" : p.id); }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.stopPropagation();
                              setExpanded(expanded === p.id ? "" : p.id);
                            }
                          }}>
                          {expanded === p.id ? <ChevronUp size={13} /> : <ChevronUp size={13} className="flip" />}
                        </span>
                      )}
                    </button>
                    {expanded === p.id && (
                      <div className="ws-convs">
                        {convs.map((c) => (
                          <button key={c.id} className={`ws-conv ${c.active ? "selected" : ""}`}
                            title={`${c.id}\n${c.path}`}
                            onClick={() => { setOpen(false); onOpenConversation(c.id, p.id); }}>
                            <span>{conversationListLabel(c.id)}</span>
                            {c.files > 0 && <small>{c.files} 个文件</small>}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          <div className="ws-foot">
            <button className="ws-action" disabled={busy} onClick={() => { setOpen(false); onCreate(); }}>
              <FolderPlus size={15} /> 新建工作空间
            </button>
            <button className="ws-action" title="在文件管理器中打开工作卷"
              onClick={() => void window.cerebro?.openPath(rt.workspace || "/")}>
              <FolderOpen size={15} /> 打开本地文件夹
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
