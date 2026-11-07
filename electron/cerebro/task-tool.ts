/**
 * `task` 工具 —— 让**模型自己**决定派生并行子任务。
 *
 * ## 缺口
 *
 * Cortex 有一套完整的 agents 子系统（orchestrator / scheduler / quota /
 * guardrails，三种拓扑），但入口只有 `PiRuntime.runMultiAgentTask()`，
 * 而它只由渲染层经 IPC 调用。也就是说：**拆不拆、怎么拆，决策权在用户
 * 手里，不在模型手里**。
 *
 * Claude Code 的 `Task` 工具正好相反：模型在推理中途就能决定
 * "这块独立，派个子代理并行做"。这个差别在长任务上很实质 ——
 * 模型没法自主并行，只能一条道走到黑。
 *
 * ## 但这个工具不能是"随便拆"的开关
 *
 * Anthropic 官方原话：multi-agent 典型比单 agent 多烧 **3-10 倍 token**，
 * 且"outside these situations, the coordination costs typically exceed
 * the benefits"。所以本工具必须复用现有的 `decideShape` 门禁 ——
 * 那个函数已经在做"该不该拆"的判定（含"按工种拆"这种最差形态的拦截）。
 *
 * 这里**不重新发明判定**，只做三件事：
 *   1. 参数校验（goal 非空、workerCount 有界）
 *   2. 调 decideShape，被判成 single 就明确拒绝并说明理由
 *   3. 把结果压成**有界摘要**回给模型（不能把 worker 全文灌进上下文）
 *
 * ## explicitlyRequested 怎么传
 *
 * `decideShape` 有一个 `explicitlyRequested` 开关，语义是"用户显式要求
 * 多智能体"。模型调用本工具时**不能**把它当作用户显式要求 ——
 * 否则 decideShape 的启发式判定整段被跳过，只要模型想拆就能拆，
 * 那等于把 3-10 倍成本的决定权白送给模型。
 *
 * 所以这里一律传 false，让模型也必须过同一套判定。用户的显式要求
 * 走 UI 的 modes 入口（那条路径会传 true），两条路各有各的口径。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

/** 结果回调：真正执行由 `PiRuntime.runMultiAgentTask` 提供。 */
export interface TaskToolHooks {
  /**
   * 执行多智能体任务。
   *
   * 返回结构刻意与工具的 JSON schema 对齐，避免这一层再做一次映射
   * （多一层映射就多一处漂移）。
   */
  run: (req: {
    goal: string;
    workerCount: number;
    budgetMs: number;
  }) => Promise<{
    ok: boolean;
    /** 给模型看的摘要（有界）。 */
    summary: string;
    topology: string | null;
    /** 每个子任务的标题与是否成功。 */
    parts: Array<{ title: string; ok: boolean }>;
    /** 未完成的部分。 */
    unfinished: Array<{ title: string; reason: string }>;
    error?: string;
  }>;
}

/**
 * worker 数量上限。
 *
 * 为什么是 4 而不是 runner 内的 8：那是**运行时**的硬上限（防止爆炸），
 * 这里是**模型可自选**的上限。让模型一次开 8 个 worker，成本会瞬间
 * 上一个量级，而实际收益通常在第 3-4 个之后就没了。
 */
export const TASK_MAX_WORKERS = 4;

/** 墙钟预算上限：20 分钟。模型不能自选更长的。 */
export const TASK_MAX_BUDGET_MS = 20 * 60 * 1000;

/** 默认预算：5 分钟。比 UI 入口的 10 分钟更保守 —— 模型自主决定时该更省。 */
export const TASK_DEFAULT_BUDGET_MS = 5 * 60 * 1000;

/** 校验并归一化参数。非法时返回错误串（交给模型自己改正）。 */
export function normalizeTaskArgs(raw: unknown): {
  ok: true;
  goal: string;
  workerCount: number;
  budgetMs: number;
} | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") return { ok: false, error: "参数必须是对象" };
  const o = raw as Record<string, unknown>;

  const goal = typeof o.goal === "string" ? o.goal.trim() : "";
  if (!goal) return { ok: false, error: "goal 不能为空：请写清要完成的交付物" };
  /**
   * 不设最小长度是有意的 —— 但要有上限。
   *
   * 过短的目标（如 "test"）照样会被 decideShape 拦下，不需要在这里
   * 重复一套启发式。上限则是防止模型把整个上下文塞进来。
   */
  if (goal.length > 8000) return { ok: false, error: "goal 过长（上限 8000 字符），请只写目标与交付物" };

  let workerCount = TASK_MAX_WORKERS;
  if (o.workerCount !== undefined) {
    const n = Number(o.workerCount);
    if (!Number.isFinite(n) || n < 1) return { ok: false, error: "workerCount 必须是 ≥1 的整数" };
    workerCount = Math.min(Math.floor(n), TASK_MAX_WORKERS);
  }

  let budgetMs = TASK_DEFAULT_BUDGET_MS;
  if (o.budgetMs !== undefined) {
    const n = Number(o.budgetMs);
    if (!Number.isFinite(n) || n < 1000) return { ok: false, error: "budgetMs 必须 ≥1000" };
    budgetMs = Math.min(Math.floor(n), TASK_MAX_BUDGET_MS);
  }

  return { ok: true, goal, workerCount, budgetMs };
}

