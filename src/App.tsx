import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bot, Brain, ChevronRight, Cpu, Database, Keyboard, LayoutGrid,
  MessageSquare, MoreHorizontal, Palette, Pin, Plus, Settings, ShieldCheck, Trash2, UserRound, X, FolderKanban,
  CircleHelp, Archive, ArchiveRestore, ChevronDown, FolderOpen, Pencil, Share2, AppWindow, FolderInput, PanelLeft, ListChecks,
  LogOut, AlertCircle,
} from "lucide-react";
import type { Page } from "./data";
import type { AgentPreset } from "./bridge";
import { usePiRuntime } from "./usePiRuntime";
import { ConvInfoPanel, ExpertInfoPanel } from "./InspectorPanels";
import { BrowserPanel } from "./BrowserPanel";
import { LivePreview } from "./LivePreview";
import { FileViewer } from "./FileViewer";
import { SessionFiles } from "./SessionFiles";
import { PanelHome } from "./PanelHome";
import { PanelTabs } from "./PanelTabs";
import { PluginPanels } from "./PluginPanels";
import { PanelTerminal } from "./PanelTerminal";
import { ChangesPanel } from "./ChangesPanel";
import { closeExtra, openExtra, type ExtraPanel, type PanelTab } from "./panel-tabs";
import { extractPreviewUrl } from "./live-preview";
import { shortenPath } from "./components";
import { CortexAvatar } from "./CortexAvatar";
import { SidebarToggleIcon } from "./SidebarToggleIcon";
import expertBadgeUrl from "./assets/expert-rabbit.png";
import {
  EMPTY_META, archiveSession, archivedCount, bucketSidebar, isArchived, isPinned, loadMeta,
  orderConversations, saveMeta, sessionMetaKey, togglePin, unarchiveSession,
  type SessionMeta,
} from "./session-meta";
import { groupByProjectPath, projectIdFromPath } from "./project-group";
import { dedupeSameIdConvs } from "./conv-identity";
import { collapseEmptySidebarConvs, conversationDateLabel, conversationHoverSnippet, conversationListLabel, conversationUpdatedLabel } from "./conversation-label";
import { classifyWait, waitStageLabel, type WaitStage } from "./wait-stage";
import { placeConversationMenu } from "./menu-place";
import { HistoryNav } from "./HistoryNav";
import { buildTurnNav, historyNavVisible } from "./history-nav";
import WorkspacePicker from "./WorkspacePicker";
import InboxPanel, { type InboxEntry } from "./InboxPanel";
import TasksPanel, { type TaskSnapshot } from "./TasksPanel";
import ChatPage from "./pages/ChatPage";
import ExpertsPage from "./pages/ExpertsPage";
import SchedulesPage from "./pages/SchedulesPage";
import { applyFontSize, normalizeFontSizeLevel } from "./font-size";
import { normalizeThemeMode, setThemeMode } from "./theme";
import { isUnconfigured, useCredentialState } from "./credential-state";

/**
 * id 是给自动化用的稳定锚点（e2e 靠 [data-nav] 驱动导航）。
 * 中文 label 是给人看的，会随文案调整 —— 两者不能混用同一个字段。
 */
/**
 * 侧栏运行状态标：**轨道星芒** —— Cortex 自己的执行 spinner。
 *
 * 形态语义借鉴 WorkBuddy（执行中转圈 + 绿色），形状刻意**不同**：
 * 中心一颗小四角星（星芒是 Cortex 的品牌母题，原 RunMark 就是它），
 * 外圈一段拖尾圆弧环绕旋转 —— 读作"星在轨道上运行"。WorkBuddy 是
 * 6 花瓣风车，这个是"星 + 弧"，放在一起不会认混。
 *
 * running 绿色（--green，"在正常推进"）；confirm（等审批）琥珀 + 慢速。
 * 结束后整颗状态点让位给日期（见 rowTone），不留痕迹。
 */
function readWidth(key: string, fallback: number): number {
  const n = Number(localStorage.getItem(key));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function rememberWidth(key: string, value: number, min: number, max: number): number {
  const next = Math.min(max, Math.max(min, value));
  localStorage.setItem(key, String(next));
  return next;
}

/** 竖向分隔条。dx 是指针相对按下点的水平位移，调用方决定往哪边加减。 */
function SplitHandle({ label, onDrag }: { label: string; onDrag: (dx: number) => void }) {
  return (
    <button
      type="button"
      className="split-handle"
      aria-label={label}
      title={label}
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        let last = e.clientX;
        const move = (ev: PointerEvent) => {
          onDrag(ev.clientX - last);
          last = ev.clientX;
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }}
    />
  );
}

function RunMark() {
  return (
    <svg className="run-ring" viewBox="0 0 16 16" width={14} height={14} aria-hidden>
      {/* 中心四角星：星芒母题 */}
      <path
        fill="currentColor"
        d="M8 4.6c.22 1.7.85 2.7 2 3.3-1.15.6-1.78 1.6-2 3.3-.22-1.7-.85-2.7-2-3.3 1.15-.6 1.78-1.6 2-3.3Z"
      />
      {/* 外圈拖尾弧：210° 圆弧，rotate 动画转起来即成轨道 */}
      <path
        d="M13.54 4.8A6.4 6.4 0 1 1 1.6 8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        opacity=".9"
      />
    </svg>
  );
}

const NAV: { id: string; label: Page; icon: typeof MessageSquare }[] = [
  { id: "chat", label: "新建任务", icon: MessageSquare },
  /*
   * 不进主导航的几项，以及为什么（对齐 WorkBuddy，2026-10-27 再收一次）：
   *
   * · 项目 —— 会话的归属维度，不是功能页。入口在首页「选择工作空间」
   *   和侧栏项目分组；项目记忆从对话页抽屉打开。
   * · 会话树 / 任务中心 —— 都是**当前这一次对话**的视图（fork 点、
   *   把提问再列成表）。空会话点进去只有空态，却占着和「新建任务」
   *   同级的位置。收到对话页右上角，按需打开。
   * · 工作区 —— 文件树与项目记忆。文件预览从对话页抽屉进；
   *   项目记忆同一处。不再单独占一栏。
   */
  { id: "experts", label: "专家·工具·技能", icon: Bot },
  { id: "schedules", label: "定时任务", icon: ListChecks },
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
      { label: "插件", page: "设置", tab: "插件", icon: AppWindow },
      { label: "应用管理", page: "设置", tab: "应用管理", icon: LayoutGrid },
      { label: "安全中心", page: "设置", tab: "安全中心", icon: ShieldCheck },
    ],
  },
];

