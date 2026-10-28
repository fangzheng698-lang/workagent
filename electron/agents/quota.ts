/**
 * 多智能体配额 —— 并发、嵌套深度、每会话累计派生的三层上限。
 *
 * ## 取值与结构直接对齐 WorkBuddy
 *
 * 实测来源：`WorkBuddy.app/.../cli/dist/codebuddy-lite-wb.mjs` 模块 40159
 * （`checkSpawnAllowed` / `acquireSubagentExecutionSlot` / `consumeSpawn`）。
 * 它的实现是：
 *
 * ```js
 * let s = 5,                                              // 深度，硬常量
 *     c = 20,                                             // 并发默认
 *     p = "CODEBUDDY_CODE_MAX_CONCURRENT_SUBAGENTS",
 *     h = 200,                                            // 每会话默认
 *     S = "CODEBUDDY_CODE_MAX_SUBAGENTS_PER_SESSION";
 * ```
 *
 * 三个关键设计，本文件全部照搬：
 *
 * **1. 深度是硬常量，并发与每会话才读环境变量。**
 * 这个不对称是刻意的：深度失控成本**指数增长**（每层都重建一遍上下文），
 * 并发只是**线性变慢**。前者必须守住 —— 所以 WorkBuddy 里 `s=5` 直接写死，
 * 连 env 都不给读；后者可以让用户按网络/配额情况放宽。
 *
 * **2. 只有"有效值"才被接受。**
 * `getMaxConcurrentSubagents` 的写法是：读 env → `Number()` → 必须
 * `Number.isInteger && > 0` 才用，否则回落默认。不是"随便给个数字就信"。
 *
 * **3. 拒绝文案必须告诉调用方"该怎么收手"。**
 * 它三种拒绝（depth / concurrency / budget）都以
 * "Complete this work directly using your tools instead of spawning more
 * agents" 结尾，并额外补一句 "If more agents are genuinely needed, ask
 * the user to raise <ENV>"。这一点比数字更重要：只说"超限了"，模型会
 * 换个说法重试；说清怎么收手才会真的停。
 *
 * ## 在 WorkBuddy 三层之外，额外加一层 token 预算
 *
 * WorkBuddy 只管"派几个"，管不了"每个跑多久"。一个 worker 卡住不走、
 * 反复重试工具，三层都不超限但账单照样爆炸 —— 这正是"拆完后任务完不成
 * 还不停消耗 token"。
 *
 * 所以这里补 `tokenBudget`：累计到上限即拒，且要求**立刻停止并汇报**
 * 而不是重试。这一层是 Cortex 自己的补充，不冒充 WorkBuddy 的做法。
 */

/**
 * 嵌套深度上限 —— **硬常量，不接受任何覆盖**（对齐 WorkBuddy 的 `s=5`）。
 *
 * 为什么必须硬：深度每加一层，就要把上下文在子代理里重建一遍；
 * 5 层意味着同一份需求被理解 5 次。这个成本是指数级的，一旦被配置
 * 放宽，出事时（账单暴涨）很难从日志看出根因 —— 每层单看都"正常"。
 */
export const MAX_DEPTH = 5 as const;

/** 并发默认值（对齐 WorkBuddy 的 `c=20`）。可由 env 覆盖。 */
export const DEFAULT_MAX_CONCURRENT = 20;

/** 每会话累计派生默认值（对齐 WorkBuddy 的 `h=200`）。可由 env 覆盖。 */
export const DEFAULT_MAX_SPAWNS_PER_SESSION = 200;

/**
 * 环境变量名 —— 与 WorkBuddy 的键名保持同样的语义（用 Cortex 前缀）。
 *
 * 为什么提供 env 覆盖：并发与累计上限的合适值取决于模型速度、网关配额、
 * 机器性能，写死会让用户在自己环境里要么太保守要么撞墙。
 * 深度不给 env —— 见 MAX_DEPTH 注释。
 */
