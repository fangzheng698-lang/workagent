/**
 * 轨迹归一化（Trajectory Normalization）—— 借鉴 Cerebro trajectory_events.go。
 *
 * ## 原实现的核心设计（值得抄的三点）
 *
 * 1. **只读投影**：`NormalizeTrajectoryEvents` 不写任何东西，调用方拿到的是
 *    一个"视图"。注释写得很明确 —— "callers get a read-only view with no
 *    write path, so this layer cannot corrupt state"。
 *    这一条最关键：审计/回放层一旦有写权限，就可能把证据改掉。
 *
 * 2. **权威源唯一**：`task_trajectories.turns` 是唯一真源，其他都是投影。
 *
 * 3. **一条 tool_call 拆成 call + result 两个事件**：让时间线能分别渲染
 *    "请求"与"响应"，而不是挤在一个块里。
 *
 * ## 桌面版的现状与取舍
 *
 * 现在有三套数据各自为政：
 *   · `.cerebro/trace.jsonl`  —— 权威证据链（prompt / tool / blocked / error）
 *   · `.cerebro/diary/*.md`   —— 人读的日记
 *   · `blocks`（内存）        —— UI 渲染用，刷新即丢
 *
 * 归一化的目标不是"合并三套存储"（那是大改），而是**给它们一个共同的
 * 只读事件视图**：回放、导出、审计都从这一个函数取数，不再各写一遍
 * 解析逻辑。trace.jsonl 仍是权威源。
 */

/** 暴露给时间线的事件类型（与 Cerebro 对齐，去掉桌面版不存在的）。 */
export type TrajectoryEventType =
  | "user_message"      // 用户输入
  | "agent_decision"    // 模型决策/答复
  | "tool_call"         // 发起工具调用
  | "tool_result"       // 工具返回
  | "path_rewritten"    // 路径被归一改写（不是执行结果）
  | "approval_requested"
  | "approval_resolved"
  | "blocked"           // 被隔离策略拦下
  | "error"
  | "compaction"
  | "thinking"          // 思考段（仅元数据：段数/字数/耗时，无原文）
  | "self_review"       // 完成自评
  | "completion_gate"   // 完成门禁
  | "bypass_audit";     // 绕过审计

export interface TrajectoryEvent {
  /** 序号（时间线顺序，从 1 开始）。 */
  seq: number;
  type: TrajectoryEventType;
  /** ISO 时间戳。 */
  at: string;
  /** 工具名（tool_call / tool_result / blocked 时有）。 */
  tool?: string;
  /** 调用 ID（用于把 call 与 result 配对）。 */
  callId?: string;
  /** 一行摘要（UI 直接展示）。 */
  summary?: string;
  /**
   * 状态：ok / fail / blocked / pending。
   *
   * ⚠️ `pending` 的唯一语义是「**正在进行中**」—— UI 会渲染成琥珀色脉冲。
   * 不要把"中性信息 / 非结论"标成 pending（曾经 path_rewritten 与
   * completion_gate:skip 都这么标，结果面板上出现一批永远不结束的条目）。
   * 已定论的中性信息用 `ok`，性质靠 `type` 区分。
   */
  status?: "ok" | "fail" | "blocked" | "pending";
  /** 详情（命令原文、错误原因、模型答复等）。 */
  detail?: string;
  /** 详情是否被截断（避免 UI 误以为这就是全文）。 */
  truncated?: boolean;
  durationMs?: number;
}

/** trace.jsonl 一行的形状（与 pi-runtime 的 TraceRecord 对应）。 */
export interface TraceRow {
  ts: string;
  type: "tool" | "blocked" | "prompt" | "error" | "compaction" | "thinking";
  tool?: string;
  requested?: string;
  resolved?: string;
  ok?: boolean;
  blocked?: boolean;
  reason?: string;
  message?: string;
  durationMs?: number;
}

/** 单条详情上限：超了截断并标记，避免把几 MB 日志灌进导出。 */
const MAX_DETAIL = 4_000;

function clip(s: string | undefined): { text?: string; truncated?: boolean } {
  if (!s) return {};
  return s.length > MAX_DETAIL
    ? { text: `${s.slice(0, MAX_DETAIL)}…`, truncated: true }
    : { text: s };
}

/**
 * 把 trace.jsonl 的行归一化成事件流。
 *
 * ## 与 Cerebro 的一处故意不同
 *
 * Cerebro 把带 output 的 tool_call 拆成两事件。桌面版的 trace 里
 * tool 与 blocked 本身就是分开的行（取消/拦截是独立记录），
 * 所以这里**不再人为拆分** —— 强行拆会让 seq 与实际发生次数对不上，
 * 反而降低可信度。保持"一行 trace = 一个事件"。
 *
 * ## 容错
 *
 * 与 Cerebro 一致：畸形行跳过而不是抛错。回放/导出是只读功能，
 * 不能因为一条脏数据导致整个视图打不开。
 */
