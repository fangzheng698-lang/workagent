/**
 * Pi Runtime 的 Renderer 侧状态。
 *
 * 设计原则：**不做乐观更新**。界面只反映主进程发来的真实事件。
 * 没有事件就是没发生 —— 不允许自己"编"一条成功状态出来。
 *
 * 二级页面（智能体 / 会话树 / 任务中心 / 工具箱 / 设置）的数据全部来自
 * `snapshot()` 或主进程代查的 IPC。这里不持有任何"演示数据兜底"，
 * 运行时没给就是空 —— 空态会明说原因。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentPreset, AppEnv, CerebroBridge, ConversationSnapshot, GuardProbeResult,
  ModelSnapshot, RuntimeEvent, RuntimeSnapshot, Settings, TraceRecord, TrajectoryView, TrustLevel,
} from "./bridge";
import { DEFAULT_DENSITY, normalizeDensity, type TranscriptDensity } from "./density";
import { DEFAULT_POLICY, type SessionPolicy } from "./permission";
import {
  describeRuntimeError,
  NO_RESPONSE_MESSAGE,
  NO_RESPONSE_TIMEOUT_MS,
  RUNTIME_ERROR_DISMISS_MS,
  retryClearDelayMs,
} from "./runtime-error";
import { approvalOutcomeBlocks, noteStaleApproval } from "./approval-note";
import { applyCompactionEvent } from "./compaction";
import { settleRunningTools } from "./tool-settle";
import { interpretSkillDraftConfirm } from "../electron/core/skill-draft.ts";
import type { SkillDraftConfirmResult } from "../electron/core/skill-draft.ts";

export type ConnState = "idle" | "starting" | "ready" | "error" | "unavailable";

/**
 * 一段思考在下一段内容到来时结束，不等整轮结束。
 *
 * 模型是「想一段 → 调工具 / 写正文 → 再想一段」。只在 turn-end 收尾，
 * 前面那段会一直显示「正在思考」，和后面已经出来的正文叠在一起。
 * 空段不收：还没字的块收成「思考过程 · 0 行」没有意义。
 */
export function closeOpenThinking(blocks: ChatBlock[]): ChatBlock[] {
  const open = blocks.some((b) => b.kind === "thinking" && !b.done && (b.text ?? "").trim());
  if (!open) return blocks;
  return blocks.map((b) => {
    if (b.kind !== "thinking" || b.done || !(b.text ?? "").trim()) return b;
    return { ...b, done: true };
  });
}

export interface SkillDraftCard {
  action: "update" | "create";
  name: string;
  reason: "repeat-success" | "user-correction";
  preview: string;
}

export interface ToolInvocation {
  callId: string;
  tool: string;
  arg: string;
  phase: "running" | "ok" | "error";
  result?: string;
  error?: string;
  /** 被操作文件的路径（edit/write/read 等；文件查看器点击入口）。 */
  file?: string;
  rewrite?: { from: string; to: string };
  blocked?: { requested: string; reason: string };
  durationMs?: number;
  /** edit/write 的变更量（+N -M），由主进程从 SDK 的 details.diff 统计。 */
  diffStat?: { added: number; removed: number };
  /**
   * 展示用 diff 文本（主进程已按上限裁剪）。
   *
   * 只有 edit/write 这类会改文件的工具才有。存在这个字段就意味着
   * 可以给用户看"改了什么"，而不只是 "+N −M" 的计数。
   */
  diff?: string;
  /** 是否被裁剪过。为真时 UI 必须注明"还有 N 行未显示"。 */
  diffTruncated?: boolean;
  /** 裁剪前的总行数。 */
  diffTotalLines?: number;
}

export interface ChatBlock {
  id: string;
  kind: "user" | "assistant" | "tool" | "notice" | "error" | "compaction" | "thinking" | "agent-run";
  text?: string;
  call?: ToolInvocation;
  /** 落块时间（ms）—— 任务中心算真实耗时用。 */
  at: number;
  /**
   * 仅 thinking 块：这一段已经结束（渲染层据此收成「思考过程」）。
   * 结束点不是整轮结束，是下一段非思考内容到来。
   */
  done?: boolean;
  /**
   * 仅 agent-run 块：多 Agent 协作的实时进度（按 worker 归组）。
   *
   * 独立块而不是把进度混进对话正文：worker 是**配角**，
   * 它的中间步骤不该占据主叙事，也不该被当成模型对用户说的话。
   */
  run?: AgentRunState;
  /**
   * 仅旁注：渲染成**一行灰字**而不是全宽卡片。
   *
   * 审批结果专用 —— 见 `approval-note.ts`。卡片是"需要你处理"的形态，
   * 而审批结束后没有任何事需要处理，把既成事实画成卡片只会顶走答案。
   */
  quiet?: boolean;
  /**
   * 仅 user 块：这条是执行中的插话，且已经由 SDK 队列事件确认送达。
   * 不是发送时的乐观块 —— 只有真正注入当前轮才画，避免"看着发了、其实没生效"。
   */
  steerNote?: string;
  /**
   * 仅审批拒绝的旁注：被拒的工具/目标 + 本轮连续拒绝的累计次数。
   *
   * 拒绝必须留痕（模型少做了一件事，答非所问时要能回溯），但不该刷屏：
   * 相邻的拒绝由 `mergeDenyNotes` 合并成「×N」。
   */
  deny?: { tool: string; target: string; count: number };
  /** 点了已失效的审批卡。全会话只留一条，连点只加次数。 */
  staleApproval?: { count: number };
  /**
   * 限时展示：超过 `EPHEMERAL_NOTICE_MS` 后从对话流移除。
   *
   * 审批结束（允许 / 拒绝 / 点了已失效的卡）和主动中止都是即时反馈：
   * 卡片消失或工具行变成「已拦截」的瞬间，事情已经说完了。再留一张
   * 蓝卡常驻，对用户没有新信息（用户反馈：有提示就行，过段时间消失）。
   *
   * 只作用于本次会话内存。历史回填不带这个标记，重启后翻旧记录仍在。
   */
  ephemeral?: boolean;
}

/** 单个 worker 的运行状态。 */
export interface WorkerState {
  id: string;
  title: string;
  status: "running" | "ok" | "failed";
  /** 最近几步工具调用（只留尾部，避免长任务把内存吃满）。 */
  steps: Array<{ tool: string; arg: string; phase: "start" | "end"; ok?: boolean }>;
  /** 已产出的文本（累积，用于展示 worker 正在写什么）。 */
  text: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * 限时旁注的存活时长。
 *
 * 10 秒的依据：读完一句话 + 确认"哦，这个工具之后不问了"足够；
 * 再长就开始被当成对话内容的一部分。纯前端计时，不落盘 ——
 * 历史/其他窗口里的同一条授权行不受影响（那是回溯记录，不是提示）。
 */
export const EPHEMERAL_NOTICE_MS = 10_000;

export interface AgentRunState {
  traceId: string;
  workers: Record<string, WorkerState>;
  /** worker 出现顺序（UI 按此排序，避免顺序乱跳）。 */
  order: string[];
  /**
   * 成本汇总 —— 由 `multiAgent` **返回之后**回填。
   *
   * ## 为什么要单独一个字段而不是塞进 workers
   *
   * `workers` 是**实时进度**（start/end 事件逐步到达，用于显示"谁在跑"），
   * 而成本是**事后统计**（来自返回值里的 details[].usage，只有全部跑完
   * 才有）。两者到达时机不同，混在一起会让进度渲染去等一个还没到的数。
   *
   * 可选：进度阶段没有它，渲染时要能处理 undefined。
   */
  cost?: {
    /** 一句话成本说明（如 "81k tok · 约单干的 3–10×"）。 */
    text: string;
    /** 已统计到的 token 总数；null 表示未统计到（不是 0）。 */
    tokens: number | null;
    /** 是否值得提示"这次不划算"。 */
    hint?: string;
  };
}

export interface ContextState {
  tokens: number | null;
  window: number;
  percent: number | null;
}

export interface StatsState {
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
}

/** 从对话块派生出的真实任务（一次用户提问 = 一个任务单元）。 */
export interface DerivedTask {
  id: string;
  title: string;
  status: "运行中" | "已完成" | "失败";
  tools: number;
  blocked: number;
  startedAt: number;
  endedAt: number | null;
}

const bridge = (): CerebroBridge | undefined =>
  typeof window !== "undefined" ? window.cerebro : undefined;

/** 页面组件统一用这个类型接收运行时状态，避免各页各自定义一遍。 */
export type Runtime = ReturnType<typeof usePiRuntime>;

export function usePiRuntime(opts: {
  /**
   * 会话绑定专家：applyPreset 成功时回调（presetId, 当前会话 id）。
   * 由 App 层写进 SessionMeta——runtime 层不碰 localStorage。
   * 用 ref 存回调，避免把它放进 applyPreset 依赖导致回调重建。
   */
  onAgentChanged?: (presetId: string, conversationId: string) => void;
  /**
   * 切换会话时解析该会话应使用的专家（App 层读 SessionMeta + 专家表）。
   * 返回 preset 就地应用；返回 null/undefined 表示保持当前专家不变
   * （例如目标会话与当前会话同属一个专家，避免无谓的 runtime 重配）。
   */
  onAgentResolved?: (conversationId: string) => Promise<AgentPreset | null> | AgentPreset | null;
  /**
   * 只观察，不订阅会话事件、不回填历史。
   *
   * 设置窗用这个。它和主窗口共享同一个主进程，但不是第二条会话。
   * 订了 pi:event 会把主窗口正在跑的字流也画进设置窗，而且 ready 会触发
   * 历史回填。设置要的运行时状态走 snapshot / settings，不走事件流。
   */
  observe?: boolean;
} = {}) {
  const onAgentChangedRef = useRef(opts.onAgentChanged);
  onAgentChangedRef.current = opts.onAgentChanged;
  const onAgentResolvedRef = useRef(opts.onAgentResolved);
  onAgentResolvedRef.current = opts.onAgentResolved;
  const [conn, setConn] = useState<ConnState>("idle");
  /** 只读查看：目标会话没挂 runtime，主区显示的是它的历史。发消息必须被拦。 */
  const [viewingOnly, setViewingOnly] = useState(false);
  const viewingOnlyRef = useRef(false);
  /** 本轮是否已画过错误块：error 事件与 prompt 的 {ok:false} 可能同时到，只画一次。 */
  const turnErrorReportedRef = useRef(false);
  /** 本轮是否收到过任何模型/工具进展，供「零响应」看门狗判断。 */
  const turnSawEventRef = useRef(false);
  const noResponseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  viewingOnlyRef.current = viewingOnly;
  /** 给 start() 读，避免把 conn 放进依赖导致每次切会话重建回调。 */
  const connRef = useRef<ConnState>("idle");
  connRef.current = conn;
  const [error, setError] = useState("");
  /* start() 失败原因的同步镜像。切会话要在同一个调用里读到它，不能等下一次渲染。 */
  const errorRef = useRef("");
  const [workspace, setWorkspace] = useState("");
  const [blocks, setBlocks] = useState<ChatBlock[]>([]);
  /**
   * 「新建任务」的延迟创建。
   *
   * 点导航**不**建会话、**不**重启运行时 —— 那会卡几秒，而且用户只是
   * 看一眼就走的话会留下一堆空会话目录。这里只记一个意图：
   * 下一次 send() 先切到新会话再发。切走（switchConversation）或
   * 再次点「新建任务」都会把它清掉。
   */
  const pendingNew = useRef<{ projectId?: string; /** 子对话继承的专家：新会话创建后立即应用并绑定。 */ agentId?: string } | null>(null);
  /**
   * 当前会话 id（镜像 snapshot.conversationId）。
   * applyPreset 写"会话绑定专家"时读它——不依赖 React 状态的更新时序。
   */
  const activeConvIdRef = useRef("");
  /** 当前项目 id。右侧用它对齐关联目录，不从会话路径猜。 */
  const activeProjectIdRef = useRef("");
  /**
   * send() 定义在 switchConversation / newProjectConversation 之前，
   * 闭包里直接调会拿到暂时性死区里的 const。用 ref 转发：
   * 两者定义完后立刻写入，send 执行时读到的就是最新的。
   */
  const switchConversationRef = useRef<
    (id: string, projectId?: string) => Promise<boolean | "view" | "blocked">
  >(async () => false);
  const newProjectConversationRef = useRef<
    (projectId: string) => Promise<{ ok: boolean }>
  >(async () => ({ ok: false }));
  const [ctx, setCtx] = useState<ContextState | null>(null);
  const [stats, setStats] = useState<StatsState | null>(null);
  const [streaming, setStreaming] = useState(false);
  /** steer() 读这个，而不是闭包里的 streaming：否则空闲判定会停在旧值。 */
  const streamingRef = useRef(false);
  streamingRef.current = streaming;
  /** 用户主动中止过本轮（用于显示"已中止"与续跑提示）。 */
  const [aborted, setAborted] = useState(false);
  /**
   * 是否展示模型的推理正文。
   *
   * ## 为什么这是个开关而不是永远显示
   *
   * 推理内容是模型的草稿：有时很有用（看它怎么想的），有时纯噪音
   * （简单任务也想一大段）。用户该能选。
   *
   * ## 关掉时不是"不存"，是"不渲染已完成的行"
   *
   * 存储保留，重开即恢复 —— 否则用户关一次就永久丢掉历史推理。
   * 但**流式中的推理仍显示一个"思考中"指示器**：那是"它在动"的唯一
   * 信号，全关掉会让长任务看起来像卡死。
   *
   * 默认开：桌面版的价值之一就是过程可见，默认藏起来等于把能力藏了。
   */
  const [showThinking, setShowThinking] = useState(true);
  /**
   * 展示密度：一轮的过程怎么铺。
   *
   * 与 `showThinking` 分工不同：
   *   · `showThinking` 管**推理行渲不渲染**
   *   · `density` 管**过程整体怎么组织**（分组 / 命令优先 / 平铺）
   *
   * 两者正交 —— 想只看工具不看推理，可以「全折叠 + 关思考」；
   * 想完整排查，可以「平铺 + 开思考」。
   *
   * 状态从 settings 派生（见下方 sync effect），写回也走 saveSettings，
   * 这样重启后保持。
   */
  const [density, setDensityState] = useState<TranscriptDensity>(DEFAULT_DENSITY);
  /**
   * 最近一次完成自评结论。
   *
   * 只在 verdict !== "pass" 时值得展示 —— pass 是常态，每次都弹一条
   * "质量没问题"是纯噪音。null 表示还没评/评失败（fail-open）。
   */
  const [selfReview, setSelfReview] = useState<{
    confidence: number; verdict: "pass" | "flag" | "fail"; issues: string[];
  } | null>(null);
  /** 本轮工作区改动快照（git status/diff；turn-end 时覆盖）。 */
  const [workspaceChanges, setWorkspaceChanges] = useState<{
    files: Array<{ path: string; status: string; added: number; removed: number }>;
    totalAdded: number;
    totalRemoved: number;
    hasUntracked: boolean;
  } | null>(null);
  /** 完成门禁结论：证据是否充分（与自评是两个维度）。 */
  const [gate, setGate] = useState<{
    decision: "pass" | "fail" | "skip" | "unverified"; failures: string[]; reason: string;
  } | null>(null);
  /** 绕过审计发现（没有可提醒项时为空数组）。 */
  const [bypass, setBypass] = useState<Array<{
    ruleId: string; evidence: string; severity: "critical" | "warning" | "info"; remediation: string;
  }>>([]);
  /** 当前对话的任务清单（模型用 task_list 工具维护；空数组 = 这次对话没有多项任务）。 */
  const [taskList, setTaskList] = useState<Array<{
    id: string; text: string; status: "pending" | "doing" | "done" | "paused";
  }>>([]);
  /**
   * 主进程推来的 steering 队列快照。ChatPage 据此把「待送达」项收口。
   *
   * seq 必须每次递增：连续两次内容相同的快照也要触发 effect，否则
   * React 看到同一个对象引用/值会跳过，队列项就一直挂在"待送达"。
   */
  const [queueEvent, setQueueEvent] = useState<{
    seq: number;
    steering: string[];
    followUp: string[];
    resolved: Array<{ text: string; outcome: "delivered" | "handled" }>;
  } | null>(null);
  const queueSeq = useRef(0);
  const [trust, setTrustState] = useState<TrustLevel>("partial");
  /**
   * 自治度策略的镜像（**权威值在主进程**）。
   *
   * 这个 state 只用于渲染（选择器显示、审批卡过滤）。真正决定
   * "放行/询问/拒绝"的是主进程 `PiRuntime.policy` —— 见 permission-hook.ts。
   * 为什么还要镜像：UI 需要一个同步可读的当前档位，不能每帧 IPC。
   * 写入路径只有 setPolicy（下发后回填主进程 sanitize 的结果）。
   */
  const [policy, setPolicyState] = useState<SessionPolicy>(DEFAULT_POLICY);
  /**
   * trust 的**权威当前值**（ref 镜像 state）。
   *
   * 为什么需要 ref：start() 是 useCallback，闭包捕获的 `trust` 可能是
   * 旧值；而 start 又必须先等设置加载完（见 settingsLoaded）—— 等完
   * 之后 state 已更新但闭包里的还是旧的。ref 永远读得到最新值。
   */
  const trustRef = useRef<TrustLevel>("partial");
  /**
   * 设置加载 promise。start() 先 await 它再读 trustRef。
   *
   * 曾经的坑（2026-10-24 实测）：trust state 初值是 "partial"，
   * App 挂载时 rt.start() 抢在 b.settings() 同步之前执行，把这个
   * **默认值**当显式选择传给主进程 —— 主进程"显式 trust 优先于预设"
   * 的安全语义于是把用户保存的 full 静默改回 partial，每次重启都
   * 复发（表现：bash 又开始弹审批，用户以为自己的选择没被保存）。
   */
  const settingsLoaded = useRef<Promise<unknown> | null>(null);
  /** 待审批请求。并发可能多条，所以是数组。 */
  const [approvals, setApprovals] = useState<import("./Approval").ApprovalRequest[]>([]);
  /** 内嵌浏览器的 secret 输入卡（值经专用 IPC 回传，不进事件流）。 */
  const [secretInput, setSecretInput] = useState<{ id: string; origin: string; method: string; timeoutMs: number; issuedAt: number } | null>(null);
  /** 主进程已经打开的内置页。界面据此切到侧栏，避免页面开了人看不见。 */
  const [pendingBrowserOpen, setPendingBrowserOpen] = useState<{ url: string; threadId: string; at: number } | null>(null);
  /**
   * 待审批请求的元信息（id → tool/target）。
   *
   * 为什么需要它：`approval-resolved` 事件只带 id 和结果，不带"批的是什么"。
   * 拒绝的旁注要写出被拒的命令，否则用户只看到「已拒绝执行」，回溯不了是哪条。
   * 结果一到就删，不比请求活得久。
   */
  const approvalMeta = useRef(new Map<string, { tool: string; target: string }>());
  /**
   * 写冲突黄条（P3/A5）：主进程广播的提示按审批 id 暂存。
   *
   * hint 广播与 approval-request 事件走不同通道，先后顺序不保证——
   * 先到的 hint 存进 ref，approval-request 到达时合并；已在卡上的
   * hint 直接 patch 进状态让卡立即补黄条。resolved 时随手清掉。
   */
  const approvalHintsRef = useRef(new Map<string, string>());
  /** 正在处理中的审批 id（防重复点击）。 */
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null);
  /** 待确认的技能草案。没有事件就没有卡，不从本地猜测。 */
  const [skillDraft, setSkillDraft] = useState<SkillDraftCard | null>(null);
  const [skillDraftBusy, setSkillDraftBusy] = useState(false);
  /** 自动重试状态（null = 没在重试）。 */
  const [retry, setRetry] = useState<{ attempt: number; max: number; delayMs: number; message: string } | null>(null);
  /** 重试条的自收口。end 事件丢了也不能让「Ns 后」永远停着。 */
  const retryTimerRef = useRef<number | null>(null);
  /** 上下文压缩进行中。结束或失败就清掉，不拿来推断执行是否还在跑。 */
  const [compacting, setCompacting] = useState(false);