export const ENV_MAX_CONCURRENT = "CEREBRO_MAX_CONCURRENT_SUBAGENTS";
export const ENV_MAX_SPAWNS = "CEREBRO_MAX_SUBAGENTS_PER_SESSION";

/** 单 worker 的 token 预估（用于换算任务总预算）。 */
export const PER_WORKER_TOKEN_BUDGET = 60_000;
/** 单次多智能体任务的 token 总预算。 */
export const TASK_TOKEN_BUDGET = 400_000;

/** 拒绝原因类型 —— 调用方据此给出不同的收手建议。 */
export type QuotaDenialKind = "depth" | "concurrency" | "session-budget" | "token-budget";

export interface QuotaDenial {
  kind: QuotaDenialKind;
  /** 给人看的短句（可直接进 UI）。 */
  reason: string;
  /**
   * 给**模型**看的收手建议。
   *
   * 学 WorkBuddy：每条都以"直接用自己的工具做完"收尾，
   * 而不是只说"超限"。前者让模型真的停，后者让它换个说法重试。
   */
  advice: string;
  /** 当前值 / 上限，便于 UI 显示进度。 */
  current: number;
  limit: number;
  /** 若这类上限可由用户放宽，给出对应环境变量名（引导而非报死错）。 */
  raiseEnv?: string;
}

/** 一次派生请求的上下文（由调用方提供真实值，不在这里猜）。 */
export interface QuotaState {
  /** 当前 agent 所处的嵌套深度（根 = 0）。 */
  depth: number;
  /** 当前正在运行的子任务数。 */
  active: number;
  /** 本会话已累计派生的子任务数。 */
  spawned: number;
  /** 本任务已消耗的 token（未知时传 0）。 */
  tokensUsed?: number;
}

export interface QuotaLimits {
  maxDepth: number;
  maxConcurrent: number;
  maxSpawns: number;
  tokenBudget: number;
}

/**
 * 读取一个正整数环境变量 —— 只接受"有效值"，否则回落默认。
 *
 * 对齐 WorkBuddy 的写法：
 * ```js
 * let t = process.env[p];
 * if (t) { let i = Number(t); if (Number.isInteger(i) && i > 0) return i; }
 * return c;
 * ```
 * 注意它**不夹上限** —— 并发数由用户环境决定，给硬上限会让高配额机器
 * 白白受限。但非法值（0、负数、小数、NaN）必须回落，否则会变成
 * "并发上限 0" 这种把功能锁死的状态。
 */
function readPositiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (!raw) return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  return fallback;
}

/**
 * 解析生效配额。
 *
 * 优先级：显式 overrides > 环境变量 > 默认值。
 * 深度**恒为** MAX_DEPTH，任何来源都不能改。
 */
export function resolveLimits(
  overrides: { maxConcurrent?: number; maxSpawns?: number; tokenBudget?: number } = {},
  env: NodeJS.ProcessEnv = process.env,
): QuotaLimits {
  const positive = (n: number) => Number.isInteger(n) && n > 0;
  const pick = (explicit: number | undefined, fromEnv: number) =>
    typeof explicit === "number" && positive(explicit) ? explicit : fromEnv;

  return {
    /** ★ 深度不接受覆盖 —— 见 MAX_DEPTH 注释。 */
    maxDepth: MAX_DEPTH,
    maxConcurrent: pick(
      overrides.maxConcurrent,
      readPositiveInt(env, ENV_MAX_CONCURRENT, DEFAULT_MAX_CONCURRENT),
    ),
    maxSpawns: pick(
      overrides.maxSpawns,
      readPositiveInt(env, ENV_MAX_SPAWNS, DEFAULT_MAX_SPAWNS_PER_SESSION),
    ),
    /** token 预算没有 env（它是成本护栏，不该被随手放宽）。 */
    tokenBudget: pick(overrides.tokenBudget, TASK_TOKEN_BUDGET),
  };
}

