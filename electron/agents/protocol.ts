/**
 * 多 Agent 消息协议（Cortex Agent Protocol, CAP/1）。
 *
 * ## 为什么要有协议，而不是直接传字符串
 *
 * 三种拓扑（主管 / 对等蜂群 / 流水线）如果各写各的消息格式，会出现三个
 * 必然的坑：调度器分不清"这是新任务还是别人的回执"、重投递导致任务被
 * 重复执行、出问题时无法从一个日志里还原"谁让谁做了什么"。
 *
 * 所以这里定一份**拓扑无关**的信封：所有拓扑都用同一套消息，差异只在
 * 调度器怎么路由它。
 *
 * ## 三个设计约束（每一条都对应一个真实故障模式）
 *
 * 1. **幂等**：每条消息带 `id`（发送方生成、全局唯一）。重投递/重试
 *    必须复用同一个 id —— 接收方按 id 去重。没有这条，网络抖动就会
 *    变成"同一个任务被执行两次"（对文件写入类任务是灾难）。
 *
 * 2. **可追溯**：`traceId` 贯穿整条链（用户的一次提问 = 一个 traceId），
 *    `from`/`to`/`parentId` 组成因果关系。没有这条，
 *    「A 失败了，是 B 给错了输入还是 A 自己错」无法回答。
 *
 * 3. **有边界**：`ttlMs` 与 `deadlineAt` 让每条消息自带寿命。
 *    没有这条，一个卡住的 worker 会让整条流水线永久挂起。
 *
 * ## 版本
 *
 * `v: 1` 写进每条消息。日后加字段是向后兼容的，但**语义变了必须升版本**，
 * 否则老 worker 会用旧语义处理新消息 —— 静默错比报错难查。
 */

/** 协议版本。不兼容变更必须递增。 */
export const PROTOCOL_VERSION = 1 as const;

/** 消息类型 —— 覆盖"派活 / 交活 / 移交 / 协商 / 状态 / 心跳 / 熔断"。 */
export type MessageType =
  /** 派发任务。主管→worker、流水线上游→下游、对等节点互相请求。 */
  | "task"
  /** 任务结果。成功或失败都在这里表达（不要用"没有消息"表示失败）。 */
  | "result"
  /** 移交控制权（流水线换手、对等节点让出主责）。 */
  | "handoff"
  /** 协商请求（对等模式：征求方案 / 请求帮助 / 提议分工）。 */
  | "negotiate"
  /** 状态播报（进度、里程碑，非终态）。 */
  | "status"
  /** 心跳。用于检测僵死 worker，不承载业务语义。 */
  | "heartbeat"
  /** 熔断通知（某节点/某依赖进入熔断，上游必须降级）。 */
  | "circuit-open";

/**
 * 消息信封 —— 所有类型共用。
 *
 * `payload` 按 `t` 做判别联合，见下方 Payload 类型。
 */
export interface Envelope<T extends MessageType = MessageType> {
  /** 协议版本。接收方发现版本不认识就拒收（fail-closed）。 */
  v: typeof PROTOCOL_VERSION;
  /** 消息类型（判别字段用短名 `t`，减少日志体积）。 */
  t: T;
  /**
   * 消息 id —— **幂等键**。发送方生成，重试必须复用。
   * 格式建议 `<agentId>-<单调计数>-<随机>`，人眼可读便于排障。
   */
  id: string;
  /** 整条链的追踪 id（一次用户提问 = 一个 traceId）。 */
  traceId: string;
  /** 发送方 agent id。 */
  from: string;
  /** 接收方 agent id；`"*"` 表示广播（仅对等拓扑的 negotiate/status 用）。 */
  to: string;
  /** 触发本消息的上一条消息 id（因果关系）。根消息为 null。 */
  parentId: string | null;
  /** 发送时间（epoch ms）。用于排序与超时计算，不用来做业务判断。 */
  at: number;
  /** 本条消息的存活时间；超时未处理视为失败，由调度器补发或熔断。 */
  ttlMs: number;
  /** 绝对截止时间（epoch ms）。越接近它，接收方越应降级为"快速失败"。 */
  deadlineAt: number;
  /** 业务载荷。 */
  payload: Payload[T];
  /**
   * 是否可重试。接收方/调度器据此决定超时后是重发还是直接判失败。
   * 默认不重试 —— 有副作用的操作（写文件、发请求）盲目重试比失败更糟。
   */
  retryable?: boolean;
  /** 尝试次数（从 1 开始）。超过调度器上限即熔断。 */
  attempt?: number;
}

