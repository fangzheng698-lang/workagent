import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  DIAGNOSTIC_NOTE_MS, diagnosticExpired, diagnosticFingerprint,
} from "../diagnostic-note";
import { useCredentialState } from "../credential-state";
import {
  Activity, AlertTriangle, ArrowDown, CheckCircle2, Circle, Clock3, FolderOpen, GitBranch, ListChecks, Loader2, Network, Pencil,
  RefreshCw, Send, ShieldAlert, ShieldCheck, Sparkles, SquareTerminal, Target, Wrench, ChevronDown,
  ChevronUp, Bot, Square, Search, X,
} from "lucide-react";
import { CAPABILITY_LIST } from "../data";
import { BlockView, EmptyState, ringStyle } from "../components";
import { CortexAvatar } from "../CortexAvatar";
import { AttachmentBar, flattenFiles, filePathOfMany, pathsFromFiles, dirFlagsFromItems, useAutoGrow, usePrefixComposer } from "../Composer";
import { classifyOutgoing } from "../slash-commands";
import { ApprovalCard } from "../Approval";
import { RewindMenu, type RewindItem } from "../RewindMenu";
import { SkillDraftCard } from "../SkillDraftCard";
import { ContextPopover } from "../ContextPopover";
import { ModelPicker } from "../ModelPicker";
import { TraceShell } from "../TraceTabs";
import { PlusMenu } from "../PlusMenu";
import { BackgroundTasks } from "../BackgroundTasks";
import { streamingWaitLine } from "../wait-stage";
import { groupTurns } from "../turn-group";
import { hideStaleRunningCompaction } from "../compaction";
import { disclosureKey, emptyDisclosureState, setReading, type DisclosureState } from "../disclosure-choice";
import { TurnView, type TurnActions } from "../TurnView";
import { laterTurnCount, regeneratePlan } from "../message-actions";
import { HIT_WHERE_LABEL, searchConversation, type SearchHit } from "../search";
import {
  DEFAULT_WINDOW_TURNS, canLoadMore, nextWindowSize, trimWindow,
} from "../window";
import { HISTORY_NAV_LIMIT } from "../history-nav";
import { applyDynamicChatColumn } from "../chat-column";
import {
  enqueue, enqueueSteer, dequeue, MAX_QUEUE, planSteerEdit, queueAgeLabel, steerAgeLabel,
  shouldAutoSend, sendableCount, takeNext, reconcileSteerQueue,
  type QueuedMessage,
} from "../queue";
import {
  isRestorableDraft, loadDraft, loadDraftFiles, saveDraft, saveDraftFiles,
} from "../draft";
import {
  EMPTY_CURSOR, atFirstLineStart, atLastLineEnd, goNewer, goOlder,
  pushHistory, resetCursor, type HistoryCursor,
} from "../input-history";
import { classifyPaste, pastedImageName } from "../paste-image";
import { formatAttachmentList } from "../attachment-note";
import { extractPlan, looksLikePlan, planSummary, toggleStep, type PlanStep } from "../plan-steps";
import {
  TASK_FLOAT_DEFAULT, clampTaskFloatHeight, taskFloatDoneCount, taskFloatHeadline,
  taskFloatVisible, taskFloatYieldsToApproval,
} from "../task-float";
import {
  criterionKey, evaluateCriterion, formatGoalPrompt, goalProgress, isValidGoal,
  loadCriteria, parseVerdicts, planObserveRerun, saveCriteria,
  type CriterionDraft, type CriterionStatus,
} from "../goal";
import {
  DEFAULT_POLICY, loadPolicy,
  policyForModeChange, savePolicy,
  type ModePolicyHold, type SessionPolicy,
} from "../permission";
import { useScrollFollower } from "../useScrollFollower";
import { TOPOLOGY_META, modeMeta, detectBackgroundShell, type AgentTopology, type WorkMode } from "../modes";
import { buildModeBlock, type AgentsOutcome } from "../mode-block";
import { summarizeAgentCost, describeCost, wastefulHint } from "../agent-cost";
import type { Runtime } from "../usePiRuntime";
import TreePage from "./TreePage";
import TasksPage from "./TasksPage";
import WorkspacePage from "./WorkspacePage";
import ProjectPanel from "../ProjectPanel";

/** 对话附属视图。不是主导航页 —— 只在当前对话里按需打开。 */
type Drawer = "tree" | "tasks" | "workspace" | null;

/**
 * 从子任务回传里抽出**产物文件路径**，交给主会话按需 read。
 *
 * ## 为什么从 worker 的 output 里正则抓，而不是让主进程单独回传
 *
 * worker 的 output 是自由文本，它产出的文件路径只出现在这段文字里
 * （如 ``文件已写入 `out/cache.md` ``）。主进程没有"产物清单"这个
 * 结构化字段 —— 加字段要改 worker 协议、要模型遵守格式，成本远高于
 * 在这里抓一次。
 *
 * ## 抓到什么程度就够了
 *
 * 只认带已知扩展名的路径，且**去重**。抓错的风险是模型读一个不存在的
 * 文件（它会拿到 file not found，能自我纠正）；漏抓的风险是模型
 * 看不到细节，只能空谈。两害相权，宁可多给两条。
 *
 * 不抓绝对路径：worker 的 cwd 是会话工作区，绝对路径会带上随机 temp
 * 目录名，对模型来说是噪声。
 */