  /* ── 二级页面的真实数据源 ── */
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot | null>(null);
  const [models, setModels] = useState<ModelSnapshot[]>([]);
  const [conversations, setConversations] = useState<ConversationSnapshot[]>([]);
  const [trace, setTrace] = useState<TraceRecord[]>([]);
  /** 轨迹归一视图（链式事件，只读投影）。与 trace 同源：trace 是原始行，这是链条。 */
  const [trajectory, setTrajectory] = useState<TrajectoryView>({
    events: [], summary: { total: 0, toolCalls: 0, failures: 0, blocked: 0 },
  });
  const [guard, setGuard] = useState<GuardProbeResult[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [env, setEnv] = useState<AppEnv | null>(null);
  const [activePresetId, setActivePresetId] = useState<string>("");

  const [turnEndedAt, setTurnEndedAt] = useState<number | null>(null);

  const seq = useRef(0);
  const scheduleRuntimeErrorDismiss = (prev: ChatBlock[], next: ChatBlock[]) => {
    if (next.length !== prev.length + 1) return;
    const added = next[next.length - 1];
    if (!added || added.kind !== "error" || !added.ephemeral) return;
    window.setTimeout(() => {
      setBlocks((cur) => cur.filter((p) => p.id !== added.id));
    }, RUNTIME_ERROR_DISMISS_MS);
  };
  /**
   * 限时旁注到点按 id 收掉。
   *
   * 按 id 而不是按 ephemeral 标记：定时器排队期间可能又进来别的限时块，
   * 这一只只收自己发出去的那条。合并进另一条（拒绝 ×N）后旧 id 已不在，
   * 过滤是空操作，不会把合并后的新行提前收掉。
   *
   * `since` 是这次展示的开始时间。失效提示会被原地刷新（id 不变），
   * 旧定时器到点时如果块已经被后一次点击续上，就不能提前收掉。
   */
  const dismissEphemeral = (id: string, since = Date.now()) => {
    window.setTimeout(() => {
      setBlocks((cur) => cur.filter((p) => !(p.id === id && p.at <= since)));
    }, EPHEMERAL_NOTICE_MS);
  };
  const nextId = () => `b${++seq.current}`;

  /** 事件里没有 callId 时按 tool 名回填（Pi 的 end 事件可能不带）。 */
  const lastCall = useRef(new Map<string, string>());

  const refreshList = useCallback(async () => {
    const b = bridge();
    if (!b) return;
    setConversations(await b.conversations());
  }, []);

  const refresh = useCallback(async () => {
    const b = bridge();
    if (!b) return;
    const [snap, conv, tr, gp, tj] = await Promise.all([
      b.snapshot(),
      b.conversations(),
      b.trace(120),
      b.guardProbe(),
      /**
       * 轨迹视图：与 trace 是**同源不同用**。
       *   trace(120)      —— 原始 JSONL 行，给"证据链"逐条列事实
       *   trajectory()    —— normalizeTrace 归一后的链式事件，给"时间线"
       *                      带 seq / 因果顺序 / durationMs / status
       *
       * 之前 trajectory() 虽在 bridge 里定义，但前端从未调用 —— 这个能力
       * 一直闲置，面板只好自己拿 blocks 拼摘要（丢失链条关系）。
       */
      b.trajectory(),
    ]);
    setSnapshot(snap);
    /* 镜像会话 id 给 ref：applyPreset 写"会话绑定专家"时不依赖状态时序 */
    activeConvIdRef.current = snap?.conversationId ?? "";
    setConversations(conv);
    setTrace(tr);
    setGuard(gp);
    setTrajectory(tj);
  }, []);

  /**
   * 回填历史消息。
   *
   * ⚠️ 只在**会话切换 / 首次启动**时调用，不能在每次 refresh 里调：
   * 本进程内新增的消息已经由事件流实时画出来了，再回填一次会重复。
   * 判据是"界面当前是否为空" —— 空则回填，非空说明事件流已在管。
   */
  const hydrateHistory = useCallback(async (opts?: { force?: boolean; conversationId?: string; projectId?: string }) => {
    const b = bridge();
    if (!b) return 0;
    const hist = await b.history(
      opts?.conversationId
        ? { conversationId: opts.conversationId, projectId: opts.projectId }
        : undefined,
    );
    if (!hist.length) return 0;
    let filled = 0;
    setBlocks((prev) => {
      // force（切会话）一定重填；否则只在空界面时填
      if (prev.length > 0 && !opts?.force) return prev;
      filled = hist.length;
      return hist.map((h, i) => {
        const id = `h${i}`;
        if (h.kind === "tool") {
          return {
            id,
            kind: "tool" as const,
            at: h.at ? Date.parse(h.at) : Date.now(),
            call: {
              callId: id,
              tool: h.tool?.name ?? "tool",
              arg: h.tool?.arg ?? "",
              phase: (h.tool?.ok === false ? "error" : "ok") as "ok" | "error",
              result: h.tool?.result,
              file: h.tool?.file,
            } satisfies ToolInvocation,
          };
        }
        if (h.kind === "user") {
          return { id, kind: "user" as const, text: h.text ?? "", at: h.at ? Date.parse(h.at) : Date.now() };
        }
        if (h.kind === "assistant") {
          return { id, kind: "assistant" as const, text: h.text ?? "", at: h.at ? Date.parse(h.at) : Date.now() };
        }
        if (h.kind === "thinking") {
          /**
           * 历史里的思考段：`done: true` 让它渲染成**已结束、默认折叠**的
           * 过程块 —— 与实时流结束后的状态一致。用户想回顾可点开看全文。
           */
          return {
            id,
            kind: "thinking" as const,
            text: h.text ?? "",
            at: h.at ? Date.parse(h.at) : Date.now(),
            done: true,
          };
        }
        return { id, kind: "notice" as const, text: h.text ?? "", at: h.at ? Date.parse(h.at) : Date.now() };
      });
    });
    return filled;
  }, []);

  /**
   * 设置加载完成 / 被改写后，把持久化的密度同步进本地状态。
   *
   * 单向：settings → density。写入走 `setDensity`（先更新本地再落盘），
   * 所以不需要反向同步，也不会因为 IPC 往返而出现"点了按钮要等一下才变"。
   *
   * 用 `normalizeDensity` 兜脏值：旧配置文件里没有 `ui.density`，
   * 手改也可能写成任意字符串。
   */
  useEffect(() => {
    if (!settings) return;
    setDensityState(normalizeDensity(settings.ui?.density));
  }, [settings]);

  /* ── 写冲突黄条（P3/A5）：主进程检测共持仓库后广播，这里合并进卡状态 ── */
  useEffect(() => {
    const b = bridge();
    const off = b?.onApprovalHint?.(({ id, text }) => {
      approvalHintsRef.current.set(id, text);
      setApprovals((prev) => prev.map((a) => (a.id === id ? { ...a, hint: text } : a)));
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    const b = bridge();
    if (!b) {
      setConn("unavailable");
      return;
    }

    // 静态真实信息：环境、设置、模型列表
    void b.env().then(setEnv).catch(() => setEnv(null));
    const settingsPromise = b.settings().then((s) => {
      setSettings(s);
      setActivePresetId(s.activeAgentId);
      setTrustState(s.trust);
      trustRef.current = s.trust;
    }).catch(() => setSettings(null));
    settingsLoaded.current = settingsPromise;

    /*
     * 设置窗落盘后，主窗口这份镜像不会自己变。
     * 重读一次即可：权威值在主进程，这里不合并补丁，避免两窗各改一半对不上。
     */
    const offSaved = b.onSettingsSaved?.(() => {
      void b.settings().then((s) => {
        setSettings(s);
        if (s?.trust) {
          setTrustState(s.trust);
          trustRef.current = s.trust;
        }
        if (s?.activeAgentId) setActivePresetId(s.activeAgentId);
      }).catch(() => {});
    });

    if (opts.observe) {
      void b.models?.().then(setModels).catch(() => setModels([]));
      void refresh().then(async () => {
        const snap = await b.snapshot().catch(() => null);
        if (snap?.workspace) setWorkspace(snap.workspace);
        setConn(snap ? "ready" : "idle");
      }).catch(() => setConn("error"));
      return () => offSaved?.();
    }

    const off = b.onEvent((e: RuntimeEvent) => {
      /* 任何真实进展都算「有响应」；看门狗只管一个事件都没到的静默失败。 */
      if (
        e.type === "text" || e.type === "thinking" || e.type === "tool-start"
        || e.type === "tool-end" || e.type === "turn-end" || e.type === "settled"
        || e.type === "error" || e.type === "agent-progress"
      ) turnSawEventRef.current = true;
      switch (e.type) {
        case "ready":
          setWorkspace(e.workspace);
          setConn("ready");
          setError("");
          void b.models().then(setModels).catch(() => setModels([]));
          void refresh();
          // 恢复的会话不会重放事件，这里补读一次历史（界面为空才填）
          void hydrateHistory();
          return;

        case "self-review":
          // 新的自评覆盖上一次；pass 也存，前端自行决定是否折叠显示
          setSelfReview(e.result);
          return;

        case "failure-review":
          // 同错两次自动复盘：落成 notice 块。applied=0 也展示 ——
          // 触发本身每会话每错误只有一次，噪音有界；"跑了但没沉淀"同样是信号。
          setBlocks((prev) => [
            ...closeOpenThinking(prev),
            {
              id: nextId(),
              kind: "notice",
              text: e.applied > 0
                ? `同一错误连续两次（${e.tool}）：已自动复盘，沉淀 ${e.applied} 条经验进记忆`
                : `同一错误连续两次（${e.tool}）：已自动复盘，本次没有可沉淀的经验`,
              at: Date.now(),
            },
          ]);
          return;

        case "workspace-changes":
          // 本轮工作区改动快照：覆盖式（一轮一份），渲染层画折叠卡
          setWorkspaceChanges(e.snapshot);
          return;

        case "completion-gate":
          // skip 不渲染（纯问答/低风险没必要提示），前端自行判断
          setGate(e.gate);
          return;

        case "bypass-audit":
          // 主进程只在有可提醒项时才发，这里直接覆盖
          setBypass(e.findings);
          return;

        case "task-list":
          // 整份替换：清单的真相在主进程，渲染层不自己合并
          setTaskList(e.items);
          return;

        /**
         * 多 Agent worker 进度：落进**一个**持续更新的 agent-run 块，
         * 按 worker 归组。
         *
         * ## 为什么不每个事件一个块
         *
         * 一次协作可能有几十上百个事件，每事件一块会把对话刷成几百行。
         * 用户要的是"现在几个 worker 在做什么"，不是完整流水。
         *
         * ## 为什么按 traceId 找块
         *
         * 可能连发两次协作（第一次还没结束就发第二次 —— 虽然 UI 有
         * 防抖，但不能假设）。用 traceId 定位才不会把两轮混在一起。
         */
        case "agent-progress": {
          const ev = e as Extract<import("./bridge").RuntimeEvent, { type: "agent-progress" }>;
          setBlocks((prev) => {
            prev = closeOpenThinking(prev);
            const idx = prev.findIndex(
              (b) => b.kind === "agent-run" && b.run?.traceId === ev.traceId,
            );
            const base: ChatBlock = idx >= 0
              ? prev[idx]
              : { id: nextId(), kind: "agent-run", at: Date.now(), run: { traceId: ev.traceId, workers: {}, order: [] } };
            const run: AgentRunState = base.run ?? { traceId: ev.traceId, workers: {}, order: [] };
            const workers = { ...run.workers };
            const order = [...run.order];

            const cur: WorkerState = workers[ev.workerId] ?? {
              id: ev.workerId,
              title: "",
              status: "running",
              steps: [],
              text: "",
              startedAt: Date.now(),
            };
            if (!order.includes(ev.workerId)) order.push(ev.workerId);

            let next: WorkerState = cur;
            if (ev.kind === "start") {
              next = { ...cur, title: ev.title ?? cur.title, status: "running" };
            } else if (ev.kind === "tool") {
              /**
               * 只保留尾部 25 步：长任务的步骤数可以上百，
               * 全留会让"最近在做什么"被埋在历史里，也占内存。
               */
              const steps = [...cur.steps, {
                tool: ev.tool ?? "tool",
                arg: ev.arg ?? "",
                phase: ev.phase ?? "start",
                ok: ev.ok,
              }].slice(-25);
              next = { ...cur, steps };
            } else if (ev.kind === "text") {
              /* 只留尾部 1200 字：进程内展示"正在写什么"够用。 */
              const merged = cur.text + (ev.delta ?? "");
              next = { ...cur, text: merged.length > 1200 ? merged.slice(-1200) : merged };
            } else if (ev.kind === "end") {
              next = { ...cur, status: ev.ok ? "ok" : "failed", endedAt: Date.now(), ...(ev.error ? { error: ev.error } : {}) };
            }
            workers[ev.workerId] = next;

            const updated: ChatBlock = { ...base, run: { ...run, workers, order } };
            return idx >= 0
              ? [...prev.slice(0, idx), updated, ...prev.slice(idx + 1)]
              : [...prev, updated];
          });
          return;
        }

        /**
         * 旁注块：多 Agent 结果这类**不属于某条 assistant 消息**的产出。
         *
         * 用独立块而不是拼进 assistant 文本：它在结构上不是模型说的话，
         * 混进去会让"这句到底是谁说的"变得含糊（也会被算进 assistant 字数统计）。
         */
        case "redacted":
          /* 脱敏代理命中（ADR-0013 P0）：一条轻量 notice，不打断对话。 */
          setBlocks((prev) => [
            ...prev,
            { id: nextId(), kind: "notice", text: `已脱敏 ${e.count} 处敏感信息（本地替换，回答中已还原）`, at: Date.now() },
          ]);
          return;

        case "notice":
          setBlocks((prev) => [
            ...closeOpenThinking(prev),
            { id: nextId(), kind: "notice", text: e.text, at: Date.now() },
          ]);
          return;

        case "text":
          setStreaming(true);
          setBlocks((prev) => {
            const closed = closeOpenThinking(prev);
            const last = closed[closed.length - 1];
            if (last && last.kind === "assistant") {
              return [...closed.slice(0, -1), { ...last, text: (last.text ?? "") + e.delta }];
            }
            return [...closed, { id: nextId(), kind: "assistant", text: e.delta, at: Date.now() }];
          });
          return;

        case "thinking":
          /**
           * 思考流进「过程」块，不进正文。
           *
           * 一段只在它还是最后一块时续写。中间插过正文或工具后再来的
           * thinking，是下一段，不能拼回已经收尾的那一段。
           */
          setStreaming(true);
          setBlocks((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.kind === "thinking" && !last.done) {
              return [...prev.slice(0, -1), { ...last, text: (last.text ?? "") + e.delta }];
            }
            return [...closeOpenThinking(prev), { id: nextId(), kind: "thinking", text: e.delta, at: Date.now() }];
          });
          return;

        case "snapshot":
          setSnapshot(e.snapshot);
          activeConvIdRef.current = e.snapshot.conversationId ?? activeConvIdRef.current;
          if (e.snapshot.projectId) activeProjectIdRef.current = e.snapshot.projectId;
          if (e.snapshot.workspace) setWorkspace(e.snapshot.workspace);
          setTrustState(e.snapshot.trust);
          trustRef.current = e.snapshot.trust;
          return;

        case "settings-changed":
          /**
           * 主进程写盘后的设置广播（目前是"会话绑定专家"）。
           * 就地合并 settings 镜像——徽标/头像位读它，慢一拍都不行。
           */
          setSettings((prev) => prev ? {
            ...prev,
            conversationAgents: e.conversationAgents,
            activeAgentId: e.activeAgentId,
          } : prev);
          if (e.conversationId) activeConvIdRef.current = e.conversationId;
          setActivePresetId(e.activeAgentId);
          return;

        case "tool-start": {
          if (e.callId) lastCall.current.set(e.tool, e.callId);
          setBlocks((prev) => [
            ...closeOpenThinking(prev),
            {
              id: nextId(),
              kind: "tool",
              at: Date.now(),
              call: { callId: e.callId, tool: e.tool, arg: e.arg, phase: "running" },
            },
          ]);
          return;
        }

        case "tool-end": {
          const callId = e.callId || lastCall.current.get(e.tool) || "";
          setBlocks((prev) =>
            prev.map((b2) =>
              b2.kind === "tool" && b2.call && b2.call.callId === callId
                ? {
                    ...b2,
                    call: {
                      ...b2.call,
                      phase: e.ok ? "ok" : "error",
                      result: e.result,
                      error: e.error,
                      durationMs: Date.now() - b2.at,
                      file: e.file,
                      diffStat: e.diffStat,
                      diff: e.diff,
                      diffTruncated: e.diffTruncated,
                      diffTotalLines: e.diffTotalLines,
                    },
                  }
                : b2,
            ),
          );
          void refresh();
          return;
        }

        /** 内嵌浏览器的 secret 输入卡（值经专用 IPC 回传，不进事件流）。 */
        case "browser-show":
          setPendingBrowserOpen({ url: e.url, threadId: e.threadId, at: Date.now() });
          return;
        case "browser-secret-input":
          setSecretInput({ id: e.id, origin: e.origin, method: e.method, timeoutMs: e.timeoutMs, issuedAt: e.issuedAt });
          return;

        /** 审批请求：挂到待决列表，UI 渲染审批卡。 */
        case "approval-request":
          approvalMeta.current.set(e.id, { tool: e.tool, target: e.target });
          void refreshList();
          setApprovals((prev) => [
            ...prev.filter((a) => a.id !== e.id),
            {
              id: e.id,
              tool: e.tool,
              target: e.target,
              external: e.external,
              parentToolCallId: e.parentToolCallId,
              matchedRule: e.matchedRule,
              ruleOrigin: e.ruleOrigin,
              scopeName: e.scopeName,
              scopeProposal: e.scopeProposal,
              hint: approvalHintsRef.current.get(e.id),
            },
          ]);
          return;

        case "approval-resolved": {
          approvalHintsRef.current.delete(e.id);
          setApprovals((prev) => prev.filter((a) => a.id !== e.id));
          const meta = approvalMeta.current.get(e.id);
          approvalMeta.current.delete(e.id);
          const made = approvalOutcomeBlocks(e, meta, nextId, Date.now());
          if (!made.length) return;
          setBlocks((prev) => [
            ...prev,
            /**
             * 会话级授权只留一次：同一工具重复点「总是允许」不该刷出多行。
             * 只对授权行去重 —— 拒绝行走 count 合并（见 `mergeDenyNotes`），
             * 在这里按文本去重会让累计次数永远停在 1。
             *
             * 允许和拒绝都已在块上标 ephemeral：点掉审批卡的瞬间就传达完了，
             * 工具行上的「已拦截」才是拒绝的持久证据。
             */
            ...made.filter(
              (n) => !(n.quiet && !n.deny && prev.some((p) => p.kind === "notice" && p.text === n.text)),
            ),
          ]);
          for (const n of made) {
            if (!n.ephemeral) continue;
            dismissEphemeral(n.id);
          }
          return;
        }

        /** 自动重试：让用户看到"在重试"而不是一直转圈。 */
        case "retry":
          if (retryTimerRef.current) {
            window.clearTimeout(retryTimerRef.current);
            retryTimerRef.current = null;
          }
          if (e.phase === "start") {
            const startedAt = Date.now();
            const delayMs = e.delayMs ?? 0;
            setRetry({
              attempt: e.attempt,
              max: e.maxAttempts ?? 0,
              delayMs,
              message: e.message,
            });
            /*
             * end 事件可能被登记键闸门丢掉，也可能在 sleep 期间根本还没发。
             * 宣告的等待过了再留余量，仍没收到 end，就把黄条和「等待重试」收掉。
             */
            retryTimerRef.current = window.setTimeout(() => {
              retryTimerRef.current = null;
              setRetry(null);
            }, retryClearDelayMs(delayMs, Date.now(), startedAt));
          } else {
            setRetry(null);
          }
          if (e.phase === "failed") {
            const text = `自动重试 ${e.attempt} 次后仍失败：${e.message || "未知错误"}\n可以检查网络或模型凭据后重试。`;
            setBlocks((prev) => {
              const next = appendRuntimeError(prev, text, nextId);
              scheduleRuntimeErrorDismiss(prev, next);
              return next;
            });
          }
          return;

        /**
         * bash 被真阻断 —— 必须看得见，否则用户以为命令跑了。
         *
         * ★ 优先就地收敛 `tool-start` 建立的那条 running 块：一次调用
         * 只该有一张卡片。原来无条件新建 error 块，旧块永远停在
         * 「正在执行」；拒绝已落地、答案已生成，上面却还转着圈。
         * 收敛规则与边界见 tool-settle.ts。
         */
        case "shell-blocked": {
          setBlocks((prev) => {
            const closed = closeOpenThinking(prev);
            const settled = settleRunningTools(closed, {
              tool: e.tool,
              lastOnly: true,
              reason: e.reason,
            });
            if (settled !== closed) return settled;
            // 没有对应的 tool-start（工具被拦在启动前）也要显示出来
            return [
              ...closed,
              {
                id: nextId(),
                kind: "tool",
                at: Date.now(),
                call: {
                  callId: `shell-${Date.now()}`,
                  tool: e.tool,
                  arg: e.command,
                  phase: "error",
                  blocked: { requested: e.command, reason: e.reason },
                },
              },
            ];
          });
          void refresh();
          return;
        }

        case "path-rewritten":
          // 挂到最近一次同工具的调用上，让"改写"可见
          setBlocks((prev) => {
            const idx = findLastTool(prev, e.tool);
            if (idx < 0) return prev;
            const target = prev[idx];
            if (target.kind !== "tool" || !target.call) return prev;
            const copy = [...prev];
            copy[idx] = { ...target, call: { ...target.call, rewrite: { from: e.from, to: e.to } } };
            return copy;
          });
          return;

        case "path-blocked":
          setBlocks((prev) => {
            const idx = findLastTool(prev, e.tool);
            const mark = (b2: ChatBlock): ChatBlock =>
              b2.kind === "tool" && b2.call
                ? {
                    ...b2,
                    call: {
                      ...b2.call,
                      phase: "error",
                      blocked: { requested: e.requested, reason: e.reason },
                    },
                  }
                : b2;
            if (idx < 0) {
              // 没有对应的 tool-start（工具被拦在启动前）也要显示出来
              return [
                ...closeOpenThinking(prev),
                {
                  id: nextId(),
                  kind: "tool",
                  at: Date.now(),
                  call: {
                    callId: `blocked-${Date.now()}`,
                    tool: e.tool,
                    arg: e.requested,
                    phase: "error",
                    blocked: { requested: e.requested, reason: e.reason },
                  },
                },
              ];
            }
            const copy = [...prev];
            copy[idx] = mark(prev[idx]);
            return copy;
          });
          void refresh();
          return;

        case "turn-end":
          setStreaming(false);
          setTurnEndedAt(Date.now());
          void refreshList();
          /**
           * 过程块收尾：把本轮所有 thinking 块标记为 done。
           *
           * ⚠️ 不能只看最后一块 —— thinking 之后紧跟着就是 assistant 的
           * 正文块，prev 的末项一般都是 assistant，导致 done 永远标不上，
           * 过程块卡在"正在处理…"不折叠（实测踩到）。
           * 这里遍历所有 thinking 块统一收尾。
           */
          setBlocks((prev) => closeOpenThinking(prev));
          void refresh();
          return;

        case "context":
          setCtx({ tokens: e.tokens, window: e.window, percent: e.percent });
          return;

        case "stats":
          setStats({ userMessages: e.userMessages, assistantMessages: e.assistantMessages, toolCalls: e.toolCalls });
          return;

        case "compaction":
          setCompacting(e.phase === "start");
          setBlocks((prev) => {
            const closed = closeOpenThinking(prev);
            const text = e.phase === "start"
              ? `上下文压缩中（${reasonLabel(e.reason)}）…`
              : e.failed
                ? `压缩未完成（${reasonLabel(e.reason)}）：${e.errorMessage ?? "原因未知"}`
                : `上下文已压缩（${reasonLabel(e.reason)}）${e.tokensBefore != null && e.tokensAfter != null ? `：${e.tokensBefore} → ${e.tokensAfter} tok` : ""}`;
            return applyCompactionEvent(closed, { phase: e.phase, text, at: Date.now() }, nextId);
          });
          return;

        case "skill-draft":
          if (!e.name || !e.preview.trim()) return;
          setSkillDraft({
            action: e.action,
            name: e.name,
            reason: e.reason,
            preview: e.preview,
          });
          return;

        case "expert-grew":
          /**
           * 技能已经挂到专家。就地合并，专家页不用再拉一次设置。
           * 设置镜像慢一拍时，卡片上的技能标签不会出现。
           */
          setSettings((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              agents: prev.agents.map((a) => a.id === e.expertId
                ? { ...a, ownedSkills: e.ownedSkills }
                : a),
            };
          });
          setBlocks((prev) => [...closeOpenThinking(prev), {
            id: nextId(),
            kind: "notice",
            at: Date.now(),
            text: `技能「${e.skillName}」已挂到专家「${e.expertName}」。打开专家页即可看到，不用重新扫描。`,
          }]);
          return;

        /**
         * agent 彻底停下（无自动重试 / 压缩 / 排队续跑）—— 收敛「假活」
         * 的权威信号。主进程早已发出这条事件（pi-runtime.ts 的
         * agent_settled），渲染层却一直没有 case，被 default 静默吞掉：
         * 只要本轮因审批拒绝或断流漏了一条 tool-end，残留的 running
         * 工具块就永远转圈，哪怕答案正文已经写完。
         *
         * 待决审批不是假活：卡还在等人点，工具块必须保持 running。
         */
        /**
         * 插话队列快照：唯一能给「待送达」一个确定终态的信号。
         *
         * resolved 里的句子是刚从 SDK 队列消失（= 已注入当前轮）的插话，
         * 这时才在消息流里画用户气泡。发送当下不乐观画块，避免用户看到
         * 一条其实还在队列里、甚至随后被中止撤回的消息。
         */
        case "queue-update": {
          queueSeq.current += 1;
          setQueueEvent({
            seq: queueSeq.current,
            steering: e.steering,
            followUp: e.followUp,
            resolved: e.resolved,
          });
          if (e.resolved.length > 0) {
            /**
             * 送达 = 已经交给模型。主进程在 settled 之后用 prompt() 开新一轮，
             * 所以这里要把状态拉回执行中，否则界面停在"已结束"，
             * 用户看着补充发出去了，却连中止按钮都没有。
             */
            setStreaming(true);
            setAborted(false);
            turnSawEventRef.current = true;
            setBlocks((prev) => [
              ...closeOpenThinking(prev),
              ...e.resolved.map((r) => ({
                id: nextId(),
                kind: "user" as const,
                text: r.text,
                at: Date.now(),
                steerNote: r.outcome === "handled" ? "插话已由扩展处理" : "补充说明 · 已续跑，接着这一轮继续",
              })),
            ]);
          }
          return;
        }

        case "settled": {
          if (approvalMeta.current.size > 0) return;
          setStreaming(false);
          setBlocks((prev) =>
            closeOpenThinking(
              settleRunningTools(prev, {
                reason: e.aborted
                  ? "本轮已中止，未收到工具执行结果。"
                  : "本轮已结束，但未收到工具执行结果（审批被拒绝或事件中断），命令未执行。",
              }),
            ),
          );
          void refresh();
          return;
        }

        case "error":
          turnErrorReportedRef.current = true;
          setBlocks((prev) => {
            const next = appendRuntimeError(closeOpenThinking(prev), describeRuntimeError(e.message), nextId);
            scheduleRuntimeErrorDismiss(prev, next);
            return next;
          });
          setStreaming(false);
          return;

        default:
          return;
      }
    });

    return () => {
      off();
      offSaved?.();
    };
    // refresh 是稳定引用；这里只在挂载时订阅一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 启动运行时。失败时把原始错误显示出来，不降级。
   *
   * `projectId` 决定会话目录落在项目内还是租户级：
   * 有值 → `{tenant}/_projects/{id}/_conversations/{conv}`，
   * 无值 → `{tenant}/_conversations/{conv}`（旧行为，完全兼容）。
   */
  const start = useCallback(async (opts?: {
    tenantId?: string;
    conversationId?: string;
    projectId?: string;
    /**
     * 会话工作目录（P3/A6：/worktree 派生的新会话绑定 worktree 路径）。
     * 只在**新建**会话时有意义；常规切换不传，主进程按会话目录解析。
     */
    cwd?: string;
  }): Promise<boolean | "view"> => {
    /*
     * 每次 start 都先清任务圆：目标会话的清单由主进程在「接回 parked
     * runtime / adopt 换身份」时整份重放，新建的 runtime 则本来就是空的。
     * 主进程不反过来发空清单事件 —— 启动是异步的，那会在启动窗口里
     * 覆盖掉刚到达的真实清单（实测真窗口门禁 2026-11-07）。
     */
    setTaskList([]);
    const b = bridge();
    if (!b) {
      setConn("unavailable");
      setError("未在 Electron 窗口中运行：请在 npm run electron:dev 下使用");
      return false;
    }
    /**
     * 已经连上时切会话，不把连接态打回「启动中」。
     *
     * 侧栏的转圈读的就是这个状态。同工作区切换主进程会复用已加载的
     * 模型 / 技能 / MCP，界面不该再显示成整段重启。冷启动（还没 ready）
     * 仍走 starting，失败也仍要标出来。
     */
    if (connRef.current !== "ready") setConn("starting");
    setError("");
    errorRef.current = "";
    /**
     * 先等设置加载完再启动 —— 否则 trustRef 还是默认值 "partial"，
     * 会被当成显式选择压掉用户保存的偏好（见 settingsLoaded 注释）。
     * 设置加载失败不阻断启动：主进程侧还有自己的 settings.trust 兜底。
     */
    await settingsLoaded.current?.catch(() => null);
    const r = await b.start({ ...opts, trust: trustRef.current });
    if (r.ok && r.viewedOnly) {
      /*
       * 只读查看：另一条会话还在跑，主进程拒绝新建 runtime。
       * 连接态不能动（当前挂着的那条还在工作），只提示用户这是历史视图。
       *
       * ref 必须同步写：setViewingOnly 要等下一次渲染才更新 ref，
       * 而 send() 可能在同一个事件循环里就被触发（点了会话立刻发消息），
       * 晚一拍就会把消息打进另一条 runtime。
       */
      setConn("ready");
      viewingOnlyRef.current = true;
      setViewingOnly(true);
      /* 只读视图是别人的历史，不能沿用上一条会话的「正在处理」。 */
      setStreaming(false);
      return "view";
    }
    if (r.ok) {
      viewingOnlyRef.current = false;
      setViewingOnly(false);
      setWorkspace(r.workspace);
      setConn("ready");
      /**
       * ★ 恢复执行态必须在历史回填之前，且以主进程为准。
       *
       * 切回一条还在跑的会话时，主进程接回的是原 runtime（reused），
       * 但渲染层刚清过 blocks/streaming。若这里保持 idle，回填完的
       * 最后一轮会被 turnPhase 判成「已完成」，要等下一个 text/tool
       * 事件才翻回「正在处理」—— 那段时间用户以为任务已经做完了。
       * 新建的实例回 executing:false，等价于原先的清 idle。
       */
      setStreaming(Boolean(r.executing));
      /**
       * 切回一条还在等审批的会话时，主进程会立刻重发原来的卡。
       * 这里不能先清空：事件比下面的历史回填更早到，先清会把卡清掉。
       */
      const restored = await b.pendingApprovals().catch(() => []);
      if (restored.length) {
        setApprovals(restored.map((a) => ({
          id: a.id,
          tool: a.tool,
          target: a.command,
          matchedRule: a.matchedRule,
          ruleOrigin: a.ruleOrigin,
          scopeName: a.scopeName,
          scopeProposal: a.scopeProposal,
          timeoutMs: 180_000,
          issuedAt: Date.now(),
        })));
        for (const a of restored) approvalMeta.current.set(a.id, { tool: a.tool, target: a.command });
      }
      await refresh();
      /**
       * 首次启动也要回填：上次关掉应用时这个会话里已有的对话，
       * 不能让用户重开后看到一片空白（那会让人以为记录丢了）。
       * hydrateHistory 内部有"界面非空就不覆盖"的保护，
       * 所以这里直接调不会和事件流打架。
       */
      await hydrateHistory();
      return true;
    }
    /**
     * 复用失败（例如本轮还在执行）时，旧会话还在、连接没断。
     * 打成 error 会让侧栏变成「启动失败」，和事实相反。
     */
    if (connRef.current !== "ready") setConn("error");
    errorRef.current = r.error;
    setError(r.error);
    return false;
  }, [refresh, hydrateHistory]);

  const send = useCallback(async (text: string) => {
    const b = bridge();
    if (!b || !text.trim()) return;
    /**
     * 延迟创建的新任务：第一条消息才真正建会话。
     *
     * 必须在 setBlocks 之前切 —— 切换会清空界面，先画再清会闪一下，
     * 而且用户消息会丢。切失败就停在原地并报错，不把消息发进旧会话
     * （那正是"点了新建、结果还在旧对话里办公"）。
     */
    if (pendingNew.current) {
      const intent = pendingNew.current;
      pendingNew.current = null;
      const switched = intent.projectId
        ? (await newProjectConversationRef.current(intent.projectId)).ok
        : await switchConversationRef.current(`task-${Date.now()}`);
      /**
       * `"view"` 不等于新建成功：另一条会话还挂着审批/执行，主进程只给了
       * 只读历史。这时候不能把消息发出去 —— 它会打进另一条 runtime。
       */
      if (switched !== true) {
        pendingNew.current = intent;
        setBlocks((prev) => [...prev, {
          id: nextId(), kind: "error", at: Date.now(),
          text: "新建任务失败，消息未发送",
        }]);
        return;
      }
      /**
       * 子对话继承专家：intent.agentId 有值（从专家会话发起"新对话"）
       * 就把该专家应用并绑定到刚建的会话——比 switchConversation 里的
       * onAgentResolved 早一步（此时 SessionMeta 还没有这个新会话的记录，
       * onAgentResolved 会回落底座）。切完 onAgentChanged 会把绑定补写上。
       */
      if (intent.agentId) {
        const preset = (await bridge()?.settings?.())?.agents.find((a) => a.id === intent.agentId);
        if (preset) await applyPreset(preset);
      }
    }
    /**
     * 只读查看时主区是另一条会话的历史。
     * 这里必须拦下：发出的消息会打进正在挂着的另一条 runtime。
     */
    if (viewingOnlyRef.current) {
      setBlocks((prev) => [...prev, {
        id: nextId(), kind: "error", at: Date.now(),
        text: "这条会话正在被只读查看（另一条任务还在执行），等它结束后再发送",
      }]);
      return;
    }
    const clean = text.trim();
    setBlocks((prev) => [...prev, { id: nextId(), kind: "user", text: clean, at: Date.now() }]);
    /**
     * ★ 发送即进入"执行中"，不等首个 text/thinking 事件。
     *
     * 之前只在收到 text_delta / thinking_delta 时才 setStreaming(true)。
     * 后果：纯工具执行阶段（尤其 bash 长命令）一个文本事件都没有，
     * streaming 始终 false → 中止按钮不渲染 → 用户**无法打断**。
     * 实测复现：发"bash sleep 8"，3 秒后查 UI，streaming=false、
     * 按钮列表里只有"完全信任"，中止按钮压根不存在。
     */
    setStreaming(true);
    setAborted(false);
    setSelfReview(null);
    setGate(null);
    setBypass([]);
    /**
     * 一轮只报一次错。零响应看门狗从这一刻计时：SDK 空回复、宿主挂住、
     * 事件被登记键闸门掐断时，一个 pi:event 都到不了渲染层，只有它能兜底。
     */
    turnErrorReportedRef.current = false;
    turnSawEventRef.current = false;
    if (noResponseTimerRef.current) clearTimeout(noResponseTimerRef.current);
    noResponseTimerRef.current = setTimeout(() => {
      if (turnSawEventRef.current || turnErrorReportedRef.current) return;
      setBlocks((prev) => [...prev, {
        id: nextId(), kind: "notice", at: Date.now(), text: NO_RESPONSE_MESSAGE,
      }]);
      setStreaming(false);
    }, NO_RESPONSE_TIMEOUT_MS);
    try {
      const r = await b.prompt(clean, activeConvIdRef.current || undefined);
      if (!r.ok && !turnErrorReportedRef.current) {
        setBlocks((prev) => {
          const next = appendRuntimeError(prev, describeRuntimeError(r.error), nextId);
          scheduleRuntimeErrorDismiss(prev, next);
          return next;
        });
      }
    } catch (err) {
      if (!turnErrorReportedRef.current) {
        setBlocks((prev) => {
          const next = appendRuntimeError(
            prev,
            describeRuntimeError((err as Error)?.message ?? String(err)),
            nextId,
          );
          scheduleRuntimeErrorDismiss(prev, next);
          return next;
        });
      }
    } finally {
      if (noResponseTimerRef.current) {
        clearTimeout(noResponseTimerRef.current);
        noResponseTimerRef.current = null;
      }
      /* b.prompt 等整轮结束才 resolve；无论事件有没有送到，执行态都必须收。 */
      setStreaming(false);
    }
  }, []);

  /**
   * 执行中插话。不新开一轮，也不在界面上乐观画一条用户消息。
   *
   * 主进程空闲时会拒绝。真正送达由 `queue-update` 事件确认后再画气泡；
   * ChatPage 会先把这条消息放进可见的「待送达」队列，用户始终看得到内容。
   *
   * ⚠️ `disposition` 不能像以前那样在这里吞掉：`queued`（进了 steering
   * 队列）与 `handled`（被 input handler 消费）是两种不同终态，UI 要区分。
   */
  const steer = useCallback(async (text: string) => {
    const b = bridge();
    const clean = text.trim();
    if (!b || !clean) return { ok: false as const, error: "无法插话" };
    /**
     * 界面认为没在执行，就不要发给主进程。
     *
     * 主进程的 isStreaming 会比界面早一拍变 true：启动、切会话时它可能
     * 已经在跑内部收尾，这时 steer 会被收进队列，但界面上什么都看不到。
     * 用户会以为发出去了。空闲时一律拒绝，让他改走普通发送。
     */
    if (!streamingRef.current) {
      return { ok: false as const, error: "当前没有正在执行的轮次，请直接发送" };
    }
    const r = await b.steer(clean);
    if (!r.ok) return { ok: false as const, error: r.error };
    return { ok: true as const, queued: r.queued, disposition: r.disposition };
  }, []);

  /**
   * 撤回全部未送达插话（不停当前轮），返回原文供回填输入框。
   *
   * 不在消息流里留「插话未送达」红条：原文已经回到输入框，
   * 再挂一条错误块只会一直占着对话框。
   */
  const clearSteer = useCallback(async (): Promise<string[]> => {
    return (await bridge()?.steerClear?.()) ?? [];
  }, []);

  /** 本会话思考档位。不落盘，下次启动回到运行时默认。 */
  const setThinkingLevel = useCallback(async (level: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "需在 Electron 窗口内运行" };
    return b.setThinkingLevel(level);
  }, []);

  /**
   * 复制一段文本到剪贴板。
   *
   * 为什么不用 `navigator.clipboard` 直接写：Electron 里在非安全上下文
   * （file://）下它会失败，而渲染层没有 fs。走主进程没有额外成本，
   * 且失败时能真正报错而不是静默丢内容。
   * 兜底：clipboard 不可用时退到 execCommand（和 Markdown.tsx 的代码复制一致）。
   */
  const copyText = useCallback(async (text: string): Promise<boolean> => {
    if (!text.trim()) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
        return true;
      } catch {
        return false;
      }
    }
  }, []);

