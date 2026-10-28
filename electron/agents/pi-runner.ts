/**
 * 把 Pi session 包成 AgentRunner —— 调度器与 SDK 之间的唯一接缝。
 *
 * ## 为什么每个 worker 一个独立 session
 *
 * worker 之间**必须**互相看不见对方的对话：
 *   · 共享 session 会让 B 看到 A 的试错过程，于是重复 A 的错误推理
 *   · 上下文随 worker 数线性膨胀，每轮成本翻倍
 *   · A 的工具调用记录混进 B 的历史，审计时无法归因
 *
 * 所以每个 worker 起一个独立 session，任务完成即 dispose。
 * 代价是每个 worker 要付一次启动开销 —— 这也是为什么并发默认只有 3。
 *
 * ## 为什么不复用主会话的 session
 *
 * 主会话是"用户与 cortex 的对话"，它的历史不该被内部调度污染。
 * 用户回看对话时看到一堆 worker 的中间推理，会分不清哪句是对自己说的。
 */
/** 调度器侧看到的 worker 接口（与 scheduler.ts 的 AgentRunner 结构一致）。 */
export interface RunnerSpec {
  id: string;
  /** 系统提示（worker 人设 + 拓扑提示）。 */
  systemPrompt: string;
  /** 允许的工具名。 */
  tools: string[];
}

/** 建一个 session 的最小能力（由 PiRuntime 注入，便于测试替换）。 */
export interface SessionFactory {
  /**
   * 创建独立 session 并返回"发一句话拿最终文本"的能力。
   *
   * 刻意不暴露整个 AgentSession：runner 只需要 prompt → 文本，
   * 暴露越多，调度层就越可能偷偷用上主会话才有的能力。
   *
   * `onProgress` 是**可选**的旁路通道：worker 在独立 session 里跑，
   * 中间过程默认完全不可见（这是隔离的代价）。有了它才能把
   * "正在读什么/刚刚改了什么"报给 UI，而不用把 session 本身交出去。
   */
  create(
    spec: RunnerSpec,
    onProgress?: (ev: WorkerProgress) => void,
  ): Promise<{
    /**
     * 跑一次 prompt，返回文本与**真实 token 用量**。
     *
     * ## 为什么必须带 tokens
     *
     * 配额层要靠它算"这次任务烧了多少"。第一版 quota 接了 `state.tokensUsed`，
     * 但整条链上没有任何地方填这个值 —— 等于 token 预算是一纸空文，
     * 永远不触发（`?? 0` 恒为 0）。这类"参数接上了但没数据"是
     * 最隐蔽的假接线：类型对、能编译、运行时静默失效。
     *
     * 数据来源是 `session.getSessionStats().tokens.total`（SDK 真实统计，
     * 已核对 agent-session.d.ts:202-217）。
     */
    prompt(text: string, signal: AbortSignal): Promise<{ text: string; tokens: number }>;
    dispose(): Promise<void>;
  }>;
}

/**
 * worker 进度事件（给 UI 看的，不是协议消息）。
 *
 * ## 为什么要单独一个类型
 *
 * 协议消息（CAP/1）描述的是 **agent 之间**的语义（派活/交活/协商）。
 * 这里是"给用户看的过程"，粒度更细、频率更高、不参与任何决策。
 * 混进协议会让日志被噪声淹没，也无法按需关掉。
 */
export type WorkerProgress =
  /** worker 开始执行某个任务。 */
  | { kind: "start"; workerId: string; title: string }
  /** 调了某个工具（含参数摘要）。 */
  | { kind: "tool"; workerId: string; tool: string; arg: string; phase: "start" | "end"; ok?: boolean }
  /** 产出了一段文本（增量，UI 可累积）。 */
  | { kind: "text"; workerId: string; delta: string }
  /** 结束。 */
  | { kind: "end"; workerId: string; ok: boolean; error?: string };

/**
 * 用 SessionFactory 构造一个可被调度器调用的 AgentRunner。
 *
 * ## 边界如何生效
 *
 * 工具白名单是**双重**的：这里传进 session（让它根本看不到别的工具），
 * 同时 `BoundaryGuard` 在调度层再判一次。为什么要两次 ——
 * session 层的工具集由 SDK 决定，版本升级可能改变默认行为；
 * 边界是安全属性，不能只依赖一层。
 */
export class PiAgentRunner {
  private disposed = false;

  constructor(
    readonly id: string,
    private readonly spec: RunnerSpec,
    private readonly factory: SessionFactory,
    /** 进度上报（可选）。上层转成 UI 事件。 */
    private readonly onProgress?: (ev: WorkerProgress) => void,
  ) {}