/** 各消息类型的载荷。 */
export interface Payload {
  /** 派活：`title` 短标题，`instruction` 完整指令，`acceptance` 验收标准。 */
  task: {
    /** 短标题（UI 列表用，不超过 ~40 字）。 */
    title: string;
    /** 完整指令。必须自包含 —— worker 看不到主管的上下文。 */
    instruction: string;
    /**
     * 验收标准。**必须可判定**。
     * "做得好"不是验收标准；"生成的文件里包含 X 且能通过 Y 命令"才是。
     */
    acceptance: string[];
    /** 允许使用的工具白名单；空数组 = 只读/仅推理。边界控制靠它。 */
    tools?: string[];
    /** 工作目录边界（相对会话根）；越界即拒绝。 */
    cwdBound?: string;
    /** 期望产出物（文件路径 / 数据形状），便于验收与 UI 展示。 */
    expectedOutputs?: string[];
    /** 拓扑相关元数据（不参与语义判断，只做投影）。 */
    meta?: Record<string, unknown>;
  };
  /** 交活：成功带 `output`，失败带 `error`（两者互斥）。 */
  result: {
    ok: boolean;
    /** 成功时的产出摘要（长文本应落文件，这里放路径 + 摘要）。 */
    output?: string;
    /** 失败原因。**必须可行动** —— "出错了"不是原因。 */
    error?: string;
    /** 产出物路径（相对会话根）。 */
    artifacts?: string[];
    /** 用量，便于成本归因。 */
    /**
     * 用量，便于成本归因与配额判定。
     *
     * `totalTokens` 是**该子任务的输入+输出总量**（来自 SDK 的
     * `getSessionStats().tokens.total`）。配额层用它累计 ——
     * 只有 inputTokens/outputTokens 分项时无法直接累加（不同模型
     * 的计价方式不同），所以单列一个总数字段。
     */
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; costUsd?: number };
    /** 自评是否满足 acceptance（调度器不盲信，但作为初筛信号）。 */
    selfCheck?: { passed: boolean; notes?: string };
  };
  /** 移交：把剩余工作与控制权交给下游。 */
  handoff: {
    /** 移交原因（"阶段完成"/"能力不足"/"超时"）。 */
    reason: string;
    /** 已完成的产物，下游接着做。 */
    artifacts?: string[];
    /** 给下游的补充说明（别忘了下游看不到你俩之前的对话）。 */
    note?: string;
  };
  /** 协商：对等节点之间的请求。 */
  negotiate: {
    /** 议题：`propose`（提议分工）/ `help`（求助）/ `review`（求评审）/ `claim`（认领）。 */
    intent: "propose" | "help" | "review" | "claim";
    /** 议题内容。 */
    body: string;
    /** 期望对方在多久内答复；超时则发起方自行决策。 */
    replyByMs?: number;
  };
  /** 状态播报：非终态。 */
  status: {
    /** 进度 0~1；未知则不传（不要编一个看起来合理的数字）。 */
    progress?: number;
    /** 人话描述当前在做什么。 */
    note: string;
    /** 阶段名（流水线的 stage id 等）。 */
    phase?: string;
  };
  /** 心跳：只带存活信息。 */
  heartbeat: { alive: boolean; load?: number };
  /** 熔断通知：某节点/依赖不可用。 */
  "circuit-open": {
    /** 熔断对象（agent id 或依赖名）。 */
    subject: string;
    /** 触发原因（连续失败 N 次 / 超时 / 显式打开）。 */
    reason: string;
    /** 建议恢复时间（epoch ms）；期间上游应降级而不是继续重试。 */
    retryAfterMs?: number;
  };
}