  /**
   * 找一段 user 文本对应的 Pi 会话树 entryId。
   *
   * ## 为什么按文本匹配，不按块 id
   *
   * 渲染层的块 id 是我们自己编的（`nextId()` / 历史回填的 `h0`），
   * 与 Pi 会话树的 entryId 没有映射关系。两者之间**唯一**的桥梁是
   * `forkPoints()` 返回的 `{ entryId, text }`。
   *
   * 匹配策略：从后往前找第一个文本完全相同的 fork 点。
   * 从后往前是因为用户重复问同一个问题时，最近的那次更可能是他要操作的；
   * 完全相等而不是模糊匹配，避免匹配到一条语气相近但实际不同的消息。
   *
   * 找不到就返回 undefined —— 上层据此**禁用**分支按钮并说明原因，
   * 绝不拿假 id 去 navigate。
   */
  const resolveEntryId = useCallback(async (userText: string): Promise<string | undefined> => {
    const b = bridge();
    if (!b) return undefined;
    const points = await b.forkPoints().catch(() => []);
    const target = userText.trim();
    if (!target) return undefined;
    for (let i = points.length - 1; i >= 0; i -= 1) {
      if (points[i].text.trim() === target) return points[i].entryId;
    }
    return undefined;
  }, []);

  /**
   * 重新生成某一轮：回到该轮的提问处，重发同一段文本。
   *
   * ## 为什么必须先 navigate 再 prompt
   *
   * Pi 的会话是追加式的。直接再 prompt 一次会变成"用户问了两遍"，
   * 模型看到重复提问会困惑。先 `navigate(entryId)` 把会话树指针移回
   * 那一轮的提问处（`summarize: true` 让被丢弃的分支折叠成摘要而不是
   * 凭空消失），再 prompt 就等于"这一问第一次被回答"。
   *
   * ## 找不到 entryId 时怎么办
   *
   * 退回"直接重发"。这是有损的（会多出一条重复提问），但比什么都不做好 ——
   * 而且此时会明确告知用户。**不假装成功**。
   */
  const regenerateTurn = useCallback(async (
    userText: string,
  ): Promise<{ ok: boolean; message: string }> => {
    const b = bridge();
    if (!b || !userText.trim()) return { ok: false, message: "运行时未就绪" };
    if (streaming) return { ok: false, message: "本轮还在执行，先中止" };

    const entryId = await resolveEntryId(userText);
    if (entryId) {
      const nav = await b.navigate(entryId);
      if (!nav.ok) {
        return { ok: false, message: `回退到本轮失败：${nav.error}` };
      }
      /**
       * 回退后本地 blocks 已失效（后面那几轮在会话树里被折叠了）。
       * 清空再重填，让界面与会话状态一致 —— 不做乐观更新。
       */
      setBlocks([]);
    }

    setStreaming(true);
    setAborted(false);
    setSelfReview(null);
    setGate(null);
    setBypass([]);
    setBlocks((prev) => [
      ...prev,
      { id: nextId(), kind: "user", text: userText.trim(), at: Date.now() },
    ]);
    const r = await b.prompt(userText, activeConvIdRef.current || undefined);
    if (!r.ok) {
      setStreaming(false);
      setBlocks((prev) => [...prev, { id: nextId(), kind: "error", at: Date.now(), text: r.error }]);
      return { ok: false, message: r.error };
    }
    return {
      ok: true,
      message: entryId ? "已回退到本轮并重新生成" : "未找到分叉点，已直接重发（会多出一条提问）",
    };
  }, [streaming, resolveEntryId]);

