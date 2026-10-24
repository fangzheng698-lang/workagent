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
   * 这里刻意不暴露整个 AgentSession：runner 只需要 prompt → 文本，
   * 暴露越多，调度层就越可能偷偷用上主会话才有的能力。
   */
  create(spec: RunnerSpec): Promise<{
    prompt(text: string, signal: AbortSignal): Promise<string>;
    dispose(): Promise<void>;
  }>;
}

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
  ) {}

  async run(input: {
    instruction: string;
    boundary: { allowedTools?: string[] };
    signal: AbortSignal;
  }): Promise<{ ok: boolean; output?: string; error?: string }> {
    if (this.disposed) return { ok: false, error: `worker「${this.id}」已释放` };
    if (input.signal.aborted) return { ok: false, error: "已取消（未开始执行）" };

    /**
     * 边界以 spec 为准，input.boundary 只能收窄不能放宽。
     * 否则调度层传个 `allowedTools: ["bash"]` 就能绕过 worker 的人设限制。
     */
    const effective = this.spec.tools.filter((t) =>
      input.boundary.allowedTools && input.boundary.allowedTools.length > 0
        ? input.boundary.allowedTools.includes(t)
        : true,
    );
    if (effective.length === 0 && this.spec.tools.length > 0) {
      return {
        ok: false,
        error: `边界冲突：任务要求的工具（${(input.boundary.allowedTools ?? []).join(", ")}）与 worker 授权（${this.spec.tools.join(", ")}）无交集`,
      };
    }

    let session: Awaited<ReturnType<SessionFactory["create"]>> | null = null;
    try {
      session = await this.factory.create({ ...this.spec, tools: effective });
      const output = await session.prompt(input.instruction, input.signal);
      return { ok: true, output };
    } catch (e) {
      const aborted = input.signal.aborted;
      return { ok: false, error: aborted ? "任务被中止" : (e as Error).message };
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
