import { useEffect, useMemo, useState } from "react";
import {
  Bot, Brain, ChevronRight, Cpu, Database, FolderTree, GitBranch, Keyboard, LayoutGrid, ListTodo,
  MessageSquare, MoreHorizontal, Palette, PanelLeftClose, PanelLeftOpen, PanelRightClose,
  PanelRightOpen, Pin, Plus, Settings, ShieldCheck, Trash2, UserRound, X, FolderKanban,
  CircleHelp, Archive, ArchiveRestore, ChevronDown,
} from "lucide-react";
import type { Page } from "./data";
import { usePiRuntime } from "./usePiRuntime";
import { ConvInfoPanel, ExpertInfoPanel, SpaceSection } from "./InspectorPanels";
import { shortenPath } from "./components";
import { CortexAvatar } from "./CortexAvatar";
import {
  EMPTY_META, archiveSession, archivedCount, isArchived, isPinned, loadMeta,
  orderConversations, saveMeta, sessionMetaKey, togglePin, unarchiveSession,
  type SessionMeta,
} from "./session-meta";
import { groupByProjectPath } from "./project-group";
import WorkspacePicker from "./WorkspacePicker";
import ChatPage from "./pages/ChatPage";
import ProjectPanel from "./ProjectPanel";
import ExpertsPage from "./pages/ExpertsPage";
import TreePage from "./pages/TreePage";
import TasksPage from "./pages/TasksPage";
import WorkspacePage from "./pages/WorkspacePage";
import SettingsPage from "./pages/SettingsPage";

/**
 * id 是给自动化用的稳定锚点（e2e 靠 [data-nav] 驱动导航）。
 * 中文 label 是给人看的，会随文案调整 —— 两者不能混用同一个字段。
 */
const NAV: { id: string; label: Page; icon: typeof MessageSquare }[] = [
  { id: "chat", label: "新建任务", icon: MessageSquare },
  /*
   * 项目不进主导航（对齐 WorkBuddy）：它是会话的**归属维度**，
   * 不是与"对话/任务"并列的功能页。入口在首页输入框下方的
   * 「选择工作空间」弹层（ChatPage），项目详情在「工作区」页。
   */
  { id: "experts", label: "专家·工具·技能", icon: Bot },
  { id: "tree", label: "会话树", icon: GitBranch },
  { id: "tasks", label: "任务中心", icon: ListTodo },
  { id: "workspace", label: "工作区", icon: FolderTree },
  { id: "settings", label: "设置", icon: Settings },
];

/**
 * 左下角头像弹出菜单（对齐 WorkBuddy 的账号入口）。
 *
 * 每一项都必须落到真实内容：要么是设置页里真实存在的 tab，
 * 要么是真实页面（智能体 → 专家·工具·技能）。不做"点了弹
 * toast 待实现"的假入口 —— 那比没有入口更糟。
 */
const AVATAR_MENU: {
  group: string;
  items: { label: string; page: Page; tab?: string; icon: typeof MessageSquare }[];
}[] = [
  {
    group: "",
    items: [
      { label: "个人主页", page: "设置", tab: "个人主页", icon: UserRound },
      { label: "通用", page: "设置", tab: "通用", icon: Settings },
    ],
  },
  {
    group: "",
    items: [
      { label: "外观", page: "设置", tab: "外观", icon: Palette },
      { label: "快捷键", page: "设置", tab: "快捷键", icon: Keyboard },
    ],
  },
  {
    group: "功能",
    items: [
      { label: "记忆与进化", page: "设置", tab: "记忆与进化", icon: Brain },
      { label: "智能体", page: "专家·工具·技能", icon: Bot },
      { label: "模型", page: "设置", tab: "模型", icon: Cpu },
    ],
  },
  {
    group: "数据与安全",
    items: [
      { label: "数据管理", page: "设置", tab: "数据管理", icon: Database },
      { label: "应用管理", page: "设置", tab: "应用管理", icon: LayoutGrid },
      { label: "安全中心", page: "设置", tab: "安全中心", icon: ShieldCheck },
    ],
  },
];