  /**
   * 从某一轮分叉：把会话指针移到该轮提问处，**不重发**。
   *
   * 与「重新生成」的唯一差别就是最后不发 prompt —— 分叉之后用户自己
   * 输入新的问题，形成另一条路径。后续轮次被折叠成摘要保留（可回溯）。
   */
  const branchFromTurn = useCallback(async (
    entryId: string,
  ): Promise<{ ok: boolean; message: string }> => {
    const b = bridge();
    if (!b) return { ok: false, message: "运行时未就绪" };
    const r = await b.navigate(entryId);
    if (!r.ok) return { ok: false, message: `分叉失败：${r.error}` };
    setBlocks([]);
    setStreaming(false);
    setAborted(false);
    await refresh();
    return { ok: true, message: "已从该轮分叉，后续内容折叠为摘要（可在会话树里回溯）" };
  }, [refresh]);

  /** 返回被清掉的未送达插话原文：ChatPage 必须回填，否则用户内容凭空消失。 */
  const abort = useCallback(async (): Promise<string[]> => {
    /*
     * 只读查看时主区是历史，不是正在执行的轮次。
     * 中止按钮点下去必须打当前挂着的 runtime，而不是什么都没有。
     */
    if (viewingOnlyRef.current) return [];
    const r = await bridge()?.abort();
    const restored = r?.restored ?? [];
    setStreaming(false);
    setAborted(true);
    /** 主进程 abort 已把挂起审批按 deny 结算并广播 approval-resolved；
     *  技能草案卡没有对应事件，这里就地清掉 —— 中止是全局意图，没有
     *  "轮次停了但草案还等你确认" 的中间态。 */
    setSkillDraft(null);
    /**
     * 中止后必须留一条可见痕迹。
     *
     * 为什么不是静默：续跑时用户需要知道"上一轮是被我主动停的、停在哪"。
     * 没有这条记录，下一轮的模型看到的是半截上下文，容易重复已完成的
     * 步骤或答非所问。这条 notice 同时充当 UI 上的续跑提示。
     */
    const abortNoteId = nextId();
    setBlocks((prev) => [
      ...prev,
      {
        id: abortNoteId,
        kind: "notice",
        ephemeral: true,
        text: "已中止本轮执行。输入内容可继续 —— 会在中断处往下接。",
        at: Date.now(),
      },
    ]);
    dismissEphemeral(abortNoteId);
    void refresh();
    return restored;
  }, [refresh]);