/**
 * 判定一次派生是否被允许。
 *
 * 检查顺序（**按代价从高到低**，先拦最贵的失败）：
 *   1. 深度 —— 指数级爆炸，最先拦
 *   2. token 预算 —— 已经在烧钱，及时止损
 *   3. 每会话累计 —— 慢速跑飞
 *   4. 并发 —— 只是变慢，最后拦
 *
 * 这个顺序与 WorkBuddy 的 `checkSpawnAllowed` 一致（它也是 depth →
 * concurrency → budget），差别只在于它没有 token 层。为什么顺序重要：
 * 若先报"并发满"，调用方会去等一个 worker 结束，而实际上深度早就该拦
 * —— 白等一轮还可能触发重试，多烧一次。
 */
export function checkQuota(
  state: QuotaState,
  limits: QuotaLimits = resolveLimits(),
): QuotaDenial | null {
  if (state.depth >= limits.maxDepth) {
    return {
      kind: "depth",
      reason: `嵌套深度已达上限（${state.depth}/${limits.maxDepth}）。`,
      advice:
        "请**直接用自己的工具完成**剩余工作，不要再派人。" +
        "深度是硬上限、无法调整，而且越深层越容易丢失原始需求。" +
        "如确有分工必要，请在结果里说明由上层决定。",
      current: state.depth,
      limit: limits.maxDepth,
    };
  }

  const used = state.tokensUsed ?? 0;
  if (used >= limits.tokenBudget) {
    return {
      kind: "token-budget",
      reason: `本任务已消耗约 ${Math.round(used / 1000)}k tokens（上限 ${Math.round(limits.tokenBudget / 1000)}k）。`,
      advice:
        "预算已用尽，请**立刻停止并汇报当前进展**：做完了什么、产物在哪、还差什么。" +
        "不要继续尝试，也不要重试相同步骤 —— 重试只会再烧一遍。",
      current: used,
      limit: limits.tokenBudget,
    };
  }

  if (state.spawned >= limits.maxSpawns) {
    return {
      kind: "session-budget",
      reason: `本会话累计派生 ${state.spawned} 个子智能体（上限 ${limits.maxSpawns}）。`,
      advice:
        "派活次数已达上限。这通常意味着任务被切得太碎，或同一件事在反复重试。" +
        "请**直接用自己的工具完成**；若同一个目标已多次失败，请如实报告原因，" +
        "由用户决定是否换说法重开。",
      current: state.spawned,
      limit: limits.maxSpawns,
      raiseEnv: ENV_MAX_SPAWNS,
    };
  }

  if (state.active >= limits.maxConcurrent) {
    return {
      kind: "concurrency",
      reason: `并发已达上限（${state.active}/${limits.maxConcurrent} 个子任务在跑）。`,
      advice:
        "等一个正在跑的子任务结束后再派，或**把剩余工作自己做完**。" +
        "并发超限时硬派会拖慢全体（网关限流），不会更快。",
      current: state.active,
      limit: limits.maxConcurrent,
      raiseEnv: ENV_MAX_CONCURRENT,
    };
  }

  return null;
}

/**
 * 按形态建议并发数。
 *
 * 为什么不让模型自己定：模型倾向"多派几个更保险"，而并发是**成本线性
 * 放大器**。这里给一个保守建议，调用方可覆盖但不能突破 `maxConcurrent`。
 *
 * `subagent` 给 5 而不是 3：探子只读、彼此独立、单个开销小，
 * 比完整 worker 便宜得多（见 shape.ts 的成本口径 1.5–3×）。
 */
export function suggestConcurrency(shape: import("./shape.js").ExecutionShape): number {
  switch (shape) {
    case "single": return 1;
    case "subagent": return 5;
    case "multi-agent": return 3;
    /** peer 必须小 —— 轮数 × 节点数会乘起来。 */
    case "peer": return 2;
  }
}

/** 按 worker 数估算 token 预算（给 UI 提前告知"这次大概花多少"）。 */
export function estimateTokenBudget(workerCount: number): number {
  const per = Math.max(1, Math.floor(workerCount));
  return Math.min(per * PER_WORKER_TOKEN_BUDGET, TASK_TOKEN_BUDGET);
}

