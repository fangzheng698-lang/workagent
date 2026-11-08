/**
 * 多 Agent 执行的三个护栏：并发、熔断、边界。
 *
 * ## 为什么单独一层
 *
 * 三种拓扑共享同一组风险，而每个拓扑自己实现一遍必然走样：
 * 主管模式会漏掉"worker 数超过并发上限"，流水线会漏掉"某个 stage 反复
 * 失败但一直被重发"，对等模式会漏掉"两个 agent 互相等对方，双双超时"。
 *
 * 所以把这三件事收在一处，拓扑只负责**路由**，不负责**节制**。
 *
 * ## 设计取向：宁可快速失败，不要慢慢死
 *
 * 多 agent 最糟的失败不是"报错"，而是"看起来在跑、其实卡住"。
 * 用户等了 5 分钟以为在处理，实际是某个 worker 早就死了、上游还在等它。
 * 所以这里所有超时都偏短，所有判定都偏保守。
 */

/** 并发闸：限制同时运行的 worker 数。 */
export class ConcurrencyGate {
  private running = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {
    if (limit < 1) throw new Error(`并发上限必须 ≥1（收到 ${limit}）`);
  }

  get active(): number {
    return this.running;
  }

  get pending(): number {
    return this.waiters.length;
  }

  /**
   * 取一个执行位。满了就排队等。
   *
   * 排队而不是立即拒绝：多 agent 场景下"稍等就能跑"远好于"直接失败"。
   * 但排队必须有超时（见 run()），否则队伍可以无限长。
   */
  async acquire(timeoutMs: number): Promise<() => void> {
    if (this.running < this.limit) {
      this.running += 1;
      return () => this.release();
    }
    /* 排队等位；超时则放弃（返回 reject），让调用方走熔断。 */
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`并发闸排队超时（${timeoutMs}ms，上限 ${this.limit}）`));
      }, timeoutMs);
      const waiter = () => {
        clearTimeout(timer);
        resolve();
      };
      this.waiters.push(waiter);
    });
    this.running += 1;
    return () => this.release();
  }

  private release(): void {
    this.running = Math.max(0, this.running - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}

/** 熔断器状态：关闭（正常）/ 打开（拒绝）/ 半开（试探恢复）。 */
export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitOptions {
  /** 连续失败多少次后打开。默认 3 —— 单次抖动不该断路。 */
  failureThreshold?: number;
  /** 打开后多久进入半开试探。默认 30s。 */
  cooldownMs?: number;
  /** 半开时允许几个试探请求。默认 1。 */
  halfOpenTrials?: number;
}

/**
 * 熔断器：每个被保护对象（worker / 依赖 / stage）一个。
 *
 * ## 三个状态的意义
 *
 * - `closed`：正常放行，统计连续失败。
 * - `open`：**直接拒绝，不排队**。快速失败让上游有机会降级，
 *   比让请求堆着耗光并发位好得多。
 * - `half-open`：冷却后放极少量试探请求；成功则恢复 closed，
 *   失败立刻回 open（且这次冷却时间翻倍，避免反复冲击病态依赖）。
 *
 * ## 为什么按"连续失败"而不是"失败率"
 *
 * 失败率在小样本下不可靠（第 1 次失败 = 100%）。多 agent 的调用次数
 * 本来就不多，用连续失败更稳。
 */
export class CircuitBreaker {
  private state: CircuitState = "closed";
  private failures = 0;
  private openedAt = 0;
  private cooldown: number;
  private trials = 0;
  private readonly failureThreshold: number;
  private readonly halfOpenTrials: number;

  constructor(private readonly name: string, opts: CircuitOptions = {}) {
    this.failureThreshold = opts.failureThreshold ?? 3;
    this.cooldown = opts.cooldownMs ?? 30_000;
    this.halfOpenTrials = opts.halfOpenTrials ?? 1;
  }

  get currentState(): CircuitState {
    this.maybeHalfOpen();
    return this.state;
  }

  /**
   * 放行判定。返回 `allowed: false` 时调用方**必须**走降级路径，
   * 不能重试 —— 重试正是熔断要阻止的行为。
   */
  tryPass(): { allowed: boolean; state: CircuitState; reason?: string } {
    this.maybeHalfOpen();
    if (this.state === "open") {
      const left = Math.max(0, this.cooldown - (Date.now() - this.openedAt));
      return {
        allowed: false,
        state: "open",
        reason: `「${this.name}」熔断中（${Math.ceil(left / 1000)}s 后试探；连续失败 ${this.failures} 次）`,
      };
    }
    if (this.state === "half-open") {
      if (this.trials >= this.halfOpenTrials) {
        return { allowed: false, state: "half-open", reason: `「${this.name}」半开试探已满，等待结果` };
      }
      this.trials += 1;
    }
    return { allowed: true, state: this.state };
  }

  recordSuccess(): void {
    this.failures = 0;
    this.state = "closed";
    this.trials = 0;
    /* 成功即重置冷却，避免"上次病态"永久拉长下次的恢复时间。 */
    this.cooldown = Math.min(this.cooldown, 30_000);
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.state === "half-open") {
      /* 试探失败：立刻回 open，冷却翻倍（上限 5 分钟）。 */
      this.openNow(`半开试探失败（累计 ${this.failures} 次）`);
      this.cooldown = Math.min(this.cooldown * 2, 300_000);
      return;
    }
    if (this.failures >= this.failureThreshold) {
      this.openNow(`连续失败 ${this.failures} 次（阈值 ${this.failureThreshold}）`);
    }
  }

  private openNow(reason: string): void {
    this.state = "open";
    this.openedAt = Date.now();
    this.trials = 0;
    this.lastOpenReason = reason;
  }

  /** 最近一次打开的原因（UI 与日志用）。 */
  lastOpenReason = "";

  private maybeHalfOpen(): void {
    if (this.state === "open" && Date.now() - this.openedAt >= this.cooldown) {
      this.state = "half-open";
      this.trials = 0;
    }
  }
}