  /**
   * 手动压缩上下文。
   *
   * 返回值是**给人看的结果**，不只是成功/失败：
   *
   *   · 失败原因要翻译成中文。实测 SDK 会抛
   *     "Nothing to compact (session too small)" —— 这句原文直接进聊天区，
   *     用户看到的是一行英文红字，既不知道发生了什么，也不知道该怎么办。
   *     它其实是个**正常的、可预期的状态**（内容还不够多，压了没意义），
   *     不该表现为"运行时错误"。
   *
   *   · 成功也要有反馈。原来点了按钮什么都没有（压缩在后台发生，
   *     只有盯着 token 数字变化才知道成功了），用户会以为没生效。
   *     所以这里把压缩前后的 token 数带回去。
   */
  const compact = useCallback(async (): Promise<{ ok: boolean; message: string }> => {
    const b = bridge();
    if (!b) return { ok: false, message: "运行时未就绪，稍后再试" };

    const before = await b.snapshot().catch(() => null);
    const r = await b.compact();
    const after = await b.snapshot().catch(() => null);

    if (r && !r.ok) {
      const msg = compactErrorMessage(r.error);
      /** 不再往聊天区塞错误块 —— 压缩失败不是"对话出错"，是操作反馈。 */
      return { ok: false, message: msg };
    }

    const t0 = before?.context?.tokens ?? null;
    const t1 = after?.context?.tokens ?? null;
    if (t0 != null && t1 != null && t1 < t0) {
      return { ok: true, message: `已压缩：${fmtTok(t0)} → ${fmtTok(t1)} tok` };
    }
    return { ok: true, message: "压缩完成" };
  }, []);

  /**
   * 列出可回退的检查点（`/rewind` 菜单的数据源）。
   *
   * 失败时返回空列表 + error，而不是抛 —— 用户敲了 `/rewind` 却看到
   * 一个红色堆栈是最糟的反馈；空列表配合 error 文案至少能说清原因。
   */
  const listCheckpoints = useCallback(async (): Promise<{
    ok: boolean;
    error?: string;
    items: Array<{ entryId: string; codeId?: string; label: string; files: number; hasCode: boolean }>;
  }> => {
    const b = bridge();
    if (!b) return { ok: false, error: "运行时未就绪，稍后再试", items: [] };
    try {
      const r = await b.checkpoints();
      return { ok: r.ok, error: r.error, items: r.items ?? [] };
    } catch (e) {
      return { ok: false, error: (e as Error).message, items: [] };
    }
  }, []);

  /**
   * 回退到某个检查点。
   *
   * 回退会**改磁盘文件**，所以成功后要刷新快照（token/文件树可能变了），
   * 让 UI 立刻反映真实状态；而不是等用户下一次操作才发现不一致。
   */
  const rewind = useCallback(
    async (entryId: string, scope: "both" | "code" | "conversation", codeId?: string) => {
      const b = bridge();
      if (!b) return { ok: false, reason: "运行时未就绪，稍后再试" } as const;
      const r = await b.rewind({ entryId, scope, codeId });
      if (r?.ok) await refresh();
      return r;
    },
    [refresh],
  );

  const setTrust = useCallback(async (t: TrustLevel) => {
    setTrustState(t);
    trustRef.current = t;
    await bridge()?.setTrust(t);
    await refresh();
  }, [refresh]);

  /**
   * 把自治度策略下发到**主进程**（唯一生效点）。
   *
   * ## 为什么不是"存 localStorage + effect 自动作答"
   *
   * 那是旧实现，本质是"先弹审批卡、再由 UI 补一句同意"—— 策略没有
   * 参与准入判定，只是替用户点了按钮。三个真实后果见
   * electron/plugins/enterprise/permission-hook.ts 顶部：IPC 往返翻倍、
   * 渲染层一卸载策略就消失、以及 allow 被写成会话内永久授权。
   *
   * 现在策略只走这一条路：主进程 setPolicy → 准入路径上先裁决。
   * 渲染层不再持有"权威策略"，只镜像显示。
   */
  const setWorkGraphMode = useCallback(async (enabled: boolean) => {
    return bridge()?.setWorkGraphMode(enabled) ?? { ok: false as const, error: "运行时未连接" };
  }, []);