/**
 * 执行槽位 —— 对齐 WorkBuddy 的 `acquireSubagentExecutionSlot`。
 *
 * ## 为什么用"拿槽 / 释放"而不是每次现算
 *
 * `checkQuota` 只能判断"此刻能不能派"，但从"判断通过"到"worker 真正
 * 开始跑"之间还有 await。并发场景下多个请求会同时通过检查，然后一起
 * 启动 —— 上限就被绕过了（经典 TOCTOU）。
 *
 * WorkBuddy 的做法是：检查与占位在同一步完成，返回一个带回调的 slot：
 * ```js
 * let s = false;
 * return { release() { s || (s = true, i.active = Math.max(0, i.active - 1)); } };
 * ```
 * 注意里面的 `s` 守卫：**重复 release 不会把计数减成负数**。
 * 这点很关键 —— worker 的 finally 和超时兜底可能都会调 release。
 */
export class ExecutionSlots {
  private active = 0;

  constructor(private readonly limits: QuotaLimits = resolveLimits()) {}

  /** 当前占用数（给 UI / 诊断用）。 */
  get running(): number {
    return this.active;
  }

  /**
   * 申请一个并发槽。成功返回释放函数；失败返回拒绝原因。
   * 检查与占位是原子的（同一 tick 内完成，中间无 await）。
   */
  acquire(): { release: () => void } | { denial: QuotaDenial } {
    if (this.active >= this.limits.maxConcurrent) {
      return {
        denial: {
          kind: "concurrency",
          reason: `并发已达上限（${this.active}/${this.limits.maxConcurrent}）。`,
          advice:
            "等一个正在跑的子任务结束后再派，或**把剩余工作自己做完**。" +
            "并发超限时硬派会拖慢全体（网关限流），不会更快。",
          current: this.active,
          limit: this.limits.maxConcurrent,
          raiseEnv: ENV_MAX_CONCURRENT,
        },
      };
    }
    this.active += 1;
    let released = false;
    return {
      release: () => {
        /* 幂等：重复释放不减成负数（worker 的 finally 与超时兜底都会调）。 */
        if (released) return;
        released = true;
        this.active = Math.max(0, this.active - 1);
      },
    };
  }
}

/**
 * 派生计数器 —— 对齐 WorkBuddy 的 `consumeSpawn` / `refundSpawn`。
 *
 * WorkBuddy 有 `refundSpawn`：派生失败（比如启动就报错）时退还配额。
 * 没有它的话，一次网络抖动会永久吃掉一个名额，用户会莫名其妙撞上限。
 * 这里一并实现。
 */
export class SpawnBudget {
  private count = 0;

  constructor(private readonly limits: QuotaLimits = resolveLimits()) {}

  get used(): number {
    return this.count;
  }

  /** 占一次派生名额；已达上限返回拒绝原因。 */
  consume(): QuotaDenial | null {
    if (this.count >= this.limits.maxSpawns) {
      return {
        kind: "session-budget",
        reason: `本会话累计派生 ${this.count} 个子智能体（上限 ${this.limits.maxSpawns}）。`,
        advice:
          "派活次数已达上限。这通常意味着任务被切得太碎，或同一件事在反复重试。" +
          "请**直接用自己的工具完成**；若同一个目标已多次失败，请如实报告原因，" +
          "由用户决定是否换说法重开。",
        current: this.count,
        limit: this.limits.maxSpawns,
        raiseEnv: ENV_MAX_SPAWNS,
      };
    }
    this.count += 1;
    return null;
  }

  /**
   * 退还一次名额 —— 派生**没有真正开始**时调用。
   *
   * 与 WorkBuddy 的 `refundSpawn` 同义（`i.count > 0 && i.count -= 1`）。
   * 有下界保护，不会减成负数。
   */
  refund(): void {
    if (this.count > 0) this.count -= 1;
  }
}