/**
 * 边界控制：限制 agent 能碰什么。
 *
 * ## 和路径守卫的分工
 *
 * `path-guard` 管的是**文件路径**能不能访问；这里管的是更上层的三件事：
 * 工具白名单、工作目录范围、单次任务的资源预算（步数/时长）。
 * 两层是叠加关系，不是替代 —— worker 就算过了这层，路径守卫仍然生效。
 */
export interface BoundarySpec {
  /** 允许的工具名；空/未设 = 只读推理（不给任何写操作工具）。 */
  allowedTools?: string[];
  /** 允许的目录（相对会话根）。越界即拒绝。 */
  allowedDirs?: string[];
  /** 单任务最多几轮工具调用（防跑飞）。默认 40。 */
  maxSteps?: number;
  /** 单任务最长墙钟时间。默认 10 分钟。 */
  maxDurationMs?: number;
}

export interface BoundaryViolation {
  kind: "tool" | "dir" | "steps" | "duration";
  detail: string;
}

/**
 * 边界检查器。
 *
 * 刻意做成"纯判定 + 有问题返回 violation"，不在这里抛异常 ——
 * 调用方需要决定是中止任务还是降级（两者语义不同）。
 */
export class BoundaryGuard {
  private steps = 0;
  private readonly startedAt = Date.now();

  constructor(
    private readonly spec: BoundarySpec,
    private readonly sessionRoot: string,
  ) {}

  /** 工具是否在允许范围。未设 allowedTools 时只允许只读工具。 */
  checkTool(tool: string): BoundaryViolation | null {
    const allow = this.spec.allowedTools;
    if (!allow || allow.length === 0) {
      /** 空白名单 = 只读推理。这是**故意**的保守默认。 */
      const readOnly = new Set(["read", "ls", "grep", "find"]);
      if (!readOnly.has(tool)) {
        return { kind: "tool", detail: `未授权工具「${tool}」：本任务为只读模式` };
      }
      return null;
    }
    if (!allow.includes(tool)) {
      return { kind: "tool", detail: `未授权工具「${tool}」（允许：${allow.join(", ")}）` };
    }
    return null;
  }