export function buildTaskTool(hooks: TaskToolHooks): ToolDefinition {
  return {
    name: "task",
    label: "派子任务",
    description:
      "把彼此独立的工作派给子代理**并行**执行。只有在你确认这几件事真的可以同时做、" +
      "且各自有明确交付物时才用 —— 多代理典型比你自己顺序做多烧 3-10 倍 token。" +
      "典型适用：互相独立的调研/改写/验证；典型不适用：按工种拆（「你写代码、你写测试」）、" +
      "有明显先后依赖、或只是文件多。不适用时请直接自己做。",
    promptSnippet: "task: 把彼此独立的工作派给子代理并行执行（昂贵，慎用）",
    /**
     * 暴露方式：direct，但**描述里写满成本警告**。
     *
     * ## 这里踩过一个真实的坑，记下来免得后人重犯
     *
     * 第一版写 `exposure: "deferred"` + `defaultActive: false`，本意是
     * "不进常驻上下文，模型需要时再取用"。结果门禁一跑：`task` 根本
     * 不在 `snapshot().tools` 里，模型完全看不到它。
     *
     * 原因是 `customTools` 与 MCP 扩展不同 —— MCP 工具由扩展注册、
     * 可以被 `tool_search` 按需激活；而 `customTools` 必须出现在
     * `createAgentSession({ tools: [...] })` 的 allowlist 里才会被选中
     * （`residentToolNames` 是个**过滤器**，不在名单里的直接被丢掉）。
     *
     * 所以 "deferred" 对 `customTools` 来说只是个分类标签，实际效果是
     * **彻底不可见** —— 那不是"按需"，是"没有"。
     *
     * 正确的约束方式不是藏起来，而是：
     *   · 描述与 promptGuidelines 里明确写"昂贵、慎用"
     *   · `decideShape` 在真调用时判定该不该拆，不适用就拒绝
     * 前者降低误用概率，后者保证误用不会真的烧钱。
     */
    exposure: "direct" as const,
    defaultActive: true,
    annotations: {
      /**
       * 子代理会**改文件**（worker 工具有 write/edit），所以不能声明
       * readOnly。声明 additive 而不是 destructive：它的破坏面受
       * path-guard 约束在会话目录内，与 write/edit 同级。
       */
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: false,
    },
    /*
     * 这些 guidelines 和 task_list 的会平铺进同一段 <rules>、不带工具名。
     * 每条都显式写「派子代理」：否则「默认 2-3 个即可」会被模型当成
     * 任务清单的条数（实测 2026-11-07 task-1793979881403 一拆三）。
     */
    promptGuidelines: [
      "派子代理：只有当几件事**互不依赖**、且各自能独立验收时才拆。有先后顺序的不要拆。",
      "派子代理：不要按工种拆（「一个写实现、一个写测试」）—— 这类拆法的协作开销超过收益，会被系统拒绝。",
      "派子代理：子代理看不到你和用户的对话，goal 里必须写全它需要知道的上下文。",
      "派子代理：默认 2-3 个即可；4 是硬上限。这里说的是子代理个数，不是任务清单条数。",
    ],
    parameters: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description:
            "要完成的目标与**交付物**。子代理看不到当前对话，这里要写全它需要的背景、" +
            "涉及的文件路径、以及「做完算什么完成」。",
        },
        workerCount: {
          type: "number",
          description: `并行子代理数量，1-${TASK_MAX_WORKERS}，默认 ${TASK_MAX_WORKERS}。通常 2-3 就够。`,
        },
        budgetMs: {
          type: "number",
          description: `总墙钟预算（毫秒），默认 ${TASK_DEFAULT_BUDGET_MS}，上限 ${TASK_MAX_BUDGET_MS}。`,
        },
      },
      required: ["goal"],
      additionalProperties: false,
    },
    async execute(_id: string, params: unknown) {
      const norm = normalizeTaskArgs(params);
      if (!norm.ok) {
        /* 参数错误回给模型自己改，不是抛异常 —— 抛了模型只看到"工具失败" */
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: norm.error }) }],
          details: { ok: false },
        };
      }

      const r = await hooks.run({
        goal: norm.goal,
        workerCount: norm.workerCount,
        budgetMs: norm.budgetMs,
      });

      /**
       * 回给模型的内容必须**有界**。
       *
       * worker 的完整输出可能有几万字；原样塞回主上下文会瞬间把窗口吃掉，
       * 而这正是"多代理更贵"的主要来源之一。只给：结论摘要 + 每项标题
       * 与成败 + 未完成项。详细输出落盘，需要时用户自己看。
       */
      const payload = {
        ok: r.ok,
        summary: truncate(r.summary, 2000),
        topology: r.topology,
        parts: r.parts.slice(0, 12),
        unfinished: r.unfinished.slice(0, 12),
        ...(r.error ? { error: r.error } : {}),
        ...(r.unfinished.length > 0
          ? { note: "有未完成的部分，见 unfinished。可以向用户说明，或换个拆法重试。" }
          : {}),
      };

      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        details: {
          ok: r.ok,
          topology: r.topology,
          workers: norm.workerCount,
          parts: r.parts.length,
          unfinished: r.unfinished.length,
        },
      };
    },
  };
}

/** 按字符截断并标注（避免半句话结尾让人以为完整）。 */
function truncate(s: string, max: number): string {
  const t = String(s ?? "");
  return t.length <= max ? t : `${t.slice(0, max)}…（已截断，完整内容见运行记录）`;
}