function collectOutputPaths(r: {
  details: Array<{ ok: boolean; output?: string }>;
}): string[] {
  const re = /(?:^|[\s`'"(（])((?:[\w.-]+\/)*[\w.-]+\.(?:md|txt|json|csv|tsv|html|ya?ml|log|py|ts|tsx|js|jsx|go|rs|java|c|cpp|sql|sh))\b/g;
  const seen = new Set<string>();
  for (const d of r.details) {
    if (!d.ok || !d.output) continue;
    for (const m of d.output.matchAll(re)) {
      const p = m[1];
      /* 跳过明显的绝对路径与 URL 片段。 */
      if (p.startsWith("/") || p.includes("://")) continue;
      seen.add(p);
    }
  }
  /* 上限 8 条：再多就成了噪声，模型也不会逐条读。 */
  return [...seen].slice(0, 8);
}

/** 建议卡：每一条都会真的发出去，所以不能写"试试越界"这种会让工具失败的话术之外的内容。 */
const SUGGESTIONS = [
  { icon: FolderOpen, tone: "blue", title: "看看工作区里有什么", sub: "让cortex用 ls 列出会话目录并解释每个文件" },
  { icon: Activity, tone: "green", title: "写个脚本算统计数据", sub: "生成脚本 + 数据文件，每步工具调用都可见" },
  { icon: GitBranch, tone: "violet", title: "从这里 fork 一个分支", sub: "发完这条后，点对话右上角「会话树」看真实 fork 点" },
  { icon: Wrench, tone: "amber", title: "试着读 /etc/passwd", sub: "会被路径守卫拦下，理由会显示在工具块里" },
  { icon: SquareTerminal, tone: "gray", title: "跑一条 shell 命令", sub: "部分信任下会被阻断并回给模型理由" },
  { icon: Clock3, tone: "gray", title: "继续上次会话", sub: "cortex的会话文件会自动恢复上下文" },
];

export default function ChatPage({
  rt, notify, isHome, onLeaveHome, onOpenSettings, children, toolbarExtra,
  onOpenConversation, onCreateProject,
  traceViewConvId, onExitTraceView, onOpenFile,
}: {
  rt: Runtime; notify: (m: string) => void; isHome: boolean; onLeaveHome: () => void;
  /** 点工具行 +N −M 在右侧打开文件查看器。 */
  onOpenFile?: (path: string, changedLines?: Set<number>) => void;
  /** 轨迹视图：非 null 时主区渲染轨迹回放而非对话（dsh"对话/轨迹"切换）。 */
  traceViewConvId: string | null;
  onExitTraceView: () => void;
  /** 打开设置页（模型菜单里的"更多设置"用）。 */
  onOpenSettings: () => void;
  /**
   * 首页附加区（工作空间选择器）。由 App 注入而不是 ChatPage 自己拉数据：
   * 项目的清单/切换逻辑已经集中在 App（侧栏分组同源），传进来避免两处各拉一份。
   */
  children?: React.ReactNode;
  /**
   * 顶栏工具条附加按钮（P1 收件箱 / P2 任务面板的治理入口）。
   * App 注入、conv-tools 渲染——跟随工具条布局而不是硬编码 right
   * 偏移的浮层，浮层会和会话树/任务/工作区叠盖（实测抓到）。
   */
  toolbarExtra?: React.ReactNode;
  /**
   * 工作区抽屉里的项目记忆用。回调在 App（和侧栏同源），
   * 面板自己读项目清单，这里不另拉一份。
   */
  onOpenConversation: (convId: string, projectId: string) => void;
  onCreateProject: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  /**
   * 凭据状态（与 App 的提示条、向导门共享同一个 store）。
   *
   * 只在 send() 里用作**前置闸**，不参与渲染 —— 渲染侧由 App 的提示条负责。
   * 判定见下方 `credBlocked` 的注释：刻意收得很窄，因为本地模型端点
   * 不校验 key（实测 Ollama 无 Authorization 也返回 200）。
   */
  const cred = useCredentialState();
  /** 会话树 / 任务 / 工作区。同一时间只开一个，再点同一个就收起。 */
  const [drawer, setDrawer] = useState<Drawer>(null);
  const toggleDrawer = (next: Exclude<Drawer, null>) => setDrawer((cur) => (cur === next ? null : next));
  const [trustOpen, setTrustOpen] = useState(false);
  const [ctxOpen, setCtxOpen] = useState(false);
  const [attachments, setAttachments] = useState<string[]>([]);
  /**
   * 哪些附件是**目录**。
   *
   * 路径字符串上看不出目录（没有结尾斜杠），但拖拽时 `webkitGetAsEntry()`
   * 能给出真实类型。留一份标记，发给模型时才能说清"这是目录，先 ls"
   * —— 否则模型会直接 `read <目录>` 拿到工具报错，白烧一轮。
   */
  const [dirAttachments, setDirAttachments] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [files, setFiles] = useState<string[]>([]);
  const [skills, setSkills] = useState<import("../bridge").SkillInfo[]>([]);
  const [shellOut, setShellOut] = useState<string | null>(null);
  /* ── 回退菜单（`/rewind`）── */
  const [rewindOpen, setRewindOpen] = useState(false);
  const [rewindItems, setRewindItems] = useState<RewindItem[]>([]);
  const [rewindLoading, setRewindLoading] = useState(false);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [rewindResult, setRewindResult] = useState<Parameters<typeof RewindMenu>[0]["result"]>(null);
  /**
   * 完成度检查 / 隔离审计的出现时刻。
   *
   * 这两条贴在答案和输入框之间，是「看一眼」的诊断，不是对话内容。
   * 出现后 `DIAGNOSTIC_NOTE_MS` 自动收掉，腾出主区。内容指纹不变就
   * 沿用原时刻 —— 同一轮事件重发不能把倒计时重置，否则永远差几秒到点。
   * 展开明细只改卡片自己的 open，不碰这里。
   */
  const [gateStamp, setGateStamp] = useState<{ key: string; at: number } | null>(null);
  const [bypassStamp, setBypassStamp] = useState<{ key: string; at: number } | null>(null);
  const [noteNow, setNoteNow] = useState(() => Date.now());

  const gateKey = useMemo(() => {
    if (rt.gate?.decision === "fail" || rt.gate?.decision === "unverified") {
      return diagnosticFingerprint([
        "gate", rt.gate.decision, rt.gate.reason, ...rt.gate.failures,
        rt.selfReview?.verdict, ...(rt.selfReview?.issues ?? []),
      ]);
    }
    if (rt.selfReview && rt.selfReview.verdict !== "pass") {
      return diagnosticFingerprint(["review", rt.selfReview.verdict, ...rt.selfReview.issues]);
    }
    return "";
  }, [rt.gate, rt.selfReview]);
  const bypassKey = useMemo(
    () => (rt.bypass.length
      ? diagnosticFingerprint(rt.bypass.flatMap((f) => [f.ruleId, f.severity, f.evidence]))
      : ""),
    [rt.bypass],
  );
  /**
   * 内容变了才重新计时。放在渲染期而不是 effect：否则第一帧 stamp 还是空，
   * 条会闪一下才出现，倒计时也晚一拍。
   * send() 把 gate/bypass 清成空后 key 变空，旧时刻对不上，条立刻不画；
   * 下一轮新结论进来再记一次。
   */
  if (gateKey && gateStamp?.key !== gateKey) {
    setGateStamp({ key: gateKey, at: Date.now() });
  }
  if (bypassKey && bypassStamp?.key !== bypassKey) {
    setBypassStamp({ key: bypassKey, at: Date.now() });
  }
  const gateDue = gateStamp && gateStamp.key === gateKey
    ? Math.max(0, gateStamp.at + DIAGNOSTIC_NOTE_MS - noteNow)
    : 0;
  const bypassDue = bypassStamp && bypassStamp.key === bypassKey
    ? Math.max(0, bypassStamp.at + DIAGNOSTIC_NOTE_MS - noteNow)
    : 0;
  useEffect(() => {
    const wait = [gateKey ? gateDue : 0, bypassKey ? bypassDue : 0].filter((n) => n > 0);
    if (!wait.length) return;
    const timer = window.setTimeout(() => setNoteNow(Date.now()), Math.min(...wait));
    return () => window.clearTimeout(timer);
  }, [gateKey, bypassKey, gateDue, bypassDue]);
  const showGate = Boolean(gateKey) && Boolean(gateStamp) && gateStamp?.key === gateKey
    && !diagnosticExpired(gateStamp.at, noteNow);
  const showBypass = Boolean(bypassKey) && Boolean(bypassStamp) && bypassStamp?.key === bypassKey
    && !diagnosticExpired(bypassStamp.at, noteNow);
  /**
   * 工作模式：持续状态，不是单条消息的前缀。
   * 切换后之后每条消息都按该方式执行（详见 modes.ts 的说明）。
   */
  const [mode, setMode] = useState<WorkMode>("chat");
  /**
   * 进入规划前的自治度。只活在这次模式停留里，不落盘：
   * 落盘的应是用户自己选的档，不是模式临时盖上去的 plan-only。
   * 重开窗口模式回到对话，这份记忆也应一起丢掉。
   */
  const planHoldRef = useRef<ModePolicyHold>({ saved: null });
  /** 多 Agent 拓扑；null = 由主管自动判断（推荐默认）。 */
  const [topology, setTopology] = useState<AgentTopology | null>(null);
  /** 多 Agent 执行中（禁用重复发送）。 */
  const [agentsBusy, setAgentsBusy] = useState(false);
  /**
   * 目标模式的验收标准（text + 可选验证命令）。
   *
   * 目标正文就是 `prompt`（主输入框），不另设一份 —— 两个输入框放同一段
   * 话必然打架。这里只多存结构化标准，按会话持久化（见下方草稿 effect）。
   *
   * `check` 是每条标准可选的验证命令：宿主执行、退出码判定。空 = 这条
   * 仍走"模型自评 + 用户终审"的老路。两种并存——判得了的机器判，
   * 判不了的不装能判。
   */
  const [goalCriteria, setGoalCriteria] = useState<CriterionDraft[]>([{ text: "" }]);
  /**
   * 发送时读的是这一份，不是渲染闭包里的 `goalCriteria`。
   *
   * 输入法、自动化填充和 React 提交之间会有一拍空档。只读 state 时，
   * 屏幕上已经有标准，发送函数仍可能拿到旧的空数组，于是把一份完整
   * 目标误报成“至少写一条验收标准”。
   */
  const goalCriteriaRef = useRef(goalCriteria);
  goalCriteriaRef.current = goalCriteria;
  /**
   * 已发送的目标 + 验收跟踪。
   *
   * 与编辑器分开存：发送后用户可能继续改标准，但验收必须对照**发出去
   * 那一版**——否则改一个字，此前所有勾选的含义都变了。
   */
  const [sentGoal, setSentGoal] = useState<{ objective: string; criteria: CriterionDraft[] } | null>(null);
  const [goalOverrides, setGoalOverrides] = useState<Record<string, boolean>>({});
  /**
   * 验证命令的宿主执行结果（key → 结果）。
   *
   * 发送时对带 check 的标准发起执行；结果按标准 key 存放。
   * 换会话/新目标时随 sentGoal 一起清空——判定对照的是"发出去那一版"。
   */
  const [checkResults, setCheckResults] = useState<
    Record<string, { exitCode: number | null; errored: boolean; reason: string; stdout: string; stderr: string }>
  >({});
  /**
   * 发送目标后：对所有带验证命令的标准发起宿主执行。
   *
   * 为什么在回合结束后触发而不是发送时：命令检查的是**工作成果**，
   * 模型还在跑时就执行只会测到半成品，误报未达标。rt.settled（或
   * blocks 出现 assistant 正文）说明本轮工作已经落地。
   */
  const checksFiredForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!sentGoal) {
      checksFiredForRef.current = null;
      return;
    }
    const signature = `${sentGoal.objective}|${sentGoal.criteria.map((c) => c.check ?? "").join("|")}`;
    if (checksFiredForRef.current === signature) return;
    const hasChecks = sentGoal.criteria.some((c) => c.check);
    if (!hasChecks) return;
    /* 等本轮至少有一条 assistant 正文再开跑：说明模型已开始产出 */
    const hasOutput = rt.blocks.some((b) => b.kind === "assistant" && b.text?.trim());
    if (!hasOutput) return;
    checksFiredForRef.current = signature;
    sentGoal.criteria.forEach((c, i) => {
      if (!c.check) return;
      const key = criterionKey(i);
      window.cerebro?.goalCheck(c.check)
        .then((r) => setCheckResults((p) => ({
          ...p,
          [key]: { exitCode: r.exitCode, errored: r.errored, reason: r.reason, stdout: r.stdout, stderr: r.stderr },
        })))
        .catch((e) => setCheckResults((p) => ({
          ...p,
          [key]: { exitCode: null, errored: true, reason: String(e), stdout: "", stderr: "" },
        })));
    });
  }, [sentGoal, rt.blocks]);

  /**
   * 观察式续跑记录（observe-only）。
   *
   * 时机：回合结束（不再 streaming）且带命令的标准全部出结果——
   * 状态合成完毕的那一刻。planObserveRerun 返回 null（全达标）就
   * **什么都不做**：零噪音，健康状态不产生任何记录。
   *
   * 去重按 sentGoal 对象身份：同一份目标只记一次；用户重发（新
   * setSentGoal）视为新的一次运行，重新记录。
   *
   * ⚠️ 这里**严禁**调用 rt.send——观察层的全部输出是一条 JSONL，
   * 任何"顺手帮忙重发一下"都会把 observe 变成 auto，那一步要等
   * 这批记录证明判定可信之后才允许讨论（dsh 的 accept mode 纪律）。
   *
   * ⚠️ 会话 id 不能在这里读组件下方的任何 state/ref——`activeConvId`
   * 声明在 471 行、`draftConvRef` 在 506 行，都在本 effect 之后。
   * TDZ 不是理论风险：第一版读 activeConvId，构建后真实白屏（e2e 抓出）。
   * 从 props 的 rt.conversations 现算——它就是 activeConvId 的同款推导，
   * 无声明顺序问题。
   */
  const observedGoalRef = useRef<{ objective: string; criteria: CriterionDraft[] } | null>(null);
  useEffect(() => {
    if (!sentGoal) {
      observedGoalRef.current = null;
      return;
    }
    if (rt.streaming) return;
    /* 带命令的标准还有没出结果的：等（无命令标准立即有 selfVerdict） */
    const pending = sentGoal.criteria.some((c, i) => c.check && !checkResults[criterionKey(i)]);
    if (pending) return;
    if (observedGoalRef.current === sentGoal) return;
    const statuses = sentGoal.criteria.map((_, i) => {
      const c = sentGoal.criteria[i];
      if (!c.check) {
        const lastAsst = [...rt.blocks].reverse().find((b) => b.kind === "assistant" && b.text?.trim());
        return lastAsst?.text ? parseVerdicts(lastAsst.text, [c.text])[0] : "unknown";
      }
      const r = checkResults[criterionKey(i)];
      if (!r) return "running" as const;
      return evaluateCriterion({
        exitCode: r.exitCode, errored: r.errored, selfVerdict: "unknown",
        manual: goalOverrides, key: criterionKey(i),
      });
    });
    const plan = planObserveRerun(sentGoal.criteria, statuses, goalOverrides);
    observedGoalRef.current = sentGoal;
    if (!plan) return;
    window.cerebro?.goalObserveAppend({
      conversationId: rt.conversations.find((c) => c.active)?.id ?? "",
      objective: sentGoal.objective,
      wouldRerun: plan.wouldRerun,
      wouldRecheck: plan.wouldRecheck,
    }).catch(() => {
      /* 记录失败不打扰用户——旁路数据，丢了不赔 */
    });
  }, [sentGoal, rt.streaming, rt.blocks, checkResults, goalOverrides]);

  /**
   * 会话自治度策略（Permission Layer 的决策输入）。
   *
   * 与信任等级的分工：信任是**全局档位**（后端门控的总开关），策略是
   * **本会话的细粒度规则**（哪类请求放行/询问/拒绝）。两者叠加：
   * 策略说 allow 的请求不弹卡、ask 的走审批卡、deny 的直接拒。
   *
   * ⚠️ 这里的 state 是**镜像**，不是权威。权威在主进程
   * （`PiRuntime.policy`，见 cerebro/permission-hook.ts）：本组件只负责
   * 采集用户选择并下发，以及用主进程回传的值渲染。所以不要在这里
   * "先乐观改本地再调 IPC"就完事 —— setPolicy 的回填值是唯一显示源。
   */
  const [policy, setPolicy] = useState<SessionPolicy>(DEFAULT_POLICY);
  /** 主进程策略读回之前，不能把渲染层初始值下发回去。 */
  const policyHydratedRef = useRef(false);
  /**
   * 首次挂载时从主进程读回策略。
   *
   * 为什么必要：设置现在持久化在主进程（settings.policy），localStorage
   * 那份只作离线兜底。不读回的话，重开窗口后 UI 显示默认档，而主进程
   * 按磁盘上的真实档位裁决 —— 用户会看到"选择器写着谨慎，写文件却不问"。
   */
  useEffect(() => {
    void rt.syncPolicy().finally(() => {
      policyHydratedRef.current = true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const taRef = useRef<HTMLTextAreaElement>(null);

  useAutoGrow(taRef, prompt);

  /**
   * 是否真有"在等我点头"的审批 —— **直接用主进程发来的待决列表，不做镜像过滤**。
   *
   * 曾经在这里用渲染层镜像策略（`policyLevel(policy, classifyRequest(a))`）
   * 再筛一遍，想滤掉"改策略瞬间的在途卡"。实测翻车（2026-12-20 HIT 验证）：
   * 主进程因**会话外路径强制 ask** 发卡（read /tmp/...），镜像策略只看工具名
   * 得 read → allow，把卡滤掉 —— 后端挂着等点头，UI 一张卡都不给，
   * 会话死锁在"待确认"状态（左侧徽标亮、状态条转圈、卡消失）。
   *
   * 根因：镜像永远不全。范围闸 armed 短路、external 强制、安全中心规则
   * （ask read(/tmp/*) 这类）都只有主进程知道，工具名分类推不出真实裁决。
   * 主进程发卡 = 需要人工，这是唯一权威信号；多显示一张本可放行的卡
   * 代价是多点一次，漏显示一张卡代价是会话死锁 —— 保险丝只能装在
   * "宁可多显示"这一侧。
   */
  const askedApprovals = rt.approvals;

  /* 文件树 → @ 补全候选（真实目录，非示例路径） */
  useEffect(() => {
    let alive = true;
    void (async () => {
      const r = await rt.filetree();
      if (alive && r.ok) setFiles(flattenFiles(r.tree as never));
    })();
    return () => { alive = false; };
  }, [rt, rt.workspace]);

  /* 技能列表 → / 补全候选（Pi 资源加载器的真实扫描结果） */
  useEffect(() => {
    let alive = true;
    void (async () => {
      const s = await rt.skills();
      if (alive) setSkills(s);
    })();
    return () => { alive = false; };
  }, [rt, rt.workspace]);

  /** `!` 命令：真实子进程，输出作为一条工具块显示在对话里。 */
  /**
   * 执行 shell：`!` 前台（等结果）、`!!` 后台（立刻返回，胶囊显示进度）。
   *
   * 两者不能合成一条"反正都会跑"的路径：
   *   · 前台要等，用户期待立刻看到输出
   *   · 后台不能等，否则输入区会一直被占着（那就等于没后台）
   */
  const runShell = async (cmd: string, opts?: { background?: boolean }) => {
    if (!cmd) return;
    onLeaveHome();

    if (opts?.background) {
      const r = await window.cerebro?.bgStart?.(cmd);
      if (r?.ok) {
        notify(`已在后台启动 ${r.task.id}：${cmd.slice(0, 40)}`);
        rt.pushShellResult(cmd, {
          ok: true,
          output: `已在后台执行（${r.task.id}）。结果看输入框左下的任务胶囊。`,
          exitCode: null,
          truncated: false,
          durationMs: 0,
        });
      } else {
        notify(`后台启动失败：${r?.error ?? "无桥接"}`);
      }
      return;
    }

    setShellOut(cmd);
    const r = await rt.runShell(cmd);
    setShellOut(null);
    rt.pushShellResult(cmd, r);
  };

  const composer3 = usePrefixComposer({
    value: prompt,
    setValue: setPrompt,
    textareaRef: taRef,
    skills,
    files,
    experts: (rt.settings?.agents ?? []).map((a) => ({
      id: a.id, name: a.name, desc: a.desc || "", tone: a.tone, isBase: a.id === "coding",
    })),
    onPickExpert: (id) => {
      const hit = (rt.settings?.agents ?? []).find((a) => a.id === id);
      if (!hit) { notify(`专家 ${id} 不存在`); return; }
      void (async () => {
        const r = await rt.applyPreset(hit);
        notify(r.ok
          ? `已切换到「${hit.name}」${hit.id === "coding" ? "（底座）" : ""}：工具 ${r.activeTools.length} 个`
          : `切换失败：${r.error}`);
      })();
    },
    onRunShell: (c, o) => void runShell(c, o),
    onCommand: (name) => {
      const action = classifyOutgoing(`/${name}`, false, {
        expertNames: (rt.settings?.agents ?? []).map((a) => ({ id: a.id, name: a.name })),
      });
      if (action.kind === "expert") {
        notify(resolveExpertSwitch(action.target));
        return;
      }
      if (action.kind === "compact" || action.kind === "undo") {
        void (async () => {
          const r = action.kind === "compact" ? await rt.compact() : await rt.undo();
          notify(r.message);
        })();
        return;
      }
      if (action.kind === "thinking") {
        void (async () => {
          const r = await rt.setThinkingLevel(action.level);
          notify(r.ok ? `本会话思考档位：${r.level}` : r.error);
        })();
        return;
      }
      if (action.kind === "rewind") {
        /**
         * ★ 从补全列表选中 `/rewind` 走的是**这条**路径，不是 `send()`。
         *
         * 踩过：只在 `send()` 里接了 rewind，于是打字 `/rewind` 再回车
         * （内置命令选中即执行 → onCommand）落到"未知命令：/rewind"，
         * 用户看到命令明明在补全列表里、点了却没反应。
         */
        openRewind(action.scope);
        return;
      }
      if (action.kind === "worktree") {
        /**
         * /worktree <分支>（P3/A6）：派生隔离工作区 + 新建会话绑定其 cwd。
         * 派生是**加**会话：原会话不 park 不 kill，原地不动。
         */
        void (async () => {
          if (rt.conn !== "ready") {
            notify(rt.conn === "unavailable" ? "需在 Electron 窗口内运行" : `运行时未就绪：${rt.error || "启动中"}`);
            return;
          }
          const r = await rt.createWorktree(action.branch);
          if (!r.ok) {
            notify(`派生失败：${r.error}`);
            return;
          }
          const started = await rt.start({ conversationId: `task-${Date.now()}`, cwd: r.path });
          notify(started === true
            ? `已派生 worktree「${r.branch}」并切到新会话（${r.path}）；原会话未受影响`
            : `worktree 已建于 ${r.path}，但新建会话未完成（${String(started)}）`);
        })();
        return;
      }
      notify(`未知命令：/${name}`);
    },
  });

  /**
   * 跟随底部。实现搬到了 `useScrollFollower`（滚动引擎 + 意图判定）。
   *
   * 这里只保留两件事：把信号传进去、把「回到最新」按钮接上。
   * 曾经在流式期间直接 `return` 而不记录滚动意图，导致用户上翻必然被
   * 下一个 token 拽回底部 —— 那条判据已换成"看是否有真实手势"。
   */
  const activeConvId = rt.conversations.find((c) => c.active)?.id ?? "";
  const [bgRunning, setBgRunning] = useState(0);
  const holdTask = async (id: string, action: "pause" | "resume") => {
    const r = await window.cerebro?.taskHold?.(id, action);
    notify(r?.ok ? (action === "pause" ? `已暂停：${r.text}` : `已恢复：${r.text}`) : `未能${action === "pause" ? "暂停" : "恢复"}：${r?.error ?? "运行时未就绪"}`);
  };
  const follower = useScrollFollower([rt.blocks, rt.streaming], activeConvId);

  /**
   * 折叠状态：**每个会话一套**。
   *
   * 不能全局共享 —— 同一个 turnId 在不同会话里可能撞车（历史回填按
   * h0/h1 编号）。切换会话时换一套新状态，也就顺带做到了"切回来时
   * 折叠状态重置到默认"，这符合预期：用户关心的是当前这一屏怎么读。
   */
  const [disclosure, setDisclosure] = useState<DisclosureState>(emptyDisclosureState);
  useEffect(() => {
    setDisclosure(emptyDisclosureState());
  }, [activeConvId]);

  /**
   * 草稿持久化。
   *
   * ## 为什么必须在切换会话时主动 load
   *
   * `prompt` 是普通 state，`useState("")` 只在挂载时取初值。切会话时
   * 组件不重挂载（同一个 ChatPage），所以不写这个 effect 的话，
   * 用户从会话 A 切到 B 会看到 A 的草稿 —— 更糟的是接着往 B 存。
   *
   * ## 顺序：先存旧的，再读新的
   *
   * effect 的 cleanup 在依赖变化时跑，正好用来存"离开前那个会话"的
   * 草稿。用 ref 记当前会话 id，避免读写同一个键。
   */
  const draftConvRef = useRef(activeConvId);
  useEffect(() => {
    /*
     * 存上一个会话的草稿（用 ref 里的旧 id，不能用 activeConvId ——
     * 它已经是新值了，会写到新会话上去）。
     */
    if (draftConvRef.current !== activeConvId) {
      saveDraft(draftConvRef.current, prompt);
      saveDraftFiles(draftConvRef.current, attachments);
      saveCriteria(localStorage, draftConvRef.current, goalCriteria);
      savePolicy(
        localStorage,
        draftConvRef.current,
        planHoldRef.current.saved ?? policy,
      );
      draftConvRef.current = activeConvId;
      /* 读新会话的草稿 */
      const text = loadDraft(activeConvId);
      setPrompt(isRestorableDraft(text) ? text : "");
      setAttachments(loadDraftFiles(activeConvId));
      /* 验收标准按会话换；发送中的目标与手动勾选不带过来 */
      const savedCriteria = loadCriteria(localStorage, activeConvId);
      setGoalCriteria(savedCriteria.length > 0 ? savedCriteria : [{ text: "" }]);
      setSentGoal(null);
      setGoalOverrides({});
      setCheckResults({});
      /* 自治度策略同样按会话换——上个会话的"自主"不该带过来 */
      setPolicy(loadPolicy(localStorage, activeConvId));
      /* 模式不跨会话。换会话时丢掉规划暂存，避免把 A 的原档还原到 B。 */
      setMode("chat");
      planHoldRef.current = { saved: null };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeConvId]);

  /**
   * 输入即时落盘（防抖 300ms）。
   *
   * 为什么防抖：每敲一个字写一次 localStorage 会拖慢输入（同步 API）。
   * 300ms 是"用户停顿时"的合理阈值，也保证意外关窗最多丢 0.3 秒的输入。
   *
   * 为什么卸载时再存一次：防抖窗口内关窗会丢掉最后那次输入。cleanup
   * 里同步存一次，覆盖这个缝隙 —— 这里必须用当前值而不是 ref 快照，
   * 因为卸载后不会再有人补写。
   */
  useEffect(() => {
    const t = window.setTimeout(() => {
      saveDraft(activeConvId, prompt);
      saveDraftFiles(activeConvId, attachments);
      saveCriteria(localStorage, activeConvId, goalCriteria);
      savePolicy(localStorage, activeConvId, planHoldRef.current.saved ?? policy);
    }, 300);
    return () => window.clearTimeout(t);
  }, [prompt, attachments, activeConvId, goalCriteria, policy]);

  /**
   * 回答队列。
   *
   * 流式期间允许排队，而不是把发送键变成"只能停止"。详见 `queue.ts`。
   */
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  /** 上一轮真正结束后才允许自动出队，避免排队消息撞进还没收尾的请求。 */
  const sawStreamingRef = useRef(false);
  /**
   * 执行中追加消息的方式（设置页可切，缺省保持原来的立即插话）。
   * `queue` 模式下不改 `classifyOutgoing` 的纯函数语义，只在这里分流，
   * 以免把斜杠命令门禁一并改坏。
   */
  const steerMode = rt.settings?.ui.steerMode ?? "steer";
  /** 还在等注入的插话。撤回后队列项直接移除，这里只数还在等的。 */
  const pendingSteerCount = queue.filter((m) => m.delivery === "steer").length;
  const laterQueueCount = sendableCount(queue);

  /**
   * 输入历史（↑/↓ 调出）。
   *
   * 用 ref 存内容而不是 state：历史本身不需要触发重渲染，只有
   * "当前浏览到哪一条"需要（`historyCursor`）。放 state 会让每次
   * 发送都多一次渲染。
   *
   * 存 sessionStorage 而不是 localStorage：输入历史属于"这次工作"
   * 的临时东西，下次打开还留着满屏旧提示词反而干扰。
   */
  const historyRef = useRef<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<HistoryCursor>(EMPTY_CURSOR);

  /* 首次挂载时从 sessionStorage 恢复 */
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem("cortex.inputHistory");
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) historyRef.current = arr.filter((x) => typeof x === "string");
      }
    } catch {
      /* 读不出来就当没有，不影响输入 */
    }
  }, []);

  /** 记一条历史并落盘。 */
  const rememberInput = (text: string) => {
    const next = pushHistory(historyRef.current, text);
    if (next === historyRef.current) return;
    historyRef.current = next;
    try {
      sessionStorage.setItem("cortex.inputHistory", JSON.stringify(next));
    } catch {
      /* 配额满就只在内存里留，不影响输入 */
    }
  };

  /**
   * 计划清单（plan 模式的输出变成可勾选步骤）。
   *
   * ## 为什么从最后一条 assistant 正文里提取，而不是单独存一份
   *
   * 计划就是模型那次回复的内容，没有独立的"计划数据"来源。单独存一份
   * 会立刻面临"正文改了清单不同步"的问题。直接从正文提取，永远一致。
   *
   * ## 只在本轮刚跑完时提取一次
   *
   * 提取是纯字符串扫描，每帧跑一遍浪费。依赖 `rt.streaming` 和
   * 块数量：流式结束后块数稳定，那时算一次就够。
   */
  const planInfo = useMemo(() => {
    /* 只在计划模式下给清单 —— 普通对话里的列表不是"计划" */
    if (mode !== "plan") return null;
    const lastAsst = [...rt.blocks].reverse().find((b) => b.kind === "assistant" && b.text?.trim());
    if (!lastAsst?.text || !looksLikePlan(lastAsst.text)) return null;
    return { blockId: lastAsst.id, plan: extractPlan(lastAsst.text) };
  }, [mode, rt.blocks]);

  /**
   * 用户手动勾选覆盖推断。
   *
   * 以 blockId 为界：换了新的计划回复就重置 —— 否则上一份计划的勾选
   * 状态会串到新计划上（步骤文本都不一样了）。
   */
  const [stepsOverride, setStepsOverride] = useState<{ blockId: string; steps: PlanStep[] } | null>(null);

  const planSteps: PlanStep[] = useMemo(() => {
    if (!planInfo) return [];
    if (stepsOverride?.blockId === planInfo.blockId) return stepsOverride.steps;
    return planInfo.plan.steps;
  }, [planInfo, stepsOverride]);

  const togglePlanStep = (key: string) => {
    if (!planInfo) return;
    const next = toggleStep(planSteps, key);
    setStepsOverride({ blockId: planInfo.blockId, steps: next });
  };

  /**
   * 目标验收状态：对照发出去的标准，两路合成。
   *
   * 路 1（老路）：解析最后一条回复里的验收块——只对**没有验证命令**
   * 的标准生效。解析不出 → "待定"，不把待定算成未达标。
   *
   * 路 2（新路）：带验证命令的标准，发起宿主执行，退出码判定。
   * 模型打的勾被完全忽略——它没有执行命令，它的勾只是猜测。
   *
   * 命令执行是异步的：发起时记 "running"，结果回来后覆盖。
   * `errored`（验不了）是独立状态，不混进未达标。
   */
  const goalStatuses = useMemo<(CriterionStatus | "running")[]>(() => {
    if (!sentGoal) return [];
    const lastAsst = [...rt.blocks].reverse().find((b) => b.kind === "assistant" && b.text?.trim());
    const selfVerdicts = lastAsst?.text
      ? parseVerdicts(lastAsst.text, sentGoal.criteria.map((c) => c.text))
      : sentGoal.criteria.map<CriterionStatus>(() => "unknown");

    return sentGoal.criteria.map((c, i) => {
      if (!c.check) return selfVerdicts[i];
      const key = criterionKey(i);
      const st = checkResults[key];
      if (!st) return "running";
      return evaluateCriterion({
        exitCode: st.exitCode,
        errored: st.errored,
        selfVerdict: selfVerdicts[i],
        manual: goalOverrides,
        key,
      });
    });
  }, [sentGoal, rt.blocks, checkResults, goalOverrides]);

  const goalProg = useMemo(
    () => goalProgress(goalStatuses, goalOverrides),
    [goalStatuses, goalOverrides],
  );

  /**
   * 把会话策略同步到主进程（**唯一生效点**）。
   *
   * ## 旧实现错在哪（2026-10-26 修复）
   *
   * 之前这里是"遍历 rt.approvals，按策略自动调 decideApproval"，注释还
   * 写着"放行类映射成 always 而不是 allow 以免每步一次 IPC"。那个取舍
   * 本身就是缺陷的证据：**策略不在准入路径上，只能靠事后补答**。
   *
   * 三个真实后果：
   *   · allow 被映射成 `"always"` → 主进程塞进 alwaysAllow，用户拿到的是
   *     **会话内永久免审**，而不是"这次别问"（bypass-audit 规则 1 报的就是它）；
   *   · 渲染层一卸载（关窗/崩溃/切页），策略就消失，审批卡会一直挂着等用户；
   *   · 每条工具调用都要 emit → effect → IPC 回传，批处理时往返翻倍。
   *
   * 现在策略直接下发主进程，在 gateShell 的准入路径上先于审批卡裁决
   * （见 electron/plugins/enterprise/permission-hook.ts）。渲染层不再裁决、只镜像。
   *
   * ⚠️ 依赖必须是 `rt.setPolicy`（useCallback 空依赖，引用稳定）而不是
   * `rt` —— `rt` 是每次渲染新建的对象字面量，把整个 `rt` 放进依赖会让
   * 这个 effect 每帧跑一次，变成 IPC 风暴。
   */
  const pushPolicy = rt.setPolicy;
  useEffect(() => {
    /*
     * 规划停留期间，policy 是临时闸，不是用户改档。
     * 这里若再下发一次，会把拒绝写进全局设置，退出后也恢复不掉。
     */
    if (!policyHydratedRef.current || mode === "plan") return;
    void pushPolicy(policy);
  }, [mode, policy, pushPolicy]);

  /**
   * 规划模式不是再加一道提示词闸。切进去时，把已有的 plan-only
   * 经同一条 setPolicy 下发；切出来时交还进入前的档。
   * 停留期间不把临时档写进会话存储——那份存储是用户自己的选择。
   */
  const changeMode = (next: WorkMode) => {
    /*
     * 进入规划时必须记住主进程当前档，不能用渲染层镜像。
     * 镜像可能还是默认拒绝，记住它会让退出后恢复不回去。
     */
    void (async () => {
      const live = next === "plan" && mode !== "plan"
        ? ((await rt.syncPolicy())?.policy as SessionPolicy | undefined) ?? policy
        : policy;
      const transition = policyForModeChange(mode, next, live, planHoldRef.current);
      planHoldRef.current = transition.hold;
      if (next !== mode) {
      /*
       * 进规划：运行时下发 plan-only，但不落盘。
       * 出规划：把记住的原档下发并落盘，覆盖刚才没写盘的临时闸。
       * 若进规划也落盘，重开窗口会一直拒绝写文件。
       */
        void pushPolicy(transition.policy, { persist: next !== "plan" });
      }
      if (next === "graph" || mode === "graph") {
        const graph = await rt.setWorkGraphMode(next === "graph");
        if (!graph.ok) {
          notify(graph.error);
          return;
        }
      }
      setMode(next);
    })();
  };

  /**
   * 消息级操作。
   *
   * ## 为什么 entryId 要缓存并**在 effect 里预取**
   *
   * `resolveEntryId` 走一次 IPC（`forkPoints()`）。两个坑：
   *
   * 1. 渲染期直接 await → 每帧发一次请求
   * 2. **渲染期触发 setState → React 报"渲染中更新状态"，重挂载时
   *    直接无限重渲染卡死**（实测：切到别的页再切回对话，页面白掉）
   *
   * 所以改成：effect 里统一预取所有 user 文本的 entryId，渲染期**只读**
   * 缓存。缓存未命中就是 `undefined`（分支按钮禁用并说明原因），
   * 异步填好后由一次 setState 触发重渲染。
   */
  const entryIdCache = useRef(new Map<string, string>());
  const [, forceEntryIdRefresh] = useState(0);

  useEffect(() => {
    if (!rt.blocks.length) return;
    /**
     * 每轮对话的 user 文本。去重：用户重复问同一句时只查一次。
     */
    const texts = Array.from(new Set(
      rt.blocks
        .filter((b) => b.kind === "user")
        .map((b) => (b.text ?? "").trim())
        .filter(Boolean),
    ));
    if (!texts.length) return;

    let alive = true;
    void (async () => {
      let changed = false;
      for (const text of texts) {
        if (!alive) return;
        if (entryIdCache.current.get(text)) continue;
        const id = await rt.resolveEntryId(text).catch(() => undefined);
        if (!alive) return;
        /** 查不到也记一条空串：避免每次 blocks 变化都重查一遍。 */
        entryIdCache.current.set(text, id ?? "");
        if (id) changed = true;
      }
      if (alive && changed) forceEntryIdRefresh((n) => n + 1);
    })();

    return () => {
      alive = false;
    };
  }, [rt.blocks, rt.resolveEntryId]);

  /** 缓存失效：会话切换时。 */
  useEffect(() => {
    entryIdCache.current.clear();
  }, [activeConvId]);

  /**
   * 会话内搜索。
   *
   * ## 为什么是本地匹配而不是问模型
   *
   * "我刚才说到哪了"本质是在已有文本里定位。交给模型要走一次网络、
   * 花 token，还可能编造一段不存在的内容。本地匹配确定、即时、免费。
   *
   * ## 为什么不改折叠状态
   *
   * 跳转到命中处时会展开目标轮次（`revealFor`），但那是**瞬时**的
   * （见 `disclosure-choice.ts` 的三分模型）—— 用户原来的展开/收起
   * 选择不会被搜索污染。这是很容易做错的地方：一旦把"搜索展开"写成
   * 显式选择，用户搜完就发现自己的折叠偏好全变了。
   */
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchIncludeThinking, setSearchIncludeThinking] = useState(false);

  const searchGroups = useMemo(() => groupTurns(rt.blocks), [rt.blocks]);
  const searchHits = useMemo(
    () => searchConversation(searchGroups, searchQuery, { includeThinking: searchIncludeThinking }),
    [searchGroups, searchQuery, searchIncludeThinking],
  );

  /** ⌘F / Ctrl+F 打开会话内搜索（不是浏览器查找）。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSearchOpen(true);
      } else if (e.key === "Escape" && searchOpen) {
        setSearchOpen(false);
        setSearchQuery("");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [searchOpen]);

  /** 跳到某个命中：滚动到对应块，并瞬时展开它所在的轮次。 */
  const jumpToHit = (hit: SearchHit) => {
    const el = document.querySelector(`[data-block-id="${hit.blockId}"]`)
      ?? (hit.turnId ? document.querySelector(`[data-turn-id="${hit.turnId}"]`) : null);
    if (!el) {
      notify("这条内容还在渲染中，稍后再试");
      return;
    }
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    /* 瞬时展开（reading 保护），不写 choice */
    if (hit.turnId) {
      const key = disclosureKey("turn", hit.turnId);
      setDisclosure((prev) => setReading(prev, key, true));
      window.setTimeout(() => {
        setDisclosure((prev) => setReading(prev, key, false));
      }, 2600);
    }
  };


  /* ── P1-6：对话阅读宽度可拖拽（对齐 pi-desktop 的 ConversationWidthHandles） ──
   * 默认仍撑满（尊重「内容占满、不留白」的既定决定）；用户可拖右缘把手把
   * 阅读列收窄做聚焦阅读。输入框始终占满整页宽度，宽度把手不会挤掉输入控件
   * （即「最小宽度预留」）。宽度持久化到 localStorage，重开恢复。 */
  const widthDrag = useRef<{ startX: number; startW: number; pageW: number } | null>(null);
  useEffect(() => {
    const saved = localStorage.getItem("cortex:content-width");
    if (saved) {
      const n = Number(saved);
      if (Number.isFinite(n) && n > 0) {
        document.documentElement.style.setProperty("--conv-max", `${n}px`);
      }
    }
  }, []);
  const onWidthDown = (e: PointerEvent<HTMLDivElement>) => {
    const conv = follower.scrollRef.current;
    const page = conv?.parentElement;
    if (!conv || !page) return;
    widthDrag.current = { startX: e.clientX, startW: conv.clientWidth, pageW: page.clientWidth };
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.classList.add("col-resizing");
  };
  const onWidthMove = (e: PointerEvent<HTMLDivElement>) => {
    const s = widthDrag.current;
    if (!s) return;
    let w = s.startW + (e.clientX - s.startX);
    w = Math.max(560, Math.min(s.pageW, w));
    const root = document.documentElement.style;
    if (w >= s.pageW - 4) {
      root.removeProperty("--conv-max");
      localStorage.removeItem("cortex:content-width");
    } else {
      root.setProperty("--conv-max", `${Math.round(w)}px`);
      localStorage.setItem("cortex:content-width", String(Math.round(w)));
    }
  };
  const onWidthUp = (e: PointerEvent<HTMLDivElement>) => {
    widthDrag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    document.body.classList.remove("col-resizing");
  };
  const resetWidth = () => {
    document.documentElement.style.removeProperty("--conv-max");
    localStorage.removeItem("cortex:content-width");
    const page = follower.scrollRef.current?.parentElement;
    if (page) applyDynamicChatColumn(page.clientWidth, document.documentElement.style);
  };

  /* 默认阅读列走 WorkBuddy 分段公式。用户拖过（--conv-max 已写）时不覆盖。 */
  useEffect(() => {
    const page = follower.scrollRef.current?.parentElement ?? document.querySelector(".conversation-page");
    if (!page) return;
    const apply = () => applyDynamicChatColumn(page.clientWidth, document.documentElement.style);
    apply();
    const obs = new ResizeObserver(() => apply());
    obs.observe(page);
    return () => obs.disconnect();
  }, []);


  /**
   * 有界挂载窗口：渲染最近多少轮。
   *
   * 切会话时重置 —— 否则上个会话点了三次"加载更早"，
   * 新会话一打开就是 130 轮全量挂载，正好违背这个机制的目的。
   */
  const [windowTurns, setWindowTurns] = useState(DEFAULT_WINDOW_TURNS);
  useEffect(() => {
    setWindowTurns(DEFAULT_WINDOW_TURNS);
  }, [activeConvId]);
  /**
   * 右缘点一条用户消息：先把挂载窗口撑到能包含它，再滚过去。
   * 窗口默认只留最近 40 轮，不扩窗口就滚不到更早的那句。
   */
  useEffect(() => {
    const onJump = (ev: Event) => {
      const blockId = String((ev as CustomEvent<{ blockId?: string }>).detail?.blockId ?? "");
      if (!blockId) return;
      const users = rt.blocks.filter((b) => b.kind === "user");
      const at = users.findIndex((b) => b.id === blockId);
      if (at < 0) return;
      const need = users.length - at;
      setWindowTurns((n) => Math.max(n, need, HISTORY_NAV_LIMIT));
      window.setTimeout(() => {
        document.querySelector(`[data-block-id="${CSS.escape(blockId)}"]`)
          ?.scrollIntoView({ block: "center" });
      }, 0);
    };
    window.addEventListener("cortex:jump-user", onJump);
    return () => window.removeEventListener("cortex:jump-user", onJump);
  }, [rt.blocks]);

  /**
   * 「重新生成会丢掉后面几轮」的确认。
   *
   * 用二段式而不是 `window.confirm`：原生弹窗在 Electron 里样式割裂，
   * 且会阻塞渲染进程。二段式把"确认"做成按钮自身的状态变化，
   * 不打断滚动、不弹窗，用户还能反悔。
   */
  const [pendingRegen, setPendingRegen] = useState<{ key: string; discarded: number } | null>(null);

  const turnActions = (index: number, total: number): TurnActions => ({
    onCopy: (text) => {
      void rt.copyText(text).then((ok) =>
        notify(ok ? "已复制" : "复制失败：剪贴板不可用"),
      );
    },
    onRegenerate: (turn) => {
      const later = laterTurnCount(index, total);
      const plan = regeneratePlan(turn, { laterTurnCount: later });
      if (plan.needsConfirm) {
        if (pendingRegen?.key !== turn.key) {
          setPendingRegen({ key: turn.key, discarded: plan.discardedTurns });
          return;
        }
      }
      setPendingRegen(null);
      void rt.regenerateTurn(plan.prompt).then((r) => notify(r.message));
    },
    onBranch: (_turn, entryId) => {
      void rt.branchFromTurn(entryId).then((r) => notify(r.message));
    },
    /**
     * 编辑：只把原文填回输入框。
     *
     * 不调用 branchFromTurn。那条路会 navigateTree，entryId 对不上就抛
     * `Entry not found` —— 用户点「编辑」不该先被会话树报错挡住。
     * 改完再发是一条新消息，原来那轮留在对话里。
     */
    onEditUser: (text) => {
      const next = text.trim();
      if (!next) {
        notify("这条消息没有可编辑的文本");
        return;
      }
      setPrompt(next);
      saveDraft(activeConvId, next);
      taRef.current?.focus();
      notify("已填回输入框，改完再发送");
    },
    /**
     * 只读缓存 —— **绝不在这里触发 setState**。
     *
     * 渲染期更新状态会在重挂载时无限循环（实测切页回来白屏）。
     * 预取在 effect 里做，这里只做同步读取。
     */
    entryIdOf: (turn) => {
      const text = (turn.user.text ?? "").trim();
      const hit = entryIdCache.current.get(text);
      return hit || undefined;
    },
    laterTurnsOf: () => laterTurnCount(index, total),
  });

  /** 待确认的重生成：把丢弃轮数传给按钮做文案。 */
  const regenBanner = pendingRegen ? (
    <div className="regen-confirm">
      <AlertTriangle size={13} />
      <span>重新生成这一轮会丢弃后面 {pendingRegen.discarded} 轮对话（它们会折叠成摘要，可在会话树回溯）。</span>
      <button className="secondary-button" onClick={() => setPendingRegen(null)}>取消</button>
    </div>
  ) : null;

  /**
   * 打开回退菜单（`/rewind`）。
   *
   * ## 为什么单独抽一个函数
   *
   * `/rewind` 有**两个入口**：
   *   · 打字回车 → 内置命令补全选中 → `onCommand`
   *   · 直接走 `send()` 的斜杠分支
   *
   * 两处各写一份必然漂移 —— 已经在补全那条漏过一次：命令在补全列表里
   * 点得到，却落到最后的"未知命令"。所以只留一个实现。
   *
   * @param scope 带范围时直接退到最新检查点，跳过菜单选择
   */
  const openRewind = (scope: "both" | "code" | "conversation" | null) => {
    void (async () => {
      if (rt.conn !== "ready") {
        notify(rt.conn === "unavailable" ? "需在 Electron 窗口内运行" : `运行时未就绪：${rt.error || "启动中"}`);
        return;
      }
      setRewindOpen(true);
      setRewindResult(null);
      setRewindLoading(true);
      const r = await rt.listCheckpoints();
      setRewindLoading(false);
      if (!r.ok) {
        notify(r.error ?? "读取检查点失败");
        setRewindOpen(false);
        return;
      }
      setRewindItems(r.items);
      if (!scope) return;

      const latest = r.items[r.items.length - 1];
      if (!latest) {
        notify("还没有可回退的检查点");
        setRewindOpen(false);
        return;
      }
      /* 这一轮没改文件时 `code` 无法执行 —— 降级成只退对话 */
      const eff = scope === "code" && !latest.hasCode ? "conversation" : scope;
      setRewindBusy(true);
      const out = await rt.rewind(latest.entryId, eff, latest.codeId);
      setRewindBusy(false);
      setRewindResult(out as never);
    })();
  };

  /**
   * 是否"明知发不出去"。
   *
   * 两个条件**同时**成立才算：
   *
   *   1. 凭据判定是 `no-gateway` / `partial-gateway`。注意这两个分支的含义是
   *      "**地址或模型**没填"，而不是"没填 key"。本地模型用户完全可以把 key
   *      留空 —— 实测 Ollama 不带 Authorization 也返回 200，但**模型名必须填**，
   *      因为 runtime 要靠它钉住 provider 的 model 列表。
   *
   *   2. runtime 已经就绪（`ready === true`）却报告 `model.hasAuth === false`。
   *      以 ready 为前提是为了避开启动瞬间：那时 model 还没定，hasAuth 恒 false，
   *      不加这层第一次点发送会被误拦。
   *
   * ## 为什么不在渲染层直接禁用发送按钮
   *
   * 按钮禁用会让用户摸不着头脑（"为什么点不动"）。这里选择放行点击、
   * 给一句能指导下一步的话，并且**保留输入内容**。禁用按钮加一行灰字
   * 是最省事的做法，也是最少信息量的做法。
   */
  const credBlocked =
    rt.snapshot?.ready === true
    && rt.snapshot.model?.hasAuth === false
    && (cred.status?.kind === "no-gateway" || cred.status?.kind === "partial-gateway");

  const send = async (text = prompt) => {
    /**
     * 目标模式：先验目标本身，且流式期间不排队。
     *
     * 不验就发——没写标准的目标发出去只是一次普通对话，用户以为在跑
     * "目标模式"其实没有验收跟踪。静默的语义欺骗比报错更糟。
     *
     * 不排队的原因：队列只携带文字，目标的主体是结构化标准。硬塞进去
     * 要么丢结构，要么发一封看不懂的文字。标准已按会话持久化，本轮结束
     * 后用户再点一次发送即可——提示里说清"东西还在"，别让人以为没了。
     */
    if (mode === "goal") {
      const criteriaNow = goalCriteriaRef.current;
      const v = isValidGoal({ objective: text.trim(), criteria: criteriaNow });
      if (!v.ok) { notify(v.reason ?? "目标不完整"); return; }
      if (rt.streaming) { notify("目标模式不排队：本轮结束后再发送（标准已保存）"); return; }
    }
    const clean = text.trim();
    if (!clean && attachments.length === 0) return;

    /**
     * 行首 `!` / `!!` 先拦：整行是 shell 命令（`!!` 走后台），不进模型。
     *
     * 这条主要兜**发送按钮**路径——Enter 已由 Composer.onKeyDown 在弹层
     * 分支里优先消费。不在这里补一刀的话，点纸飞机发 `!! sleep 120`
     * 会整句发给模型，模型只能自己 nohup，绕开任务管理器（实测抓到）。
     */
    if (clean.startsWith("!") && attachments.length === 0) {
      const bg = detectBackgroundShell(clean);
      const cmd = (bg.command || clean.replace(/^!+\s*/, "")).trim();
      if (cmd) {
        setPrompt("");
        saveDraft(activeConvId, "");
        void runShell(cmd, { background: bg.isBackground });
        return;
      }
    }

    /**
     * 行首 `/` 先分类，再决定发不发。
     *
     * 技能名仍当普通文本。不认识的命令停在这里：不清输入、不进模型。
     * 带附件时不拦 —— 那不是一条纯命令，用户是在把文件和一段文字一起发出去。
     */
    if (clean.startsWith("/") && attachments.length === 0) {
      const action = classifyOutgoing(clean, rt.streaming, {
        skillNames: skills.map((s) => s.name),
        expertNames: (rt.settings?.agents ?? []).map((a) => ({ id: a.id, name: a.name })),
      });
      if (action.kind === "reject") {
        notify(action.message);
        return;
      }
      if (action.kind === "rewind") {
        /**
         * `/rewind` —— 打开回退菜单；带范围参数时直接退到最新检查点。
         *
         * 实现在 `openRewind` 里，因为补全选中走的是另一条路径
         * （`onCommand`），两处必须共用同一份逻辑。
         */
        setPrompt("");
        saveDraft(activeConvId, "");
        openRewind(action.scope);
        return;
      }
      if (action.kind === "expert") {
        setPrompt("");
        saveDraft(activeConvId, "");
        notify(resolveExpertSwitch(action.target));
        return;
      }
      if (action.kind === "worktree") {
        /**
         * /worktree <分支>（P3/A6）：打字回车走**这条**路径
         * （补全选中走 onCommand 那条，两处都必须接——rewind 的教训）。
         * 派生是**加**会话：原会话不 park 不 kill，原地不动。
         */
        if (rt.conn !== "ready") {
          notify(rt.conn === "unavailable" ? "需在 Electron 窗口内运行" : `运行时未就绪：${rt.error || "启动中"}`);
          return;
        }
        setPrompt("");
        saveDraft(activeConvId, "");
        const r = await rt.createWorktree(action.branch);
        if (!r.ok) {
          notify(`派生失败：${r.error}`);
          return;
        }
        const started = await rt.start({ conversationId: `task-${Date.now()}`, cwd: r.path });
        notify(started === true
          ? `已派生 worktree「${r.branch}」并切到新会话（${r.path}）；原会话未受影响`
          : `worktree 已建于 ${r.path}，但新建会话未完成（${String(started)}）`);
        return;
      }
      if (action.kind === "compact" || action.kind === "undo" || action.kind === "thinking") {
        if (rt.conn !== "ready") {
          notify(rt.conn === "unavailable" ? "需在 Electron 窗口内运行" : `运行时未就绪：${rt.error || "启动中"}`);
          return;
        }
        setPrompt("");
        saveDraft(activeConvId, "");
        if (action.kind === "compact" || action.kind === "undo") {
          const r = action.kind === "compact" ? await rt.compact() : await rt.undo();
          notify(r.message);
        } else {
          const r = await rt.setThinkingLevel(action.level);
          notify(r.ok ? `本会话思考档位：${r.level}` : r.error);
        }
        return;
      }
    }

    onLeaveHome();

    /**
     * ## 清空输入必须发生在**确认能发之后**
     *
     * 原来这里一进来就 `setPrompt("")`，然后才检查 `rt.conn !== "ready"`。
     * 后果：运行时没就绪时，用户辛苦写的一段提示词被清空，屏幕上只留
     * 一句"运行时未就绪"。用户要重新写一遍。
     *
     * 现在的顺序：先检查 → 不通过就**保留输入并提示** → 通过了才清。
     * 顺带把草稿也保住（草稿是"确认发出后才清"，见 `draft.ts`）。
     */
    if (rt.conn !== "ready") {
      notify(rt.conn === "unavailable" ? "需在 Electron 窗口内运行" : `运行时未就绪：${rt.error || "启动中"}`);
      return;
    }

    /**
     * 凭据前置门 —— 明知发不出去就别让它发。
     *
     * ## 为什么不"没配置就一律拦"
     *
     * 实测（2026-11-12，本机 Ollama）：
     *
     *     curl .../v1/chat/completions -H "Authorization: Bearer ollama"  → 200
     *     curl .../v1/chat/completions （不带 Authorization）             → 200
     *
     * 也就是说**本地端点对 key 完全不校验**，Ollama / LM Studio / vLLM
     * 都是这个行为。用户"不配网关"很可能是在用本地模型，那不是错误状态，
     * 是一种正当用法。一刀切拦住等于否定它。
     *
     * 所以判定收窄到两条硬事实：
     *
     *   1. 凭据判定为 `no-gateway` / `partial-gateway`（**连地址或模型都没填**，
     *      不只是没填 key）—— 这种情况下 runtime 里根本没有可用 provider；
     *   2. 且 runtime 已就绪却明确报告 `model.hasAuth === false`
     *      （`ready` 为前提，避免启动瞬间误判）。
     *
     * `rejected` / `unreachable` **不拦**：配置在，只是网络或 key 的问题，
     * 拦下来用户反而看不到网关的真实报错（401 的原文比"未配置"有用得多）。
     *
     * ## 为什么保留输入
     *
     * 与上面 `rt.conn !== "ready"` 同一条理：拦住时不能清空输入。
     * 用户刚写完一段提示词，被一条"去配置"清掉，比发不出去更让人恼火。
     */
    if (credBlocked) {
      notify("还没有可用的模型：先在提示条里「去配置」填好接口与模型，本地模型可把 Key 留空");
      return;
    }

    /**
     * 流式中：普通文字插进当前轮，不排队、也不新开一轮。
     *
     * 带附件、非对话模式、或设置里选了「排队」时仍排队。插话接口只收一段
     * 文字，结构化标准、计划约束和文件列表塞进去会丢语义。
     *
     * ⚠️ P0：插话不再是"一句 toast 打发"。先放一条可见的「待送达」队列项，
     * 再交给 SDK；真正送达由主进程的 queue-update 事件收口并画气泡。
     * 顺序不能反 —— steer 失败时输入和队列都保持原样，用户可直接重发。
     */
    const canSteer = mode === "chat" && attachments.length === 0 && Boolean(clean) && steerMode === "steer";
    if (rt.streaming && canSteer) {
      const staged = enqueueSteer(queue, clean, `s-${Date.now()}`, Date.now());
      if (!staged.ok) {
        notify(staged.reason);
        return;
      }
      const r = await rt.steer(clean);
      if (!r.ok) {
        notify(r.error);
        return;
      }
      setQueue(staged.queue);
      setPrompt("");
      saveDraft(activeConvId, "");
      rememberInput(clean);
      setHistoryCursor(resetCursor());
      notify(r.disposition === "handled" ? "插话已由扩展处理" : "已记下补充 · 当前任务继续，这一批工具结束后送达并接着跑");
      return;
    }
    if (rt.streaming) {
      const r = enqueue(queue, clean, `q-${Date.now()}`, Date.now());
      if (!r.ok) {
        if (r.reason) notify(r.reason);
        return;
      }
      setQueue(r.queue);
      setPrompt("");
      saveDraft(activeConvId, "");
      saveDraftFiles(activeConvId, attachments);
      setAttachments([]);
      notify(`已排队（第 ${r.queue.length} 条），本轮结束后自动发出`);
      return;
    }

    /* 确认能发 → 现在才清输入与草稿 */
    setPrompt("");
    saveDraft(activeConvId, "");
    /**
     * 记输入历史 + 重置浏览游标。
     *
     * 重置是必须的：如果不归零，下次按 ↑ 会从"上次浏览到的那条"
     * 继续往上跳，而不是从最新开始 —— 用户会觉得漏了一条。
     */
    rememberInput(clean);
    setHistoryCursor(resetCursor());
    /**
     * 附件处理：把路径附在消息末尾，用明确的分隔标出。
     *
     * 不把它塞进系统提示、也不假装"模型已经读过文件"——
     * 模型要根据路径自己调 read 工具，这样每一步都留痕（也才会受路径守卫约束）。
     *
     * 但**光给路径不够**：拖进来的可能是目录 / 压缩包 / 视频，模型从路径
     * 看不出该用哪种读法，会直接 `read` 一个目录或把 zip 当文本读。
     * `formatAttachmentList` 按类型补一句该怎么读（见 attachment-note.ts）。
     */
    const withFiles = attachments.length
      ? `${clean}\n\n[附加文件]\n${formatAttachmentList(
          attachments.map((p) => ({ path: p, isDir: dirAttachments.includes(p) })),
        )}`
      : clean;
    setAttachments([]);
    setDirAttachments([]);

    /**
     * 模式分流。
     *
     * ## 为什么 plan 只是"加一句约束"而不是换引擎
     *
     * 计划的本质是"先说清要做什么、不要动手"。这不需要另一套运行时 ——
     * 只需要**不给工具**并明确要求。换引擎会让两边的行为分叉，
     * 而且用户切回来时上下文就断了。
     *
     * ## 为什么 agents 走独立入口
     *
     * 它要建多个 worker session、受并发/熔断约束、产出结构化的
     * details/unfinished —— 这些塞不进一次 prompt 调用。
     */
    if (mode === "goal") {
      const criteria = goalCriteriaRef.current
        .map((c) => (typeof c === "string" ? { text: c } : c))
        .filter((c) => c.text.trim());
      /* 记下发出去的那一版：验收对照它，而不是对照编辑器里的当前值 */
      setSentGoal({ objective: clean, criteria });
      setGoalOverrides({});
      setCheckResults({});
      await rt.send(
        formatGoalPrompt(
          clean,
          criteria,
          attachments.map((p) => ({ path: p, isDir: dirAttachments.includes(p) })),
        ),
      );
      return;
    }

    if (mode === "plan") {
      /**
       * 模式约束统一由 `buildModeBlock()` 组装 —— 不再在这里手拼。
       * 手拼的后果是四种模式各写一套，agents 模式当时就漏了。
       */
      await rt.send(`${withFiles}\n\n${buildModeBlock("plan")}`);
      return;
    }

    if (mode === "agents") {
      if (agentsBusy) {
        const r = enqueue(queue, withFiles, `q-${Date.now()}`, Date.now());
        if (!r.ok) {
          if (r.reason) notify(r.reason);
          return;
        }
        setQueue(r.queue);
        notify(`已排队（第 ${r.queue.length} 条），本轮结束后自动发出`);
        return;
      }
      setAgentsBusy(true);
      try {
        /**
         * **不传 workerCount**，交给主进程按配额算。
         *
         * 改造前这里是 `workerCount: 3` 硬编码 —— 而配额层算出的是 20，
         * 用户的 `CEREBRO_MAX_CONCURRENT_SUBAGENTS` 环境变量也完全没用上。
         * 渲染层不该决定"开几个执行体"：那是配额 + 形态 + 实际子任务数
         * 三者取小的结果，只有主进程同时握有这三个信息。
         */
        const r = await window.cerebro?.multiAgent?.({
          goal: withFiles,
          ...(topology ? { topology } : {}),
          /**
           * 何时算"用户显式要求多智能体"——**不**把 agents 模式本身算进去。
           *
           * 第一版传的是 `true`（"用户切到 agents 模式就是显式要求"）。
           * 那等于把闸门关死：只要用户在这个模式里发消息，形态判定永远走
           * "显式要求"分支，默认拦截的启发式**一次都不会生效** ——
           * 而"默认不拆"正是要落实的东西。
           *
           * 正确语义：**只有用户显式选了拓扑**才算显式要求拆分。
           */
          explicitlyRequested: Boolean(topology),
        });
        if (!r) { notify("多 Agent 入口不可用（需 Electron 窗口）"); return; }

        /**
         * 被形态判定拦下（shape === "single"）时，**改用普通对话完成**。
         *
         * 用户已经按了发送，却什么都没发生 —— 那是最差的体验。
         * 官方数据是多智能体要多花 3–10 倍 token，这类任务拆开纯亏，
         * 所以正确动作是：**按单智能体真的把它做完**，并把"为什么没拆"
         * 说清楚。用户既拿到了结果，也理解了系统的取舍。
         *
         * 约束块与正常路径**走同一个组装函数**（buildModeBlock），
         * 只是传的 outcome 不同 —— 这样"为什么没拆"和"拆了之后怎么汇总"
         * 的措辞不会各自漂移。
         */
        if (r.shape?.kind === "single") {
          notify(`未拆分，按单智能体执行：${(r.shape.reason ?? "").slice(0, 80)}`);
          await rt.send(
            `${withFiles}\n\n${buildModeBlock("agents", {
              shape: "single",
              topology: null,
              okCount: 0,
              total: 0,
              details: [],
              unfinished: [],
              reason: r.shape.reason,
            })}`,
          );
          return;
        }

        notify(
          r.ok
            ? `多 Agent 完成：${r.details.filter((d) => d.ok).length}/${r.details.length} 成功` +
              (r.shape?.costFactor ? `（成本约 ${r.shape.costFactor}）` : "")
            : `多 Agent 未全部完成：${r.error ?? r.summary.slice(0, 60)}`,
        );

        /**
         * ★ 回填成本到 agent-run 块 —— token 计量终于有了落点。
         *
         * ## 为什么之前"拿得到但不显示"
         *
         * `details[].usage.totalTokens` 在返回值里（实测 40834/41337），
         * 但 blocks 是 usePiRuntime 的内部 state，ChatPage 摸不到。
         * 数据到了前端却没有地方存，于是界面上什么都看不到。
         *
         * 这里按 traceId 定位块（不按"最后一个"，避免连跑两次写错块）。
         */
        const okCountForCost = r.details.filter((d) => d.ok).length;
        const cost = summarizeAgentCost(
          r.details.map((d) => ({ ok: d.ok, totalTokens: d.usage?.totalTokens })),
          r.shape?.costFactor,
        );
        const costText = describeCost(cost);
        if (costText && r.traceId) {
          const hint = wastefulHint(cost, okCountForCost);
          rt.attachAgentCost(r.traceId, {
            text: costText,
            tokens: cost.tokens,
            ...(hint ? { hint } : {}),
          });
          /**
           * 真的亏的时候额外弹一条 —— 提示条会消失，但用户至少有一次
           * 机会知道"这次白花了"。不亏就不打扰（正常长对话也会到 5 万）。
           */
          if (hint) notify(hint);
        }

        /**
         * ★ 把协作结果**交回主会话**，让它基于结果给用户答复。
         *
         * ## 改造前的真实缺口
         *
         * 之前这里只 `notify()` 弹一条提示，然后 `return` ——
         * 多智能体跑完了，**主会话的模型完全不知道**。用户看到的对话
         * 永远停在自己那条消息上，得自己去看提示条里的"2/2 成功"。
         *
         * 这正是"孤立入口"的核心症状：结果只进 UI，不进模型上下文，
         * 于是不能追问、不能基于结果继续做事，切走即丢。
         *
         * ## 为什么用 rt.send 而不是伪造一条 assistant 消息
         *
         * 走正常发送通道的好处是：结果进入真正的会话上下文，模型能
         * 追问、能接着调工具（比如去 read 子任务全文核对细节）。
         * 伪造消息会绕开 trace 与压缩逻辑，看起来省事，实际后患更多。
         */
        const okCount = r.details.filter((d) => d.ok).length;
        const outcome: AgentsOutcome = {
          shape: r.shape?.kind ?? "multi-agent",
          topology: r.topology,
          okCount,
          total: r.details.length,
          details: r.details.map((d) => ({ title: d.title, ok: d.ok })),
          unfinished: r.unfinished,
          ...(r.shape?.costFactor ? { costFactor: r.shape.costFactor } : {}),
          ...(r.shape?.reason ? { reason: r.shape.reason } : {}),
          /**
           * 只给**磁盘上真实存在**的产物路径。
           * 不给 agent-outputs 里的 worker 全文：那是过程记录，
           * 模型该看的是产物本身（它要核对也能自己 read）。
           */
          ...(r.details.length > 0 ? { outputPaths: collectOutputPaths(r) } : {}),
        };
        await rt.send(`${withFiles}\n\n${buildModeBlock("agents", outcome)}`);
      } catch (e) {
        notify(`多 Agent 失败：${(e as Error).message}`);
      } finally {
        setAgentsBusy(false);
      }
      return;
    }

    await rt.send(mode === "graph" ? `${withFiles}\n\n${buildModeBlock("graph")}` : withFiles);
  };

  /**
   * 队列自动发送。
   *
   * ## 为什么用 ref 转发 `send`
   *
   * `send` 是普通函数（不是 useCallback），每次渲染都是新实例。
   * effect 依赖它会导致"每次渲染都跑一遍"，所以把最新实例存进 ref，
   * effect 只依赖真正需要的信号（streaming / aborted / queue）。
   *
   * ## 为什么延迟一拍
   *
   * 本轮刚结束时 `rt.streaming` 从 true 变 false，但 `rt.blocks` 的收尾
   * 更新可能还在同一批 setState 里。立刻发会让新一轮的 user 块插在
   * 上一轮答案之前。让出一拍，等 React 提交完这批更新。
   */
  const sendRef = useRef(send);
  sendRef.current = send;

  useEffect(() => {
    const busy = rt.streaming || (mode === "agents" && agentsBusy);
    if (busy) {
      sawStreamingRef.current = true;
      return;
    }
    if (!sawStreamingRef.current) return;
    if (!shouldAutoSend({
      streaming: false,
      /** 插话项已交给 SDK，绝不能再由本队列发一遍。 */
      queueLength: sendableCount(queue),
      aborted: rt.aborted,
    })) return;

    const t = window.setTimeout(() => {
      const { next, rest } = takeNext(queue);
      if (!next) return;
      setQueue(rest);
      void sendRef.current(next.text);
    }, 0);
    return () => window.clearTimeout(t);
  }, [rt.streaming, rt.aborted, queue, mode, agentsBusy]);

  /**
   * SDK 队列快照 → 本地「待送达」项的终态。
   *
   * 只认主进程发来的 resolved，不用计时器猜"过了几秒应该到了"。
   * 已送达项从队列移除（消息流里会出现用户气泡）；撤回项同样移除，
   * 原文由 stop / clearSteers 填回输入框，不再占对话框。
   */
  useEffect(() => {
    const ev = rt.queueEvent;
    if (!ev || ev.resolved.length === 0) return;
    setQueue((q) => reconcileSteerQueue(q, ev.resolved));
  }, [rt.queueEvent]);

  /** 撤回的插话原文填回输入框，且不能覆盖用户正在写的东西。 */
  const restoreToPrompt = (texts: string[]) => {
    if (texts.length === 0) return;
    const joined = texts.join("\n");
    const next = prompt.trim() ? `${prompt.trim()}\n${joined}` : joined;
    setPrompt(next);
    saveDraft(activeConvId, next);
  };

  const markSteerCancelled = (texts: string[]) => {
    if (texts.length === 0) return;
    setQueue((q) => reconcileSteerQueue(
      q,
      texts.map((text) => ({ text, outcome: "cancelled" as const })),
    ));
  };

  /** 停止本轮：同时把 SDK 里残留的插话取回来，杜绝下一轮的幽灵消息。 */
  const stop = async () => {
    const restored = await rt.abort();
    markSteerCancelled(restored);
    restoreToPrompt(restored);
    if (restored.length > 0) notify(`已撤回 ${restored.length} 条未送达插话，内容已填回输入框`);
  };

  /**
   * 编辑一条还没送达的插话。
   *
   * SDK 没有「改一条」：先整队取出，把点中的那条填回输入框，
   * 其余按原顺序送回。不这样做，改完重发会和旧句一起进模型。
   */
  const editSteer = async (id: string) => {
    const drained = await rt.clearSteer();
    const plan = planSteerEdit(queue, id, drained);
    if (!plan) {
      if (drained.length > 0) {
        markSteerCancelled(drained);
        restoreToPrompt(drained);
        notify("这条插话已经不在队列里，未送达内容已填回输入框");
      }
      return;
    }
    markSteerCancelled([plan.target.text]);
    /**
     * 闭包里的 queue 还含被编辑项。循环里必须用累加结果入队，
     * 否则第二条送回时会拿旧数组覆盖第一条。
     */
    let carrying = queue.filter((m) => m.id !== id);
    const failed: string[] = [];
    for (const text of plan.rest) {
      const again = await rt.steer(text);
      if (!again.ok) {
        failed.push(text);
        continue;
      }
      const staged = enqueueSteer(carrying, text, `s-${Date.now()}-${carrying.length}`, Date.now());
      if (staged.ok) carrying = staged.queue;
    }
    if (failed.length > 0) {
      /**
       * 其余句子送不回去时，不能只留下被编辑的那条。
       * 把失败的原文和目标一起填回输入框，队列里不再假装它们还在。
       */
      setQueue(carrying);
      const next = [plan.target.text, ...failed, prompt.trim()].filter(Boolean).join("\n");
      setPrompt(next);
      saveDraft(activeConvId, next);
      taRef.current?.focus();
      notify("部分插话未能送回队列，已一并填回输入框");
      return;
    }
    setQueue(carrying);
    const next = prompt.trim() ? `${plan.target.text}\n${prompt.trim()}` : plan.target.text;
    setPrompt(next);
    saveDraft(activeConvId, next);
    taRef.current?.focus();
    notify("已取回这条插话，改完再发送");
  };

  /** 只撤回插话、不停当前轮（对齐 WorkBuddy 队列项可撤销）。 */
  const clearSteers = async () => {
    const restored = await rt.clearSteer();
    markSteerCancelled(restored);
    restoreToPrompt(restored);
    notify(restored.length > 0
      ? `已撤回 ${restored.length} 条未送达插话，内容已填回输入框`
      : "当前没有待送达的插话");
  };

  /** 选文件：走主进程对话框（拿绝对路径），比 <input type=file> 更可靠。 */
  const pickAttachment = async () => {
    const picked = await rt.chooseFiles();
    if (picked.length) setAttachments((prev) => [...new Set([...prev, ...picked])]);
  };

  /**
   * 拖进来的文件 → 附件。
   *
   * ## 为什么不能只靠输入框上的 onDrop
   *
   * 用户拖文件时是朝"整个窗口"扔的，不会精确瞄准输入框那一条。原来只有
   * `.composer-wrap` 上有 onDrop，扔到消息区 / 侧栏 / 标题栏就什么都没
   * 发生（Electron 里还可能把文件当导航目标，界面被替换成那个文件）。
   * 所以外层 `.chat-page` 也挂一套，落地行为完全一致。
   *
   * ## 为什么拿不到路径要出声
   *
   * 静默失败最坑人。以前拖进来没反应，用户只会以为"拖拽不支持"。
   * 现在拿不到路径（比如从浏览器里拖出来的、没有磁盘落地的对象）会明确
   * 告知，并指路「附加文件」按钮 —— 至少用户知道发生了什么。
   */
  const dropFiles = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);

    const files = Array.from(e.dataTransfer?.files ?? []);
    if (!files.length) {
      /* 拖的是选中的文字、或者别的非文件内容：不接管 */
      return;
    }

    /* 原始（未去重）路径：目录标记必须按这个顺序对齐，见 dirFlagsFromItems */
    const raw = filePathOfMany(files);
    const paths = pathsFromFiles(files);
    if (paths.length) {
      setAttachments((prev) => [...new Set([...prev, ...paths])]);
      /*
       * 目录标记：用 raw（与 dataTransfer.files 同序）对齐 flags，再取
       * 命中的路径。params 个数对不上时 flags 为空，不标 —— 只影响给
       * 模型的提示语，附件本身照常加上。
       */
      const flags = dirFlagsFromItems(e.dataTransfer?.items, files.length);
      if (flags.length === raw.length) {
        const dirs = raw.filter((p, i) => p && flags[i]);
        if (dirs.length) setDirAttachments((prev) => [...new Set([...prev, ...dirs])]);
      }
      return;
    }
    notify("没拿到文件的本地路径（可能不是磁盘上的文件）。可以点「+ → 附加文件」选择");
  };

  const ctxPercent = rt.snapshot?.context?.percent ?? rt.ctx?.percent ?? null;
  const trustLabel = rt.trust === "partial" ? "部分信任" : "完全信任";
  const activePreset = rt.settings?.agents.find((a) => a.id === rt.activePresetId);

  /**
   * `/expert` 的解析与执行。三态：
   *   · 无参   → 列出全部专家（附当前标记），提示可用 @ 或 /expert <名字>
   *   · 名字/id → 前缀匹配，唯一命中即切换（applyPreset），0 或多命中给提示
   *   · coding → 回到底座（所有专家的编码与工具能力都继承它）
   */
  const resolveExpertSwitch = (target: string | null): string => {
    const agents = rt.settings?.agents ?? [];
    if (!target) {
      const lines = agents.map((a) => `${a.id === rt.activePresetId ? "▸" : " "} ${a.name}${a.id === "coding" ? "（底座）" : ""}：${a.desc || "（无说明）"}`);
      return `可用专家：\n${lines.join("\n")}\n\n用 /expert <名字> 切换，或在输入框 @ 后选择。`;
    }
    const lower = target.toLowerCase();
    const hits = agents.filter((a) => a.id === lower || a.name === target || a.name.toLowerCase().startsWith(lower));
    if (hits.length === 0) {
      return `没有叫「${target}」的专家。可用：${agents.map((a) => a.name).join("、")}`;
    }
    if (hits.length > 1) {
      return `「${target}」命中多个专家：${hits.map((a) => a.name).join("、")}。请用更完整的名字。`;
    }
    const hit = hits[0];
    if (hit.id === rt.activePresetId) return `已在「${hit.name}」上。`;
    void (async () => {
      const r = await rt.applyPreset(hit);
      notify(r.ok
        ? r.trust === "full"
          ? `已切换到「${hit.name}」${hit.id === "coding" ? "（底座）" : ""}：${r.activeTools.length} 个工具 · 完全信任`
          : `已切换到「${hit.name}」：${r.activeTools.length} 个工具 · 部分信任`
        : `切换失败：${r.error}`);
    })();
    return `正在切换到「${hit.name}」…`;
  };

  /**
   * 工具数显示**以 runtime 快照为准**，预设定义只作回落。
   *
   * 曾经的坑：这里直接显示 `activePreset.tools.length`（settings 侧的
   * 预设定义），把"意图"当成了"结果"—— runtime 真实 active 是 6 个时
   * 界面也写 9，排查"切换预设不生效"时直接被界面带偏。快照里的
   * `tools[].active` 是 setActiveTools 从 SDK 读回的真实状态。
   */
  const snapshotActiveToolCount = (rt.snapshot?.tools ?? []).filter((t) => t.active).length;
  const activeToolCount = snapshotActiveToolCount > 0 ? snapshotActiveToolCount : activePreset?.tools.length ?? 0;

  const composer = (
    <div
      className={`composer-wrap ${dragging ? "dragging" : ""}`}
      /*
       * onDragOver 必须 preventDefault，否则浏览器不认这里是投放目标，
       * drop 事件根本不会来（这是 HTML5 拖拽的既定行为，不是 bug）。
       *
       * onDragLeave 用 relatedTarget 判断：拖过输入框里的子元素（按钮、
       * 文本域）也会触发 dragleave，原来无条件 setDragging(false) 会让
       * 虚线框一路闪。只有真的离开整个容器才收起。
       */
      onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setDragging(true); }}
      onDragEnter={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={(e) => {
        const next = e.relatedTarget as Node | null;
        if (next && e.currentTarget.contains(next)) return;
        setDragging(false);
      }}
      onDrop={dropFiles}
    >
      {composer3.pop}
      {/*
        目标编辑器（goal 模式）。

        分工：**主输入框写目标，这里写"怎么算达成"**。不把目标也做成
        一个输入框——两个框放同一段话必然打架，用户不知道该写哪个。

        为什么标准可以为空时不禁用发送、而是发的时候告知：
        空标准发出去只是一次普通对话，用户却以为在跑目标模式。
      */}
      {mode === "goal" && (
        <div className="goal-editor" aria-label="验收标准编辑">
          <div className="ge-head">
            <Target size={12} />
            <b>验收标准</b>
            <span className="ge-hint">主输入框写目标，这里写怎么算达成 · 至少一条</span>
            <button className="ge-add" onClick={() => setGoalCriteria((p) => [...p, { text: "" }])}>+ 添加</button>
          </div>
          <ol className="ge-list">
            {goalCriteria.map((c, i) => (
              <li key={i}>
                <input
                  className="ge-input"
                  value={typeof c === "string" ? c : c.text}
                  placeholder={`标准 ${i + 1}`}
                  aria-label={`验收标准 ${i + 1}`}
                  onChange={(e) => {
                    const value = e.target.value;
                    goalCriteriaRef.current = goalCriteriaRef.current.map((x, j) =>
                      j === i ? { text: value, check: typeof x === "string" ? undefined : x.check } : x,
                    );
                    setGoalCriteria(goalCriteriaRef.current);
                  }}
                />
                <input
                  className="ge-input ge-check"
                  value={typeof c === "string" ? "" : c.check ?? ""}
                  placeholder="验证命令，可空（退出码 0 = 达标）"
                  aria-label={`标准 ${i + 1} 的验证命令`}
                  onChange={(e) => {
                    const value = e.target.value;
                    goalCriteriaRef.current = goalCriteriaRef.current.map((x, j) =>
                      j === i ? { text: typeof x === "string" ? x : x.text, check: value || undefined } : x,
                    );
                    setGoalCriteria(goalCriteriaRef.current);
                  }}
                />
                <button
                  className="ge-del"
                  title="删除这一条"
                  onClick={() => setGoalCriteria((p) => p.filter((_, j) => j !== i))}
                >
                  <X size={11} />
                </button>
              </li>
            ))}
            {goalCriteria.length === 0 && (
              <li className="ge-empty">还没有标准——没有标准的目标只是普通对话</li>
            )}
          </ol>
        </div>
      )}
      {/*
        计划清单（plan 模式）。

        ## 为什么钉在输入框上方而不是塞进对话流

        对话流是"发生过什么"的记录，只往下长。计划是"要去哪"的导航，
        需要**一直在视野里**。混进对话流的话，跑到第 5 步时计划已经
        被顶上去十几屏，用户又得往上翻 —— 那正是它想解决的问题。

        ## 为什么默认展开

        它就是用来"一眼看到进度"的。收起来的清单等于没有。
      */}
      {/*
        会话内任务清单（任意模式，模型用 task_list 工具维护）。

        与上面的计划清单不同：那份是从计划正文里抽出、人手勾选；
        这份的每一项状态都来自模型的真实工具调用，所以进行中的项
        可以转圈、完成的项可以打勾，而不是用户自己记。
      */}
      {/*
        任务卡不再画在 composer 文档流里。
        以前它和输入框挤在同一列，8 条清单直接把消息区顶矮，
        白底还盖住消息流底部的「正在处理」。
        现在由外层 TaskFloat 绝对定位到输入框上沿，向上长。
      */}
      {planSteps.length > 0 ? (
        <div className="plan-dock" aria-label="计划清单">
          <div className="pd-head">
            <ListChecks size={12} />
            <b>计划</b>
            <span className="pd-prog">{planSummary(planSteps).label}</span>
          </div>
          <ol className="pd-list">
            {planSteps.map((s) => (
              <li key={s.key}>
                <label className={s.done ? "done" : ""}>
                  <input
                    type="checkbox"
                    checked={s.done}
                    onChange={() => togglePlanStep(s.key)}
                    aria-label={s.text}
                  />
                  <span className="pd-text">{s.text}</span>
                </label>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {/*
        验收跟踪（goal 模式，发送过目标后出现）。

        ## 为什么勾选框可以手动改

        智能体的自评是参考不是判决——它说 [x] 可能虚报，说"待定"只是
        没按格式说话。用户是最终裁判，勾选框必须能覆盖。

        ## 为什么"待定"要显示"？"而不是藏起来

        待定是**信息**：它告诉用户"这条智能体没给结论，你得自己看"。
        混进未达标里会让用户以为智能体汇报了失败。
      */}
      {sentGoal && goalStatuses.length > 0 ? (
        <div className="plan-dock goal-dock" aria-label="验收标准跟踪">
          <div className="pd-head">
            <Target size={12} />
            <b>验收</b>
            <span className="pd-prog">
              {goalProg.met}/{goalProg.total} 已达标
              {goalProg.pending > 0 && ` · ${goalProg.pending} 待定`}
              {goalProg.errored > 0 && ` · ${goalProg.errored} 验不了`}
            </span>
          </div>
          <ol className="pd-list">
            {sentGoal.criteria.map((c, i) => {
              const key = criterionKey(i);
              const text = c.text;
              const hasCheck = !!c.check;
              const st = goalStatuses[i];
              const checked = key in goalOverrides ? goalOverrides[key] : st === "met";
              return (
                <li key={key}>
                  <label className={checked ? "done" : ""}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => setGoalOverrides((p) => ({ ...p, [key]: !checked }))}
                      aria-label={text}
                    />
                    <span className="pd-text">{text}</span>
                    {hasCheck && st === "running" && (
                      <em className="gd-run" title="宿主正在执行验证命令">在验…</em>
                    )}
                    {hasCheck && st === "errored" && !(key in goalOverrides) && (
                      <em
                        className="gd-q"
                        title={checkResults[key]?.reason ?? "验证命令没能执行"}
                      >
                        验不了
                      </em>
                    )}
                    {hasCheck && checkResults[key] && st !== "errored" && !(key in goalOverrides) && (
                      <em
                        className="gd-exit"
                        title={`验证命令：${c.check}\n${checkResults[key]?.reason ?? ""}`}
                      >
                        exit {checkResults[key]?.exitCode}
                      </em>
                    )}
                    {!hasCheck && st === "unknown" && !(key in goalOverrides) && (
                      <em className="gd-q" title="智能体未对这条给出结论，待你确认">?</em>
                    )}
                  </label>
                </li>
              );
            })}
          </ol>
        </div>
      ) : null}
      {/*
        队列面板。
        放在输入框**上方**：它表达的是"这些已经交出去了，正在等"，
        所以要在输入区之上而不是混进输入区。每条可单独撤销 ——
        排队之后改主意很常见（"我刚才那句不必问了"）。
      */}
      {pendingSteerCount + laterQueueCount > 0 ? (
        <div className="queue-panel" aria-label="待发送队列">
          <div className="qp-head">
            <Clock3 size={12} />
            {pendingSteerCount > 0 ? (
              <><b>{pendingSteerCount}</b> 条补充待送达 · 当前任务继续，这一批工具结束后送达并接着跑</>
            ) : null}
            {pendingSteerCount > 0 && laterQueueCount > 0 ? <span> · </span> : null}
            {laterQueueCount > 0 ? (
              <><b>{laterQueueCount}</b> 条排队中 · 本轮结束后自动发出</>
            ) : null}
            <span className="qp-max">（上限 {MAX_QUEUE}）</span>
            {pendingSteerCount > 0 ? (
              <button className="qp-clear" title="撤回全部未送达插话，内容填回输入框"
                onClick={() => void clearSteers()}>撤回插话</button>
            ) : null}
          </div>
          <ul className="qp-list">
            {queue.map((m) => (
              <li key={m.id}>
                <span className="qp-age">
                  {m.delivery === "steer"
                    ? steerAgeLabel(m.queuedAt, Date.now())
                    : queueAgeLabel(m.queuedAt, Date.now())}
                </span>
                <span className="qp-state">
                  {m.delivery === "steer" ? "插话" : "排队"}
                </span>
                <span className="qp-text">{m.text}</span>
                {m.delivery === "steer" ? (
                  <button
                    className="qp-edit"
                    title="取回这条插话到输入框，改完再发送"
                    aria-label={`编辑插话：${m.text.slice(0, 20)}`}
                    onClick={() => void editSteer(m.id)}
                  >
                    <Pencil size={11} />
                  </button>
                ) : null}
                {m.delivery !== "steer" ? (
                  <button
                    className="qp-del"
                    title="撤销这一条"
                    aria-label={`撤销：${m.text.slice(0, 20)}`}
                    onClick={() => setQueue((q) => dequeue(q, m.id))}
                  >
                    <X size={11} />
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {/*
        移除附件时必须同时清掉目录标记。只 filter attachments 会留下孤儿标记：
        用户删掉目录 D、之后又拖入一个同路径的普通文件时，dirAttachments 仍命中，
        模型会被要求先 ls 一个文件。
      */}
      <AttachmentBar
        files={attachments}
        dirs={dirAttachments}
        onOpen={onOpenFile}
        onRemove={(f) => {
          setAttachments((p) => p.filter((x) => x !== f));
          setDirAttachments((p) => p.filter((x) => x !== f));
        }}
      />
      <div className="composer">
        <textarea
          ref={taRef}
          value={prompt}
          onChange={(e) => { setPrompt(e.target.value); composer3.recompute(e.target.value, e.target.selectionStart ?? 0); }}
          onKeyDown={(e) => {
            // 弹层优先消费（上下选择 / Tab 补全 / Esc 关闭 / ! 执行）
            if (composer3.onKeyDown(e)) return;
            /**
             * ★ 输入法组字期间的 Enter 绝不能当发送。
             *
             * 中文/日文输入法选字时按 Enter 是"确认候选词"，此时
             * `isComposing === true`（或 keyCode 229）。不拦的话，用户
             * 打"doc"选中文候选的瞬间消息就发出去了 —— 内容还是半截拼音。
             * 这是中文用户最痛的一类 bug，必须两条判据都挡：
             *   · e.nativeEvent.isComposing（现代浏览器）
             *   · keyCode === 229（部分 IME / macOS 老版本只给这个）
             */
            const composing = e.nativeEvent.isComposing || e.keyCode === 229;
            if (composing) return;

            // Esc：执行中则中止本轮（弹层已在上面的 onKeyDown 里优先消费）
            if (e.key === "Escape" && rt.streaming) {
              e.preventDefault();
              void stop();
              return;
            }

            /**
             * ↑ / ↓ 调输入历史。
             *
             * ## 只在光标处于边界时响应（这条最关键）
             *
             * 多行输入里，光标在中间按 ↑ 应该是**移动光标**。只有已经在
             * 第一行行首（↑ 无处可去）时，才解释成"取上一条"。
             * 不守这条的话，用户想上下移动光标会突然变成换掉整段内容，
             * 他会以为输入框坏了。
             *
             * 同理 ↓ 只在最后一行行尾。候选弹层优先（上面已 return）——
             * 那里 ↑↓ 是用来选候选的，不能同时取历史。
             */
            const ta = e.currentTarget;
            if (e.key === "ArrowUp" && !e.shiftKey && !e.altKey && !e.metaKey) {
              if (atFirstLineStart(prompt, ta.selectionStart ?? 0)) {
                const r = goOlder(historyRef.current, historyCursor, prompt);
                if (r) {
                  e.preventDefault();
                  setHistoryCursor(r.cursor);
                  setPrompt(r.text);
                  window.setTimeout(() => {
                    ta.setSelectionRange(r.text.length, r.text.length);
                  }, 0);
                  return;
                }
              }
            }
            if (e.key === "ArrowDown" && !e.shiftKey && !e.altKey && !e.metaKey) {
              if (historyCursor.pos >= 0 && atLastLineEnd(prompt, ta.selectionStart ?? 0)) {
                const r = goNewer(historyRef.current, historyCursor);
                if (r) {
                  e.preventDefault();
                  setHistoryCursor(r.cursor);
                  setPrompt(r.text);
                  window.setTimeout(() => {
                    ta.setSelectionRange(r.text.length, r.text.length);
                  }, 0);
                  return;
                }
              }
            }

            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          onPaste={(e) => {
            /**
             * ## 粘贴：图片必须先落盘
             *
             * 从访达复制文件粘贴过来时，剪贴板里带的是**有磁盘落地的**文件，
             * 能拿到路径，直接当附件；但**截图粘贴的图片没有路径** —— 它只是
             * 内存里的 Blob。原来的写法把它 filter 掉了：用户粘了张截图，
             * 输入框毫无反应（静默失败，最容易让人以为程序坏了）。
             *
             * 现在：有路径的直接当文件；没路径但是图片的，交给主进程写到
             * 会话目录，拿回真实路径再作附件。模型工具只认路径，落盘是必须
             * 的一步 —— 也顺带让 read 能读、路径守卫生效。
             */
            const files = Array.from(e.clipboardData.files ?? []);
            if (!files.length) return;

            /**
             * 路径一次批量取回（`filePathOf` 现在走 preload 的 webUtils，
             * 不再读已被移除的 `File.path`）。顺序与 files 一一对应。
             */
            const paths = pathsFromFiles(files);

            const planned = files.map((f, i) => {
              const path = paths[i] ?? "";
              return {
                file: f,
                path,
                kind: classifyPaste({ mime: f.type, hasPath: Boolean(path), size: f.size }),
              };
            });

            const withPath = planned.filter((p) => p.path).map((p) => p.path);
            const toSave = planned.filter((p) => p.kind.kind === "image");
            const rejects = planned
              .map((p) => (p.kind.kind === "reject" ? p.kind.reason : ""))
              .filter(Boolean);

            if (!withPath.length && !toSave.length) {
              /* 没有可附加的东西：交给浏览器默认行为处理纯文本粘贴 */
              if (rejects.length) {
                e.preventDefault();
                notify(rejects[0]);
              }
              return;
            }

            e.preventDefault();
            if (withPath.length) {
              setAttachments((p) => [...new Set([...p, ...withPath])]);
            }

            /* 逐个落盘（index 用来区分同一毫秒内的多张） */
            void (async () => {
              const saved: string[] = [];
              for (let i = 0; i < toSave.length; i += 1) {
                const item = toSave[i];
                if (item.kind.kind !== "image") continue;
                try {
                  const buf = new Uint8Array(await item.file.arrayBuffer());
                  const r = await rt.savePastedImage(
                    pastedImageName(Date.now(), item.kind.ext, i),
                    buf,
                  );
                  if (r.ok && r.path) saved.push(r.path);
                  else if (r.error) rejects.push(r.error);
                } catch (err) {
                  rejects.push(`保存图片失败：${err instanceof Error ? err.message : String(err)}`);
                }
              }
              if (saved.length) setAttachments((p) => [...new Set([...p, ...saved])]);
              if (rejects.length) notify(rejects.join("；"));
            })();
          }}
          placeholder={isHome ? "告诉我你想做什么…　@ 引用文件　/ 使用技能　! 执行 shell" : "继续对话…（Enter 发送，Shift+Enter 换行）"}
          rows={isHome ? 3 : 2}
          className="composer-input"
        />
        <div className="composer-footer">
          <div className="composer-tools">
            <PlusMenu
              rt={rt}
              notify={notify}
              onPickFiles={() => void pickAttachment()}
              mode={mode}
              onModeChange={changeMode}
              topology={topology}
              onTopologyChange={setTopology}
              onInsertSkill={(name) => {
                /* 与 `/` 前缀一致：技能以 `/名字` 的形式进输入框，光标落在后面 */
                const next = prompt.trim() ? `${prompt.trimEnd()}\n/${name} ` : `/${name} `;
                setPrompt(next);
                setCtxOpen(false);
                window.setTimeout(() => {
                  taRef.current?.focus();
                  taRef.current?.setSelectionRange(next.length, next.length);
                }, 0);
              }}
            />
            <button onClick={() => setTrustOpen(!trustOpen)}>
              <ShieldCheck size={15} />{trustLabel}<ChevronDown size={13} />
            </button>
            {shellOut && <span className="shell-running"><SquareTerminal size={13} /> 执行中…</span>}
            <BackgroundTasks notify={notify} onRunning={setBgRunning} />
            {/*
              模式徽标：切到非默认模式时必须**持续可见**。
              只看 `+` 菜单里的小字说明不够 —— 用户按发送时眼睛在输入框上，
              看不到徽标就会「忘了自己在多 Agent 模式」而多花 10 倍时间。
            */}
            {mode !== "chat" && (
              <span className={`mode-badge ${mode}`} title={`当前模式：${modeMeta(mode).label}`}>
                {mode === "plan" ? <ListChecks size={12} /> : mode === "goal" ? <Target size={12} /> : mode === "graph" ? <GitBranch size={12} /> : <Network size={12} />}
                {modeMeta(mode).label}
                {mode === "agents" && (
                  <em>{topology ? TOPOLOGY_META.find((t) => t.id === topology)?.label : "自动"}</em>
                )}
                {agentsBusy && <em>执行中</em>}
              </span>
            )}
          </div>
          <div className="composer-right">
            <ModelPicker rt={rt} notify={notify} onOpenSettings={onOpenSettings} />
            <button className="ctx-chip as-btn" onClick={() => setCtxOpen(!ctxOpen)}
              title="查看上下文用量与分布">
              <span className="ctx-ring" style={ringStyle(ctxPercent)} />
              ctx {ctxPercent != null ? `${Math.round(ctxPercent)}%` : "—"}
            </button>
            {/*
              ★ 发送键 / 停止键**同位置切换**（对齐 WorkBuddy / Claude）。
              
              之前"中止"是左侧工具条里的一个文字按钮，离发送键很远：
              用户在输出中想停，眼睛盯着底部发送区去找，找不到 —— 实测反馈
              "打断按钮不在发送的位置上"。
              
              现在改成同一个圆形位：
                · 空闲 → 蓝色发送键
                · 输出中 → 同一个位置变成停止键（红色方块图标）
              位置恒定，肌肉记忆不用重建；红色 + 图标形态差异保证不会误点。
            */}
            {/*
              流式中主位仍是停止键。旁边的提交键看当前模式：
              对话模式是插进本轮；带附件或计划/目标/多 Agent 才排队。
            */}
            {rt.streaming || (mode === "agents" && agentsBusy) ? (
              <>
                {prompt.trim() ? (
                  <button
                    className="queue-button"
                    title={
                      mode === "chat" && attachments.length === 0 && steerMode === "steer"
                        ? "插入当前这一轮，本轮工具结束后送达"
                        : `排队（第 ${laterQueueCount + 1} 条），本轮结束后自动发出`
                    }
                    aria-label={mode === "chat" && attachments.length === 0 && steerMode === "steer" ? "插入当前轮" : "排队发送"}
                    onClick={() => void send()}
                  >
                    {mode === "chat" && attachments.length === 0 && steerMode === "steer" ? <Send size={15} /> : <Clock3 size={15} />}
                  </button>
                ) : null}
                {mode === "agents" && agentsBusy && !rt.streaming ? (
                  <span className="send-button stop" title="多 Agent 执行中，当前不能中途停止" aria-label="执行中">
                    <Loader2 size={16} className="spin" />
                  </span>
                ) : (
                  <button className="send-button stop" title="中止本轮执行（Esc）"
                    onClick={() => void stop()} aria-label="中止">
                    <Square size={16} fill="currentColor" />
                  </button>
                )}
              </>
            ) : (
              <button className="send-button" title="发送" onClick={() => void send()} aria-label="发送">
                <Send size={17} />
              </button>
            )}
          </div>
        </div>
      </div>
      {/*
        工作空间条：贴在输入卡片**正下方**的通栏（对齐 WorkBuddy），
        不是悬浮的独立按钮。放在 composer-wrap 内部才贴得住 ——
        放外面会被 composer-wrap 的下边距隔开一条缝。
        只在首页出现；对话中不渲染。
      */}
      {isHome ? children : null}
      {trustOpen && (
        <TrustPopover
          trust={rt.trust}
          onPick={(t) => { void rt.setTrust(t); setTrustOpen(false); }}
          onClose={() => setTrustOpen(false)}
        />
      )}
      {/* 上下文详情：点 chip 打开，看清楚再决定压不压 */}
      {ctxOpen && <ContextPopover rt={rt} notify={notify} onClose={() => setCtxOpen(false)} />}
    </div>
  );

  /**
   * 整个对话页都是投放区。
   *
   * ## 为什么不能只挂在输入框上
   *
   * 用户拖文件时是朝"窗口"扔的，不会瞄准输入框那条窄带。只挂 composer
   * 时，扔到消息区/标题栏就完全没反应 —— 而且 Chromium 的默认行为会把
   * 这个文件当导航目标，整个界面被替换成该文件的内容（PDF/图片/视频
   * 尤其明显），用户以为 Cortex 崩了。
   *
   * 所以：外层统一 preventDefault + 走同一条 dropFiles，任何位置落点
   * 都等价于"加到输入框附件"。
   */
  const pageDnd = {
    onDragOver: (e: React.DragEvent) => {
      /* 只有拖文件才接管；拖选中文字时保持原生行为 */
      if (!e.dataTransfer?.types?.includes("Files")) return;
      e.preventDefault();
      e.stopPropagation();
      setDragging(true);
    },
    onDragEnter: (e: React.DragEvent) => {
      if (!e.dataTransfer?.types?.includes("Files")) return;
      e.preventDefault();
      setDragging(true);
    },
    /**
     * 拖出窗口要收起提示。
     *
     * 不补这一条的话，把文件拖进窗口又拖出去（改主意了）时，虚线框会
     * **一直留在界面上** —— 用户会以为还处在"等待投放"状态。用
     * relatedTarget 判空：只有真的离开整个容器才收。
     */
    onDragLeave: (e: React.DragEvent) => {
      const next = e.relatedTarget as Node | null;
      if (next && e.currentTarget.contains(next)) return;
      setDragging(false);
    },
    onDrop: dropFiles,
  };

  /**
   * 回退菜单节点 —— **必须在两个 return 里都挂**。
   *
   * ## 为什么抽成变量（踩过的坑）
   *
   * 这个组件有两条渲染路径：`isHome`（空会话欢迎页）走一个提前 `return`，
   * 有对话时走另一个。我最初只挂在了后者，于是**在首页按 `/rewind`
   * 什么都不出现** —— 而首页恰恰是最常见的场景（刚打开就想回退上一次）。
   *
   * 更隐蔽的是门禁当时只报了"菜单不存在"，看不出是"挂错了分支"，
   * 因为两条路径的 DOM 都长得像正常页面。
   *
   * 抽成变量 + 两处挂载，就不会再漏。
   */
  const rewindMenu = rewindOpen ? (
    <RewindMenu
      items={rewindItems}
      loading={rewindLoading}
      busy={rewindBusy}
      result={rewindResult}
      onCancel={() => {
        setRewindOpen(false);
        setRewindResult(null);
      }}
      onConfirm={async (entryId, scope) => {
        setRewindBusy(true);
        setRewindResult(null);
        const out = await rt.rewind(entryId, scope, rewindItems.find((i) => i.entryId === entryId)?.codeId);
        setRewindBusy(false);
        setRewindResult(out as never);
      }}
    />
  ) : null;

  if (isHome) {
    return (
      <div className={`chat-page${dragging ? " dragging" : ""}`} {...pageDnd}>
        <div className="welcome">
          <div className="orb">
            <span className="orb-glow" aria-hidden />
            <span className="orb-shadow" aria-hidden />
            <CortexAvatar variant="welcome" />
          </div>
          <h2>你好，Cortex</h2>
          <p>
            {rt.conn === "ready"
              ? "我可以帮你完成任务，从问题解答到复杂的工作流协作。"
              : rt.conn === "unavailable"
                ? "当前在浏览器里预览，cortex只在桌面窗口中可用。"
                : rt.conn === "error"
                  ? "运行时启动失败，请看下方错误。"
                  : "正在启动cortex…"}
          </p>
          <div className="capability-row">
            {CAPABILITY_LIST.map(({ id, label }) => (
              <span key={id} title={CAPABILITY_LIST.find((c) => c.id === id)?.detail}>
                <Sparkles size={13} /> {label}
              </span>
            ))}
          </div>
        </div>

        {rt.error && (
          <div className="startup-error">
            <ShieldAlert size={16} />
            <div><b>cortex启动失败</b><span>{rt.error}</span></div>
            <button className="secondary-button" onClick={() => void rt.start()}>重试</button>
          </div>
        )}

        {/*
          首页不挂审批卡。
          点「新建任务」只是离开正在等确认的那条会话，卡必须留在那条会话里。
          归属提示由主区顶部的 confirm-banner 负责（App.tsx），
          这里再画整张卡会盖住欢迎页（2026-11-13）。
          任务圆同理：那是上一条会话的清单，不能跟到空白首页。
        */}

        {composer}

        <div className="suggestions">
          <div className="section-title">你可以试试 <span>点击直接发送</span></div>
          <div className="suggestion-grid">
            {SUGGESTIONS.map(({ icon: Icon, tone, title, sub }) => (
              <button className="suggestion-card" key={title} onClick={() => void send(title)}>
                <span className={`suggest-icon ${tone}`}><Icon size={18} /></span>
                <div><b>{title}</b><small>{sub}</small></div>
              </button>
            ))}
          </div>
        </div>

        {activePreset && (
          <div className="preset-hint">
            <Bot size={14} />
            当前配置「{activePreset.name}」{activePreset.id !== "coding" ? "（基于 Cortex 编码底座）" : "（底座）"}：{activeToolCount} 个工具 · {trustLabel} · @ 或 /expert 可切换
          </div>
        )}
        {/* 首页也要挂：空会话时按 /rewind 是最常见的场景 */}
        {rewindMenu}
      </div>
    );
  }

  return (
    <div className={`chat-page conversation-page${dragging ? " dragging" : ""}${traceViewConvId ? " trace-mode" : ""}`} {...pageDnd}>
      {/*
        P1-6 拖拽把手：放在对话区右缘，拖拽调整阅读列宽度（双击恢复撑满）。
        绝对定位于对话页右缘，不随消息滚动；与右上角的搜索开关（right:14px）
        错开，不冲突。
      */}
      <div
        className="conv-width-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整对话阅读宽度"
        title="拖拽调整阅读宽度（双击恢复撑满）"
        onPointerDown={onWidthDown}
        onPointerMove={onWidthMove}
        onPointerUp={onWidthUp}
        onPointerCancel={onWidthUp}
        onDoubleClick={resetWidth}
      />
      {/*
        会话内搜索面板。⌘F 打开。

        放在对话区**上方**而不是悬浮在中间：结果列表要高，悬浮会盖住
        正在看的消息，而用户搜索时恰恰需要一边看结果一边看上下文。
      */}
      {searchOpen ? (
        <div className="chat-search">
          <div className="cs-bar">
            <Search size={13} />
            <input
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="在这个会话里找一句话、一条命令、一段报错…"
              aria-label="会话内搜索"
            />
            {searchQuery.trim() ? (
              <span className="cs-count">
                {searchHits.length >= 50 ? "50+" : searchHits.length} 处
              </span>
            ) : null}
            <label className="cs-opt" title="思考正文是草稿，默认不搜（噪音大）">
              <input
                type="checkbox"
                checked={searchIncludeThinking}
                onChange={(e) => setSearchIncludeThinking(e.target.checked)}
              />
              含思考
            </label>
            <button
              className="cs-close"
              aria-label="关闭搜索"
              onClick={() => { setSearchOpen(false); setSearchQuery(""); }}
            >
              <X size={13} />
            </button>
          </div>

          {searchQuery.trim() ? (
            searchHits.length === 0 ? (
              <div className="cs-empty">没找到。试试更短的关键词{searchIncludeThinking ? "" : "，或打开「含思考」"}。</div>
            ) : (
              <ul className="cs-hits">
                {searchHits.map((h) => (
                  <li key={h.key}>
                    <button onClick={() => jumpToHit(h)} title="跳到这处">
                      <span className={`cs-where ${h.where}`}>{HIT_WHERE_LABEL[h.where]}</span>
                      <span className="cs-snippet">
                        {h.snippet.slice(0, h.matchStart)}
                        <mark>{h.snippet.slice(h.matchStart, h.matchStart + h.matchLength)}</mark>
                        {h.snippet.slice(h.matchStart + h.matchLength)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </div>
      ) : (
        <button
          className="chat-search-toggle"
          title="在这个会话里搜索（⌘F）"
          aria-label="搜索这个会话"
          onClick={() => setSearchOpen(true)}
        >
          <Search size={13} />
        </button>
      )}
      {/*
        会话树 / 任务 / 工作区。
        它们描述的是**当前这一次对话**，不是和「新建任务」并列的功能，
        所以不进主导航。搜索打开时让位，避免和搜索面板叠在同一行。
      */}
      {!searchOpen && (
        <div className="conv-tools">
          <button
            className={drawer === "tree" ? "on" : ""}
            title="这个会话的 fork 点"
            aria-pressed={drawer === "tree"}
            onClick={() => toggleDrawer("tree")}
          >
            <GitBranch size={13} /> 会话树
          </button>
          <button
            className={drawer === "tasks" ? "on" : ""}
            title="把这次对话里的提问列成表，并看证据链"
            aria-pressed={drawer === "tasks"}
            onClick={() => toggleDrawer("tasks")}
          >
            <ListChecks size={13} /> 任务
          </button>
          <button
            className={drawer === "workspace" ? "on" : ""}
            title="会话目录的文件，以及项目记忆"
            aria-pressed={drawer === "workspace"}
            onClick={() => toggleDrawer("workspace")}
          >
            <FolderOpen size={13} /> 工作区
          </button>
          {/*
            治理入口（收件箱 / 后台任务面板）：App 注入的 slot。
            放工具条流里而不是浮层——浮层硬编码 right 偏移，会跟
            这排按钮叠盖（P2 实测抓到）。
          */}
          {toolbarExtra}
        </div>
      )}
      {drawer && !searchOpen && (
        <div className="conv-drawer" data-drawer={drawer}>
          <div className="conv-drawer-bar">
            <b>{drawer === "tree" ? "会话树" : drawer === "tasks" ? "任务" : "工作区"}</b>
            <button className="icon-button" title="收起" aria-label="收起" onClick={() => setDrawer(null)}>
              <X size={14} />
            </button>
          </div>
          <div className="conv-drawer-body">
            {drawer === "tree" && <TreePage rt={rt} notify={notify} />}
            {drawer === "tasks" && <TasksPage rt={rt} notify={notify} />}
            {drawer === "workspace" && (
              <WorkspacePage rt={rt} notify={notify}>
                <ProjectPanel
                  rt={rt}
                  notify={notify}
                  onOpenConversation={onOpenConversation}
                  onCreateProject={onCreateProject}
                />
              </WorkspacePage>
            )}
          </div>
        </div>
      )}
      {/*
        轨迹页（对齐 dsh-context 的会话多页签）：从会话菜单"查看轨迹"进入。
        tab 行在 TraceShell 里；"对话"tab 显示聊天流（trace-mode 不再隐藏
        conversation，由 activeTab 决定），其余 tab 各自渲染面板。
        只在非 home 时生效（home 没有会话可看）。
      */}
      {!isHome && traceViewConvId ? (
        <TraceShell rt={rt} title={traceViewConvId} onExit={onExitTraceView} />
      ) : null}
      <div
        className="conversation"
        ref={follower.bindScrollRef}
        onScroll={follower.onScroll}
        /* 屏幕阅读器把新消息当流式日志播报，而不是每次重读整块 */
        role="log"
        aria-live="polite"
      >
        {rt.blocks.length === 0 && (
          <EmptyState title="还没有消息" hint="说点什么，cortex会真的去执行。" />
        )}
        {/*
          ★ 一轮 = 一个过程折叠体 + 答案。

          以前这里是扁平的 block 列表：一轮里 20 次工具调用 + 3 段思考
          全部平铺，答案被顶到十几屏之后。现在按 turn 分组，过程收进
          折叠体，答案留在外面 —— 折叠一次就只剩问题 + 结论。

          分组逻辑在 `turn-group.ts`（纯函数，门禁可直接 import 验证）。
        */}
        {(() => {
          const all = groupTurns(hideStaleRunningCompaction(rt.blocks));
          /**
           * 有界挂载：只渲染最近 `windowTurns` 轮。
           *
           * 真实会话能到几百轮，全量挂载会产生上万节点（首屏 5s+、
           * 流式追加卡顿、贴底计算越用越飘）。但不能直接截断 ——
           * 历史是记录不是缓存，所以做成"默认最近 N 轮 + 往上滚再加载"。
           * 见 `window.ts`。
           */
          const { groups, hiddenTurns } = trimWindow(all, windowTurns);
          const lastIdx = groups.length - 1;
          /** 只数 turn，`block` 不参与"第几轮"。 */
          const turnTotal = groups.filter((g) => g.kind === "turn").length;
          let turnSeen = -1;
          return (
            <>
              {canLoadMore(hiddenTurns) ? (
                <button
                  className="load-earlier"
                  onClick={() => setWindowTurns((n) => nextWindowSize(n))}
                >
                  还有 {hiddenTurns} 轮更早的对话 · 加载
                </button>
              ) : null}
              {groups.map((g, i) => {
                if (g.kind === "block") {
                  /* data-block-id 供会话内搜索定位到具体块 */
                  return (
                    <div key={g.key} data-block-id={g.block.id}>
                      <BlockView
                        b={g.block}
                        disclosure={disclosure}
                        onDisclosureChange={setDisclosure}
                        onOpenFile={onOpenFile}
                      />
                    </div>
                  );
                }
                turnSeen += 1;
                /**
                 * 只有**最后一个** turn 可能是活着的那一个。
                 *
                 * 判据不用"块上有没有 done 标记"：多 Agent 进度块、
                 * 压缩块都没有 done，那种判法会让历史 turn 一直显示成
                 * "正在处理"。
                 */
                const isLast = i === lastIdx;
                return (
                  <TurnView
                    key={g.key}
                    turn={g}
                    live={isLast && rt.streaming}
                    aborted={isLast && rt.aborted}
                    showThinking={rt.showThinking}
                    disclosure={disclosure}
                    onDisclosureChange={setDisclosure}
                    actions={turnActions(turnSeen, turnTotal)}
                    density={rt.density}
                    onOpenFile={onOpenFile}
                    workspace={rt.workspace}
                  />
                );
              })}
            </>
          );
        })()}
        {rt.retry && (
          <div className="retry-line">
            <RefreshCw size={12} className="spin" />
            第 {rt.retry.attempt}{rt.retry.max ? `/${rt.retry.max}` : ""} 次重试
            {rt.retry.delayMs > 0 ? `（${Math.round(rt.retry.delayMs / 1000)}s 后）` : ""}
            <span className="retry-msg">{rt.retry.message}</span>
          </div>
        )}
        {/* 重新生成会丢内容时的确认条，紧贴操作发生处 */}
        {regenBanner}
        {/*
          完成自评：只在有问题时出现。
          pass 不渲染 —— 每轮都弹一条"质量没问题"是纯噪音，
          用户需要的是"这次可能有问题"的警报，不是确认。
        */}
        {/*
          完成门禁失败时不与自评重复：门禁更具体（指名哪次调用没成、
          缺什么证据），所以优先显示它；自评的问题列表并入同一条，
          避免出现两条"这次有问题"的提示互相打架。

          两条都是限时诊断：出现 5 秒后自动收掉，不永久占着输入框上方。
          展开看明细不重置计时 —— 看的是同一份结论，不是一条新提示。
        */}
        {showGate ? (
          rt.gate?.decision === "fail" || rt.gate?.decision === "unverified" ? (
            <GateNote gate={rt.gate} review={rt.selfReview} />
          ) : (
            rt.selfReview && rt.selfReview.verdict !== "pass" && (
              <SelfReviewNote review={rt.selfReview} />
            )
          )
        ) : null}
        {/* 绕过审计：只在隔离真的可能被绕时出现，不与其他提示重复 */}
        {showBypass && rt.bypass.length > 0 && <BypassNote findings={rt.bypass} />}
        {/* 轮次级工作区改动（deliverables 思路）：本轮改了哪些文件，+N −M */}
        {rt.workspaceChanges && rt.workspaceChanges.files.length > 0 && (
          <WorkspaceChangesCard snapshot={rt.workspaceChanges} />
        )}
      </div>
      {/*
        「回到最新」只在跟随被解除时出现。
        以前没有它：用户上翻后只能自己拖回底部，或者等下一轮发送。
      */}
      {follower.showJump && (
        <button
          className="jump-latest"
          title="回到最新"
          aria-label="回到最新"
          onClick={follower.jumpToLatest}
        >
          <ArrowDown size={14} />
        </button>
      )}
      {/*
        审批卡必须画在滚动容器外面，紧贴输入框上方。

        上次放进 composer 内部，和计划清单、队列、附件挤在同一块里，
        卡片被顶出视口，用户看不到任何弹窗。主进程会一直等，卡不撤、
        操作不执行 —— 安全中心的删除确认走同一条发卡事件，`rm` 也一样。

        钉在输入框上方、滚动容器之外：往上翻不会把卡带走。
        多张卡各自独立，点了一张不等于另外几张也放行。
      */}
      {/*
        轨迹页不挂审批卡。trace-mode 藏了对话流，但 dock 还在文档流里，
        卡会嵌进轨迹时间线（2026-11-13）。点「查看会话」回到对话再处理。
      */}
      {!traceViewConvId && (askedApprovals.length > 0 || rt.skillDraft) ? (
        <div className="approval-dock" aria-label="待确认的操作">
          {rt.skillDraft ? (
            <SkillDraftCard
              draft={rt.skillDraft}
              busy={rt.skillDraftBusy}
              onConfirm={(confirmed) => void rt.confirmSkillDraft(confirmed)}
            />
          ) : null}
          {askedApprovals.map((a) => (
            <ApprovalCard
              key={a.id}
              req={a}
              busy={rt.approvalBusy === a.id}
              onDecide={(d) => void rt.decideApproval(a.id, d)}
            />
          ))}
        </div>
      ) : null}
      {/* 回退菜单（两条渲染路径共用同一份，见 `rewindMenu` 的说明） */}
      {rewindMenu}
      <div className="dock-anchor">
        {/*
          锚点只包状态条和任务卡，不包输入框。
          卡片 bottom: 100% 因此停在状态条上沿，拖高只往上长。
        */}
        {(rt.streaming || bgRunning > 0) && (
          <div className="streaming-line"><span className="run-dot" aria-hidden /> {streamingWaitLine({
            confirming: rt.approvals.length > 0 || !!rt.skillDraft,
            retrying: !!rt.retry,
            compacting: rt.compacting,
            background: bgRunning,
            streaming: rt.streaming,
          })}</div>
        )}
        {taskFloatVisible(rt.taskList) && !taskFloatYieldsToApproval(askedApprovals.length > 0 || !!rt.skillDraft) ? (
          <TaskFloat items={rt.taskList} onHold={(id, action) => void holdTask(id, action)} />
        ) : null}
      </div>
      {composer}
    </div>
  );
}

/**
 * 编辑组卡片已搬到 `TurnView.tsx` —— 它现在只在**一轮的过程折叠体内**
 * 生效（连续的 edit/write 聚合成一张轻卡），不再和 turn 分组抢同一层。
 * 分组纯函数仍在 `edit-group.ts`，门禁 `verify:editgroup` 继续验它。
 */

function TaskMark({ status }: { status: "pending" | "doing" | "done" | "paused" }) {
  if (status === "done") return <CheckCircle2 size={14} />;
  if (status === "paused") return <Square size={14} />;
  if (status === "doing") return <Loader2 size={14} className="spin doing" />;
  return <Circle size={14} />;
}

/**
 * 任务进度。收起是一颗小圆，点开才是清单。
 * 圆只占角落，不挡消息；清单绝对定位向上长，不把输入框顶上去。
 * 高度只记在这次挂载里：换会话组件会卸载，不把上一次的拖拽带过去。
 */
function TaskFloat({ items, onHold }: {
  items: Array<{ id: string; text: string; status: "pending" | "doing" | "done" | "paused" }>;
  onHold: (id: string, action: "pause" | "resume") => void;
}) {
  const [open, setOpen] = useState(false);
  const [listH, setListH] = useState(TASK_FLOAT_DEFAULT);
  const drag = useRef<{ y: number; h: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const headline = taskFloatHeadline(items);
  const done = taskFloatDoneCount(items);
  const live = items.some((it) => it.status === "doing");

  const onResizeDown = (e: PointerEvent<HTMLDivElement>) => {
    drag.current = { y: e.clientY, h: listH };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onResizeMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    /* 把手在卡片顶边，往上拖 clientY 变小，列表变高。 */
    setListH(clampTaskFloatHeight(drag.current.h + (drag.current.y - e.clientY)));
  };
  const onResizeUp = () => { drag.current = null; };

  /* 点圆外收起。展开后的清单在圆的上方，仍算在这颗根节点里。 */
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const label = `${done}/${items.length}`;

  return (
    <div
      ref={rootRef}
      className="task-float"
      aria-label="任务进度"
      data-task-count={items.length}
      data-open={open ? "1" : "0"}
      data-live={live ? "1" : "0"}
    >
      <button
        type="button"
        className="task-orb"
        aria-expanded={open}
        aria-label={open ? "收起任务" : `任务 ${label}`}
        title={headline ? `${headline.text} · 完成 ${label}` : `完成 ${label}`}
        onClick={() => setOpen((v) => !v)}
      >
        {live ? <Loader2 size={13} className="spin" /> : <ListChecks size={13} />}
        <span className="task-orb-n">{label}</span>
      </button>
      {open ? (
        <div className="task-float-panel">
          <div
            className="task-float-resize"
            role="separator"
            aria-orientation="horizontal"
            aria-label="拖拽调整任务清单高度"
            onPointerDown={onResizeDown}
            onPointerMove={onResizeMove}
            onPointerUp={onResizeUp}
            onPointerCancel={onResizeUp}
          />
          <div className="task-float-head">
            <span>任务</span>
            <em>完成 {done} / {items.length}</em>
          </div>
          <ol style={{ maxHeight: listH }}>
            {items.map((it) => (
              <li key={it.id} className={it.status} data-task-status={it.status}>
                <TaskMark status={it.status} />
                <span>{it.text}</span>
                {it.status === "paused" ? (
                  <button type="button" onClick={() => onHold(it.id, "resume")}>恢复</button>
                ) : it.status !== "done" ? (
                  <button type="button" onClick={() => onHold(it.id, "pause")}>暂停</button>
                ) : null}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  );
}

function TrustPopover({ trust, onPick, onClose }: {
  trust: "partial" | "full";
  onPick: (t: "partial" | "full") => void;
  onClose: () => void;
}) {
  return (
    <div className="trust-pop" onMouseLeave={onClose}>
      <button className={`trust-opt ${trust === "partial" ? "current" : ""}`} onClick={() => onPick("partial")}>
        <b>部分信任</b>
        <span>常规操作自动执行，bash / powershell 会被真的阻断。</span>
      </button>
      <button className={`trust-opt ${trust === "full" ? "current" : ""}`} onClick={() => onPick("full")}>
        <b>完全信任</b>
        <span>文件修改和命令自动执行，跳过常规权限确认。</span>
      </button>
      <p className="trust-note">
        部分信任下 bash / powershell 命令会被阻断（它们不受会话目录约束）。
        文件写入始终受会话目录约束。
      </p>
    </div>
  );
}

/**
 * 自评提示条。
 *
 * 视觉上刻意比错误提示**弱**：自评是"可能有问题"，不是"出错了"。
 * 红色会让人以为任务失败，实际答复是可用的。用琥珀色 + 可展开问题列表。
 */
function SelfReviewNote({ review }: {
  review: { confidence: number; verdict: "pass" | "flag" | "fail"; issues: string[] };
}) {
  const [open, setOpen] = useState(false);
  const severe = review.verdict === "fail";
  return (
    <div className={`self-review ${severe ? "fail" : "flag"}`}>
      <button className="sr-head" onClick={() => setOpen(!open)}>
        <AlertTriangle size={13} />
        <span>
          {severe ? "自评：这个答复可能没做到位" : "自评：发现一些可能的问题"}
        </span>
        <small>置信度 {Math.round(review.confidence * 100)}%</small>
        {review.issues.length > 0 && (open ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
      </button>
      {open && review.issues.length > 0 && (
        <ul className="sr-issues">
          {review.issues.map((x, i) => <li key={i}>{x}</li>)}
        </ul>
      )}
    </div>
  );
}

/**
 * 完成门禁提示条。
 *
 * 与自评的分工：自评看**答复内容**（说得对不对），门禁看**执行证据**
 * （做没做成）。两者都失败时合并成一条，门禁的失败项在前（更具体）。
 *
 * 用琥珀色而非红色：桌面版是诊断式门禁，不阻断 —— 答复已经给用户了，
 * 这条只是"你可能还想追问一下"的提示。
 */
/** 本轮工作区改动折叠卡（对齐 deepseek-harness deliverables 的展示语义）。 */
function WorkspaceChangesCard({
  snapshot,
}: {
  snapshot: {
    files: Array<{ path: string; status: string; added: number; removed: number }>;
    totalAdded: number;
    totalRemoved: number;
    hasUntracked: boolean;
  };
}) {
  const [open, setOpen] = useState(false);
  const statusLabel: Record<string, string> = { M: "改", A: "增", D: "删", R: "移", "?": "新" };
  return (
    <div className="workspace-changes" style={{ margin: "4px 0" }}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        style={{
          display: "inline-flex", alignItems: "center", gap: 6,
          border: 0, background: "transparent", cursor: "pointer",
          fontSize: 11.5, color: "#5c6b85", padding: "2px 0",
        }}
      >
        <span style={{ fontWeight: 500 }}>本轮改动 {snapshot.files.length} 个文件</span>
        <em style={{ color: "#2e9e5b", fontStyle: "normal" }}>+{snapshot.totalAdded}</em>
        <em style={{ color: "#d95c4a", fontStyle: "normal" }}>−{snapshot.totalRemoved}</em>
        {snapshot.hasUntracked ? <span style={{ color: "#b58900" }}>(含未跟踪文件)</span> : null}
        <span style={{ color: "#9aa6bc" }}>{open ? "▾" : "▸"}</span>
      </button>
      {open ? (
        <div style={{ margin: "4px 0 0 14px", display: "flex", flexDirection: "column", gap: 2 }}>
          {snapshot.files.map((f) => (
            <div key={`${f.status}:${f.path}`} style={{ display: "flex", gap: 8, fontSize: 11.5, alignItems: "baseline" }}>
              <span style={{ color: "#8b98ac", width: 14, textAlign: "center", flexShrink: 0 }}>{statusLabel[f.status?.[0]] ?? "改"}</span>
              <span style={{ color: "#37424f", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.path}</span>
              {f.added > 0 || f.removed > 0 ? (
                <span style={{ flexShrink: 0 }}>
                  {f.added > 0 && <em style={{ color: "#2e9e5b", fontStyle: "normal" }}>+{f.added}</em>}
                  {f.removed > 0 && <em style={{ color: "#d95c4a", fontStyle: "normal", marginLeft: 4 }}>−{f.removed}</em>}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function GateNote({ gate, review }: {
  gate: { decision: string; failures: string[]; reason: string };
  review: { confidence: number; verdict: string; issues: string[] } | null;
}) {
  const [open, setOpen] = useState(false);
  const extra = review && review.verdict !== "pass" ? review.issues : [];
  const items = [...gate.failures, ...extra];
  return (
    <div className="self-review fail gate">
      <button className="sr-head" onClick={() => setOpen(!open)}>
        <AlertTriangle size={13} />
        <span>{gate.decision === "unverified" ? "完成度检查：改动尚未验证" : `完成度检查：${gate.failures.length} 项未达标`}</span>
        <small>{gate.reason}</small>
        {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
      </button>
      {open && items.length > 0 && (
        <ul className="sr-issues">
          {items.map((x, i) => <li key={i}>{x}</li>)}
        </ul>
      )}
    </div>
  );
}

/**
 * 绕过审计提示条。
 *
 * 与自评/门禁的区别：那两条说"这次任务做得怎么样"，这条说
 * **隔离有没有被绕开** —— 用户要做的动作完全不同（改信任级别 /
 * 重置授权），所以单独一条，不合并。
 *
 * 按严重度取色：critical 用红（真的绕过了内网拦截之类），
 * warning 用琥珀（授权累积，属于需要知情而非紧急）。
 */
function BypassNote({ findings }: {
  findings: Array<{ ruleId: string; evidence: string; severity: string; remediation: string }>;
}) {
  const [open, setOpen] = useState(false);
  const critical = findings.some((f) => f.severity === "critical");
  return (
    <div className={`self-review ${critical ? "fail" : "flag"}`}>
      <button className="sr-head" onClick={() => setOpen(!open)}>
        <ShieldAlert size={13} />
        <span>隔离审计：发现 {findings.length} 项需留意</span>
        <small>{critical ? "含严重项" : "信息级"}</small>
        {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
      </button>
      {open && (
        <ul className="sr-issues">
          {findings.map((f) => (
            <li key={f.ruleId}>
              {f.evidence}
              {f.remediation && <em className="sr-fix">建议：{f.remediation}</em>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