  /** 目录是否在允许范围（`..` 逃逸一律拒，不做"猜测意图"）。 */
  checkDir(target: string): BoundaryViolation | null {
    const allow = this.spec.allowedDirs;
    if (!allow || allow.length === 0) return null; // 未设则不额外限制（仍有路径守卫兜底）
    if (target.includes("..")) {
      return { kind: "dir", detail: `拒绝含 .. 的路径「${target}」（目标不明确）` };
    }
    const norm = target.replace(/^\.\//, "");
    const hit = allow.some((d) => {
      const nd = d.replace(/^\.\//, "").replace(/\/$/, "");
      return nd === "" || norm === nd || norm.startsWith(`${nd}/`);
    });
    return hit ? null : { kind: "dir", detail: `路径「${target}」不在允许目录内（${allow.join(", ")}）` };
  }

  /** 步数计时；每次工具调用前调一次。 */
  tick(): BoundaryViolation | null {
    this.steps += 1;
    const max = this.spec.maxSteps ?? 40;
    if (this.steps > max) {
      return { kind: "steps", detail: `超出步数预算（${this.steps} > ${max}）` };
    }
    const dur = Date.now() - this.startedAt;
    const maxDur = this.spec.maxDurationMs ?? 600_000;
    if (dur > maxDur) {
      return { kind: "duration", detail: `超出时长预算（${Math.round(dur / 1000)}s > ${maxDur / 1000}s）` };
    }
    return null;
  }

  get usedSteps(): number {
    return this.steps;
  }

  get elapsedMs(): number {
    return Date.now() - this.startedAt;
  }
}

/** 写类工具 —— 判定"验收要求写文件"时用。 */
export const WRITE_TOOLS = ["write", "edit", "bash", "powershell"] as const;

/**
 * 检测**验收标准与工具边界互相矛盾**的情况。
 *
 * ## 这是实测撞出来的真缺陷，不是理论洁癖
 *
 * 主管拆出的验收标准写的是：`out/kb-candidates.md 存在`。
 * 而 worker 只被授予 `read` / `ls`。结果 4 个 worker **全部返回
 * ok=true、内容看上去也完整**，只是每条开头都在说"我没有写文件的权限，
 * 下面是可直接保存为…的内容"。
 *
 * 危害比失败大得多：
 *   · 用户看到"4/4 成功"，实际上一个文件都没生成
 *   · 逐条读才发现全在道歉，而且要把正文手工复制出来才有产物
 *   · 调度器完全没能力发现 —— 它只问"worker 说成功了吗"
 *
 * 所以要在**派活之前**做一次静态检查：验收要求的产出类型和工具边界
 * 必须相容。不相容就快速失败，并说清该加什么工具 ——
 * 这比让 worker 跑 80 秒再产出"我不能写"有价值。
 */
export function checkAcceptanceFeasible(input: {
  acceptance: string[];
  allowedTools?: string[];
}): { feasible: boolean; reason?: string } {
  const allow = input.allowedTools;
  /* 空白名单 = 只读模式（与 BoundaryGuard 同一语义）。 */
  const effective = allow && allow.length > 0 ? allow : ["read", "ls", "grep", "find"];
  const canWrite = WRITE_TOOLS.some((t) => effective.includes(t));

  /**
   * 只做**保守**判定：明确提到"文件/路径存在/写到/保存"才算要求写入。
   * 宁可漏判（worker 真的写不了时会自己报错），也不要误判把正常任务拦掉 ——
   * 比如验收写"报告中指出三个风险"，那不需要写文件。
   */
  const wantWrite = input.acceptance.some((a) =>
    /\.(md|txt|json|csv|tsv|html|yml|yaml|log|pdf|xlsx?|docx?)\s*(存在|已生成|生成|落盘)/.test(a) ||
    /(写入|写到|保存到|输出到|落盘到|生成)\s*[\w./-]*\.(md|txt|json|csv|tsv|html|yml|yaml|log)/.test(a) ||
    /(文件|产物|artifact).{0,12}(存在|生成|落盘)/.test(a),
  );

  if (wantWrite && !canWrite) {
    return {
      feasible: false,
      reason:
        `验收要求产出文件，但工具边界是只读（${effective.join(", ")}）—— ` +
        `worker 只能把内容写在回复里，文件不会真的生成。` +
        `请给该子任务的 boundary.allowedTools 加上 write（或 bash）。`,
    };
  }
  return { feasible: true };
}