  const setPolicy = useCallback(async (p: SessionPolicy, opts?: { persist?: boolean }) => {
    setPolicyState(p);
    const r = await bridge()?.setPolicy(p, opts);
    if (r?.ok && r.policy) setPolicyState(r.policy as SessionPolicy);
    return r ?? { ok: false as const, error: "无桥接" };
  }, []);

  /** 读回主进程当前策略（切会话/重开窗口后对齐，避免两边各存一份）。 */
  const syncPolicy = useCallback(async () => {
    const r = await bridge()?.getPolicy();
    if (r?.policy) setPolicyState(r.policy as SessionPolicy);
    return r ?? null;
  }, []);

  /** 切换工具集：以主进程回传的 SDK 真实名单为准。 */
  const setTools = useCallback(async (names: string[]) => {
    const r = await bridge()?.setTools(names);
    await refresh();
    return r ?? { ok: false as const, error: "无桥接" };
  }, [refresh]);

  /** 应用智能体预设。返回主进程的真实应用结果。 */
  const applyPreset = useCallback(async (preset: AgentPreset) => {
    const r = await bridge()?.applyPreset(preset);
    if (r?.ok) {
      setActivePresetId(preset.id);
      setTrustState(r.trust);
      trustRef.current = r.trust;
      /**
       * 会话绑定专家：主进程 pi:preset:apply 是权威记录点（写
       * settings.conversationAgents）。必须**重拉 settings**——绑定是
       * 刚刚在主进程落盘的，本地的旧 settings 里没有它，UI 徽标会
       * 慢一拍（真实 UI 走查抓到：applyPreset ok 但徽标不出）。
       * 会话 id 取 activeConvIdRef（镜像 snapshot.conversationId）。
       */
      try {
        const fresh = await bridge()?.settings();
        if (fresh) setSettings(fresh);
      } catch { /* 重拉失败不影响切换本身 */ }
      onAgentChangedRef.current?.(preset.id, activeConvIdRef.current);
    }
    await refresh();
    return r ?? { ok: false as const, error: "无桥接" };
  }, [refresh]);

  /** 切换会话 = 用新的 conversationId 重启运行时（真实换目录），并回填该会话历史。 */
  /**
   * 切换会话。
   *
   * `projectId` 必须跟着传 —— 项目内的会话目录是
   * `{tenant}/_projects/{id}/_conversations/{conv}`，
   * 不传的话 `sessionWorkspace()` 会算出租户级路径，
   * 于是"点开项目里的会话"实际切到另一个（可能不存在的）目录，
   * 表现为历史空白、文件工具写到错的地方。
   */
  const switchConversation = useCallback(async (
    conversationId: string,
    projectId?: string,
  ): Promise<boolean | "view" | "blocked"> => {
    /* 用户主动去了别的会话 = 放弃那个还没开口的新任务 */
    pendingNew.current = null;
    setBlocks([]);
    setTurnEndedAt(null);
    /*
     * 先清任务圆：目标会话的清单由主进程在 ready / 接回 parked runtime 时
     * 整份重放。不清的话 start() 的异步窗口里，用户会看到上一条会话的
     * 任务清单挂在新会话上（实测 2026-11-07）。
     */
    setTaskList([]);
    /*
     * 切走时先清画面上的卡。目标会话如果还停着审批，
     * start() 会在历史回填之前把原来那张卡放回来。
     */
    const b = bridge();
    /**
     * 写盘结果必须同步回本地 settings 镜像。
     *
     * App 的 activeConvId 读 rt.settings.conversationId。以前这里只调 bridge，
     * 不 setSettings —— 切到 B 后界面仍认为"正在看 A"，于是「会话需要你的确认」
     * 横幅被判成当前会话自己等确认而不渲染，侧栏高亮也留在 A。
     */
    if (b) {
      const next = await b.saveSettings({ conversationId });
      if (next) setSettings(next);
    }
    const started = await start({ conversationId, projectId });
    if (!started && /还有会话正在执行/.test(errorRef.current)) {
      /*
       * 保存被挡住之后，这条错误会留在 rt.error 里。
       * 人点侧栏只是想换页面看别的会话，不是又保存了一次。
       * 把原文带回去，上层才不会再弹一次「切换失败：未知错误」。
       */
      return "blocked";
    }
    if (started) {
      const viewedOnly = started === "view";
      viewingOnlyRef.current = viewedOnly;
      setViewingOnly(viewedOnly);
      /**
       * 只读视图的主区是 B 的历史，A 的审批卡不能画在这里：
       * viewedOnly 时主进程 runtime 为 null，卡上的「允许/拒绝」根本递不到 A。
       * 清掉卡片，改由顶部横幅把人带回 A 再恢复原卡。
       */
      setApprovals([]);
      approvalMeta.current.clear();
      /*
       * 非只读时 start() 已经按主进程回传的 executing 设好 streaming。
       * 这里再无条件清成 idle，等于把刚恢复的「正在处理」又抹掉，
       * 最后一轮又会先显示「已完成」。
       */
      if (viewedOnly) setStreaming(false);
      setRetry(null);
      setCompacting(false);
      /** 列表刷新不能省：横幅的黄点数据来自 conversations[].activity。 */
      if (viewedOnly) await refreshList();
      else await refresh();
      /*
       * 切会话必须 force（界面刚被清空），且必须带目标会话 id。
       *
       * 不带 id 时主进程读的是「当前 runtime」的历史。start 若因别的
       * 会话在跑而只换视图、或复用路径有偏差，回填进来的就是上一条
       * 会话的内容 —— 表现为「新开的专家会话里带着历史对话」。
       * 带 id 时主进程按 conversationKey 精确匹配，匹配不上就按 id
       * 从磁盘读，绝不会串到别的会话。
       */
      await hydrateHistory({ force: true, conversationId, projectId });
      /**
       * ★ 会话绑定专家：切进会话后自动应用它名下的专家。
       *
       * 普通对话 → coding 底座；记过专家的 → 切回那个专家。
       * 这是"每个会话卡有自己的身份"（对齐 qclaw）的另一半——
       * applyPreset 只负责"记"，这里负责"回"。
       * onAgentResolved 由 App 层注入（读 SessionMeta + 当前专家表，
       * 返回要应用的 preset 或 null 表示保持现状）。
       */
      const target = viewedOnly ? null : await onAgentResolvedRef.current?.(conversationId);
      if (target) await applyPreset(target);
      const pending = viewedOnly
        ? []
        : await b?.pendingApprovals().catch(() => []) ?? [];
      if (pending.length) {
        /*
         * 历史回填把没写完的工具画成 error。审批还在，那一轮不是失败。
         * 按命令把最后一条对得上的工具改回 running，turnPhase 才不会标
         * 「这一轮有失败」。对不上就不改，避免把真失败涂成还在跑。
         */
        setBlocks((prev) => {
          const next = [...prev];
          for (const a of pending) {
            for (let i = next.length - 1; i >= 0; i -= 1) {
              const row = next[i];
              if (row.kind !== "tool" || !row.call) continue;
              if (row.call.tool !== a.tool) continue;
              if (row.call.arg !== a.command) continue;
              next[i] = { ...row, call: { ...row.call, phase: "running", callId: a.id } };
              break;
            }
          }
          return next;
        });
        setApprovals(pending.map((a) => ({
          id: a.id,
          tool: a.tool,
          target: a.command,
          timeoutMs: 180_000,
          issuedAt: Date.now(),
        })));
        for (const a of pending) approvalMeta.current.set(a.id, { tool: a.tool, target: a.command });
        setBlocks((prev) => {
          const seen = new Set(prev.flatMap((row) => row.kind === "tool" && row.call?.callId ? [row.call.callId] : []));
          const restored = pending.filter((a) => !seen.has(a.id)).map((a) => ({
            id: a.id,
            kind: "tool" as const,
            at: Date.now(),
            call: { callId: a.id, tool: a.tool, arg: a.command, phase: "running" as const },
          }));
          return restored.length ? [...restored, ...prev] : prev;
        });
      }
    }
    /**
     * `"view"` 也是切换成功，只是只读查看。返回 false 会让上层弹
     * 「切换失败：未知错误」（实测 2026-11-07：停在审批卡的会话切走必现）。
     */
    return started;
  }, [start, refresh, refreshList, hydrateHistory]);
  switchConversationRef.current = switchConversation;

  /**
   * 新建任务：**只登记意图，不建会话**。
   *
   * 会话在用户真正发出第一条消息时才创建（见 send()）。
   * 点一下就建的后果有两个：运行时要整实例重启（界面卡住数秒），
   * 以及没说一句话的空会话堆满侧栏。
   *
   * projectId 有值 = 这个新任务归到该项目下，发出时走项目会话。
   */
  const newConversation = useCallback((projectId?: string, /** 子对话继承的专家 id（可选，空 = 底座）。 */ agentId?: string) => {
    pendingNew.current = { projectId: projectId || undefined, agentId: agentId || undefined };
    /*
     * 只登记「下一条消息再新建」，不碰当前 runtime，也不清画面上的块和审批。
     *
     * 点「新建任务」并不切走主进程。清掉 blocks / approvals 之后，
     * 顶部横幅点回来走的是同一条会话，不会重新拉卡 —— 卡没了，
     * 这一轮又被画成失败。欢迎页自己不渲染这些块。
     */
    return true;
  }, []);

  const readFile = useCallback(async (relPath: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接：仅在 Electron 窗口内可用" };
    return b.readFile(relPath);
  }, []);

  /**
   * /worktree <分支>（P3/A6）：派生隔离工作区。返回路径后由调用方
   * start({ conversationId, cwd: path }) 新建会话——这里是"加工作区"，
   * 不切走当前会话；派生是加会话，不是迁移。
   */
  const createWorktree = useCallback(async (branch: string) => {
    const b = bridge();
    if (!b?.worktreeCreate) return { ok: false as const, error: "无桥接：仅在 Electron 窗口内可用" };
    return b.worktreeCreate(branch);
  }, []);

  /** 会话目录文件树（`@` 补全与工作区页面共用，同一份真实数据）。 */
  const filetree = useCallback(async (root?: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    return b.filetree(root);
  }, []);

  /** 可用技能（Pi 资源加载器扫描结果）。 */
  const skills = useCallback(async () => {
    const b = bridge();
    if (!b) return [] as import("./bridge").SkillInfo[];
    return b.skills();
  }, []);

  /** 长期记忆（租户级 MEMORY.md）。 */
  const memory = useCallback(async () => {
    const b = bridge();
    if (!b) {
      return {
        path: "", exists: false, content: "", enabled: true,
        userPath: "", userContent: "",
        semanticCount: 0, userCount: 0,
        autoExtract: true, lastExtractAt: null, lastExtractOps: 0,
      };
    }
    return b.memory();
  }, []);