export default function App() {
  const [page, setPage] = useState<Page>("新建任务");
  const [navOpen, setNavOpen] = useState(true);
  /** 右侧执行面板默认收起：用户想看自己点顶栏按钮展开（2026-11-09）。 */
  const [inspectorOpen, setInspectorOpen] = useState(false);
  /** 右侧栏铺满当前窗口。再点一次还原，不另开窗口。 */
  const [inspectorExpanded, setInspectorExpanded] = useState(false);
  /** 审批收件箱（设计方案 P1）：条目是指针，决策走 approve 单一路径。 */
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxEntries, setInboxEntries] = useState<InboxEntry[]>([]);
  const [inboxBusy, setInboxBusy] = useState<ReadonlySet<string>>(new Set());
  /** 任务面板（设计方案 P2）：跨会话后台任务总览，快照是唯一状态源。 */
  const [tasksOpen, setTasksOpen] = useState(false);
  const [taskSnapshot, setTaskSnapshot] = useState<TaskSnapshot | null>(null);
  const [tasksBusy, setTasksBusy] = useState<ReadonlySet<string>>(new Set());
  /** 右侧栏宽度。拖完写入本地，下次打开还是这个宽度。 */
  const [inspectorWidth, setInspectorWidth] = useState(() => readWidth("cortex:inspector-width", 640));
  /** 文件页里树和预览的分界。存的是树的宽度。 */
  const [treeWidth, setTreeWidth] = useState(() => readWidth("cortex:file-tree-width", 220));
  const [treeOpen, setTreeOpen] = useState(() => localStorage.getItem("cortex:file-tree-open") !== "0");
  const [localSecretDone, setLocalSecretDone] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<PanelTab>("conv");
  /** 点 + 之后才出现的标签。常驻页不进这里。 */
  const [openExtras, setOpenExtras] = useState<ExtraPanel[]>([]);
  const [openFile, setOpenFile] = useState<{ path: string; changedLines?: Set<number>; userPick?: boolean } | null>(null);
  const [previewDismissed, setPreviewDismissed] = useState("");
  const [toast, setToast] = useState("");
  const [isHome, setIsHome] = useState(true);
  const [avatarOpen, setAvatarOpen] = useState(false);
  /**
   * 启动冻结：runtime 恢复上次会话（读 settings.conversationId + 回填历史）
   * 是异步的。渲染层若立刻显示欢迎页，会先闪几帧「你好，Cortex」再跳到
   * 上次会话。冻结期间只渲染启动页，数据就绪后一次性渲染真实界面。
   */
  const [booting, setBooting] = useState(true);
  /**
   * 当前本机账户的显示名（ADR-0016）。空串 = 读不到（未登录/桥接未就绪）。
   *
   * 为什么单独拉一次而不是塞进 settings：账户是**身份**，settings 是**偏好**，
   * 两者的真相源不同（users.json vs cerebro-settings.json）。混在一起，
   * 切账户后 settings 缓存没刷新就会显示上一个人的名字。
   */
  const [accountName, setAccountName] = useState("");
  useEffect(() => {
    let alive = true;
    void window.cerebro?.accountState?.().then((s) => {
      if (!alive || !s) return;
      const me = s.users.find((u) => u.id === s.activeUserId);
      setAccountName(me?.name ?? "");
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  /**
   * 设置是独立窗口，不再把主区换成设置页。
   * 审批卡、头像菜单、模型选择器都走这一条，避免各处自己拼 IPC。
   */
  const openSettings = (tab?: string, anchor?: string) => {
    void window.cerebro?.openSettingsWindow?.({ tab, anchor }).then((r) => {
      if (r && !r.ok) notify(r.error || "设置窗口打不开");
    });
  };
  useEffect(() => {
    const onNavSettings = (e: Event) => {
      const detail = (e as CustomEvent<{ tab?: string; anchor?: string }>).detail;
      openSettings(detail?.tab, detail?.anchor);
    };
    window.addEventListener("cortex:nav-settings", onNavSettings);
    const off = window.cerebro?.onFocusRuleOrigin?.((target) => {
      openSettings("安全中心", target.anchor || "security-center");
    });
    /*
     * 设置窗改主题 / 字号后，主窗口要马上跟上。
     * 存储是同一份 localStorage，这里只把档位应用到当前文档。
     */
    const offLook = window.cerebro?.onAppearance?.((detail) => {
      if (detail.kind === "theme" && detail.mode) setThemeMode(normalizeThemeMode(detail.mode));
      if (detail.kind === "font" && detail.level != null) {
        const level = normalizeFontSizeLevel(detail.level);
        applyFontSize(level, document.documentElement.style, null);
        document.documentElement.dispatchEvent(new CustomEvent("cortex:font-size", { detail: { level } }));
      }
    });
    return () => {
      window.removeEventListener("cortex:nav-settings", onNavSettings);
      off?.();
      offLook?.();
    };
  }, []);

  /* ── 审批收件箱（P1）：变更广播驱动，不轮询；窗口聚焦兜底刷新 ── */
  const refreshInbox = useCallback(async () => {
    const b = window.cerebro;
    if (!b?.inboxList) return;
    setInboxEntries(await b.inboxList());
  }, []);
  useEffect(() => {
    void refreshInbox();
    const off = window.cerebro?.onInboxUpdated?.(() => { void refreshInbox(); });
    const onFocus = () => { if (document.visibilityState === "visible") void refreshInbox(); };
    window.addEventListener("focus", onFocus);
    return () => {
      off?.();
      window.removeEventListener("focus", onFocus);
    };
  }, [refreshInbox]);

  /* ── 任务面板（P2）：tasks:updated 广播驱动，不轮询；快照是唯一状态源 ── */
  const refreshTasks = useCallback(async () => {
    const b = window.cerebro;
    if (!b?.tasksSnapshot) return;
    try {
      setTaskSnapshot(await b.tasksSnapshot());
    } catch {
      /* 快照取不到保持旧值：面板宁可略旧也不能闪没 */
    }
  }, []);
  useEffect(() => {
    void refreshTasks();
    const off = window.cerebro?.onTasksUpdated?.(() => { void refreshTasks(); });
    const onFocus = () => { if (document.visibilityState === "visible") void refreshTasks(); };
    window.addEventListener("focus", onFocus);
    return () => {
      off?.();
      window.removeEventListener("focus", onFocus);
    };
  }, [refreshTasks]);
  /**
   * 用户**主动**点了「对话」回首页 —— 此时即使 blocks 里还有内容，
   * 也不能被"有内容就进对话页"的不变式拽回去。
   * 用户的下一次发送会把它复位。
   */
  const [homeByUser, setHomeByUser] = useState(false);
  const [busy, setBusy] = useState("");

  const rt = usePiRuntime({
    /**
     * 会话绑定专家（对齐 qclaw 的会话卡身份）：
     *   · onAgentChanged —— 用户切专家时记到当前会话名下
     *   · onAgentResolved —— 切会话时解析该会话的专家；与当前不同才切，
     *     相同返回 null 避免 runtime 无谓重配。
     * 普通对话回落 coding 底座（agentOfConversation 的缺省）。
     */
    /**
     * 会话绑定已下沉到主进程 settings.conversationAgents（pi:preset:apply
     * 是全部触发通道的必经点）。这里保留回调只做 UI 侧通知——不需要
     * 再写 localStorage（弱持久化会与主进程权威记录漂移）。
     */
    onAgentChanged: (_presetId, _conversationId) => {
      /* 主进程已落盘；徽标渲染读 rt.settings.conversationAgents */
    },
    onAgentResolved: (conversationId) => {
      const agents = rt.settings?.agents ?? [];
      if (agents.length === 0) return null;
      const wanted = rt.settings?.conversationAgents?.[conversationId] ?? "coding";
      const preset = agents.find((a) => a.id === wanted);
      if (!preset) return null; // 记录的专家已被删，保持现状
      if (preset.id === rt.activePresetId) return null; // 已是这个专家，免重配
      return preset;
    },
  });
  /** 别的窗口写入的状态点，这边靠轮询看见。当前窗口自己的点不靠这一拍。 */
  useEffect(() => {
    const timer = window.setInterval(() => { void rt.refreshList(); }, 1000);
    return () => window.clearInterval(timer);
  }, [rt]);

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

  const previewUrl = useMemo(() => {
    for (const block of [...rt.blocks].reverse()) {
      const fromTool = extractPreviewUrl(block.call?.result) ?? extractPreviewUrl(block.call?.arg);
      if (fromTool) return fromTool;
      const fromText = extractPreviewUrl(block.text);
      if (fromText) return fromText;
    }
    return "";
  }, [rt.blocks]);

  useEffect(() => {
    const pending = rt.pendingBrowserOpen;
    if (!pending) return;
    const current = rt.snapshot?.conversationId || rt.settings?.conversationId || "";
    if (pending.threadId && current && pending.threadId !== current) return;
    setOpenExtras((prev) => (prev.includes("browser") ? prev : [...prev, "browser"]));
    setInspectorOpen(true);
    setInspectorTab("browser");
    rt.setPendingBrowserOpen(null);
  }, [rt.pendingBrowserOpen, rt.snapshot?.conversationId, rt.settings?.conversationId, rt]);

  useEffect(() => {
    if (!previewUrl || previewUrl === previewDismissed) return;
    /* 浏览器开着时不抢当前页。标签会出现，用户要看再点。 */
    setOpenExtras((prev) => (prev.includes("preview") ? prev : [...prev, "preview"]));
    setInspectorOpen(true);
    setInspectorTab((cur) => (cur === "browser" ? cur : "preview"));
  }, [previewUrl, previewDismissed]);

  /**
   * 已审批插件面板的个数（>0 即「插件面板」标签可开）。
   * 拉一次 + 插件审批操作后由设置页刷新同一份 —— 这里不做轮询。
   */
  const [pluginPanelCount, setPluginPanelCount] = useState(0);
  const refreshPluginPanels = useCallback(() => {
    const api = window.cerebro?.panelsList;
    if (!api) return;
    void api().then((list) => setPluginPanelCount(list.filter((p) => p.state === "approved").length));
  }, []);
  useEffect(() => {
    refreshPluginPanels();
    /* 审批/撤销发生在设置页；窗口聚焦时对齐一次，代价是一次 IPC */
    const onFocus = () => refreshPluginPanels();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshPluginPanels]);
  const pluginPanelsReady = pluginPanelCount > 0;

  const notify = (m: string) => {
    setToast(m);
    window.setTimeout(() => setToast(""), 2800);
  };

  /** 启动时拉起 Pi Runtime（真实会话目录 + 真 pi agent）。 */
  useEffect(() => {
    void (async () => {
      /**
       * 无论成功失败都要解冻，否则启动页会永久遮住界面。
       * 用 finally 而不是各分支 return —— 失败路径（桥接不可用 /
       * 主进程启动异常）过去直接 return，界面冻结在这版会卡死。
       */
      try {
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
      } finally {
        // 解冻放在下一帧，让 rt.start() 里 setConn("ready") 等状态更新
        // 与 isHome 的切换合并到同一次渲染，避免解冻瞬间又闪一帧欢迎页。
        requestAnimationFrame(() => setBooting(false));
      }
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

  /**
   * 点侧栏会话 = 「回到这条对话」。
   *
   * ★ 必须同时复位 page：之前只切了会话与 isHome，没动 page ——
   * 用户先点「设置／专家／定时任务」进功能页，再点会话时，runtime
   * 确实切过去了（还弹了「已切换到会话 …」），但主区仍按
   * `page === "设置"` 渲染设置页，于是出现了"提示已切换、聊天窗
   * 不出现"的假象。消息真发出去了用户也看不见。
   *
   * 失败时不能 setIsHome(false)：那会把一个没切成功的会话渲染成
   * 空对话页，比留在原页面更迷惑。
   */
  const switchConversation = async (id: string) => {
    setBusy(id);
    const r = await rt.switchConversation(id);
    const ok = r !== false && r !== "blocked";
    if (ok) {
      setIsHome(false);
      setHomeByUser(false);
      setPage("新建任务");
    }
    /**
     * `"view"` 是切换成功，只是另一条会话还挂审批/执行，主区显示只读历史。
     * 以前 usePiRuntime 把 view 当失败返回 false，于是弹「切换失败：未知错误」，
     * 而且页面不复位，用户以为切会话功能坏了。
     */
    notify(r === "blocked"
      ? "这条会话还在执行，先回设置页点「停止执行中的会话」，或等它结束"
      : !ok
        ? `切换失败：${rt.error || "未知错误"}`
        : r === "view"
          ? `已查看会话 ${id}（只读：另一条会话仍在执行或等你确认）`
          : `已切换到会话 ${id}`);
    setBusy("");
  };

  /* ── 收件箱动作：拒绝走 approve 单一路径；跳转 = 指针语义 ── */
  const openConvFromInbox = (convId: string) => {
    const conv = rt.conversations.find((c) => c.id === convId);
    const projectId = conv ? projects.find((p) => conv.path.includes(`/${p.id}/`))?.id : undefined;
    if (projectId) void openProjectConversation(convId, projectId);
    else void switchConversation(convId);
  };
  /** 任务面板跳转与停止：与收件箱同一套指针语义，停止复用取消链路。 */
  const tasksCancelOne = async (convId: string, id: string) => {
    setTasksBusy((prev) => new Set(prev).add(id));
    try {
      await window.cerebro?.tasksCancel?.(convId, id);
    } finally {
      await refreshTasks();
      setTasksBusy((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };
  const inboxDenyOne = async (convId: string, id: string) => {
    setInboxBusy((prev) => new Set(prev).add(id));
    try {
      await window.cerebro?.approve(id, "deny", convId);
    } finally {
      await refreshInbox();
      setInboxBusy((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };
  const inboxDenyAll = async (convId: string) => {
    const ids = inboxEntries.filter((e) => e.convId === convId).map((e) => e.id);
    if (ids.length === 0) return;
    setInboxBusy((prev) => new Set([...prev, ...ids]));
    try {
      await window.cerebro?.inboxDenyAll(convId);
    } finally {
      await refreshInbox();
      setInboxBusy((prev) => {
        const next = new Set(prev);
        ids.forEach((i) => next.delete(i));
        return next;
      });
    }
  };

  /**
   * 新建任务 = 进入空白页，**不建会话**。
   *
   * 会话在用户真正发出第一条消息时才创建（usePiRuntime.send 里兑现）。
   * 点一下就建有两个后果：运行时要整实例重启（界面卡数秒），
   * 以及只看一眼就走的人会留下一堆空会话。
   *
   * homeByUser 必须置位：否则"有内容就进对话页"的不变式会在
   * blocks 还没清干净时，把界面拽回上一个对话。
   */
  const newConversation = () => {
    rt.newConversation();
    setIsHome(true);
    setHomeByUser(true);
    setPage("新建任务");
  };

  /**
   * 召唤专家 = **立刻**用这位专家开一条全新的干净会话。
   *
   * 以前「召唤」走 applyPreset，只是把专家挂到当前会话上，历史消息
   * 原封不动留在画面里 —— 人以为进了新会话，其实是旧会话换了身份。
   * 这里真调 switchConversation 换目录再绑定专家，侧栏会多出一条
   * 空会话、主区是欢迎页，肉眼就能看出「新起了一条」。
   * 没有沿用「首句才建会话」的延迟策略：召唤是明确意图，点完看不到
   * 新会话会被当成没生效（本项目空会话本来就有折叠收纳）。
   *
   * 「给当前对话换专家」仍由左下角 + 菜单提供，专家团接力仍用
   * rt.applyPreset 在**同一条**会话里依次换棒，两者语义不混。
   */
  const openExpertChat = async (preset: AgentPreset, firstMessage?: string) => {
    const id = `task-${Date.now()}`;
    const r = await rt.switchConversation(id);
    if (r !== true) {
      /* 另一条会话还在跑时主进程只给只读视图，不能把专家/消息发过去。 */
      notify(r === "view"
        ? "另一条会话还在执行，等它结束后再召唤（没有创建空会话）"
        : `召唤失败：${rt.error || "未知错误"}`);
      return;
    }
    await rt.applyPreset(preset);
    setHomeByUser(true);
    setIsHome(true);
    setPage("新建任务");
    if (firstMessage?.trim()) {
      void rt.send(firstMessage).then(() => {
        /* 消息已落进新会话，回到对话页看它执行；欢迎页不该再盖着。 */
        setHomeByUser(false);
        setIsHome(false);
      });
      notify(`已用「${preset.name}」开新会话，并把示例问题发出去了`);
    } else {
      notify(`已开新会话：${preset.name}（历史不会带过来）`);
    }
  };

  /**
   * 会话元数据：固定 / 归档。
   *
   * 纯客户端视图层状态（不动磁盘上的会话数据，理由见 session-meta.ts）。
   * 键按租户分：同一 userData 下切租户时两边的组织状态不串味。
   * settings 未就绪时 tenantId 为空 → 落 default 键，就绪后重载一次。
   */
  const [sessionMeta, setSessionMeta] = useState<SessionMeta>(EMPTY_META);
  /** 回调里读最新 meta 用——usePiRuntime 的回调经 ref 保存，闭包会过期。 */
  const sessionMetaRef = useRef<SessionMeta>(EMPTY_META);
  sessionMetaRef.current = sessionMeta;
  const [showArchived, setShowArchived] = useState(false);
  /** 批量操作：勾选后才能归档或删除，当前会话不进可选集。 */
  const [batchMode, setBatchMode] = useState(false);
  const [batchSelected, setBatchSelected] = useState<string[]>([]);
  /** 展开过的空会话分组（按日期）。默认收起，避免一排相同的「新建对话」。 */
  const [openEmptyGroups, setOpenEmptyGroups] = useState<Record<string, boolean>>({});
  /** 专家分组折叠状态（默认展开——专家名下的对话就是要先看到的）。 */
  const [openExpertGroups, setOpenExpertGroups] = useState<Record<string, boolean>>({});
  const tenantId = rt.settings?.tenantId ?? "";
  useEffect(() => {
    setSessionMeta(loadMeta(localStorage, sessionMetaKey(tenantId)));
  }, [tenantId]);
  const updateMeta = (next: SessionMeta) => {
    setSessionMeta(next);
    saveMeta(localStorage, sessionMetaKey(tenantId), next);
  };
  const viewedId = rt.settings?.conversationId || rt.snapshot?.conversationId || "";
  const activeConv = rt.conversations.find((c) => c.id === viewedId) ?? rt.conversations.find((c) => c.active);
  const activeConvId = activeConv?.id ?? "";
  /** 右缘只列当前会话的用户消息。别的会话走侧栏，不进这个窗口。 */
  const historyItems = buildTurnNav(rt.blocks);
  /**
   * 只有还没结束才占右侧：弹窗审批是黄，正在跑是蓝。
   * 结束后回到日期，不留绿点。
   */
  const localConfirm = rt.approvals.length > 0 || rt.skillDraft != null;
  const rowWaitTitle = (id: string, fallback: WaitStage): string => {
    if (id !== activeConvId) return fallback === "confirming" ? "需要确认" : "运行中";
    const stage = classifyWait({
      confirming: localConfirm,
      retrying: !!rt.retry,
      compacting: rt.compacting,
      streaming: rt.streaming,
    }) ?? fallback;
    return waitStageLabel(stage);
  };
  const rowTone = (id: string): "confirming" | "running" | "" => {
    const marked = rt.conversations.find((c) => c.id === id)?.activity;
    if (marked === "confirming" || marked === "running") return marked;
    /*
     * 兜底只看「正在看的这条会话自己的执行态」，不看全局 rt.streaming。
     *
     * ADR-0017 后每条会话各跑各的宿主，rt.streaming 反映的是**当前挂着的
     * 那条**；从别的会话切过来时它还留着上一条的 true，activeConvId 恰好
     * 是新会话，于是新会话被错标成 running（status-e2e 实测：拒绝审批后
     * 圆点不消失）。等主进程回传的 activity 为准，本地只补「当前会话正在
     * 流式输出且主进程还没来得及写标记」这一拍。
     */
    if (id === activeConvId && rt.streaming && !marked) {
      /* 主进程已明确写了 idle（无标记）时不再用本地猜：多会话下本地态滞后。 */
      if (localConfirm) return "confirming";
      return rt.snapshot?.conversationId === id ? "running" : "";
    }
    return "";
  };
  /**
   * 横幅要指向「现在没在看」的那条。
   * 当前这条自己也在等确认时，find 会先命中它，点「查看会话」就原地不动。
   */
  const confirming = rt.conversations.filter((c) => rowTone(c.id) === "confirming");
  const confirmTarget = confirming.find((c) => c.id !== activeConvId) ?? confirming[0];
  const confirmLabel = confirmTarget
    ? conversationListLabel(confirmTarget.id, confirmTarget.title)
    : "当前会话";
  const archiveOne = (id: string) => {
    const r = archiveSession(sessionMeta, id, activeConvId);
    if (!r.ok) { notify(r.reason ?? "归档失败"); return; }
    updateMeta(r.meta);
    notify("已归档（数据未动，可随时恢复）");
  };
  const removeConversation = async (id: string) => {
    const current = rt.snapshot?.conversationId ?? activeConvId;
    if (id === current) {
      const other = rt.conversations.find((c) => c.id !== id);
      /** 只读查看不算"切走"：old runtime 还挂着这条会话，不能删。 */
      const switched = other
        ? await rt.switchConversation(other.id, projectIdFromPath("", other.path) ?? undefined)
        : await rt.switchConversation(`task-${Date.now()}`);
      if (switched !== true) {
        notify("先切走当前会话失败，未能删除");
        return;
      }
    }
    const r = await rt.deleteConversation(id);
    notify(r.ok ? "已删除会话" : `删除失败：${r.error}`);
  };
  /**
   * 侧栏清项目：只删项目记录，磁盘目录与产物保留。
   * 对齐 WorkBuddy 项目行「⋯ → 删除项目」。当前会话可以继续留在原目录。
   */
  const removeProject = async (id: string, name: string) => {
    const r = await rt.deleteProject(id);
    if (r.ok) setProjects(await rt.projects());
    notify(r.ok ? `已清理项目「${name}」（目录保留）` : `清理失败：${r.error}`);
    return r.ok;
  };
  /**
   * 侧栏清专家分组：从专家表移除，会话还在，只是不再挂在这个组下。
   * coding 底座没有入口，主进程链路也依赖它。
   */
  const removeExpert = async (id: string, name: string) => {
    if (id === "coding") return false;
    const agents = rt.settings?.agents ?? [];
    const next = agents.filter((a) => a.id !== id);
    if (next.length === agents.length) return false;
    const bindings = { ...(rt.settings?.conversationAgents ?? {}) };
    for (const [cid, aid] of Object.entries(bindings)) {
      if (aid === id) delete bindings[cid];
    }
    await rt.saveSettings({ agents: next, conversationAgents: bindings });
    notify(`已从侧栏移除专家「${name}」`);
    return true;
  };
  const renameProject = async (id: string, name: string) => {
    const r = await rt.updateProject(id, { name });
    if (r.ok) setProjects(await rt.projects());
    notify(r.ok ? `已重命名为「${name}」` : `重命名失败：${r.error}`);
    return r.ok;
  };
  const renameConversation = async (id: string, title: string) => {
    const r = await rt.renameConversation(id, title);
    notify(r.ok ? `已重命名为「${r.title}」` : `重命名失败：${r.error}`);
    return r.ok;
  };
  const openConversationWindow = async (id: string) => {
    const r = await rt.openConversationWindow(id);
    notify(r.ok ? "已在独立窗口打开" : `打开失败：${r.error}`);
  };
  const moveConversation = async (id: string, projectId: string) => {
    const project = projects.find((p) => p.id === projectId);
    const r = await rt.moveConversation(id, projectId);
    notify(r.ok ? `已保存到「${project?.name ?? "工作空间"}」` : `保存失败：${r.error}`);
    if (r.ok) setProjects(await rt.projects());
  };
  const shareConversation = async (id: string, title: string) => {
    const text = `Cortex 会话：${title}\n会话 ID：${id}\n这是本机副本，没有云端分享链接。`;
    try {
      await navigator.clipboard.writeText(text);
      notify("已复制会话副本，Cortex 没有云端分享链接");
    } catch {
      notify("复制失败，Cortex 没有云端分享链接");
    }
  };
  const toggleBatch = (id: string) => {
    setBatchSelected((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  };
  const exitBatch = () => {
    setBatchMode(false);
    setBatchSelected([]);
  };
  const batchArchive = () => {
    let next = sessionMeta;
    let skipped = 0;
    let done = 0;
    for (const id of batchSelected) {
      const r = archiveSession(next, id, activeConvId);
      if (!r.ok) { skipped += 1; continue; }
      next = r.meta;
      done += 1;
    }
    updateMeta(next);
    setBatchSelected([]);
    notify(skipped ? `已归档 ${done} 个，${skipped} 个当前会话已跳过` : `已归档 ${done} 个会话`);
  };
  const batchDelete = async () => {
    let done = 0;
    let failed = 0;
    for (const id of batchSelected) {
      if (id === activeConvId) { failed += 1; continue; }
      const r = await rt.deleteConversation(id);
      if (r.ok) done += 1;
      else failed += 1;
    }
    setBatchSelected([]);
    notify(failed ? `已删除 ${done} 个，${failed} 个失败或被跳过` : `已删除 ${done} 个会话`);
  };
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
  const [projectsReady, setProjectsReady] = useState(false);
  useEffect(() => {
    void (async () => {
      setProjects(await rt.projects());
      setProjectsReady(true);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rt.conversations.length]);

  /**
   * 同一 id 的两份目录只留一条（2026-11-12）。
   *
   * 侧栏原来按 `key={c.id}` 渲染、按 `id` 判定勾选与删除，而主进程刻意允许
   * 同 id 两份目录同时存在（`local/` 与旧兜底租户 `tenant-east-gov/`）。
   * 后果是三行同名条目共用一个红框：点一个全亮、点不动、删一个另一个还在。
   * 具体判据见 `conv-identity.ts`。
   *
   * ⚠️ 必须排在 `grouped` **之前**：`const` 有暂时性死区，下面的 useMemo
   * 依赖它，声明在后会让整个 App 首次渲染就抛
   * `Cannot access 'dedupedConvs' before initialization` —— 界面全白。
   * 压缩后变量被重命名（报错一度显示成 `Ye`），极难认出来。
   */
  const dedupedConvs = useMemo(
    () => dedupeSameIdConvs(rt.conversations, {
      looseRoot: rt.workspace ? `${rt.workspace}/${tenantId || "local"}/_conversations` : "",
      legacyRoot: rt.workspace ? `${rt.workspace}/tenant-east-gov/_conversations` : "",
    }),
    [rt.conversations, rt.workspace, tenantId],
  );
  /**
   * 会话按项目分组。
   *
   * 判据是**路径**（`_projects/{id}/_conversations/...`），不是查表：
   * 用户在 Finder 里挪一下目录，分组就跟着变，不需要维护归属关系。
   */
  const grouped = useMemo(
    () => groupByProjectPath(tenantId, dedupedConvs, (c) => c.path),
    [tenantId, dedupedConvs],
  );
  /**
   * 项目记录已清、目录还在的会话，不能再挂在已消失的项目行下，
   * 否则侧栏两边都看不到。收回未归属列表，用户还能打开、也能删对话。
   * 清单没加载完时不做这步，避免首屏闪到「最近会话」。
   */
  const sidebarGroups = useMemo(() => {
    if (!projectsReady) return grouped;
    const known = new Set(projects.map((p) => p.id));
    const loose = [...grouped.loose];
    for (const [pid, convs] of grouped.byProject) {
      if (!known.has(pid)) loose.push(...convs);
    }
    return { byProject: grouped.byProject, loose };
  }, [grouped, projects, projectsReady]);
  /**
   * 置顶从项目 / 最近里拿出来，单独成段（三段互斥，一条会话只有一行）。
   * 运行中 / 等确认不是分组：会话留在原分组，靠行内状态点表达。
   */
  const lanes = useMemo(() => {
    const inProject: typeof rt.conversations = [];
    for (const p of projects) {
      inProject.push(...(sidebarGroups.byProject.get(p.id) ?? []));
    }
    return bucketSidebar(sidebarGroups.loose, inProject, sessionMeta, { showArchived });
  }, [sidebarGroups, projects, sessionMeta, showArchived, rt.conversations]);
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
  /**
   * 轨迹视图（dsh 的"对话/轨迹"切换）：记下要看的会话 → 切换过去 →
   * ChatPage 渲染 TraceFullscreen（复用 InspectorPanels 的 conv-timeline
   * 合并链逻辑）。再点一次同会话菜单或视图内关闭按钮退出。
   */
  const [traceViewConvId, setTraceViewConvId] = useState<string | null>(null);
  /** 右侧文件查看器（点工具行的 +N −M 打开）。null = 无文件 tab。 */
  const viewTraceOf = async (convId: string, projectId: string) => {
    setTraceViewConvId(convId);
    if (!convId.startsWith(projectId || "")) {
      await openProjectConversation(convId, projectId);
    }
  };

  /**
   * 在右侧打开文件查看器（工具行 +N −M 点击入口）。
   * changedLines 由调用方从 diff 解析传入（+/- 行号）。
   */
  const revealExtra = (id: ExtraPanel) => {
    const next = openExtra(openExtras, id, { previewReady: Boolean(previewUrl), pluginPanelsReady: pluginPanelsReady });
    if (next.error) {
      notify(next.error);
      return;
    }
    setOpenExtras(next.open);
    setInspectorTab(next.active);
    setInspectorOpen(true);
  };

  const dismissExtra = (id: ExtraPanel) => {
    if (id === "terminal") void window.cerebro?.panelTerminalStop?.();
    if (id === "browser") void window.cerebro?.browserRect?.(null);
    const next = closeExtra(openExtras, id, inspectorTab);
    setOpenExtras(next.open);
    setInspectorTab(next.active);
    if (id === "file") setOpenFile(null);
    if (id === "preview" && previewUrl) setPreviewDismissed(previewUrl);
  };

  const openFileInPanel = (path: string, changedLines?: Set<number>) => {
    setOpenFile({ path, changedLines, userPick: true });
    setOpenExtras((prev) => (prev.includes("file") ? prev : [...prev, "file"]));
    setInspectorTab("file");
    setInspectorOpen(true);
  };

  const openProjectConversation = async (convId: string, projectId?: string) => {
    setBusy(convId);
    const r = await rt.switchConversation(convId, projectId);
    const ok = r !== false && r !== "blocked";
    if (ok) {
      setIsHome(false);
      setHomeByUser(false);
      /* 同 switchConversation：会话切过去了，视图也必须回到对话页 */
      setPage("新建任务");
    }
    notify(r === "blocked"
      ? "这条会话还在执行，先回设置页点「停止执行中的会话」，或等它结束"
      : !ok
        ? "切换失败"
        : r === "view"
          ? `已查看会话 ${convId}（只读：另一条会话仍在执行或等你确认）`
          : `已切换到会话 ${convId}`);
    setBusy("");
  };

  /**
   * 「选择工作空间」弹层里点一个项目 = 在它里面开一个**新任务**。
   *
   * 选空间是"我要在这个文件夹里开始干活"，不是"回到上次没说完的那句"。
   * 续旧对话有自己的入口（侧栏最近会话、弹层里展开的会话列表）。
   */
  /**
   * 侧栏一行。项目 / 最近 / 置顶共用，避免三处各画一套菜单。
   *
   * 置顶钉是区块标题的事，行内不再重复画一枚钉子——
   * 否则「置顶」段每一行都有钉，信息量为零。
   */
  const renderSidebarConv = (
    c: (typeof rt.conversations)[number],
    opts: {
      where: string;
      sub: boolean;
      onOpen: () => void;
      projectId: string;
      movable: boolean;
      expertName?: string;
    },
  ) => {
    const pinned = isPinned(sessionMeta, c.id);
    const archived = isArchived(sessionMeta, c.id);
    const tone = rowTone(c.id);
    const aid = rt.settings?.conversationAgents?.[c.id] ?? "coding";
    const agent = (rt.settings?.agents ?? []).find((a) => a.id === aid);
    const showAgent = aid !== "coding";
    return (
      <ConversationRow key={c.id}
        convId={c.id}
        className={`recent-item ${opts.sub ? "sub" : ""} ${c.id === activeConvId ? "selected" : ""} ${busy === c.id ? "busy" : ""} ${archived ? "archived" : ""} ${batchSelected.includes(c.id) ? "batched" : ""} ${tone}`}
        title={conversationListLabel(c.id, c.title)}
        preview={c.preview}
        where={opts.where}
        files={c.files}
        updatedAt={c.updatedAt}
        onClick={() => batchMode ? toggleBatch(c.id) : opts.onOpen()}>
        {batchMode && <input type="checkbox" checked={batchSelected.includes(c.id)} readOnly />}
        {showAgent
          ? <img className="recent-agent-avatar" src={expertBadgeUrl} alt="" draggable={false} title={agent?.name ?? opts.expertName ?? ""} />
          : <CortexAvatar size={opts.sub ? 13 : 15} />}
        <SidebarTitle text={conversationListLabel(c.id, c.title)} />
        {showAgent && agent && !opts.sub
          ? <span className="recent-agent-tag" title={`本会话使用「${agent.name}」专家`}>{agent.name}</span>
          : null}
        {archived && <span className="recent-tag">已归档</span>}
        {tone === "confirming"
          ? <span className="recent-pending" title={rowWaitTitle(c.id, "confirming")}>待确认</span>
          : tone === "running"
            ? <span className="recent-run" title={rowWaitTitle(c.id, "working")}><RunMark /></span>
            : <small className="recent-when">{conversationDateLabel(c.id)}</small>}
        {!batchMode && (
          <ConversationMenu
            id={c.id}
            path={c.path}
            label={conversationListLabel(c.id, c.title)}
            active={c.active}
            pinned={pinned}
            archived={archived}
            movable={opts.movable}
            projects={projects}
            onPin={() => updateMeta(togglePin(sessionMeta, c.id))}
            onArchive={() => archiveOne(c.id)}
            onUnarchive={() => updateMeta(unarchiveSession(sessionMeta, c.id))}
            onDelete={() => void removeConversation(c.id)}
            onRename={(title) => renameConversation(c.id, title)}
            onShare={() => void shareConversation(c.id, conversationListLabel(c.id, c.title))}
            onOpenWindow={() => void openConversationWindow(c.id)}
            onMove={(projectId) => void moveConversation(c.id, projectId)}
            onBatch={() => { setBatchMode(true); setBatchSelected([c.id]); }}
            onViewTrace={() => { void viewTraceOf(c.id, opts.projectId); }}
            onNewChild={showAgent ? () => {
              rt.newConversation(undefined, aid);
              setIsHome(true);
              setHomeByUser(true);
              setPage("新建任务");
              notify(`新子对话已就绪：「${opts.expertName ?? agent?.name ?? aid}」专家`);
            } : undefined}
          />
        )}
      </ConversationRow>
    );
  };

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
      case "ready": return { tone: "green", text: "cortex 已连接" };
      case "starting": return { tone: "amber", text: "启动中" };
      case "error": return { tone: "red", text: "启动失败" };
      case "unavailable": return { tone: "gray", text: "非 Electron 环境" };
      default: return { tone: "gray", text: "未启动" };
    }
  }, [rt.conn]);

  /*
   * `?.ui.compact` 只保护到 settings —— 设置文件里没有 `ui` 字段时
   * （全新安装、旧配置、或桥接返回空对象）这里会抛
   * "Cannot read properties of undefined (reading 'compact')"，
   * 整棵树崩成白屏。加一层 `?.` 即可：压缩模式本来就是可选外观。
   */
  const compact = rt.settings?.ui?.compact ?? false;

  /**
   * 启动冻结页：runtime 恢复上次会话期间显示，避免欢迎页闪现。
   * 底色与 app-shell 一致（--surface-canvas），所以从启动页到真实界面
   * 是无感切换，不会先闪欢迎页再跳会话。
   */
  if (booting) {
    return (
      <div className="boot-screen">
        <div className="boot-orb"><CortexAvatar variant="welcome" /></div>
        <div className="boot-title">Cortex</div>
        <div className="boot-sub"><span className="boot-spinner" />正在恢复会话…</div>
      </div>
    );
  }

  /**
   * 治理入口按钮（P1 收件箱 / P2 任务面板）：有内容才出现。
   *
   * ★ 摆放位置走 slot 注入：会话页塞进 conv-tools 工具条（跟随布局），
   *   其他页没有工具条，退回右上浮层（inbox-toggle 的绝对定位）。
   *   此前两个按钮是硬编码 right 偏移的浮层，conv-tools 工具条
   *   （会话树/任务/工作区，right:92 起向左铺）一出现就叠盖——
   *   任务面板实测时「后台①」正好压住「工作区」（用户截图抓到）。
   */
  const govButtons = (
    <>
      {inboxEntries.length > 0 && (
        <button
          className="icon-button inbox-toggle"
          title={`审批收件箱：${inboxEntries.length} 张卡等你处理`}
          onClick={() => { setInboxOpen(true); void refreshInbox(); }}
        >
          收件箱<span className="inbox-badge">{inboxEntries.length}</span>
        </button>
      )}
      {(taskSnapshot?.runningTotal ?? 0) > 0 && (
        <button
          className="icon-button inbox-toggle tasks-toggle"
          title={`任务面板：${taskSnapshot?.runningTotal} 个后台任务运行中`}
          onClick={() => { setTasksOpen(true); void refreshTasks(); }}
        >
          后台<span className="inbox-badge">{taskSnapshot?.runningTotal}</span>
        </button>
      )}
    </>
  );

  return (
    <div className={`app-shell ${compact ? "compact" : ""} ${inspectorExpanded ? "inspector-expanded" : ""}`}>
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
            <SidebarToggleIcon side="left" size={16} />
          </button>
        </div>
        {navOpen && (
          <div className="brand-copy">
            <span className="brand-icon" aria-hidden>
              <CortexAvatar size={34} variant="welcome" />
            </span>
            <div className="brand-text">
              <div className="brand-name">聆析</div>
              <div className="brand-sub">cortex</div>
            </div>
          </div>
        )}

        <nav className="nav-list">
          {NAV.map(({ id, label, icon: Icon }) => (
            <button key={id} data-nav={id} className={`nav-item ${label !== "设置" && page === label ? "active" : ""}`}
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
                  newConversation();
                  return;
                }
                /* 设置不占主区。对话留在原地，设置开到自己的窗口。 */
                if (label === "设置") {
                  openSettings();
                  return;
                }
                setPage(label);
              }}>
              {/* 图标包在圆角底座里 —— 对照设计稿的图标风格（浅蓝方块 + 蓝色线性图标） */}
              <span className="nav-ic"><Icon size={15} /></span>
              {navOpen && <span>{label}</span>}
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
              {/*
                置顶贴在滚动区最上面：自己钉的不该被项目列表顶到下面才找得到。
                运行中 / 等确认不再单列分组——会话留在项目 / 最近里，
                行上的状态点和选中高亮已经足够醒目，单独成段只会让
                同一条会话重复出现。没有条目时整段不渲染，不留空标题。
              */}
              {lanes.pinned.length > 0 && (
                <>
                  <div className="section-label lane">
                    置顶
                    <span className="lane-count">{lanes.pinned.length}</span>
                  </div>
                  <div className="recent-list lane-pinned" data-lane="pinned">
                    {lanes.pinned.map((c) => {
                      const pid = projectIdFromPath(tenantId, c.path);
                      const agentId = rt.settings?.conversationAgents?.[c.id] ?? "coding";
                      const agentName = (rt.settings?.agents ?? []).find((a) => a.id === agentId)?.name;
                      const where = pid
                        ? (projects.find((p) => p.id === pid)?.name ?? "项目")
                        : agentId !== "coding" && agentName
                          ? agentName
                          : "最近会话";
                      return renderSidebarConv(c, {
                        where,
                        sub: false,
                        onOpen: () => pid
                          ? void openProjectConversation(c.id, pid)
                          : void switchConversation(c.id),
                        projectId: pid ?? "",
                        movable: !pid,
                      });
                    })}
                  </div>
                </>
              )}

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
                  const convs = lanes.project.filter(
                    (c) => projectIdFromPath(tenantId, c.path) === p.id,
                  );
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
                        <span className="proj-actions">
                        <button className="icon-button" title="在这个项目里新建对话"
                          onClick={(e) => {
                            e.stopPropagation();
                            void (async () => {
                              const r = await rt.newProjectConversation(p.id);
                              notify(r.ok ? `已在「${p.name}」新建对话` : `新建失败：${r.error}`);
                              if (!r.ok) return;
                              setOpenProjects((prev) => ({ ...prev, [p.id]: true }));
                              setIsHome(true);
                              setHomeByUser(true);
                              setPage("新建任务");
                            })();
                          }}>
                          <Plus size={12} />
                        </button>
                        <ProjectMenu
                          id={p.id}
                          name={p.name}
                          onRename={(name) => renameProject(p.id, name)}
                          onDelete={() => removeProject(p.id, p.name)}
                        />
                        </span>
                      </div>
                      {open && (
                        <div className="proj-convs">
                          {convs.length === 0 ? (
                            <div className="proj-empty">这个项目还没有会话</div>
                          ) : (
                            collapseEmptySidebarConvs(convs, { activeId: activeConvId }).flatMap((row) => {
                              const gkey = `${p.id}:${row.kind === "empty-group" ? row.when : ""}`;
                              if (row.kind === "empty-group" && !openEmptyGroups[gkey]) {
                                return [(
                                  <button
                                    key={`empty-${gkey}`}
                                    type="button"
                                    className="recent-item sub empty-group"
                                    title={`展开 ${row.count} 个没有内容的${row.when}对话`}
                                    onClick={() => setOpenEmptyGroups((prev) => ({ ...prev, [gkey]: true }))}
                                  >
                                    <MessageSquare size={13} />
                                    <span className="recent-title">新建对话 · {row.when}</span>
                                    <small className="recent-when">{row.count} 个</small>
                                  </button>
                                )];
                              }
                              const items = row.kind === "empty-group" ? row.convs : [row.conv];
                              return items.map((c) => renderSidebarConv(c, {
                                where: p.name,
                                sub: true,
                                onOpen: () => void openProjectConversation(c.id, p.id),
                                projectId: p.id,
                                movable: false,
                              }));
                            })
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

              {/*
                ★ 专家区块：每个非底座专家一个可折叠分组，组下挂它的会话。

                为什么按专家分组（而不是按时间平铺）：用户对齐 qclaw 的
                心智是"专家名下有哪些对话"——对话是专家能力的应用场景。
                组头 + 号 = 在该专家下新建对话（独立的对话，基于该专家
                的能力，不是"继承"什么——对话之间互相独立）。
              */}
              {(() => {
                const expertSections = (rt.settings?.agents ?? [])
                  .filter((a) => a.id !== "coding")
                  .map((a) => ({
                    agent: a,
                    convs: lanes.recent.filter(
                      (c) => (rt.settings?.conversationAgents?.[c.id] ?? "coding") === a.id,
                    ),
                  }))
                  .filter((s) => s.convs.length > 0);
                if (expertSections.length === 0) return null;
                return expertSections.map(({ agent, convs }) => {
                  const open = openExpertGroups[agent.id] ?? true;
                  return (
                    <div key={agent.id} className="expert-group">
                      <div className="expert-group-head" onClick={() =>
                        setOpenExpertGroups((prev) => ({ ...prev, [agent.id]: !open }))}>
                        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <img className="expert-group-avatar" src={expertBadgeUrl} alt="" draggable={false} />
                        <span className="expert-group-name">{agent.name}</span>
                        <small className="proj-count">{convs.length}</small>
                        <span className="proj-actions">
                        <button className="icon-button" title={`以「${agent.name}」新建对话（独立对话，基于该专家的能力）`}
                          onClick={(e) => {
                            e.stopPropagation();
                            rt.newConversation(undefined, agent.id);
                            setIsHome(true);
                            setHomeByUser(true);
                            setPage("新建任务");
                          }}>
                          <Plus size={12} />
                        </button>
                        {agent.id !== "coding" && (
                          <ProjectMenu
                            id={`expert-${agent.id}`}
                            name={agent.name}
                            deleteLabel="移除专家"
                            deleteHint="从侧栏移除这个专家分组，不删除已有对话"
                            onRename={async () => false}
                            allowRename={false}
                            onDelete={() => removeExpert(agent.id, agent.name)}
                          />
                        )}
                        </span>
                      </div>
                      {open && (
                        <div className="proj-convs">
                          {orderConversations(convs, sessionMeta, { showArchived }).map((c) => renderSidebarConv(c, {
                            where: agent.name,
                            sub: true,
                            onOpen: () => void switchConversation(c.id),
                            projectId: "",
                            movable: false,
                            expertName: agent.name,
                          }))}
                        </div>
                      )}
                    </div>
                  );
                });
              })()}

              <div className="section-label">
                最近会话
                <button className="icon-button" title="新建任务（发出第一条消息时才创建会话）" onClick={() => newConversation()}>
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
                  {rt.conn === "ready" ? "这个用户还没有会话目录" : "运行时未就绪，读不到会话"}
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
                collapseEmptySidebarConvs(
                  orderConversations(
                    /*
                     * 只列未归属、未置顶、且不是专家会话的。
                     * 置顶已在上面单独成段；专家会话住在专家块里。
                     * 再列一次会出现两行，删一行另一行还在。
                     */
                    lanes.recent.filter(
                      (c) => (rt.settings?.conversationAgents?.[c.id] ?? "coding") === "coding",
                    ),
                    sessionMeta,
                    { showArchived },
                  ).slice(0, 30),
                  { activeId: activeConvId },
                ).flatMap((row) => {
                  if (row.kind === "empty-group" && !openEmptyGroups[row.when]) {
                    return [(
                      <button
                        key={`empty-${row.when}`}
                        type="button"
                        className="recent-item empty-group"
                        title={`展开 ${row.count} 个没有内容的${row.when}对话`}
                        onClick={() => setOpenEmptyGroups((prev) => ({ ...prev, [row.when]: true }))}
                      >
                        <MessageSquare size={15} />
                        <span className="recent-title">新建对话 · {row.when}</span>
                        <small className="recent-when">{row.count} 个</small>
                        <ChevronRight size={13} />
                      </button>
                    )];
                  }
                  const items = row.kind === "empty-group" ? row.convs : [row.conv];
                  return items.map((c) => renderSidebarConv(c, {
                    where: "最近会话",
                    sub: false,
                    onOpen: () => void switchConversation(c.id),
                    projectId: "",
                    movable: true,
                  }));
                })
              )}
              </div>
            </div>
            {batchMode && (
              <div className="batch-bar">
                <span>已选 {batchSelected.length}</span>
                <button type="button" disabled={batchSelected.length === 0} onClick={batchArchive}>归档</button>
                <button type="button" className="danger" disabled={batchSelected.length === 0} onClick={() => void batchDelete()}>删除</button>
                <button type="button" onClick={exitBatch}>取消</button>
              </div>
            )}

            <div className="sidebar-spacer" />
            <div className="profile as-btn" title="账号与设置"
              onClick={() => setAvatarOpen(true)}
              role="button" tabIndex={0}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") setAvatarOpen(true); }}>
              <CortexAvatar size={28} variant="welcome" />
              <div className="profile-copy">
                <b>{rt.settings?.tenantId || "会话工作区"}</b>
                <small title={rt.workspace || "未就绪"}>
                  {rt.workspace ? shortenPath(rt.workspace) : "未就绪"}
                </small>
              </div>
              <ChevronRight size={16} />
            </div>
          </>
        )}
        {!navOpen && (
          /* 收起态也要有头像入口（对齐 WorkBuddy）：点开同一个菜单 */
          <button className="profile-mini" title="账号与设置" onClick={() => setAvatarOpen(true)}>
            <CortexAvatar size={36} variant="welcome" />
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
                <CortexAvatar size={36} variant="welcome" />
                <div className="avatar-menu-id">
                  {/*
                    显示当前**本机账户**（ADR-0016），不是 tenantId。
                    个人账户的 tenantId 就是 workspaceKey（如 local / 方政），
                    直接显示会让人以为"我叫 local"。取不到时回落旧文案。
                  */}
                  <b>{accountName || rt.settings?.tenantId || "本机账户"}</b>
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
                        if (page === "设置" || tab) {
                          openSettings(tab);
                          return;
                        }
                        setPage(page);
                      }}>
                      <Icon size={15} />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              ))}
            </div>
            {/*
              账户区（ADR-0016 P2）：登出后回到登录门，数据一条不动。
              放在菜单最底部而不是导航里 —— 它不属于任何一个"页面"。
            */}
            <div className="avatar-menu-sep" />
            <div className="avatar-menu-group">账户</div>
            <button className="avatar-menu-item" role="menuitem"
              onClick={() => {
                setAvatarOpen(false);
                void window.cerebro?.logoutAccount().then(() => window.location.reload());
              }}>
              <LogOut size={15} />
              <span>锁定 / 切换用户</span>
            </button>
          </>
        )}
      </aside>

      {/* ══════ 主区域 ══════ */}
      <main className="main-area">
        {/*
          模型未配置提示。

          ## 为什么跳过向导之后还要有这条

          用户在向导里点"稍后配置"后进入了主界面，但那时**发不出任何消息**。
          没有这条提示的话，他会以为已经能用了 —— 直到按下发送才撞墙，
          而那时离"我刚才跳过了什么"已经很远。

          ## 为什么浮在右上，而不是整宽占一行

          整宽两行会把首页头像和能力标签整块下推，也盖住 macOS 红绿灯。
          这是持续状态、不紧急：缩成单行小条，停在窗口按钮右侧，
          不进文档流。审批横幅仍居中浮着，两者不叠。
        */}
        <CredentialBanner
          rt={rt}
          onOpenSettings={(tab) => openSettings(tab)}
        />
        {/*
          整张审批卡只属于正在看的那条对话。
          首页、轨迹、设置等页面只留这条顶部提示，点「查看会话」再回去处理。
          以前首页也被当成「新建任务页 = 当前会话」，横幅被藏掉，卡却整张跟过来。
        */}
        {confirmTarget && !(page === "新建任务" && !isHome && !traceViewConvId && confirmTarget.id === activeConvId) && (
          <button
            type="button"
            className="confirm-banner"
            onClick={() => {
              setPage("新建任务");
              setIsHome(false);
              setHomeByUser(false);
              setTraceViewConvId(null);
              const projectId = projects.find((p) => confirmTarget.path.includes(`/${p.id}/`))?.id;
              /*
               * 横幅只负责把人带回那条会话。审批卡由切回后的运行时恢复，
               * 不能在这里另建一条，否则原来那张卡会留在被拆掉的运行时里。
               * 同一条也要再切一次：点「新建任务」没换 runtime，但画面上的卡
               * 已经卸掉，不重放就回不来。
               */
              if (projectId) void openProjectConversation(confirmTarget.id, projectId);
              else void switchConversation(confirmTarget.id);
            }}
          >
            <span className="recent-run confirm"><RunMark /></span>
            <span className="confirm-copy">
              <b>会话需要你的确认</b>
              <small>{confirmLabel}</small>
            </span>
            <span className="confirm-open">查看会话</span>
          </button>
        )}
        {/*
          顶栏标题已去掉：首页上方的 cortex 只占高度，不提供导航。
          执行面板开关改成浮在内容右上角，避免为了一个按钮留 76px 顶栏。
          连接状态在页脚，模型在输入框右下角。
        */}
        {/*
          治理入口（P1 收件箱 / P2 任务面板）：会话页经 toolbarExtra
          注入 conv-tools 工具条（见 ChatPage）；其余页面没有工具条，
          在这里退回右上浮层。
        */}
        {page !== "新建任务" && govButtons}
        <button
          className="icon-button inspector-toggle"
          title="执行面板"
          onClick={() => {
            const next = !inspectorOpen;
            setInspectorOpen(next);
            // 同步写盘：设置页「执行面板默认展开」开关读的是磁盘值，
            // 不写的话顶栏切了、设置里还显示旧值（与 toggleNav 同理）。
            if (ui) void rt.saveSettings({ ui: { ...ui, inspectorOpen: next } });
          }}
        >
          <SidebarToggleIcon side="right" size={16} />
        </button>

        {page === "新建任务" && (
          <ChatPage
            rt={rt}
            notify={notify}
            traceViewConvId={traceViewConvId}
            onExitTraceView={() => setTraceViewConvId(null)}
            onOpenFile={openFileInPanel}
            isHome={isHome}
            onLeaveHome={() => { setIsHome(false); setHomeByUser(false); }}
            onOpenSettings={() => openSettings("模型")}
            onOpenConversation={(convId, projectId) => void openProjectConversation(convId, projectId)}
            onCreateProject={() => void createProject()}
            toolbarExtra={govButtons}
          >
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
        {page === "新建任务" && !isHome && historyNavVisible(historyItems.length) && (
          <HistoryNav
            items={historyItems}
            onJump={(blockId) => {
              window.dispatchEvent(new CustomEvent("cortex:jump-user", { detail: { blockId } }));
            }}
          />
        )}
        {page === "专家·工具·技能" && <ExpertsPage rt={rt} notify={notify} onOpenExpertChat={openExpertChat} />}
        {page === "定时任务" && <SchedulesPage rt={rt} notify={notify} />}

        <footer className="app-footer">
          <span><span className="footer-mark">c</span> cortex <span className="footer-muted">· 让 AI 成为你的生产力伙伴</span></span>
          <span>
            {rt.conn === "ready" ? "运行时已连接" : connBadge.text}
            {rt.snapshot ? ` · 证据 ${rt.snapshot.trace.count} 条` : ""} · Electron · React
          </span>
        </footer>
      </main>

      {/* ══════ 右侧面板：对话信息 / 专家信息（对齐 qclaw 布局） ══════ */}
      {inspectorOpen && (
        <aside
          className="inspector"
          style={inspectorExpanded ? undefined : { width: inspectorWidth, minWidth: 320 }}
        >
          {!inspectorExpanded && (
            <SplitHandle
              label="拖动调整右侧栏宽度"
              onDrag={(dx) => setInspectorWidth((w) => rememberWidth("cortex:inspector-width", w - dx, 320, 960))}
            />
          )}
          <div className="inspector-header">
            <PanelTabs
              active={inspectorTab}
              openExtras={openExtras}
              previewReady={Boolean(previewUrl)}
              pluginPanelsReady={pluginPanelsReady}
              extraLabel={(id) => {
                if (id === "file") return (openFile?.path.split("/").pop() ?? "文件").slice(0, 18);
                if (id === "preview") return "预览";
                if (id === "browser") return "浏览器";
                if (id === "terminal") return "终端";
                if (id === "plugin") return "插件面板";
                return "变更";
              }}
              onSelect={setInspectorTab}
              onOpenExtra={revealExtra}
              onCloseExtra={dismissExtra}
              expanded={inspectorExpanded}
              onToggleExpand={() => setInspectorExpanded((v) => !v)}
            />
            <button
              className="icon-button"
              title="收起右侧面板"
              onClick={() => {
                setInspectorOpen(false);
                if (ui) void rt.saveSettings({ ui: { ...ui, inspectorOpen: false } });
              }}
            ><X size={17} /></button>
          </div>

          {inspectorTab === "file" ? (
            <div
              className={`file-workbench${treeOpen ? "" : " tree-closed"}`}
              style={treeOpen ? { gridTemplateColumns: `${treeWidth}px 8px minmax(0, 1fr)` } : undefined}
            >
              {treeOpen && (
                <SessionFiles
                  rt={rt}
                  onOpenFile={openFileInPanel}
                  selectedPath={openFile?.path}
                  onToggleTree={() => {
                    localStorage.setItem("cortex:file-tree-open", "0");
                    setTreeOpen(false);
                  }}
                />
              )}
              {!treeOpen && (
                <button
                  type="button"
                  className="sf-tree-toggle"
                  title="展开文件树"
                  aria-expanded={false}
                  onClick={() => {
                    localStorage.setItem("cortex:file-tree-open", "1");
                    setTreeOpen(true);
                  }}
                >
                  <PanelLeft size={14} />
                </button>
              )}
              {treeOpen && (
                <SplitHandle
                  label="拖动调整预览宽度"
                  onDrag={(dx) => setTreeWidth((w) => rememberWidth("cortex:file-tree-width", w + dx, 140, 420))}
                />
              )}
              <div className="inspector-stage">
                {openFile ? (
                  <FileViewer
                    file={openFile}
                    onClose={() => setOpenFile(null)}
                    onPopout={() => void window.cerebro?.openPreviewWindow?.(openFile.path)}
                  />
                ) : (
                  <PanelHome rt={rt} onOpenFile={openFileInPanel} />
                )}
              </div>
            </div>
          ) : inspectorTab === "preview" && previewUrl ? (
            <div className="inspector-stage">
              <LivePreview url={previewUrl} onClose={() => dismissExtra("preview")} />
            </div>
          ) : inspectorTab === "browser" ? (
            <div className="inspector-stage">
              <BrowserPanel
                rt={rt}
                threadId={rt.snapshot?.conversationId || rt.settings?.conversationId || ""}
                open
                embedded
                onClose={() => dismissExtra("browser")}
              />
            </div>
          ) : inspectorTab === "terminal" ? (
            <div className="inspector-stage">
              <PanelTerminal active />
            </div>
          ) : inspectorTab === "changes" ? (
            <div className="inspector-stage">
              <ChangesPanel active onOpenFile={openFileInPanel} />
            </div>
          ) : inspectorTab === "plugin" ? (
            <div className="inspector-stage">
              <PluginPanels />
            </div>
          ) : inspectorTab === "conv" ? (
            <ConvInfoPanel rt={rt} onOpenFile={openFileInPanel} />
          ) : (
            <ExpertInfoPanel rt={rt} notify={notify} />
          )}

        </aside>
      )}

      {/* ══════ 浏览器 secret 输入卡（agent 发起、用户填值，值不进对话流） ══════ */}
      {rt.secretInput && !localSecretDone && (
        <div style={{ position: "fixed", inset: 0, zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(15,23,42,0.45)" }}>
          <form
            style={{ width: 420, background: "#fff", borderRadius: 14, padding: 20, boxShadow: "0 12px 40px rgba(0,0,0,0.25)" }}
            onSubmit={(e) => {
              e.preventDefault();
              const input = (e.currentTarget.elements.namedItem("secret-value") as HTMLInputElement) ?? null;
              void rt.browserSecretInput({ id: rt.secretInput!.id, value: input?.value ?? null });
              input!.value = "";
              setLocalSecretDone(true);
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>
              {rt.secretInput.method === "password" ? "输入密码" : "输入验证码"}
            </div>
            <div style={{ fontSize: 12, color: "#5c6b85", marginBottom: 12 }}>
              agent 正在登录 <b>{rt.secretInput.origin}</b>，需要你提供凭据。值只用于本次页面填充，不会进入对话记录。
            </div>
            <input
              name="secret-value"
              type={rt.secretInput.method === "password" ? "password" : "text"}
              inputMode={rt.secretInput.method === "password" ? undefined : "numeric"}
              autoFocus
              required
              style={{ width: "100%", padding: "8px 10px", borderRadius: 8, border: "1px solid #dbe4f5", marginBottom: 14, fontSize: 13 }}
            />
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button
                type="button"
                style={{ fontSize: 12, padding: "6px 14px", borderRadius: 8, border: "1px solid #dbe4f5", background: "#fff" }}
                onClick={() => {
                  void rt.browserSecretInput({ id: rt.secretInput!.id, value: null });
                  setLocalSecretDone(false);
                }}
              >
                取消
              </button>
              <button type="submit" style={{ fontSize: 12, padding: "6px 14px", borderRadius: 8, border: 0, background: "#3b82f6", color: "#fff" }}>
                填充并提交
              </button>
            </div>
          </form>
        </div>
      )}



      {toast && <div className="toast"><CircleHelp size={16} />{toast}</div>}
      <InboxPanel
        open={inboxOpen}
        entries={inboxEntries}
        busyIds={inboxBusy}
        onClose={() => setInboxOpen(false)}
        onOpenConversation={openConvFromInbox}
        onDenyOne={inboxDenyOne}
        onDenyAll={inboxDenyAll}
      />
      <TasksPanel
        open={tasksOpen}
        snapshot={taskSnapshot}
        busyIds={tasksBusy}
        onClose={() => setTasksOpen(false)}
        onOpenConversation={openConvFromInbox}
        onCancel={(convId, id) => void tasksCancelOne(convId, id)}
      />
    </div>
  );
}

/**
 * 会话列表的删除按钮：两段式确认（第一次点变 ✕，2.5 秒内再点才真删）。
 *
 * 为什么不用 window.confirm：Electron 里同步 confirm 会阻塞渲染进程，
 * 体验差；两段式既防误删又不阻塞。当前活跃会话不可删（主进程也会再拦一层）。
 */
/**
 * 项目行右侧的「⋯」。
 *
 * 对齐 WorkBuddy：悬停出现，菜单只有「重命名 / 删除项目」。
 * 删除只清侧栏记录，不删工作区目录和产物。
 */
function ProjectMenu({
  id, name, onRename, onDelete, deleteLabel = "删除项目",
  deleteHint = "从侧栏清理项目，不删除磁盘目录",
  allowRename = true,
}: {
  id: string;
  name: string;
  onRename: (name: string) => Promise<boolean>;
  onDelete: () => Promise<boolean>;
  deleteLabel?: string;
  deleteHint?: string;
  allowRename?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(name);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 2500);
    return () => window.clearTimeout(t);
  }, [armed]);
  const place = (el: HTMLElement, height: number) => {
    const r = el.getBoundingClientRect();
    setPos(placeConversationMenu(
      { right: r.right, top: r.top, bottom: r.bottom },
      { width: 220, height },
      { width: window.innerWidth, height: window.innerHeight },
    ));
  };
  const openAt = (el: HTMLElement) => {
    anchorRef.current = el;
    place(el, 120);
    setRenaming(false);
    setArmed(false);
    setDraft(name);
    setOpen(true);
    el.closest(".proj-head, .expert-group-head")?.setAttribute("data-menu", "open");
  };
  useEffect(() => {
    if (!open) return;
    const fit = () => {
      const anchor = anchorRef.current;
      const menu = menuRef.current;
      if (!anchor || !menu) return;
      place(anchor, menu.scrollHeight);
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open, renaming, armed]);
  const close = () => {
    setOpen(false);
    setRenaming(false);
    setArmed(false);
    document.querySelector(`[data-proj-menu="${id}"]`)
      ?.closest(".proj-head, .expert-group-head")?.removeAttribute("data-menu");
  };
  const submitRename = async () => {
    const next = draft.replace(/\s+/g, " ").trim();
    if (!next || next === name) { setRenaming(false); return; }
    if (await onRename(next)) close();
  };
  return (
    <>
      <button
        className="recent-more proj-more"
        title="更多"
        data-proj-menu={id}
        onClick={(e) => {
          e.stopPropagation();
          if (open) close();
          else openAt(e.currentTarget);
        }}
      >
        <MoreHorizontal size={15} />
      </button>
      {open && createPortal(
        <>
          <div className="menu-backdrop conv-menu-backdrop" onClick={(e) => { e.stopPropagation(); close(); }} />
          <div ref={menuRef} className="conv-more-menu" style={{ left: pos.x, top: pos.y }} role="menu" onClick={(e) => e.stopPropagation()}>
            {allowRename && (renaming ? (
              <form className="conv-rename" onSubmit={(e) => { e.preventDefault(); void submitRename(); }}>
                <input autoFocus value={draft} maxLength={80}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Escape") setRenaming(false); }} />
              </form>
            ) : (
              <button type="button" onClick={() => setRenaming(true)}>
                <Pencil size={15} /> 重命名
              </button>
            ))}
            <button
              type="button"
              className={`danger ${armed ? "armed" : ""}`}
              title={armed ? "再点一次确认" : deleteHint}
              onClick={() => {
                if (!armed) { setArmed(true); return; }
                void onDelete().then((ok) => { if (ok) close(); });
              }}
            >
              <Trash2 size={15} /> {armed ? "再点一次确认" : deleteLabel}
            </button>
          </div>
        </>,
        document.body,
      )}
    </>
  );
}

/**
 * 会话行右侧的「⋯」。
 *
 * 对齐 WorkBuddy 的分组：置顶/重命名/分享，独立窗口/保存/打开文件夹/批量，
 * 归档/删除。分享没有云端账号，只复制本机副本；保存只搬进已有工作空间。
 */
function ConversationMenu({
  id, path, label, active, pinned, archived, movable, projects,
  onPin, onArchive, onUnarchive, onDelete, onRename, onShare, onOpenWindow, onMove, onBatch, onViewTrace,
  onNewChild,
}: {
  id: string;
  path: string;
  label: string;
  active: boolean;
  pinned: boolean;
  archived: boolean;
  movable: boolean;
  projects: import("./bridge").ProjectInfo[];
  onPin: () => void;
  onArchive: () => void;
  onUnarchive: () => void;
  onDelete: () => void;
  onRename: (title: string) => Promise<boolean>;
  onShare: () => void;
  onOpenWindow: () => void;
  onMove: (projectId: string) => void;
  onBatch: () => void;
  onViewTrace: () => void;
  /** 该会话绑定了非底座专家时的"新建子对话"入口（继承该专家）。 */
  onNewChild?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const [armed, setArmed] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(label);
  const [saveOpen, setSaveOpen] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 2500);
    return () => window.clearTimeout(t);
  }, [armed]);
  /**
   * 菜单右缘对齐三点按钮，整段留在侧栏里，不往主区铺。
   *
   * 之前 x = r.right - 8，菜单从按钮往右长 220px，直接盖住右侧对话面板，
   * 面板上的按钮被挡住点不到。侧栏只有 236px，菜单必须往左展开。
   *
   * 高度也不能写死：靠下的会话往下排会出窗口底边，「删除会话」就点不到。
   * 放不下就从按钮上沿往上翻；窗口本身比菜单矮时，贴顶并靠 max-height 滚动。
   */
  const place = (el: HTMLElement, height: number) => {
    const r = el.getBoundingClientRect();
    setPos(placeConversationMenu(
      { right: r.right, top: r.top, bottom: r.bottom },
      { width: 220, height },
      { width: window.innerWidth, height: window.innerHeight },
    ));
  };
  const openAt = (el: HTMLElement) => {
    anchorRef.current = el;
    place(el, 430);
    setArmed(false);
    setRenaming(false);
    setSaveOpen(false);
    setDraft(label);
    setOpen(true);
    const row = el.closest(".recent-item");
    row?.setAttribute("data-menu", "open");
    /* 只通知这一行收起悬停卡片。不能直接 remove，那会把 React 管的节点拆掉，界面白屏。 */
    row?.dispatchEvent(new Event("conv-menu"));
  };
  useEffect(() => {
    if (!open) return;
    const fit = () => {
      const anchor = anchorRef.current;
      const menu = menuRef.current;
      if (!anchor || !menu) return;
      place(anchor, menu.scrollHeight);
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open, renaming, saveOpen, armed]);
  const close = () => {
    setOpen(false);
    setArmed(false);
    setRenaming(false);
    setSaveOpen(false);
    document.querySelector(`[data-conv-menu="${id}"]`)
      ?.closest(".recent-item")?.removeAttribute("data-menu");
  };
  const submitRename = async () => {
    const next = draft.replace(/\s+/g, " ").trim();
    if (!next || next === label) { setRenaming(false); return; }
    const ok = await onRename(next);
    if (ok) close();
  };
  return (
    <>
      <button
        className="recent-more"
        title="更多"
        data-conv-menu={id}
        onMouseEnter={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          if (open) close();
          else openAt(e.currentTarget);
        }}
      >
        <MoreHorizontal size={15} />
      </button>
      {open && createPortal(
        <>
          <div className="menu-backdrop conv-menu-backdrop" onClick={(e) => { e.stopPropagation(); close(); }} />
          <div ref={menuRef} className="conv-more-menu" style={{ left: pos.x, top: pos.y }} role="menu" onClick={(e) => e.stopPropagation()}>
            {onNewChild && (
              <button type="button" title="在此专家名下新建一个独立对话" onClick={() => { onNewChild(); close(); }}>
                <Plus size={15} /> 新建子对话
              </button>
            )}
            <button type="button" onClick={() => { onPin(); close(); }}>
              <Pin size={15} /> {pinned ? "取消置顶" : "置顶"}
            </button>
            {renaming ? (
              <form className="conv-rename" onSubmit={(e) => { e.preventDefault(); void submitRename(); }}>
                <input autoFocus value={draft} maxLength={80}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Escape") setRenaming(false); }} />
              </form>
            ) : (
              <button type="button" onClick={() => setRenaming(true)}>
                <Pencil size={15} /> 重命名
              </button>
            )}
            <button type="button" title="没有云端分享，只复制本机副本" onClick={() => { onShare(); close(); }}>
              <Share2 size={15} /> 分享任务
            </button>
            <div className="conv-more-sep" />
            <button type="button" onClick={() => { onOpenWindow(); close(); }}>
              <AppWindow size={15} /> 在独立窗口中打开
            </button>
            {movable && (
              <div className="conv-save">
                <button type="button" disabled={projects.length === 0 || active}
                  title={active ? "先切换到其他会话再保存" : projects.length === 0 ? "还没有工作空间" : "搬进已有工作空间"}
                  onClick={() => setSaveOpen((v) => !v)}>
                  <FolderInput size={15} /> 保存到工作空间
                </button>
                {saveOpen && (
                  <div className="conv-save-list">
                    {projects.map((p) => (
                      <button key={p.id} type="button" onClick={() => { onMove(p.id); close(); }}>
                        {p.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <button type="button" onClick={() => { void window.cerebro?.openPath(path); close(); }}>
              <FolderOpen size={15} /> 打开文件夹
            </button>
            <button type="button" onClick={() => { onViewTrace(); close(); }}>
              <ListChecks size={15} /> 查看轨迹
            </button>
            <button type="button" onClick={() => { onBatch(); close(); }}>
              <ListChecks size={15} /> 批量操作
            </button>
            <div className="conv-more-sep" />
            {archived ? (
              <button type="button" onClick={() => { onUnarchive(); close(); }}>
                <ArchiveRestore size={15} /> 取消归档
              </button>
            ) : (
              <button type="button" className={active ? "disabled" : ""} disabled={active}
                title={active ? "先切换到其他会话，再归档这一个" : "归档，不删除"}
                onClick={() => { onArchive(); close(); }}>
                <Archive size={15} /> 归档
              </button>
            )}
            <button
              type="button"
              className={`danger ${armed ? "armed" : ""}`}
              title={armed ? "再点一次确认删除" : "删除这个对话"}
              onClick={() => {
                if (!armed) { setArmed(true); return; }
                onDelete();
                close();
              }}
            >
              <Trash2 size={15} /> {armed ? "再点一次确认删除" : "删除会话"}
            </button>
          </div>
        </>,
        document.body,
      )}
    </>
  );
}

/** 显示不下时，鼠标停在这一行，文字才往左走。短标题不动。走得慢，方便读。 */
function SidebarTitle({ text }: { text: string }) {
  const shift = (el: HTMLElement) => {
    const inner = el.firstElementChild as HTMLElement | null;
    if (!inner) return;
    const overflow = inner.scrollWidth - el.clientWidth;
    if (overflow <= 4) {
      inner.style.transform = "";
      return;
    }
    /* 大约每秒 18 像素。长标题不再 1.6 秒就滑完。 */
    inner.style.transitionDuration = `${Math.max(4.5, overflow / 18).toFixed(1)}s`;
    inner.style.transform = `translateX(-${overflow}px)`;
  };
  return (
    <span
      className="recent-title"
      onMouseEnter={(e) => shift(e.currentTarget)}
      onMouseLeave={(e) => {
        const inner = e.currentTarget.firstElementChild as HTMLElement | null;
        if (inner) inner.style.transform = "";
      }}
    >
      <span>{text}</span>
    </span>
  );
}

function ConversationRow({
  convId, className, title, preview, where, files, updatedAt, onClick, children,
}: {
  convId: string;
  className: string;
  title: string;
  preview?: string;
  where: string;
  files: number;
  updatedAt: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const rowRef = useRef<HTMLDivElement>(null);
  const timer = useState<{ id?: number }>(() => ({}))[0];
  const latest = conversationHoverSnippet(preview || title) || "还没有新的对话内容";
  const heading = conversationHoverSnippet(title, 48) || latest;
  useEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const hide = () => {
      window.clearTimeout(timer.id);
      setOpen(false);
    };
    el.addEventListener("conv-menu", hide);
    return () => el.removeEventListener("conv-menu", hide);
  }, [timer]);
  const menuHeld = (el: HTMLElement) => el.closest(".recent-item")?.getAttribute("data-menu") === "open";
  const clear = () => {
    window.clearTimeout(timer.id);
    setOpen(false);
  };
  const arm = (el: HTMLElement) => {
    if (menuHeld(el)) return;
    window.clearTimeout(timer.id);
    const r = el.getBoundingClientRect();
    setPos({ x: r.right + 8, y: r.top });
    timer.id = window.setTimeout(() => {
      if (!menuHeld(el)) setOpen(true);
    }, 700);
  };
  return (
    <div
      ref={rowRef}
      data-conv={convId}
      className={className}
      onMouseEnter={(e) => arm(e.currentTarget)}
      onMouseLeave={(e) => { if (!menuHeld(e.currentTarget)) clear(); }}
      onClick={onClick}
    >
      {children}
      {open && (
        <div className="conv-hover-card" style={{ left: pos.x, top: pos.y }}>
          <span className="conv-hover-title">{heading}</span>
          <div><MessageSquare size={13} /> {where}{files > 0 ? ` · ${files} 个文件` : ""}</div>
          <div>更新于 {conversationUpdatedLabel(updatedAt)}</div>
          <div className="conv-preview-window">
            <span style={{ animationDuration: `${Math.max(18, latest.length * 0.28).toFixed(1)}s` }}>{latest}</span>
          </div>
        </div>
      )}
    </div>
  );
}


/**
 * 模型未配置 / 连接异常 的常驻横幅。
 *
 * ## 两种状态、两种入口
 *
 *   · **未配置**（全空 / 缺项）→ 点"去配置"打开设置页的模型 tab。
 *     不能切回向导页 —— 向导是门，跳过后它就卸载了，
 *     所以这里提供一个**等价入口**（设置页里同样的四项表单）。
 *
 *   · **配置在但连不上 / 被拒** → 提示去检查地址或换 key。
 *     这种情况下重开向导反而误导（用户会以为要重新填一遍）。
 *
 * ## 为什么用 snapshot 兜底而不是只信 store
 *
 * `credential-status` 的判定基于"配置里有没有值"，而 runtime 真正拿到
 * 模型后 `snapshot.model.hasAuth` 才是"现在这把 key 到底行不行"。
 * 两个信号叠加：store 说未配置 → 提示；store 说配置了但
 * snapshot 说没凭据 → 说明配置没生效（例如写盘成功但没重启），
 * 这是**最容易被忽略的一种**，也要提示。
 */
function CredentialBanner({
  rt,
  onOpenSettings,
}: {
  rt: ReturnType<typeof usePiRuntime>;
  onOpenSettings: (tab: string) => void;
}) {
  const cred = useCredentialState();
  const [dismissed, setDismissed] = useState(false);

  /*
   * 配置在、但运行时拿不到凭据 —— 配置没生效。
   * 只在 runtime 真的起来过之后才判（`ready` 为真），
   * 否则启动瞬间会闪一条假的"配置未生效"。
   */
  const runtimeSaysNoAuth =
    rt.snapshot?.ready === true
    && rt.snapshot.model != null
    && rt.snapshot.model.hasAuth === false;

  const unconfigured = isUnconfigured(cred.status);
  if (dismissed) return null;
  if (!unconfigured && !runtimeSaysNoAuth) return null;

  const rejected = cred.status?.kind === "rejected" || cred.status?.kind === "unreachable";
  const message = unconfigured
    ? "还没有可用的模型，现在发消息会失败"
    : rejected
      ? (cred.status as { message?: string })?.message || "模型连接异常"
      : "模型配置未生效，检查后重启运行时";

  const detail = unconfigured
    ? "填好接口地址、API Key 和模型 ID 就能开始对话。"
    : "已有配置，但当前运行时拿不到可用凭据。";

  return (
    <div
      className={`model-banner ${unconfigured ? "warn" : "danger"}`}
      role="status"
      title={`${message} ${detail}`}
    >
      <AlertCircle size={13} />
      <span className="model-banner-copy">{message}</span>
      <button
        type="button"
        className="model-banner-action"
        onClick={() => {
          /*
           * 走设置页而不是重开向导：向导是门、跳过后已卸载。
           * 设置页的模型 tab 有同样的四项，且能顺手改其他配置。
           */
          onOpenSettings?.("模型");
        }}
      >
        去配置
      </button>
      <button
        type="button"
        className="model-banner-close"
        title="本次运行不再提示"
        aria-label="关闭提示"
        onClick={() => setDismissed(true)}
      >
        <X size={12} />
      </button>
    </div>
  );
}