export function normalizeTrace(rows: TraceRow[]): TrajectoryEvent[] {
  const events: TrajectoryEvent[] = [];
  let seq = 0;

  for (const r of rows) {
    if (!r || typeof r.ts !== "string") continue;
    seq++;

    switch (r.type) {
      case "prompt": {
        const d = clip(r.message);
        events.push({
          seq, type: "user_message", at: r.ts,
          summary: (r.message ?? "").slice(0, 80),
          detail: d.text, truncated: d.truncated,
        });
        break;
      }
      case "tool": {
        /**
         * 两类同名记录要区分开：
         *   a) path-guard 的改写记录：有 `resolved`、**没有 durationMs**
         *      —— 这是"路径被归一"的事实，不是工具执行结果。
         *   b) tool_execution_end 的执行记录：有 durationMs（可能缺省）
         *
         * 早先两者都当 tool_call 且都标 ok，导致同一次调用在时间线上
         * 出现两条 ok、用户看着像执行了两遍。改写记录现在单独成
         * "path_rewritten" 事件（status=pending，不是工具结论）。
         */
        const isRewrite = Boolean(r.resolved) && r.durationMs === undefined;
        const target = r.resolved || r.requested || "";
        const d = clip(target);
        if (isRewrite) {
          events.push({
            seq, type: "path_rewritten", at: r.ts, tool: r.tool,
            /**
             * 用 ok 而不是 pending。
             *
             * 原实现写 pending 是想表达"这不是工具结论"（改写确实不是执行结果），
             * 但 pending 在 UI 层的语义是"还在进行中" —— 两者含义相反。
             * 后果：路径被改写的**历史**记录会一直显示成琥珀色的"进行中"，
             * 面板上出现一批永远不会结束的条目（实测初始状态就有 9 条）。
             *
             * 语义上它是一段**已完成的既成事实**：路径确实被归一过了。
             * 用 ok 表达"已发生且无异常"才准确；它和 tool_call 靠 type 区分，
             * 不靠 status 区分。
             */
            status: "ok",
            summary: `${r.requested ?? ""} → ${r.resolved ?? ""}`.slice(0, 80),
            detail: d.text, truncated: d.truncated,
          });
          break;
        }
        events.push({
          seq,
          type: "tool_call",
          at: r.ts,
          tool: r.tool,
          status: r.ok === false ? "fail" : "ok",
          summary: target.slice(0, 80),
          detail: d.text,
          truncated: d.truncated,
          durationMs: r.durationMs,
        });
        break;
      }
      case "blocked": {
        const d = clip(r.reason);
        events.push({
          seq, type: "blocked", at: r.ts,
          tool: r.tool, status: "blocked",
          summary: (r.requested ?? r.reason ?? "").slice(0, 80),
          detail: d.text, truncated: d.truncated,
        });
        break;
      }
      case "error": {
        const d = clip(r.message);
        events.push({
          seq, type: "error", at: r.ts, status: "fail",
          summary: (r.message ?? "").slice(0, 80),
          detail: d.text, truncated: d.truncated,
        });
        break;
      }
      case "compaction": {
        events.push({
          seq, type: "compaction", at: r.ts,
          summary: (r.message ?? "上下文压缩").slice(0, 80),
        });
        break;
      }
      case "thinking": {
        /**
         * 思考段：只有元数据（"12 段 / 840 字" + durationMs），没有原文。
         *
         * 它在链条里的作用是**解释空档**：一条长任务里，工具调用之间的
         * 大段时间往往花在推理上。没有这条，时间线上就是莫名的空白。
         *
         * 状态固定 ok —— 思考不存在"失败"这回事（推理了就是推理了）。
         *
         * ⚠️ summary 里**不要**拼"思考"前缀：UI 的类型标签已经写了「思考」，
         * 两处都拼会显示成"思考 思考 17 段 / 69 字"（实测就是这个效果）。
         * 这一层只负责给数据，文案由展示层决定。
         */
        events.push({
          seq,
          type: "thinking",
          at: r.ts,
          status: "ok",
          summary: r.message ?? "",
          durationMs: r.durationMs,
        });
        break;
      }
      default:
        // 未知类型不丢：按原样记一条，便于发现问题（与 Cerebro 的
        // SourceType 透传同思路）
        events.push({
          seq, type: "agent_decision", at: r.ts,
          summary: `未知事件类型：${String((r as { type?: string }).type)}`,
        });
    }
  }
  return events;
}

/**
 * 追加"本轮结论"事件（自评 / 门禁 / 审计）。
 *
 * 为什么单独一个函数：这三条不在 trace.jsonl 里（它们是每轮结束时
 * 才产生的结论，且属于派生数据）。让调用方显式追加，保持
 * "trace 是原始证据、结论文档是派生物"的边界。
 */
