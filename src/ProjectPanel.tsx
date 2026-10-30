/**
 * 项目面板 —— 「项目里的持续对话」的管理界面（嵌在「工作区」页）。
 *
 * ## 为什么项目不占主导航（对齐 WorkBuddy）
 *
 * 项目是会话的**归属维度**，不是与"对话/任务"并列的功能页。入口分三层：
 *   · 首页输入框下方的「选择工作空间」弹层 —— 开始干活那一刻选择；
 *   · 侧栏的项目分组 —— 随时找到那个会话；
 *   · 这里（工作区页）—— 两件只有整块面板放得下的事：
 *
 *   1. **会话历史带上下文**：每个会话是什么时候、动过几个文件、
 *      点进去还是原地续聊 —— 侧栏一行放不下这些，只能显示 id。
 *   2. **项目记忆**：这是"持续对话"真正的载体。同一项目下的多个会话
 *      是彼此独立的 Pi 会话（历史不共享），但它们共享一份
 *      `_projects/{id}/MEMORY.md`。上一个会话沉淀的约定/踩过的坑，
 *      下一个会话开局就注入 —— 不用把旧历史重新灌一遍。
 *      这个文件必须能看、能改、能删，否则用户不知道模型"记住了什么"。
 *
 * ## 数据来源全部真实
 *
 * 项目清单来自 `cerebro:projects`（磁盘 `_projects.json`），会话来自
 * `cerebro:conversations`（磁盘目录），记忆来自
 * `cerebro:projects:memory`（读 `MEMORY.md` 文件本身）。
 * 没有"演示数据"分支：读不到就显示空态并说明原因。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle, FolderKanban, FolderOpen, MessageSquare, Plus, Save, Trash2,
} from "lucide-react";
import type { ProjectInfo } from "./bridge";
import { conversationDateLabel, conversationListLabel } from "./conversation-label";
import type { usePiRuntime } from "./usePiRuntime";
import { groupByProjectPath } from "./project-group";

type Rt = ReturnType<typeof usePiRuntime>;

/**
 * 项目面板：嵌在「工作区」页里的项目管理界面。
 *
 * 项目不占主导航（对齐 WorkBuddy），它的管理入口收在这里 ——
 * 与文件树、隔离边界同属"磁盘上的目录怎么组织"这个主题。
 */