export default function App() {
  const [page, setPage] = useState<Page>("新建任务");
  const [navOpen, setNavOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<"conv" | "expert">("conv");
  const [toast, setToast] = useState("");
  const [isHome, setIsHome] = useState(true);
  const [avatarOpen, setAvatarOpen] = useState(false);
  /** 头像菜单 / 导航深链到设置页的目标 tab（设置页内部会同步它）。 */
  const [settingsTab, setSettingsTab] = useState("个人主页");
  /**
   * 用户**主动**点了「对话」回首页 —— 此时即使 blocks 里还有内容，
   * 也不能被"有内容就进对话页"的不变式拽回去。
   * 用户的下一次发送会把它复位。
   */
  const [homeByUser, setHomeByUser] = useState(false);
  const [busy, setBusy] = useState("");

  const rt = usePiRuntime();

  /**
   * ★ 有内容就必须进对话页 —— 这条不变式覆盖所有发送入口。
   *
   * 原先 `isHome` 只在三条**人为路径**上被置 false（手动发送 /
   * switchConversation / 恢复有历史的会话）。后果：任何程序化入口
   * （window.cerebro.prompt()、未来的快捷键 / 托盘 / 外部集成）
   * 消息发出去、工具真的执行了，但界面停在欢迎页 —— 用户看不到
   * 任何反馈，会以为卡死了。实测踩到：prompt 跑完 trace 里 write/read
   * 都有记录，DOM 里 conversation 块数却是 0。
   *
   * 修法不是逐个调用点补 setIsHome(false)（下次新增入口还会漏），
   * 而是让"有没有消息"这个事实本身决定视图状态。
   */
  useEffect(() => {
    if (rt.blocks.length > 0 && !homeByUser) setIsHome(false);
  }, [rt.blocks.length, homeByUser]);

  const notify = (m: string) => {
    setToast(m);
    window.setTimeout(() => setToast(""), 2800);
  };

  /** 启动时拉起 Pi Runtime（真实会话目录 + 真 pi agent）。 */
  useEffect(() => {
    void (async () => {
      const ok = await rt.start();
      /**
       * 有历史就直接进对话页，不要停在欢迎页。
       *
       * 之前的行为：恢复成功、历史也读出来了，但界面停在 isHome=true 的
       * 欢迎页，blocks 一条都不渲染 —— 用户会以为记录丢了（实测踩到）。
       * 判据用"历史里有没有消息"，不用 blocks（blocks 可能还在异步回填中）。
       */
      if (!ok) return;
      const hist = await rt.historyCount();
      if (hist > 0) setIsHome(false);
    })();
    // 只跑一次；身份变化由设置页/侧边栏显式重启
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 落盘的外观偏好：设置里改完、下次启动保持。 */
  const ui = rt.settings?.ui;
  useEffect(() => {
    if (!ui) return;
    setNavOpen(ui.navOpen);
    setInspectorOpen(ui.inspectorOpen);
  }, [ui]);

  /**
   * 折叠/展开侧栏 —— 同时写盘。
   *
   * 只改内存 state 有个隐性后果：设置页里那个「侧栏」开关读的是磁盘值，
   * 于是两处显示会不一致（这里收起了，设置里仍写着"开"）；而且任何一次
   * settings 刷新都会把上面的 effect 重跑，把用户刚折叠的状态顶回磁盘值。
   *
   * 写盘用 saveSettings（它内部会 setSettings，effect 再同步回来，值一致）。
   * 失败不提示：折叠只是外观，为它弹错误没意义。
   */
  const toggleNav = () => {
    const next = !navOpen;
    setNavOpen(next);
    if (ui) void rt.saveSettings({ ui: { ...ui, navOpen: next } });
  };

  const switchConversation = async (id: string) => {
    setBusy(id);
    const ok = await rt.switchConversation(id);
    notify(ok ? `已切换到会话 ${id}` : `切换失败：${rt.error || "未知错误"}`);
    setIsHome(false);
    setHomeByUser(false);
    setBusy("");
  };

  /**
   * 新建任务 = 一个全新的空会话，停在欢迎页。
   *
   * homeByUser 必须置位：否则"有历史就进对话页"的不变式会在
   * 新会话的 blocks 还没清干净时，把界面拽回上一个对话。
   */
  const newConversation = async () => {
    setBusy("new");
    const ok = await rt.newConversation();
    notify(ok ? "已新建任务" : `新建失败：${rt.error || "未知错误"}`);
    if (ok) {
      setIsHome(true);
      setHomeByUser(true);
      setPage("新建任务");
    }
    setBusy("");
  };

  /**
   * 会话元数据：固定 / 归档。
   *
   * 纯客户端视图层状态（不动磁盘上的会话数据，理由见 session-meta.ts）。
   * 键按租户分：同一 userData 下切租户时两边的组织状态不串味。
   * settings 未就绪时 tenantId 为空 → 落 default 键，就绪后重载一次。
   */
  const [sessionMeta, setSessionMeta] = useState<SessionMeta>(EMPTY_META);
  const [showArchived, setShowArchived] = useState(false);
  const tenantId = rt.settings?.tenantId ?? "";
  useEffect(() => {
    setSessionMeta(loadMeta(localStorage, sessionMetaKey(tenantId)));
  }, [tenantId]);
  const updateMeta = (next: SessionMeta) => {
    setSessionMeta(next);
    saveMeta(localStorage, sessionMetaKey(tenantId), next);
  };
  const activeConvId = rt.conversations.find((c) => c.active)?.id ?? "";
  const archivedN = useMemo(
    () => archivedCount(rt.conversations, sessionMeta),
    [rt.conversations, sessionMeta],
  );

  /**
   * 项目清单（真实来自主进程 `cerebro:projects`）。
   *
   * 刷新时机：挂载 + 会话列表变化。为什么跟着 conversations 走 ——
   * 建项目会顺带建一个会话、在里面发消息会改项目 updatedAt，
   * 这两件事都会引起 conversations 变化，跟着它刷最省事且不会漏。
   */
  const [projects, setProjects] = useState<import("./bridge").ProjectInfo[]>([]);
  useEffect(() => {
    void (async () => setProjects(await rt.projects()))();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rt.conversations.length]);

  /**
   * 会话按项目分组。
   *
   * 判据是**路径**（`_projects/{id}/_conversations/...`），不是查表：
   * 用户在 Finder 里挪一下目录，分组就跟着变，不需要维护归属关系。
   */
  const grouped = useMemo(
    () => groupByProjectPath(tenantId, rt.conversations, (c) => c.path),
    [tenantId, rt.conversations],
  );

  /** 展开状态：默认只展开第一个有会话的项目（避免侧栏一进来就很长）。 */
  const [openProjects, setOpenProjects] = useState<Record<string, boolean>>({});

  /**
   * 新建工作空间 = 选一个文件夹（对齐 WorkBuddy）。
   *
   * 选已有文件夹、或在对话框里新建一个，都是同一条路：系统的
   * 目录选择框自带"新建文件夹"按钮（createDirectory）。
   * 选中后以文件夹名作为工作空间名，并把该目录登记为关联目录 ——
   * 用户选的就是那个文件夹，不能只在内部卷里建一个同名空目录就完事。
   *
   * 为什么不用 window.prompt：Electron 渲染进程里 prompt 经常不弹
   * （实测"点了新建工作空间没反应"就是这个），而目录选择框是主进程
   * 挂到当前窗口上的模态对话框，必现。
   */
  const createProject = async () => {
    const dir = await window.cerebro?.chooseDirectory({
      title: "选择工作空间文件夹（也可在对话框里新建一个）",
    });
    if (!dir) return;
    const trimmed = dir.split(/[/\\]/).filter(Boolean).pop() ?? "";
    if (!trimmed) { notify("无法从所选路径得到工作空间名"); return; }
    setBusy("proj");
    const r = await rt.createProject({ name: trimmed, linkedDirs: [dir] });
    setBusy("");
    if (!r.ok) { notify(`新建项目失败：${r.error}`); return; }
    setProjects(await rt.projects());
    setOpenProjects((prev) => ({ ...prev, [r.project.id]: true }));
    /* 新空间 = 一个空会话，停在欢迎页，而不是续某个旧对话 */
    setIsHome(true);
    setHomeByUser(true);
    setPage("新建任务");
    notify(`已创建工作空间「${r.project.name}」（${dir}）`);
  };

  /** 点项目内的会话：必须带上 projectId，否则会切到租户级同名目录。 */
  const openProjectConversation = async (convId: string, projectId: string) => {
    setBusy(convId);
    const ok = await rt.switchConversation(convId, projectId);
    notify(ok ? `已切换到会话 ${convId}` : "切换失败");
    setIsHome(false);
    setHomeByUser(false);
    setBusy("");
  };

  /**
   * 「选择工作空间」弹层里点一个项目 = 在它里面开一个**新任务**。
   *
   * 选空间是"我要在这个文件夹里开始干活"，不是"回到上次没说完的那句"。
   * 续旧对话有自己的入口（侧栏最近会话、弹层里展开的会话列表）。
   */
  const pickProject = async (projectId: string) => {
    setBusy("proj");
    const r = await rt.newProjectConversation(projectId);
    notify(r.ok ? "已在该工作空间开了一个新任务" : `失败：${r.error}`);
    if (r.ok) {
      setIsHome(true);
      setHomeByUser(true);
      setPage("新建任务");
    }
    setBusy("");
  };

  const connBadge = useMemo(() => {
    switch (rt.conn) {
      case "ready": return { tone: "green", text: "Cortex 已连接" };
      case "starting": return { tone: "amber", text: "启动中" };
      case "error": return { tone: "red", text: "启动失败" };
      case "unavailable": return { tone: "gray", text: "非 Electron 环境" };
      default: return { tone: "gray", text: "未启动" };
    }
  }, [rt.conn]);

  const bashBlocked = rt.snapshot?.bash === "blocked";
  const compact = rt.settings?.ui.compact ?? false;

  return (
    <div className={`app-shell ${compact ? "compact" : ""}`}>
      {/* ══════ 左侧栏 ══════ */}
      <aside className={`sidebar ${navOpen ? "" : "collapsed"}`}>
        {/*
          品牌区重设计：红绿灯所在的一行只放折叠按钮（右侧），
          品牌文字挪到红绿灯下方、与导航项左对齐。
          旧版把两行文字塞在红绿灯旁边，垂直方向和红绿灯对不齐，
          用户反馈"看着像错位了"。
        */}
        <div className="brand-row">
          {/*
            收起态下这个按钮是唯一的展开入口 —— 绝不能被隐藏
            （旧 CSS `.collapsed .collapse-button { display: none }` 造成了
            收起后无法再展开的死锁，用户反馈"永远就是收缩情况"）。
          */}
          <button className="icon-button collapse-button" title={navOpen ? "收起侧栏" : "展开侧栏"}
            aria-label={navOpen ? "收起侧栏" : "展开侧栏"}
            onClick={toggleNav}>
            {navOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
          </button>
        </div>
        {navOpen && (
          <div className="brand-copy">
            <div className="brand-name">Cortex</div>
            <div className="brand-sub">你的 AI 生产力伙伴</div>
          </div>
        )}

        <nav className="nav-list">
          {NAV.map(({ id, label, icon: Icon }) => (
            <button key={id} data-nav={id} className={`nav-item ${page === label ? "active" : ""}`}
              title={label}
              onClick={() => {
                /**
                 * 「新建任务」每次点击都开一个全新的空会话。
                 *
                 * 不能只切回欢迎页：欢迎页底下挂的还是上一个会话，
                 * 用户在里面输入就续进了旧对话（用户反馈"点了新建，
                 * 结果还是在以往的对话里办公"）。
                 */
                if (label === "新建任务") {
                  /**
                   * 门禁用 `?view=1` 启动：它要的是"切回对话页看滚动位置"，
                   * 不是"开一个新任务"。真实用户点击没有这个参数。
                   */
                  if (new URLSearchParams(window.location.search).has("view")) {
                    setIsHome(false);
                    setHomeByUser(false);
                    setPage("新建任务");
                    return;
                  }
                  void newConversation();
                  return;
                }
                setPage(label);
              }}>
              {/* 图标包在圆角底座里 —— 对照设计稿的图标风格（浅蓝方块 + 蓝色线性图标） */}
              <span className="nav-ic"><Icon size={15} /></span>
              {navOpen && <span>{label}</span>}
              {navOpen && label === "任务中心" && rt.snapshot?.stats?.toolCalls ? (
                <span className="nav-count">{rt.snapshot.stats.toolCalls}</span>
              ) : null}
            </button>
          ))}
        </nav>

        {navOpen && (
          <>
            {/*
              项目区块放在「最近会话」之前。

              为什么在会话列表上面：项目是**更粗一层**的组织单位，
              用户的心智顺序是"我在哪个项目里 → 那个项目的哪次对话"。
              把项目放在下面会让人先看到一堆平铺会话，再发现有分组。
            */}
            {/*
              ★ 项目与最近会话放在**同一个滚动容器**里。

              这不是样式偏好，是布局正确性：侧栏是 flex 列，两个独立
              的 overflow:auto 兄弟节点会各自去争 flex 剩余高度，
              结果是会话列表被压到只剩 5 行（verify-layout 的「≥8 行」
              当场失败，listH=202px）。合成一个滚动区后，高度由这一个
              容器统一从 flex 拿到，内部自然流动、一起滚动。
            */}
            <div className="recent-scroll sidebar-unified">
              <div className="section-label">
                项目
                <button className="icon-button" title="新建项目（会在工作区 _projects/ 下建目录）"
                  onClick={() => void createProject()} disabled={busy === "proj"}>
                  <Plus size={14} />
                </button>
              </div>
              <div className="proj-list">
              {projects.length === 0 ? (
                <div className="proj-empty">
                  {rt.conn === "ready"
                    ? "还没有项目。建一个，把同一件事的多个会话收在一起。"
                    : "运行时未就绪"}
                </div>
              ) : (
                projects.map((p) => {
                  const convs = grouped.byProject.get(p.id) ?? [];
                  const open = openProjects[p.id] ?? false;
                  return (
                    <div key={p.id} className="proj-row">
                      <div className="proj-head" onClick={() =>
                        setOpenProjects((prev) => ({ ...prev, [p.id]: !open }))}>
                        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <FolderKanban size={14} className="proj-ic" />
                        <span className="proj-name" title={p.root}>{p.name}</span>
                        {/*
                          会话数用主进程算的 conversationCount，不是 convs.length。
                          convs 来自按需过滤后的列表（可能被截断/隐藏归档），
                          用它数会出现"显示 3、展开 1"。
                        */}
                        <small className="proj-count">{p.conversationCount}</small>
                        <button className="icon-button" title="在这个项目里新开会话"
                          onClick={(e) => {
                            e.stopPropagation();
                            void (async () => {
                              const r = await rt.newProjectConversation(p.id);
                              notify(r.ok ? "已在该项目下新建会话" : `失败：${r.error}`);
                              if (r.ok) { setIsHome(true); setHomeByUser(true); setPage("新建任务"); }
                            })();
                          }}>
                          <Plus size={12} />
                        </button>
                      </div>
                      {open && (
                        <div className="proj-convs">
                          {convs.length === 0 ? (
                            <div className="proj-empty">这个项目还没有会话</div>
                          ) : (
                            convs.map((c) => (
                              <div key={c.id}
                                className={`recent-item sub ${c.active ? "selected" : ""}`}
                                title={c.path}
                                onClick={() => void openProjectConversation(c.id, p.id)}>
                                <MessageSquare size={13} />
                                <span>{c.id}</span>
                                <small>{c.files} 个文件</small>
                                <RecentDeleteButton
                                  active={c.active}
                                  onDelete={() => void (async () => {
                                    const r = await rt.deleteConversation(c.id);
                                    notify(r.ok ? `已删除会话 ${c.id}` : `删除失败：${r.error}`);
                                  })()}
                                />
                              </div>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

              <div className="section-label">
                最近会话
                <button className="icon-button" title="新建会话" onClick={() => void newConversation()}>
                <Plus size={14} />
              </button>
              {/*
                已归档开关：有归档时才出现。
                归档不是删除——藏起来但留一个可见的入口与计数，
                静默隐藏会让用户以为会话丢了。
              */}
              {archivedN > 0 && (
                <button
                  className={`icon-button ${showArchived ? "on" : ""}`}
                  title={showArchived ? "隐藏已归档" : `显示已归档（${archivedN}）`}
                  onClick={() => setShowArchived(!showArchived)}
                >
                  <Archive size={14} />
                </button>
              )}
                <MoreHorizontal size={15} />
              </div>

              <div className="recent-list">
              {rt.conversations.length === 0 ? (
                <div className="recent-empty">
                  {rt.conn === "ready" ? "这个租户还没有会话目录" : "运行时未就绪，读不到会话"}
                </div>
              ) : (
                /*
                 * 只在这里列**未归属项目**的会话。
                 *
                 * 项目内的会话已经在上面的项目区块里出现（可展开）。
                 * 两边都列会让同一个会话出现两次，而且删一个、
                 * 另一个还在 —— 用户会以为删除没生效。
                 * 分组判据是路径，见 project-group.ts。
                 */
                orderConversations(grouped.loose, sessionMeta, { showArchived }).slice(0, 30).map((c) => {
                  const pinned = isPinned(sessionMeta, c.id);
                  const archived = isArchived(sessionMeta, c.id);
                  return (
                    <div key={c.id}
                      className={`recent-item ${c.active ? "selected" : ""} ${busy === c.id ? "busy" : ""} ${archived ? "archived" : ""}`}
                      title={c.path}
                      onClick={() => void switchConversation(c.id)}>
                      <MessageSquare size={15} />
                      <span>{c.id}</span>
                      {pinned && <Pin size={11} className="recent-pin-ic" />}
                      {archived && <span className="recent-tag">已归档</span>}
                      <small>{c.files} 个文件</small>
                      <span className="recent-actions">
                        <button
                          className="icon-button"
                          title={pinned ? "取消固定" : "固定到顶部"}
                          onClick={(e) => { e.stopPropagation(); updateMeta(togglePin(sessionMeta, c.id)); }}
                        >
                          <Pin size={13} fill={pinned ? "currentColor" : "none"} />
                        </button>
                        {archived ? (
                          <button
                            className="icon-button"
                            title="恢复（移出归档）"
                            onClick={(e) => { e.stopPropagation(); updateMeta(unarchiveSession(sessionMeta, c.id)); }}
                          >
                            <ArchiveRestore size={13} />
                          </button>
                        ) : (
                          <button
                            className="icon-button"
                            title="归档（不删除，随时可恢复）"
                            onClick={(e) => {
                              e.stopPropagation();
                              const r = archiveSession(sessionMeta, c.id, activeConvId);
                              if (!r.ok) { notify(r.reason ?? "归档失败"); return; }
                              updateMeta(r.meta);
                              notify(`已归档 ${c.id}（数据未动，可随时恢复）`);
                            }}
                          >
                            <Archive size={13} />
                          </button>
                        )}
                      </span>
                      <RecentDeleteButton
                        active={c.active}
                        onDelete={() => void (async () => {
                          const r = await rt.deleteConversation(c.id);
                          notify(r.ok ? `已删除会话 ${c.id}` : `删除失败：${r.error}`);
                        })()}
                      />
                    </div>
                  );
                })
              )}
              </div>
            </div>

            <div className="sidebar-spacer" />
            <div className="profile as-btn" title="账号与设置"
              onClick={() => setAvatarOpen(true)}
              role="button" tabIndex={0}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") setAvatarOpen(true); }}>
              <CortexAvatar size={31} />
              <div className="profile-copy">
                <b>{rt.settings?.tenantId || "会话工作区"}</b>
                <small title={rt.workspace || "未就绪"}>
                  {rt.workspace ? shortenPath(rt.workspace) : "未就绪"}
                </small>
              </div>
              <ChevronRight size={15} />
            </div>
          </>
        )}
        {!navOpen && (
          /* 收起态也要有头像入口（对齐 WorkBuddy）：点开同一个菜单 */
          <button className="profile-mini" title="账号与设置" onClick={() => setAvatarOpen(true)}>
            <CortexAvatar size={36} />
          </button>
        )}

        {/*
          头像弹出菜单：分组结构对齐 WorkBuddy（个人主页/通用 · 外观/快捷键 ·
          功能 · 数据与安全）。每一项都落到真实设置 tab 或真实页面。
        */}
        {avatarOpen && (
          <>
            <div className="menu-backdrop" onClick={() => setAvatarOpen(false)} />
            <div className={`avatar-menu ${navOpen ? "" : "as-mini"}`} role="menu">
              <div className="avatar-menu-head">
                <CortexAvatar size={36} />
                <div className="avatar-menu-id">
                  <b>{rt.settings?.tenantId || "未设置租户"}</b>
                  <small title={rt.workspace || ""}>{rt.workspace ? shortenPath(rt.workspace) : "工作区未就绪"}</small>
                </div>
              </div>
              {AVATAR_MENU.map((g, gi) => (
                <div key={gi}>
                  {g.group && <div className="avatar-menu-group">{g.group}</div>}
                  {g.items.map(({ label, page, tab, icon: Icon }) => (
                    <button key={label} className="avatar-menu-item" role="menuitem"
                      onClick={() => {
                        setAvatarOpen(false);
                        if (tab) setSettingsTab(tab);
                        setPage(page);
                        /**
                         * 不碰 isHome —— 有没有消息这条不变式自己会管：
                         * 有 blocks 时 effect 会把 isHome 拽成 false；
                         * 没有消息时从首页进设置再回「对话」仍应看到欢迎页。
                         */
                      }}>
                      <Icon size={15} />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </>
        )}
      </aside>

      {/* ══════ 主区域 ══════ */}
      <main className="main-area">
        <header className="topbar">
          <div className="page-heading">
            <span className="eyebrow">CORTEX WORKSPACE</span>
            <h1>{page === "新建任务" ? (isHome ? "Cortex" : "对话") : page}</h1>
          </div>
          <div className="top-actions">
            {/*
              顶栏状态 pill（模型 / 已连接 / 文件工具已隔离 / bash 未隔离）已移除
              —— 用户反馈"显示没啥意义"。这些状态本就有各自的归宿：
              连接状态 → 页脚；隔离边界 → 右栏底部；模型 → 输入框右下角模型选择器。
            */}
            <button className="icon-button" title="执行面板" onClick={() => setInspectorOpen(!inspectorOpen)}>
              {inspectorOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
            </button>
          </div>
        </header>

        {page === "新建任务" && (
          <ChatPage rt={rt} notify={notify} isHome={isHome} onLeaveHome={() => { setIsHome(false); setHomeByUser(false); }} onOpenSettings={() => setPage("设置")}>
            {/*
              工作空间选择器（对齐 WorkBuddy「选择工作空间」）：
              放首页输入框下方，不占主导航。
            */}
            <WorkspacePicker
              rt={rt}
              projects={projects}
              tenantId={tenantId}
              busy={busy === "proj"}
              onPick={(pid) => void pickProject(pid)}
              onCreate={() => void createProject()}
              onOpenConversation={(cid, pid) => void openProjectConversation(cid, pid)}
            />
          </ChatPage>
        )}
        {page === "专家·工具·技能" && <ExpertsPage rt={rt} notify={notify} />}
        {page === "会话树" && <TreePage rt={rt} notify={notify} />}
        {page === "任务中心" && <TasksPage rt={rt} notify={notify} />}
        {page === "工作区" && (
          <WorkspacePage rt={rt} notify={notify}>
            <ProjectPanel
              rt={rt}
              notify={notify}
              onOpenConversation={(convId, projectId) => void openProjectConversation(convId, projectId)}
              onCreateProject={() => void createProject()}
            />
          </WorkspacePage>
        )}
        {page === "设置" && <SettingsPage rt={rt} notify={notify} initialTab={settingsTab} />}

        <footer className="app-footer">
          <span><span className="footer-mark">C</span> Cortex <span className="footer-muted">· 让 AI 成为你的生产力伙伴</span></span>
          <span>
            {rt.conn === "ready" ? "运行时已连接" : connBadge.text}
            {rt.snapshot ? ` · 证据 ${rt.snapshot.trace.count} 条` : ""} · Electron · React
          </span>
        </footer>
      </main>

      {/* ══════ 右侧面板：对话信息 / 专家信息（对齐 qclaw 布局） ══════ */}
      {inspectorOpen && (
        <aside className="inspector">
          <div className="inspector-header">
            <div className="inspector-tabs">
              <button className={inspectorTab === "conv" ? "active" : ""} onClick={() => setInspectorTab("conv")}>
                对话信息
              </button>
              <button className={inspectorTab === "expert" ? "active" : ""} onClick={() => setInspectorTab("expert")}>
                专家信息
              </button>
            </div>
            <button className="icon-button" onClick={() => setInspectorOpen(false)}><X size={17} /></button>
          </div>

          {inspectorTab === "conv" ? <ConvInfoPanel rt={rt} /> : <ExpertInfoPanel rt={rt} notify={notify} />}

          {/* 空间管理：两个 tab 都需要的常驻信息，不随 tab 切换消失 */}
          <SpaceSection rt={rt} />

          <div className="inspector-bottom">
            <div className="security-title"><ShieldCheck size={16} /> 隔离边界</div>
            <p>
              文件工具受会话目录约束，越界拦截并给出纠正提示。<br />
              <b className={bashBlocked ? "good" : "bad"}>
                bash {bashBlocked ? "已按部分信任阻断" : "未接入 sandbox，可触达任意路径"}
              </b>
            </p>
          </div>
        </aside>
      )}

      {toast && <div className="toast"><CircleHelp size={16} />{toast}</div>}
    </div>
  );
}

/**
 * 会话列表的删除按钮：两段式确认（第一次点变 ✕，2.5 秒内再点才真删）。
 *
 * 为什么不用 window.confirm：Electron 里同步 confirm 会阻塞渲染进程，
 * 体验差；两段式既防误删又不阻塞。当前活跃会话不可删（主进程也会再拦一层）。
 */
function RecentDeleteButton({ active, onDelete }: { active: boolean; onDelete: () => void }) {
  const [arm, setArm] = useState(false);
  useEffect(() => {
    if (!arm) return;
    const t = window.setTimeout(() => setArm(false), 2500);
    return () => window.clearTimeout(t);
  }, [arm]);
  if (active) return null;
  return (
    <button
      className={`recent-del ${arm ? "arm" : ""}`}
      title={arm ? "再点一次确认删除" : "删除会话"}
      onClick={(e) => {
        e.stopPropagation();
        if (arm) onDelete();
        else setArm(true);
      }}
    >
      {arm ? <X size={12} /> : <Trash2 size={13} />}
    </button>
  );
}