  async run(input: {
    instruction: string;
    boundary: { allowedTools?: string[] };
    signal: AbortSignal;
    /** 短标题（进度里显示用）。 */
    title?: string;
  }): Promise<{ ok: boolean; output?: string; error?: string; usage?: { totalTokens?: number } }> {
    if (this.disposed) return { ok: false, error: `worker「${this.id}」已释放` };
    if (input.signal.aborted) return { ok: false, error: "已取消（未开始执行）" };

    /**
     * 边界以 spec 为准，input.boundary 只能收窄不能放宽。
     * 否则调度层传个 `allowedTools: ["bash"]` 就能绕过 worker 的人设限制。
     *
     * ## `undefined` 与 `[]` 必须分开（2026-10-28 修）
     *
     * 旧实现是 `allowedTools && allowedTools.length > 0 ? 取交集 : 全保留`，
     * 于是**空数组落进了"全保留"分支**。而同一套 boundary 在另外两处
     * 都按只读解读：
     *
     *   · `BoundaryGuard.checkTool`：`!allow || allow.length === 0` → 只读
     *   · `checkAcceptanceFeasible`：空/未设 → 只读四件
     *
     * 三处不一致的后果是真实的：`runPeer` 给协商节点写死
     * `boundary: { allowedTools: [] }`（本意"只读推理，不要动手"），
     * 实际 runner 交给 session 的是 spec 的全量工具（含 write/edit）——
     * 协商阶段因此可以写盘，而调度层的 BoundaryGuard 却以为它只能读。
     * 同一份声明在两个层面有两种含义，隔离就成了叙事。
     *
     * 现在按 `BoundaryGuard` 的语义对齐：
     *   · `undefined` → 未声明，继承 worker 授权（不额外削减）
     *   · `[...]`     → 与授权取交集（可以是空，那就是什么都不能做）
     *   · `[]`        → 显式只读，收窄到只读四件
     */
    const allow = input.boundary.allowedTools;
    const READONLY = ["read", "ls", "grep", "find"];
    const effective = allow === undefined
      ? this.spec.tools.slice()
      : allow.length === 0
        ? this.spec.tools.filter((t) => READONLY.includes(t))
        : this.spec.tools.filter((t) => allow.includes(t));
    if (effective.length === 0 && this.spec.tools.length > 0) {
      return {
        ok: false,
        error: allow === undefined
          ? `worker「${this.id}」无任何授权工具（spec.tools 为空）`
          : `边界冲突：任务要求的工具（${allow.length === 0 ? "未指定（只读）" : allow.join(", ")}）与 worker 授权（${this.spec.tools.join(", ")}）无交集`,
      };
    }

    let session: Awaited<ReturnType<SessionFactory["create"]>> | null = null;
    /**
     * 进度旁路：每个 worker 的 start/tool/text/end 都往这里报，
     * 由上层转成 UI 事件。**失败不影响执行** —— 进度是锦上添花，
     * 不能因为它出错就把任务搞挂（回调里自己 try/catch）。
     */
    const report = (ev: WorkerProgress) => {
      if (!this.onProgress) return;
      try { this.onProgress(ev); } catch { /* 进度上报失败不影响任务 */ }
    };

    report({ kind: "start", workerId: this.id, title: input.title ?? "" });
    try {
      session = await this.factory.create({ ...this.spec, tools: effective }, report);
      /**
       * 把 token 用量一起带出去 —— 配额层靠它判断"是否已烧超"。
       * 不带的话 `usage` 恒为空，token 预算永远不触发（假接线）。
       */
      const { text: output, tokens } = await session.prompt(input.instruction, input.signal);
      report({ kind: "end", workerId: this.id, ok: true });
      return { ok: true, output, usage: { totalTokens: tokens } };
    } catch (e) {
      const aborted = input.signal.aborted;
      const error = aborted ? "任务被中止" : (e as Error).message;
      report({ kind: "end", workerId: this.id, ok: false, error });
      return { ok: false, error };
    } finally {
      /** 无论成败都释放 —— 漏掉一个 session 就是一个常驻内存的会话。 */
      try { await session?.dispose(); } catch { /* 释放失败不该掩盖任务结果 */ }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

/**
 * 从 Orchestrator 的 JSON 计划构造可执行的调度输入。
 *
 * 拓扑映射规则写在 prompt 里，但**这里要做一次落地校验**：
 * 模型说 pipeline 却给了无依赖的子任务，或说 supervisor 却全都有
 * dependsOn —— 说明它的计划自相矛盾。此时按依赖关系**改判**为 pipeline，
 * 而不是照它说的 supervisor 跑（那会把有依赖的任务并行跑，产出一堆
 * 基于过时输入的结果）。
 */
export function planToTopology(plan: {
  topology: "supervisor" | "peer" | "pipeline";
  subtasks: Array<{ title: string; dependsOn?: string[] }>;
}): { topology: "supervisor" | "peer" | "pipeline"; reason: string } {
  const hasDeps = plan.subtasks.some((s) => (s.dependsOn?.length ?? 0) > 0);
  if (plan.topology === "supervisor" && hasDeps) {
    return {
      topology: "pipeline",
      reason: "计划里存在 dependsOn 依赖，但标了 supervisor —— 依赖不能并行，改判为 pipeline",
    };
  }
  return { topology: plan.topology, reason: "与计划一致" };
}
