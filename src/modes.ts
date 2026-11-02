/**
 * 输入区的工作模式。
 *
 * ## 为什么模式是"状态"而不是"前缀"
 *
 * 前缀（`@` `/` `!`）是**单次消息**的临时意图：`!ls` 就这一条是命令。
 * 模式是**持续**的执行方式：切到"多 Agent 模式"后，之后每条消息都走
 * 多 agent 调度，直到切回来。
 *
 * 两者混在一起会出问题：如果多 agent 也做成前缀，那每条消息都要重新敲
 * 一遍前缀，而且用户没法"看着提示器知道当前在哪个模式"——他一按发送就
 * 忘了走的是哪条路。所以模式独立成状态，在输入框上有持久可见的标识。
 *
 * ## 为什么有四种模式
 *
 * 模式越多，用户越容易在错误的模式下发送。四种对应四种**本质不同**的问法：
 *   - chat：我问一句它答一句（默认）
 *   - plan：先出计划、等确认再执行（不动手）
 *   - goal：只定目标与验收标准，路径它自己选（跟踪验收）
 *   - agents：多 agent 协作（主管/蜂群/流水线）
 *
 * chat/plan/goal 的差别不在工具多少，在**谁决定路径**：chat 是用户逐句
 * 指挥，plan 是用户审方案后放行，goal 是用户只验收结果。agents 差的才是
 * 执行形态（多个执行体）。
 *
 * 其余差异（信任级别、工具集、专家）都是**参数**，不是模式 ——
 * 它们改变"怎么执行"，不改变"谁做决定"。
 */
export type WorkMode = "chat" | "plan" | "goal" | "agents" | "graph";

export interface ModeMeta {
  id: WorkMode;
  /** 输入框上显示的短名。 */
  label: string;
  /** 一句说明（菜单里用）。 */
  hint: string;
  /** 切到该模式后，输入框占位提示。 */
  placeholder: string;
  /**
   * 该模式下发送是否要真实动工具。
   *
   * plan 模式刻意标 false：它只出计划。真正拒写、拒执行的是
   * 切到该模式时下发的 plan-only，不是这面文案旗。
   */
  canMutate: boolean;
}

export const WORK_MODES: ModeMeta[] = [
  {
    id: "chat",
    label: "对话",
    hint: "一条消息一次回答，最快",
    placeholder: "告诉我你想做什么…　@ 引用文件　/ 使用技能　! 执行 shell",
    canMutate: true,
  },
  {
    id: "plan",
    label: "计划",
    hint: "先出方案；写文件和执行命令会被拒绝",
    placeholder: "描述目标，我会先给出计划（不会写文件，也不会执行命令）…",
    canMutate: false,
  },
  {
    id: "goal",
    label: "目标",
    hint: "定好目标和验收标准，路径它自己选",
    placeholder: "要达成什么？怎么算达成？路径交给智能体…",
    canMutate: true,
  },
  {
    id: "agents",
    label: "多 Agent",
    hint: "主管/蜂群/流水线协作，可并发",
    placeholder: "描述目标，我会拆成子任务交给多个 agent 协作…",
    canMutate: true,
  },
];

/**
 * 图不是第五种默认模式。通用设置打开后才出现在菜单里。
 * 关掉开关时，原来的四种模式一个都不变。
 */
export const GRAPH_MODE: ModeMeta = {
  id: "graph",
  label: "图",
  hint: "规划者派工，执行者写回后再决定下一步",
  placeholder: "描述要查清的目标。先派工，写回后再决定下一步…",
  canMutate: true,
};

export function visibleModes(graphEnabled: boolean): ModeMeta[] {
  return graphEnabled ? [...WORK_MODES, GRAPH_MODE] : [...WORK_MODES];
}

export function modeMeta(id: WorkMode): ModeMeta {
  if (id === "graph") return GRAPH_MODE;
  return WORK_MODES.find((m) => m.id === id) ?? WORK_MODES[0];
}

/**
 * 多 Agent 拓扑（与 electron/agents/scheduler.ts 保持一致）。
 *
 * 在前端重复声明一份是刻意的：renderer 不 import 主进程代码
 * （那会把 node 依赖拖进浏览器包）。两份靠门禁同步校验。
 */
export type AgentTopology = "supervisor" | "peer" | "pipeline";

export const TOPOLOGY_META: Array<{ id: AgentTopology; label: string; hint: string }> = [
  { id: "supervisor", label: "主管调度", hint: "一个主管拆活，N 个 worker 并行" },
  { id: "peer", label: "对等蜂群", hint: "多节点各自判断，保留异议" },
  { id: "pipeline", label: "流水线", hint: "阶段依次执行，上游产出传给下游" },
];

/**
 * 判断一条输入在 `!` 前缀下是不是"后台执行"。
 *
 * 语法：`!!命令` —— 两个感叹号，中间**不能有空格**。
 *
 * ## 为什么用 `!!` 而不是加个按钮
 *
 * `!` 已经是"跑 shell"，用户自然会想"那后台呢"——同一个键按两下是最短的
 * 学习路径。而且它天然能表达"同一条命令有时前台有时后台"，
 * 按钮做不到（按钮是全局开关，会把每条 `!` 都改掉）。
 *
 * ## 为什么中间不能有空格
 *
 * `! !ls` 里的 `!` 在 shell 里是"历史展开失败"的语法，容易被误读成
 * 用户想跑 `!ls`。要求紧邻 `!!` 才判后台，语义不含糊。
 */
export function detectBackgroundShell(line: string): { isBackground: boolean; command: string } {
  const trimmed = line.replace(/^\s+/, "");
  if (!trimmed.startsWith("!!")) {
    return { isBackground: false, command: trimmed.replace(/^!\s*/, "").trim() };
  }
  return { isBackground: true, command: trimmed.slice(2).trim() };
}