  /** 保存记忆内容 / 切换注入开关。 */
  const memorySave = useCallback(async (payload: { content: string; enabled: boolean }) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    return b.memorySave(payload);
  }, []);

  /**
   * 记忆清理：列出需要人工过目的条目（aging + stale）。
   *
   * 没有对应的批量删除封装 —— 逐条确认是产品约束（见 memory-curation.ts）。
   * 界面层拿不到任何"一次删多条"的入口，想加也必须先改这里。
   */
  const memoryCuration = useCallback(async () => {
    const b = bridge();
    if (!b) return { items: [], total: 0 };
    return b.memoryCuration();
  }, []);

  /* ── 内嵌浏览器面板（ADR-0011）── */
  const browserState = useCallback(async (threadId: string) => {
    const b = bridge();
    if (!b) return { enabled: false, tabs: [], active: null };
    return b.browserState(threadId);
  }, []);
  const browserOpen = useCallback(async (payload: { threadId: string; url: string }) => {
    const b = bridge();
    if (!b) return { ok: false, error: "no bridge" };
    return b.browserOpen(payload);
  }, []);
  const browserClose = useCallback(async (payload: { threadId: string; tabId: string }) => {
    const b = bridge();
    if (!b) return { ok: false, error: "no bridge" };
    return b.browserClose(payload);
  }, []);
  const browserNavigate = useCallback(async (payload: { threadId: string; tabId: string; url?: string; direction?: "back" | "forward" | "reload" }) => {
    const b = bridge();
    if (!b) return { ok: false, error: "no bridge" };
    return b.browserNavigate(payload);
  }, []);
  const browserTakeover = useCallback(async (payload: { tabId: string; held: boolean }) => {
    const b = bridge();
    if (!b) return { ok: false };
    return b.browserTakeover(payload);
  }, []);
  const browserRect = useCallback(async (rect: { x: number; y: number; width: number; height: number } | null) => {
    const b = bridge();
    if (!b) return { ok: false };
    return b.browserRect(rect);
  }, []);
  const browserSecretInput = useCallback(async (payload: { id: string; value: string | null }) => {
    const b = bridge();
    if (!b) return { ok: false };
    return b.browserSecretInput(payload);
  }, []);

  /**
   * 上下文预算（压缩阈值 + 重读预算）。
   *
   * 按需查询，不常驻轮询：它只在"用户想知道为什么压缩/读得少"时才需要。
   */
  const contextBudget = useCallback(async () => {
    const b = bridge();
    if (!b) return null;
    return b.contextBudget();
  }, []);

  /** 开关 L1 轻量清理（默认关闭，理由见 bridge 注释）。 */
  const setContextPrune = useCallback(
    async (payload: { enabled: boolean; keepRecent?: number; maxCharsPerResult?: number }) => {
      const b = bridge();
      if (!b) return { ok: false, error: "无桥接" };
      return b.setContextPrune(payload);
    },
    [],
  );

  /** L1 状态（上次清理结果 + 缓存判据输入）。 */
  const contextPruneInfo = useCallback(async () => {
    const b = bridge();
    if (!b) return null;
    return b.contextPruneInfo();
  }, []);

  /**
   * L1 的持久化设置（用户的选择）。
   *
   * 与 `contextPruneInfo` 分开：那个是"当前 runtime 的实际状态"，
   * 这个是"落盘的用户选择"。未启动会话时前者恒为 false，
   * 用它渲染开关会让用户以为设置丢了。
   */
  const contextPruneSettings = useCallback(async () => {
    const b = bridge();
    if (!b) return null;
    return b.contextPruneSettings();
  }, []);

  /** 压缩净收益（单次 + 趋势）。按需查询，不常驻轮询。 */
  const contextPayoff = useCallback(async () => {
    const b = bridge();
    if (!b) return null;
    return b.contextPayoff();
  }, []);

  /** 确认一条记忆仍然成立（重置新鲜度时钟，不改事实文本）。 */
  const memoryConfirm = useCallback(async (payload: { text: string }) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    return b.memoryConfirm(payload);
  }, []);

  /** 删除一条记忆（单条；主进程会先备份整份文件）。 */
  const memoryDelete = useCallback(async (payload: { text: string }) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    return b.memoryDelete(payload);
  }, []);

  /** 保存用户画像层（USER.md）。 */
  const memorySaveProfile = useCallback(async (payload: { content: string }) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    return b.memorySaveProfile(payload);
  }, []);

  /** 手动触发一次自动萃取（绕过节流）。 */
  const memoryExtract = useCallback(async () => {
    const b = bridge();
    if (!b) return { applied: 0, skipped: 0 };
    return b.memoryExtract();
  }, []);

  /** 自动萃取开关（落盘 + 即时生效）。 */
  const memoryAuto = useCallback(async (payload: { enabled: boolean }) => {
    const b = bridge();
    if (!b) return { ok: false as const, enabled: payload.enabled };
    return b.memoryAuto(payload);
  }, []);

  /** 技能沉淀审批（落盘 + 即时生效）。 */
  const setSkillWriteApproval = useCallback(async (payload: { enabled: boolean }) => {
    const b = bridge();
    if (!b) return { ok: false as const, enabled: payload.enabled };
    const r = await b.skillWriteApproval(payload);
    if (r.ok) {
      setSettings((prev) => prev ? { ...prev, skillWriteApproval: r.enabled } : prev);
    }
    return r;
  }, []);

  /** 日记（agent_end 自动落盘的轮次记录，最近 2 天）。 */
  const diary = useCallback(async () => {
    const b = bridge();
    if (!b) return { path: "", exists: false, content: "" };
    return b.diary();
  }, []);

  /**
   * 跨会话翻过去说过的话（FTS5 trigram 检索日记 + 本会话轨迹）。
   *
   * ## 为什么这里要包一层而不是让组件直接调 bridge
   *
   * 桥接调用要处理"桥不存在"（首帧 / 无 Electron）这一档。每个组件各写
   * 一遍 `if (!b) return ...` 迟早会漏一处，漏的那处就是白屏。
   * 统一在这里返回空 hits —— 空态由组件说明原因，不编数据。
   *
   * ## 为什么空查询直接返回，不发 IPC
   *
   * `RecallIndex` 的 `parseRecallQuery` 对空串会走"空产出短路"，但那是
   * **过了 IPC 之后**才短路。在渲染侧拦掉，每敲一个字的输入法候选过程
   * 都不会打一次主进程。
   */
  const searchHistory = useCallback(async (query: string) => {
    const q = String(query ?? "").trim();
    if (!q) return { ok: true, hits: [] as Array<{ file: string; line: number; text: string }> };
    const b = bridge();
    if (!b) return { ok: false, error: "无桥接", hits: [] as Array<{ file: string; line: number; text: string }> };
    return b.searchHistory(q);
  }, []);

  /** 删除会话（连目录一起删；成功后刷新列表）。 */
  const deleteConversation = useCallback(async (id: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    const r = await b.deleteConversation(id);
    if (r.ok) void refresh();
    return r;
  }, [refresh]);

  /** 重命名只改显示名。成功后立刻刷新，避免侧栏还显示旧的首条消息。 */
  const renameConversation = useCallback(async (id: string, title: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    const r = await b.renameConversation(id, title);
    if (r.ok) void refresh();
    return r;
  }, [refresh]);

  /** 保存到已有工作空间 = 搬目录。当前会话主进程会拒绝。 */
  const moveConversation = useCallback(async (id: string, projectId: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    const r = await b.moveConversation(id, projectId);
    if (r.ok) void refresh();
    return r;
  }, [refresh]);

  /** 独立窗口走另一个进程，当前列表不需要刷新。 */
  const openConversationWindow = useCallback(async (id: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    return b.openConversationWindow(id);
  }, []);

  /* ─────────── 项目（Project） ─────────── */

  /**
   * 项目清单。
   *
   * 没有独立 state：项目与会话列表属于同一份"磁盘现状"，都从
   * snapshot/refresh 那条链路来。多加一个 state 会引出"项目已删、
   * 列表还在"这类双源不一致。
   */
  const projects = useCallback(async () => {
    const b = bridge();
    if (!b) return [] as import("./bridge").ProjectInfo[];
    return b.projects();
  }, []);

  const createProject = useCallback(async (input: { name?: string; id?: string; linkedDirs?: string[] }) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    const r = await b.createProject(input);
    if (r.ok) {
      void refresh();
      /**
       * 建完立刻切进新项目下的新会话。
       *
       * 为什么不只建项目：用户点"新建项目"的真实意图是"开始在这个项目里
       * 干活"。只建一个空项目目录，还得再点一次"新建会话"才进得去，
       * 多一步且容易被误解为没生效。
       */
      const c = await b.newProjectConversation(r.project.id);
      if (c.ok) {
        const ok = await start({ conversationId: c.conversationId, projectId: r.project.id });
        if (ok === true) {
          await refresh();
          await hydrateHistory({ force: true });
        }
      }
    }
    return r;
  }, [refresh, start, hydrateHistory]);

  const updateProject = useCallback(async (id: string, patch: { name?: string; linkedDirs?: string[] }) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    const r = await b.updateProject(id, patch);
    if (r.ok) void refresh();
    return r;
  }, [refresh]);

  /** 删项目：只删记录，目录保留（可逆）。 */
  const deleteProject = useCallback(async (id: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    const r = await b.deleteProject(id);
    if (r.ok) void refresh();
    return r;
  }, [refresh]);

  /**
   * 在项目下新建会话并切过去。
   *
   * 与 createProject 里的那一段同构，但这里不建项目 —— 侧栏上
   * 每个项目行都有"+"，用的就是这条。
   */
  const newProjectConversation = useCallback(async (projectId: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    const c = await b.newProjectConversation(projectId);
    if (!c.ok) return c;
    const ok = await start({ conversationId: c.conversationId, projectId });
    if (ok === true) {
      await refresh();
      /* 同 switchConversation：按目标会话 id 回填，别把旧 runtime 的历史带进新会话。 */
      await hydrateHistory({ force: true, conversationId: c.conversationId, projectId });
    }
    return ok ? { ok: true as const, conversationId: c.conversationId } : { ok: false as const, error: "切换会话失败" };
  }, [start, refresh, hydrateHistory]);
  newProjectConversationRef.current = newProjectConversation;

  const projectMemory = useCallback(async (projectId: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    return b.projectMemory(projectId);
  }, []);

  const saveProjectMemory = useCallback(async (projectId: string, text: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    return b.saveProjectMemory(projectId, text);
  }, []);

  /** 工作区空间占用（右栏空间管理用）。 */
  const workspaceStats = useCallback(async () => {
    const b = bridge();
    if (!b) return { root: "", totalBytes: 0, totalFiles: 0, buckets: [] };
    return b.workspaceStats();
  }, []);

  /** 清理可清理项（会话快照 / 证据链日志）。 */
  const workspaceClean = useCallback(async (key: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    return b.workspaceClean(key);
  }, []);

  /** 上下文用量分布（点开 ctx chip 时按需拉，不常驻轮询）。 */
  const contextBreakdown = useCallback(async () => {
    const b = bridge();
    if (!b) return null;
    return b.contextBreakdown();
  }, []);

  /**
   * 把多智能体的**成本汇总**回填到对应的 agent-run 块。
   *
   * ## 为什么需要这个入口（数据到不了 UI 的真实原因）
   *
   * `multiAgent` 是由 ChatPage 直接调 IPC 发起的，返回值里有
   * `details[].usage.totalTokens`，但 **blocks 是 usePiRuntime 的内部
   * state，ChatPage 碰不到**。于是用量数据到了前端却没有落点 ——
   * 这正是"token 计量拿得到但不显示"的最后一环。
   *
   * 这里按 traceId 找块。找不到就静默返回：多智能体可能因形态判定
   * 被拦（根本没有 agent-run 块），那不是错误。
   *
   * ## 为什么要传 traceId 而不是取"最后一个 agent-run"
   *
   * 用户可能连着跑两次，第二次跑时第一次的块还在。按位置找会写错块。
   */
  const attachAgentCost = useCallback((traceId: string, cost: {
    text: string; tokens: number | null; hint?: string;
  }) => {
    setBlocks((prev) => {
      /* 从后往前找：同一个 traceId 一般只有一块，但倒序更快命中最近的。 */
      for (let i = prev.length - 1; i >= 0; i -= 1) {
        const b = prev[i];
        if (b.kind !== "agent-run" || b.run?.traceId !== traceId) continue;
        const updated: ChatBlock = { ...b, run: { ...b.run, cost } };
        return [...prev.slice(0, i), updated, ...prev.slice(i + 1)];
      }
      return prev;
    });
  }, []);

  /**
   * 最近一次压缩后重读的结果。
   *
   * 为什么要单独查：重读是**静默发生**的（fail-open，失败只打日志）。
   * 没有这个查询口时，"重读没生效"和"跳过了所有文件"在界面上完全一样
   * —— 都只是"上下文里没有文件内容"，用户无从判断。
   */
  const undo = useCallback(async (): Promise<{ ok: boolean; message: string }> => {
    const b = bridge();
    if (!b) return { ok: false, message: "运行时未就绪，稍后再试" };
    const r = await b.undo();
    if (!r.ok) return { ok: false, message: r.error };
    return { ok: true, message: `已撤销：${r.files.join("、")}` };
  }, []);

  const compactRecall = useCallback(async () => {
    const b = bridge();
    if (!b) return null;
    return b.compactRecall();
  }, []);

  /** 新建技能（沉淀为可复用的 /技能）。 */
  const skillCreate = useCallback(async (payload: { name: string; description: string }) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接" };
    return b.skillCreate(payload);
  }, []);

  /** 系统文件选择对话框（附件用）。 */
  const chooseFiles = useCallback(async () => {
    const b = bridge();
    if (!b) return [] as string[];
    return b.chooseFiles();
  }, []);

  /**
   * 保存粘贴的图片到本地，返回真实路径。
   *
   * 没有 bridge（浏览器预览）时返回明确错误，而不是静默成功 ——
   * 静默成功会让用户以为图附加上了，实际发出去什么都没有。
   */
  const savePastedImage = useCallback(async (name: string, bytes: Uint8Array) => {
    const b = bridge();
    if (!b) {
      return { ok: false, error: "浏览器预览里无法保存图片，请在 Cortex 窗口内粘贴" };
    }
    return b.savePastedImage(name, bytes);
  }, []);

  /** 历史条数（App 用来判断"要不要跳过欢迎页"）。 */
  const historyCount = useCallback(async () => {
    const b = bridge();
    if (!b) return 0;
    const h = await b.history();
    return h.length;
  }, []);

  /** 用系统默认程序打开一个路径（MCP 配置、技能文件）。 */
  const openPath = useCallback(async (p: string) => {
    const b = bridge();
    if (!b || !p) return;
    await b.openPath(p);
  }, []);

  /** MCP 服务器清单。 */
  const mcpServers = useCallback(async () => {
    const b = bridge();
    if (!b) return [] as import("./bridge").McpServerInfo[];
    return b.mcpServers();
  }, []);

  /** 增/删 MCP 服务器（cfg 传 null 表示删除）。 */
  const saveMcpServer = useCallback(async (name: string, cfg: unknown | null) => {
    const b = bridge();
    if (!b) return { ok: false, error: "无桥接" };
    return b.saveMcpServer(name, cfg);
  }, []);

  const mcpConfigPath = useCallback(async () => {
    const b = bridge();
    if (!b) return "";
    return b.mcpConfigPath();
  }, []);

  /* ── 安装：审查 → 探活 → 写配置 ── */

  /** 安装前静态审查（不执行任何东西；无桥接时返回 blocked 而不是假 pass）。 */
  const auditInstall = useCallback(async (req: {
    kind: "npm-package" | "local-script" | "skill";
    name: string; scriptPath?: string; packageSpec?: string;
  }) => {
    const b = bridge();
    if (!b) {
      return {
        verdict: "blocked" as const,
        findings: [{ rule: "no-bridge", severity: "block" as const, message: "无桥接，无法审查" }],
        capabilities: { network: [], filesystem: false, shell: false, credentials: false },
        secureCredStore: false,
      };
    }
    return b.auditInstall(req);
  }, []);

  const installMcp = useCallback(async (req: Parameters<NonNullable<ReturnType<typeof bridge>>["installMcp"]>[0]) => {
    const b = bridge();
    if (!b) return { ok: false, error: "无桥接" };
    const r = await b.installMcp(req);
    await refresh();
    return r;
  }, [refresh]);

  const uninstallMcp = useCallback(async (name: string) => {
    const r = await bridge()?.uninstallMcp(name);
    await refresh();
    return r ?? { ok: false, removedConfig: false, removedSecrets: 0 };
  }, [refresh]);

  const probeMcp = useCallback(async (req: Parameters<NonNullable<ReturnType<typeof bridge>>["probeMcp"]>[0]) => {
    const b = bridge();
    if (!b) return { ok: false, tools: [], stage: "spawn" as const, error: "无桥接" };
    return b.probeMcp(req);
  }, []);

  /** 权限预演（真的跑一遍，记录实际访问）。 */
  const dryRunMcp = useCallback(async (req: Parameters<NonNullable<ReturnType<typeof bridge>>["dryRunMcp"]>[0]) => {
    const b = bridge();
    if (!b) {
      return {
        ok: false, started: false, accesses: [],
        divergence: { sensitivePaths: [], internalHosts: [], spawned: [] },
        exitCode: null, stderrTail: "", elapsedMs: 0, error: "无桥接",
      };
    }
    return b.dryRunMcp(req);
  }, []);

  const toolSecrets = useCallback(async (owner?: string) => {
    const b = bridge();
    if (!b) return [] as import("./bridge").SecretInfo[];
    return b.toolSecrets(owner);
  }, []);

  const setToolSecret = useCallback(async (p: { owner: string; key: string; value: string }) => {
    const b = bridge();
    if (!b) return { ok: false, error: "无桥接" };
    return b.setToolSecret(p);
  }, []);

  const credentialStoreSecure = useCallback(async () => {
    const b = bridge();
    if (!b) return false;
    return b.credentialStoreSecure();
  }, []);

  const confirmSkillDraft = useCallback(async (confirmed: boolean) => {
    const b = bridge();
    if (!b) return;
    setSkillDraftBusy(true);
    try {
      const result = await b.confirmSkillDraft(confirmed);
      const outcome: SkillDraftConfirmResult = interpretSkillDraftConfirm(confirmed, result);
      setSkillDraft(null);
      if (outcome.status === "discarded") return;
      if (outcome.status === "installed") {
        setBlocks((prev) => [...prev, {
          id: nextId(),
          kind: "notice",
          quiet: true,
          at: Date.now(),
          text: `已建立技能骨架：${outcome.file}`,
        }]);
        await refresh();
        return;
      }
      if (outcome.status === "needs-review") {
        const reviewed = await b.installSkill({
          source: "generated",
          name: outcome.name,
          markdown: outcome.markdown,
          confirmed: true,
        });
        setBlocks((prev) => [...prev, {
          id: nextId(),
          kind: reviewed.ok ? "notice" : "error",
          quiet: reviewed.ok,
          at: Date.now(),
          text: reviewed.ok
            ? `已更新技能「${outcome.name}」`
            : `技能未写入：${reviewed.error || "审查未通过"}`,
        }]);
        if (reviewed.ok) await refresh();
        return;
      }
      setBlocks((prev) => [...prev, {
        id: nextId(),
        kind: "error",
        at: Date.now(),
        text: outcome.error,
      }]);
    } finally {
      setSkillDraftBusy(false);
    }
  }, [refresh]);

  const installSkill = useCallback(async (req: Parameters<NonNullable<ReturnType<typeof bridge>>["installSkill"]>[0]) => {
    const b = bridge();
    if (!b) return { ok: false, error: "无桥接" };
    const r = await b.installSkill(req);
    await refresh();
    return r;
  }, [refresh]);

  /** 扫描技能仓库（不安装）。 */
  const scanSkillRepo = useCallback(async (repoUrl: string) => {
    const b = bridge();
    if (!b) return { ok: false, error: "无桥接", skills: [] };
    return b.scanSkillRepo(repoUrl);
  }, []);

  const uninstallSkill = useCallback(async (name: string, file?: string) => {
    const r = await bridge()?.uninstallSkill(name, file);
    await refresh();
    return r ?? { ok: false, error: "无桥接" };
  }, [refresh]);


  /**
   * 回传审批决定。
   *
   * 主进程返回 { ok:false } 表示该 id 已不在待审批表里（超时、重复点击、
   * 或点到了另一份 runtime）。卡片必须撤掉，否则用户会对着它反复点。
   *
   * 提示全会话只留一行：连点四次不能堆四张蓝卡把窗口占满。
   * 文案不写死「超时」—— 失效原因不止超时，写死会让人以为自己看错了时间。
   */
  const decideApproval = useCallback(async (id: string, decision: "allow" | "always" | "deny") => {
    const b = bridge();
    if (!b) return;
    setApprovalBusy(id);
    const r = await b.approve(id, decision, activeConvIdRef.current || undefined);
    setApprovalBusy(null);
    if (!r.ok) {
      setApprovals((prev) => prev.filter((a) => a.id !== id));
      const at = Date.now();
      setBlocks((prev) => {
        const noted = noteStaleApproval(prev, nextId, at);
        dismissEphemeral(noted.id, at);
        return noted.blocks;
      });
    }
  }, []);

  /**
   * 执行用户敲的 `!` 命令。
   *
   * 结果同时做两件事：
   *   1. 推一条工具块到界面（用户要立刻看见输出）
   *   2. 由主进程写 trace（证据链不区分"谁发起的"）
   */
  const runShell = useCallback(async (command: string): Promise<import("./bridge").ShellResult> => {
    const b = bridge();
    if (!b) return { ok: false, error: "无桥接：仅在 Electron 窗口内可用" };
    return b.shell(command);
  }, []);

  /** 把 `!` 命令结果画进对话（工具块形态，和模型发起的调用视觉一致）。 */
  const pushShellResult = useCallback(
    (command: string, r: Awaited<ReturnType<typeof runShell>>) => {
      /**
       * ShellResult 是带 `ok` 判别字段的联合类型。
       * 不能先算一个 boolean 再用 `"error" in r` 二次判断 ——
       * 那样收窄路径会互相打架，TS 会把分支推成 never
       * （报错"Property 'output' does not exist on type 'never'"）。
       * 直接按 `r.ok` 收窄，两个分支的类型就都是确定的。
       */
      const text = r.ok ? (r.output || "(无输出)") : r.error;
      setBlocks((prev) => [
        ...prev,
        {
          id: nextId(),
          kind: "tool",
          at: Date.now(),
          call: {
            callId: `shell-${Date.now()}`,
            tool: "bash",
            arg: command,
            phase: r.ok ? "ok" : "error",
            result: text,
            error: r.ok ? undefined : text,
            durationMs: r.ok ? r.durationMs : undefined,
          },
        },
      ]);
    },
    [],
  );

  /** 持久化设置（落 userData/cerebro-settings.json），返回写回后的真实对象。 */
  const saveSettings = useCallback(async (patch: Partial<Settings>) => {
    const b = bridge();
    if (!b) return null;
    const next = await b.saveSettings(patch);
    setSettings(next);
    return next;
  }, []);

  /**
   * 切换展示密度。
   *
   * 顺序：先改本地（立即生效）→ 再落盘（持久化）。
   * 反过来会让用户点了按钮后等一个 IPC 往返才看到变化。
   * 落盘失败不回滚本地：用户的选择是对的，重启后回到旧值比"点了没反应"好，
   * 而且下一次成功保存会带上正确的值。
   */
  const setDensity = useCallback((next: TranscriptDensity) => {
    const mode = normalizeDensity(next);
    setDensityState(mode);
    void saveSettings({ ui: { ...(settings?.ui ?? { navOpen: true, inspectorOpen: false, compact: false }), density: mode } });
  }, [saveSettings, settings]);

  /* ── 安全中心：审计记录与备份目录 ── */
  const securityAuditList = useCallback(async (limit?: number) => {
    const b = bridge();
    if (!b) return [];
    return b.securityAuditList(limit);
  }, []);
  const securityAuditClear = useCallback(async () => {
    const b = bridge();
    if (!b) return false;
    return b.securityAuditClear();
  }, []);
  const securityAuditExport = useCallback(async () => {
    const b = bridge();
    if (!b) return null;
    return b.securityAuditExport();
  }, []);
  const openBackupDir = useCallback(async () => {
    const b = bridge();
    if (!b) return;
    await b.openPath(await b.backupDir());
  }, []);
  /** 沙箱能力真实探测（docker / 镜像）。 */
  const sandboxProbe = useCallback(async () => {
    const b = bridge();
    if (!b) return null;
    return b.sandboxProbe();
  }, []);

  /** 网关测试连通：直接用表单当前值，不依赖 settings，也不触发 runtime 重启。 */
  const testGateway = useCallback(async (cfg: {
    baseUrl: string;
    apiKey: string;
    model: string;
    providerId: string;
    api?: "openai-completions" | "anthropic-messages";
  }) => {
    const b = bridge();
    if (!b) throw new Error("未在 Electron 窗口中运行，无法测试网关");
    return b.testGateway(cfg);
  }, []);

  /** 任务中心：全部由真实对话块派生，没有演示数据。 */
  const tasks = useMemo<DerivedTask[]>(() => deriveTasks(blocks, streaming, turnEndedAt), [blocks, streaming, turnEndedAt]);

  return {
    conn, error, workspace, blocks, ctx, stats, streaming, trust, viewingOnly,
    snapshot, models, conversations, trace, trajectory, guard, settings, env, activePresetId, tasks,
    start, send, steer, clearSteer, queueEvent, setThinkingLevel, abort, aborted, selfReview, gate, bypass, taskList, compact, undo, setTrust, setTools, applyPreset, saveSettings, testGateway,
    listCheckpoints, rewind,
    policy, setPolicy, setWorkGraphMode, syncPolicy,
    showThinking, setShowThinking,
    density, setDensity,
    copyText, regenerateTurn, branchFromTurn, resolveEntryId,
    switchConversation, newConversation, readFile, refresh, refreshList, hydrateHistory,
    createWorktree,
    projects, createProject, updateProject, deleteProject, newProjectConversation,
    projectMemory, saveProjectMemory,
    filetree, skills, chooseFiles, savePastedImage, runShell, pushShellResult,
    approvals, approvalBusy, decideApproval, retry, compacting,
    workspaceChanges,
    secretInput, setSecretInput,
    pendingBrowserOpen, setPendingBrowserOpen,
    skillDraft, skillDraftBusy, confirmSkillDraft,
    openPath, mcpServers, saveMcpServer, mcpConfigPath,
    auditInstall, installMcp, uninstallMcp, probeMcp, dryRunMcp,
    toolSecrets, setToolSecret, credentialStoreSecure,
    installSkill, uninstallSkill, scanSkillRepo,
    memory, memorySave, memorySaveProfile, memoryExtract, memoryAuto, setSkillWriteApproval,
    memoryCuration, memoryConfirm, memoryDelete, contextBudget, contextPayoff,
    browserState, browserOpen, browserClose, browserNavigate, browserTakeover, browserRect, browserSecretInput,
    setContextPrune, contextPruneInfo, contextPruneSettings,
    skillCreate, diary, deleteConversation, renameConversation, moveConversation, openConversationWindow, contextBreakdown, compactRecall,
    searchHistory,
    workspaceStats, workspaceClean, historyCount,
    securityAuditList, securityAuditClear, securityAuditExport, openBackupDir, sandboxProbe,
    attachAgentCost,
    bridgeAvailable: Boolean(bridge()),
  };
}