export default function ProjectPanel({
  rt, notify, onOpenConversation, onCreateProject,
}: {
  rt: Rt;
  notify: (m: string) => void;
  onOpenConversation: (convId: string, projectId: string) => void;
  onCreateProject: () => void;
}) {
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  /** 项目记忆草稿（按项目 id 缓存，切项目不丢未保存的编辑）。 */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<Record<string, string>>({});
  const [memPath, setMemPath] = useState<string>("");
  const [busy, setBusy] = useState("");

  const tenantId = rt.settings?.tenantId ?? "";

  const reload = useCallback(async () => {
    const list = await rt.projects();
    setProjects(list);
    setActiveId((prev) => (prev && list.some((p) => p.id === prev) ? prev : list[0]?.id ?? ""));
  }, [rt]);

  useEffect(() => { void reload(); }, [reload, rt.conversations.length]);

  /** 会话按项目分组（判据是路径，不是查表）。 */
  const grouped = useMemo(
    () => groupByProjectPath(tenantId, rt.conversations, (c) => c.path),
    [tenantId, rt.conversations],
  );

  const active = projects.find((p) => p.id === activeId) ?? null;
  const activeConvs = active ? (grouped.byProject.get(active.id) ?? []) : [];

  /** 读项目记忆（切项目时读一次；保存后回填）。 */
  useEffect(() => {
    if (!active) { setMemPath(""); return; }
    let alive = true;
    void (async () => {
      const r = await rt.projectMemory(active.id);
      if (!alive || !r.ok) return;
      setMemPath(r.path);
      setSaved((prev) => ({ ...prev, [active.id]: r.text }));
      /*
       * 只在**没有未保存草稿**时回填输入框。
       * 无条件覆盖会吃掉用户正在敲的内容 —— 切走再切回来，
       * 输入的东西全没了。
       */
      setDrafts((prev) => (prev[active.id] === undefined ? { ...prev, [active.id]: r.text } : prev));
    })();
    return () => { alive = false; };
  }, [active, rt]);

  const saveMemory = async () => {
    if (!active) return;
    setBusy("mem");
    const r = await rt.saveProjectMemory(active.id, drafts[active.id] ?? "");
    setBusy("");
    if (!r.ok) { notify(`保存失败：${r.error}`); return; }
    setSaved((prev) => ({ ...prev, [active.id]: drafts[active.id] ?? "" }));
    notify("项目记忆已保存（下一个会话开局即生效）");
  };

  const removeProject = async (p: ProjectInfo) => {
    /*
     * 两段式确认，与侧栏的会话删除同风格：Electron 里同步 confirm
     * 会阻塞渲染进程。这里明确说"目录保留"，因为用户最担心的是产物被删。
     */
    if (!window.confirm(`删除项目「${p.name}」？\n\n只会删掉项目记录，磁盘上的目录与产物**保留**。`)) return;
    setBusy("del");
    const r = await rt.deleteProject(p.id);
    setBusy("");
    notify(r.ok ? `已删除项目「${p.name}」（目录保留）` : `删除失败：${r.error}`);
    if (r.ok) void reload();
  };

  const newConv = async (p: ProjectInfo) => {
    const r = await rt.newProjectConversation(p.id);
    notify(r.ok ? "已在该项目下新建会话" : `失败：${r.error}`);
    if (r.ok) void reload();
  };

  const dirty = active ? (drafts[active.id] ?? "") !== (saved[active.id] ?? "") : false;

  return (
    <section className="proj-panel" data-panel="projects">
      <div className="proj-panel-head">
        <div>
          <h3><FolderKanban size={16} /> 项目</h3>
          <p className="muted-text">
            一个项目 = 工作区里的一个目录 + 一份跨会话共享的记忆。
            同一项目下的多个会话彼此独立，但都读同一份项目记忆。
          </p>
        </div>
        <button className="secondary-button" onClick={onCreateProject}>
          <Plus size={15} /> 新建项目
        </button>
      </div>

      {projects.length === 0 ? (
        <div className="empty-state">
          <FolderKanban size={28} />
          <b>还没有项目</b>
          <span>
            项目把同一件事的多个会话收在一起，并给它们一份共享记忆。
            点「新建项目」开始。
          </span>
        </div>
      ) : (
        <div className="proj-page-layout">
          {/* 左：项目列表 */}
          <aside className="proj-page-list">
            {projects.map((p) => (
              <button
                key={p.id}
                className={`proj-card ${p.id === activeId ? "active" : ""}`}
                onClick={() => setActiveId(p.id)}
              >
                <FolderKanban size={15} />
                <span className="proj-card-name">{p.name}</span>
                <small>{p.conversationCount} 会话</small>
              </button>
            ))}
          </aside>

          {/* 右：项目详情 */}
          {active && (
            <div className="proj-page-detail">
              <div className="proj-detail-head">
                <div>
                  <h3>{active.name}</h3>
                  <code title={active.root}>{active.root}</code>
                </div>
                <div className="proj-detail-actions">
                  <button className="ghost-button" onClick={() => void newConv(active)}>
                    <Plus size={14} /> 新会话
                  </button>
                  <button className="ghost-button" title="在文件管理器中打开项目目录"
                    onClick={() => {
                      /*
                       * root 是**相对工作卷**的路径（{tenant}/_projects/{id}），
                       * 拼上工作卷根才是磁盘绝对路径。工作卷未就绪时明确说，
                       * 不做静默的错误跳转。
                       */
                      if (!rt.workspace) { notify("工作区未就绪，打不开项目目录"); return; }
                      void window.cerebro?.openPath(`${rt.workspace}/${active.root}`);
                    }}>
                    <FolderOpen size={14} /> 目录
                  </button>
                  <button className="ghost-button danger" disabled={busy === "del"}
                    onClick={() => void removeProject(active)}>
                    <Trash2 size={14} /> 删除项目
                  </button>
                </div>
              </div>

              {/*
                关联目录：只作**只读参考**，不作为项目根。
                项目根必须落在工作卷内（sessionWorkspace 的约束），
                直接绑外部目录会绕开会话隔离。
              */}
              {active.linkedDirs.length > 0 && (
                <div className="proj-linked">
                  <b>关联的真实代码目录（只读参考）</b>
                  {active.linkedDirs.map((d) => <code key={d}>{d}</code>)}
                  <span className="muted-text">
                    这些目录不在项目根内，模型要读它们会走「会话外路径」审批。
                  </span>
                </div>
              )}

              {/* 会话历史 —— 点击原地续聊 */}
              <div className="proj-section">
                <div className="proj-section-head">
                  <b><MessageSquare size={14} /> 会话历史</b>
                  <small>{activeConvs.length} 个</small>
                </div>
                {activeConvs.length === 0 ? (
                  <div className="proj-empty">这个项目还没有会话。点「新会话」开始。</div>
                ) : (
                  <div className="proj-conv-list">
                    {activeConvs.map((c) => (
                      <div key={c.id} className={`proj-conv-row ${c.active ? "selected" : ""}`}
                        onClick={() => onOpenConversation(c.id, active.id)}>
                        <MessageSquare size={13} />
                        <span className="proj-conv-id" title={c.id}>{conversationListLabel(c.id)}</span>
                        {c.active && <span className="tag">当前</span>}
                        {c.files > 0 && <small>{c.files} 个文件</small>}
                        <small className="proj-conv-time" title={`最近活动 ${new Date(c.updatedAt).toLocaleString()}`}>
                          {conversationDateLabel(c.id) || new Date(c.updatedAt).toLocaleString()}
                        </small>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 项目记忆 —— 持续对话的真正载体 */}
              <div className="proj-section">
                <div className="proj-section-head">
                  <b>项目记忆 MEMORY.md</b>
                  {dirty && <span className="tag warn">未保存</span>}
                </div>
                <p className="muted-text">
                  写在这里的事实，**这个项目下的每个新会话开局都会读到** ——
                  这就是"多条对话接力"的方式。只写项目专属的约定（比如
                  「用 pnpm 不用 npm」「接口基址是 /api/v2」），
                  跨项目通用的偏好放全局记忆。
                </p>
                <textarea
                  className="proj-mem-editor"
                  value={drafts[active.id] ?? ""}
                  placeholder={"- 这个项目用 pnpm，不要用 npm\n- 测试命令：pnpm vitest run\n- 已废弃 src/legacy/，不要往那里加代码"}
                  onChange={(e) => setDrafts((prev) => ({ ...prev, [active.id]: e.target.value }))}
                  spellCheck={false}
                />
                <div className="proj-mem-foot">
                  <small title={memPath}>{memPath || "（尚未生成文件，保存后创建）"}</small>
                  <button className="primary-button" disabled={!dirty || busy === "mem"}
                    onClick={() => void saveMemory()}>
                    <Save size={14} /> 保存
                  </button>
                </div>
              </div>

              <div className="proj-note">
                <AlertTriangle size={14} />
                <span>
                  删除项目只删记录，磁盘目录与产物保留。要清磁盘，到对话右上角「工作区」看文件树，再到系统文件管理器删。
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