export function appendOutcomeEvents(
  events: TrajectoryEvent[],
  at: string,
  outcome: {
    selfReview?: { confidence: number; verdict: string; issues: string[] } | null;
    gate?: { decision: string; failures: string[]; reason: string } | null;
    bypass?: Array<{ ruleId: string; evidence: string; severity: string }>;
  },
): TrajectoryEvent[] {
  const out = [...events];
  let seq = events.length;

  if (outcome.selfReview) {
    seq++;
    out.push({
      seq, type: "self_review", at,
      status: outcome.selfReview.verdict === "pass" ? "ok" : "fail",
      summary: `自评 ${outcome.selfReview.verdict}（置信度 ${Math.round(outcome.selfReview.confidence * 100)}%）`,
      detail: outcome.selfReview.issues.join("\n") || undefined,
    });
  }
  if (outcome.gate) {
    seq++;
    out.push({
      seq, type: "completion_gate", at,
      status: outcome.gate.decision === "pass" ? "ok" : outcome.gate.decision === "skip" ? "pending" : "fail",
      summary: `完成门禁 ${outcome.gate.decision}：${outcome.gate.reason}`,
      detail: outcome.gate.failures.join("\n") || undefined,
    });
  }
  for (const b of outcome.bypass ?? []) {
    seq++;
    out.push({
      seq, type: "bypass_audit", at,
      status: b.severity === "critical" ? "fail" : "pending",
      summary: `隔离审计：${b.evidence}`,
    });
  }
  return out;
}

/** 统计摘要：给导出文件/回放页头用。 */
export function summarize(events: TrajectoryEvent[]): {
  total: number; toolCalls: number; failures: number; blocked: number;
} {
  return {
    total: events.length,
    toolCalls: events.filter((e) => e.type === "tool_call").length,
    failures: events.filter((e) => e.status === "fail").length,
    blocked: events.filter((e) => e.type === "blocked").length,
  };
}

/* ══════════════ 深度详情（trajectoryDeep 的数据契约） ══════════════ */

/**
 * 轨迹深度详情 —— 对齐 deepseek-harness Trajectory 检查器的数据面。
 *
 * 数据源是 Pi session（sessionManager.getBranch()），不是 trace.jsonl：
 * session 里本来就存着 thinking 原文、工具结果全文、逐请求 usage、
 * 完整系统提示词。这里只定义形状，读取逻辑在 pi-runtime.trajectoryDeep()。
 *
 * 边界不变：只读投影。trace.jsonl 仍只记元数据；这里是"用户主动打开
 * 详情时的一次查看"，不改变落盘策略。
 */

/** 单条深度详情的截断上限。比 trace 的 MAX_DETAIL（4k）宽：详情是按需单条拉取。 */
export const MAX_DETAIL_DEEP = 24_000;

/** 截断并标记，UI 据此如实显示"未完"。 */
export function clipDeep(s: string, max = MAX_DETAIL_DEEP): { text: string; truncated: boolean } {
  return s.length > max
    ? { text: `${s.slice(0, max)}…`, truncated: true }
    : { text: s, truncated: false };
}

/** 逐请求 token 用量（与 pi-ai Usage 对齐，只挑 UI 需要的字段）。 */
export interface TrajectoryRequestUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** 推理 token（provider 上报时才有）。 */
  reasoning?: number;
  totalTokens?: number;
  /** 本请求成本（网关计费时才有）。 */
  cost?: number;
}

/** 一次 assistant 响应的请求级事实。 */
export interface TrajectoryAssistantRequest {
  /** 第几轮用户输入（从 1 起）。 */
  turn: number;
  at: string;
  provider?: string;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  durationMs?: number;
  usage?: TrajectoryRequestUsage;
}

/** 一段思考原文（session 里的 thinking content）。 */
export interface TrajectoryThinkingBlock {
  turn: number;
  at: string;
  text: string;
  truncated?: boolean;
}

/** 一条工具结果全文（session 里的 toolResult message）。 */
export interface TrajectoryToolResultBlock {
  turn: number;
  at: string;
  toolCallId: string;
  isError: boolean;
  text: string;
  truncated?: boolean;
}

/** trajectoryDeep() 的返回形状。 */
export interface TrajectoryDeepView {
  /** 当前生效的系统提示词全文（sections 重放后）。 */
  systemPrompt: string | null;
  /** 命名 section（画像/记忆等注入块），名 → 内容。 */
  systemSections: Record<string, string> | null;
  /** 工具清单（toolsAdded 重放后）。 */
  toolsAdded: Array<{ name: string; description?: string }> | null;
  /** 逐请求用量与计时（按轮分组）。 */
  assistantRequests: TrajectoryAssistantRequest[];
  /** 思考原文（按轮）。 */
  thinkingBlocks: TrajectoryThinkingBlock[];
  /** 工具结果全文（按轮）。 */
  toolResults: TrajectoryToolResultBlock[];
  /** session 文件路径（溯源用）。 */
  sessionFile: string | null;
}