/**
 * 对话块 → 任务列表。
 *
 * 一次用户提问 = 一个任务。工具调用数、拦截数从块里数出来。
 *
 * 一轮已经结束（下一条用户消息出现，或当前不在流式中）就是已完成。
 * 工具报错只计入「失败次数」，不把整段对话打成失败 —— 中途一次工具
 * 失败、后面照常答完，用户看到的是结束了的对话，不是失败任务。
 * 只有整轮以 error 块收场、且之后没有助手正文，才标失败。
 */
export function deriveTasks(blocks: ChatBlock[], streaming: boolean, turnEndedAt: number | null): DerivedTask[] {
  const out: DerivedTask[] = [];
  for (const b of blocks) {
    if (b.kind === "user") {
      out.push({
        id: `t${out.length + 1}`,
        title: b.text ?? "(空消息)",
        status: "运行中",
        tools: 0,
        blocked: 0,
        startedAt: b.at,
        endedAt: null,
      });
      continue;
    }
    const cur = out[out.length - 1];
    if (!cur) continue;
    if (b.kind === "tool" && b.call) {
      cur.tools += 1;
      if (b.call.blocked) cur.blocked += 1;
    }
    if (b.kind === "error") cur.status = "失败";
    if (b.kind === "assistant" && b.text?.trim() && cur.status === "失败") {
      cur.status = "运行中";
    }
  }
  if (!streaming) {
    for (let i = 0; i < out.length; i++) {
      const cur = out[i];
      if (cur.status === "失败") continue;
      const next = out[i + 1];
      cur.status = "已完成";
      cur.endedAt = next
        ? next.startedAt
        : (turnEndedAt != null && turnEndedAt >= cur.startedAt ? turnEndedAt : cur.startedAt);
    }
  }
  return out.reverse();
}

/**
 * 同一轮里同一句运行时错误只留一块。
 *
 * error 事件和 prompt 的 {ok:false} 会各走一趟。去重标记若没挡住，
 * 对话里就会叠两块一模一样的红框，而且都没有消失条件。
 */
export function appendRuntimeError(
  blocks: ChatBlock[],
  text: string,
  nextId: () => string,
  now = Date.now(),
): ChatBlock[] {
  const last = blocks[blocks.length - 1];
  if (last?.kind === "error" && last.text === text) return blocks;
  return [...blocks, { id: nextId(), kind: "error", at: now, text, ephemeral: true }];
}

function findLastTool(blocks: ChatBlock[], tool: string): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "tool" && b.call?.tool === tool) return i;
  }
  return -1;
}

function reasonLabel(reason: string): string {
  return reason === "manual" ? "手动" : reason === "threshold" ? "超阈值" : "溢出恢复";
}

/**
 * 压缩失败原因翻译成中文。
 *
 * SDK 的错误是英文的、且面向开发者。它们大多是**可预期的正常状态**
 * （内容太少、正在跑任务），不该以"运行时错误"的形态出现在对话里。
 */
function compactErrorMessage(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes("nothing to compact") || s.includes("too small")) {
    return "当前内容太少，还不需要压缩";
  }
  if (s.includes("already compacted")) {
    return "刚刚压缩过，暂无新内容可压";
  }
  if (s.includes("already") && s.includes("progress")) {
    return "正在压缩中，请稍候";
  }
  if (s.includes("in progress") || s.includes("busy") || s.includes("running")) {
    return "本轮任务还在执行，结束后再压缩";
  }
  if (s.includes("abort")) {
    return "压缩已取消";
  }
  return `压缩失败：${raw}`;
}

/** token 数显示：大数用 k，避免一长串数字。 */
function fmtTok(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
