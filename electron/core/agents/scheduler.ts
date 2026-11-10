/**
 * 多 Agent 调度器：三种协作拓扑共用一套消息与护栏。
 *
 * ## 三种拓扑到底差在哪
 *
 * 不是"功能不同"，是**谁决定下一步**：
 *
 * | 拓扑 | 决策者 | 适合 | 失败特征 |
 * |---|---|---|---|
 * | supervisor（主管+worker） | 一个主管统一拆活/汇总 | 可并行的独立子任务 | 主管成瓶颈/单点 |
 * | peer（对等蜂群） | 各节点自己协商 | 需要互相看法的开放式问题 | 容易互相等待（活锁） |
 * | pipeline（链式） | 预先定好的阶段顺序 | 有严格先后依赖的加工流程 | 单点卡住全线停 |
 *
 * 三者共用 `Envelope` 协议与 `guardrails` 的并发/熔断/边界 —— 差异只在
 * 路由策略。这样新增拓扑不用重新发明限流与超时。
 *
 * ## 为什么不用"真并行 LLM 调用"作为默认
 *
 * 这里把并发做成**可配置且默认保守**（`maxConcurrency` 默认 3）。
 * 无节制并行会在网关侧撞限流，表现是"全体变慢 + 随机失败"，
 * 比串行还难排查。所以默认让用户显式提高，而不是默认拉满。
 */
import type { CircuitBreaker, ConcurrencyGate } from "./guardrails.js";
import { BoundaryGuard, checkAcceptanceFeasible, type BoundarySpec } from "./guardrails.js";
import { PROTOCOL_VERSION, type Envelope, type MessageType, type Payload } from "./protocol.js";
import type { TaskLeaseStore } from "./lease.js";

/** 一个 agent 的执行能力（由 runtime 层注入，调度器不直接碰 SDK）。 */
export interface AgentRunner {
  /** 唯一 id，例如 `worker-1`。 */
  readonly id: string;
  /** 执行一个任务，返回结果载荷。抛异常视为失败。 */
  run(input: { instruction: string; boundary: BoundarySpec; signal: AbortSignal }): Promise<Payload["result"]>;
  /** 释放资源（销毁底层 session）。必须幂等。 */
  dispose(): Promise<void>;
}

/** 调度器可选依赖（便于测试注入假实现）。 */
export interface SchedulerDeps {
  /** 并发闸（跨拓扑共享）。 */
  gate?: ConcurrencyGate;
  /** 按 subject 取熔断器。 */
  breaker?: (subject: string) => CircuitBreaker;
  /** 消息落盘/广播钩子 —— UI 的事件链靠它。 */
  onMessage?: (msg: Envelope) => void;
  /** 时钟注入（测试用）。 */
  now?: () => number;
  /** 生成消息 id（测试可注入确定性实现）。 */
  nextId?: (agentId: string) => string;
}

/** 一次调度的公共入参。 */
export interface DispatchContext {
  /** 整条链的追踪 id。 */
  traceId: string;
  /** 总预算（毫秒）。超时后整条链判失败，不再启动新阶段。 */
  budgetMs: number;
}

let idSeq = 0;

/** 默认消息 id：`<agent>-<计数>-<rand>`，人眼可读、可排序。 */
function defaultNextId(agentId: string): string {
  idSeq += 1;
  return `${agentId}-${idSeq}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 调度器基类：统一负责发消息、记账、超时。 */
export abstract class BaseScheduler {
  protected readonly now: () => number;
  protected readonly nextId: (agentId: string) => string;
  protected readonly onMessage: (msg: Envelope) => void;
  /** 幂等表：收到的消息 id。重复投递直接丢弃。 */
  protected readonly seen = new Set<string>();

  constructor(protected readonly deps: SchedulerDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.nextId = deps.nextId ?? defaultNextId;
    this.onMessage = deps.onMessage ?? (() => {});
  }

  /**
   * 构造并发出消息。
   *
   * 所有消息都必须走这里 —— 集中一处才能保证协议字段齐全
   * （尤其 `traceId`/`parentId`：手写两次就会漏）。
   */
  protected emit<T extends MessageType>(
    t: T,
    from: string,
    to: string,
    traceId: string,
    payload: Payload[T],
    opts: { parentId?: string | null; ttlMs?: number; retryable?: boolean; attempt?: number } = {},
  ): Envelope<T> {
    const at = this.now();
    const ttlMs = opts.ttlMs ?? 120_000;
    const msg: Envelope<T> = {
      v: PROTOCOL_VERSION,
      t,
      id: this.nextId(from),
      traceId,
      from,
      to,
      parentId: opts.parentId ?? null,
      at,
      ttlMs,
      deadlineAt: at + ttlMs,
      payload,
      retryable: opts.retryable ?? false,
      attempt: opts.attempt ?? 1,
    };
    this.onMessage(msg);
    return msg;
  }

  /** 接收去重。返回 false 表示"这条已处理过"（重投递）。 */
  protected accept(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    return true;
  }
}

/* ═══════════════════ ① 主管模式 ═══════════════════ */

export interface SupervisorOptions {
  /** 主管 agent 的 id（只做决策，不执行）。 */
  orchestratorId: string;
  /** worker 池。 */
  workers: AgentRunner[];
  /** 同时最多几个 worker 在跑。默认 3（保守，避免网关限流）。 */
  maxConcurrency?: number;
  /** 单个 worker 的墙钟上限。默认 5 分钟。 */
  workerTimeoutMs?: number;
  /**
   * 任务租约存储（可选）。
   *
   * 传了才会把子任务登记进租约表 —— 于是进程崩溃后 `report()` 能回答
   * 「哪几件没跑完」，重启后 `reclaimOrphans()` 能把它们重新派出去。
   *
   * 不传则完全维持原行为（纯内存队列）。这是刻意的默认：
   * 调度器被单测、e2e、一次性脚本大量直接调用，强制依赖 sqlite
   * 会让这些调用全部需要造库；而"有没有 durable 归属"对它们是无关的。
   */
  lease?: TaskLeaseStore;
  /** 租约批次 id（缺省用 ctx.traceId —— 一次调度天然是一批）。 */
  runId?: string;
}

export interface Subtask {
  /** 子任务短标题。 */
  title: string;
  /** 自包含指令。 */
  instruction: string;
  /** 可判定验收标准。 */
  acceptance: string[];
  /** 该子任务的边界（工具/目录/预算）。 */
  boundary: BoundarySpec;
  /**
   * 前置标题。空或不传 = 没有依赖，按原来的并行队列走。
   * 有依赖时，前置没完成就不能启动。
   */
  dependsOn?: string[];
}

export interface ReleaseDecision {
  ready: Subtask[];
  waiting: Array<{ subtask: Subtask; reason: string }>;
}

/**
 * 依赖门只拦「前置还没完成」的项。
 *
 * 没有 dependsOn 的任务全部立刻可跑，和旧的并行队列一样。
 * 前置标题对不上任何任务时不当成已完成，显式留在 waiting，
 * 不能把悬空依赖悄悄放行。
 */
export function releaseReady(
  subtasks: readonly Subtask[],
  doneTitles: readonly string[],
  failedTitles: readonly string[] = [],
): ReleaseDecision {
  const done = new Set(doneTitles);
  const failed = new Set(failedTitles);
  const known = new Set([
    ...subtasks.map((task) => task.title),
    ...doneTitles,
    ...failedTitles,
  ]);
  const ready: Subtask[] = [];
  const waiting: ReleaseDecision["waiting"] = [];
  for (const task of subtasks) {
    const deps = (task.dependsOn ?? []).filter((title) => title.trim());
    if (deps.length === 0) {
      ready.push(task);
      continue;
    }
    const missing = deps.filter((title) => !done.has(title));
    if (missing.length === 0) {
      ready.push(task);
      continue;
    }
    const unknown = missing.filter((title) => !known.has(title));
    const failedMissing = missing.filter((title) => failed.has(title));
    waiting.push({
      subtask: task,
      reason: unknown.length > 0
        ? `依赖不存在：${unknown.join("、")}`
        : failedMissing.length > 0
          ? `前置失败：${failedMissing.join("、")}`
          : `等待前置完成：${missing.join("、")}`,
    });
  }
  return { ready, waiting };
}

export interface SupervisorOutcome {
  /** 汇总后的结果（按子任务顺序）。 */
  results: Array<{ subtask: Subtask; result: Payload["result"]; workerId: string }>;
  /** 被熔断/超时跳过的子任务（必须显式报告，不能静默丢）。 */
  skipped: Array<{ subtask: Subtask; reason: string }>;
  /** 是否整体成功（全部子任务 ok 且无跳过）。 */
  ok: boolean;
}

/**
 * 主管调度：把 N 个子任务分给 M 个 worker，受并发闸约束。
 *
 * ## 为什么主管不自己执行
 *
 * 主管的价值是**全局视野**（拆解、验收、汇总）。让它也去干活，它会
 * 陷进具体细节、失去对整体的把握 —— 这是"主管模式"最常见的退化。
 * 所以这里主管只发 `task` 消息、只收 `result`，不调工具。
 *
 * ## 失败策略：单个子任务失败不拖垮整体，但必须显式记录
 *
 * `skipped` 就是要给用户看的：「这 5 件事我做了 3 件，另外 2 件因为
 * 熔断/超时没做」。静默少做比报错更糟 —— 用户会以为全做完了。
 */
export async function runSupervisor(
  subtasks: Subtask[],
  opts: SupervisorOptions,
  ctx: DispatchContext,
  deps: SchedulerDeps = {},
): Promise<SupervisorOutcome> {
  const sched = new (class extends BaseScheduler {}) (deps);
  const maxConc = Math.max(1, opts.maxConcurrency ?? 3);
  const workerTimeout = opts.workerTimeoutMs ?? 300_000;
  const deadlineAt = sched["now"]() + ctx.budgetMs;

  /** 简单信号量：不用 guardrails 的 ConcurrencyGate 也能工作（便于单测）。 */
  let running = 0;
  const waiters: Array<() => void> = [];
  const acquire = async (): Promise<void> => {
    if (running < maxConc) { running += 1; return; }
    await new Promise<void>((res) => waiters.push(res));
    running += 1;
  };
  const release = (): void => {
    running = Math.max(0, running - 1);
    const next = waiters.shift();
    if (next) next();
  };

  const results: SupervisorOutcome["results"] = [];
  const skipped: SupervisorOutcome["skipped"] = [];

  /**
   * 租约批次登记（可选）。`runId` 缺省用 traceId —— 一次调度天然是一批，
   * 且 traceId 是调用方已有的追踪 id，不用额外引入"批次"概念。
   */
  const lease = opts.lease;
  const runId = opts.runId ?? ctx.traceId;
  if (lease) {
    try {
      lease.enqueueBatch(
        runId,
        subtasks.map((s, i) => ({
          seq: i,
          title: s.title,
          payload: { instruction: s.instruction, acceptance: s.acceptance },
        })),
      );
    } catch {
      /* 登记失败不阻断调度：租约是增强，没有它任务照跑，只是丢可恢复性 */
    }
  }

  /** 任务队列 + 可用 worker 队列，两者都非空才配对执行。 */
  const taskQueue = [...subtasks];
  let workerIdx = 0;

  const runOne = async (subtask: Subtask): Promise<void> => {
    const worker = opts.workers[workerIdx % opts.workers.length];
    workerIdx += 1;

    /* 预算用尽：不再启动新任务，显式记为跳过。 */
    if (sched["now"]() >= deadlineAt) {
      skipped.push({ subtask, reason: `总预算已用尽（${ctx.budgetMs}ms）` });
      return;
    }

    /**
     * 领取租约。领不到（被他人持有 / 配额耗尽 / 已是终态）就不跑。
     *
     * 为什么要在这里拦而不是只做记账：租约的全部价值在于"同一时刻
     * 只有一个执行者"。只记账不拦截，就等于两个 worker 同时改同一批
     * 文件、两边都报成功 —— 那是一类无法事后分辨的损坏。
     *
     * ## 用 claimSpecific 而不是 claim
     *
     * supervisor 是**派模型**：它已经决定"现在跑第 i 个"，要的是
     * "把第 i 条租给我"。用 `claim()`（从整批挑一条可领的）会造成
     * 领到 seq=1 却在跑 subtask[3] 的内容，完成时标的是错的条目 ——
     * 实测症状是 complete 永远 false、状态永远停在 running。
     */
    const seq = subtasks.indexOf(subtask);
    let leaseTaskId = "";
    let leaseToken = "";
    if (lease) {
      const claimed = lease.claimSpecific(`${runId}#${seq}`, worker.id);
      if (!claimed.ok) {
        /**
         * `already-claimed` 是**正常并发**，不是错误：同一批任务被
         * 两个并发槽同时拿到时，先领到的赢，另一个跳过即可。
         * 记进 skipped 是为了让上层看得见"这条没由我执行"。
         */
        skipped.push({ subtask, reason: `未领到租约（${claimed.reason}）` });
        return;
      }
      leaseTaskId = claimed.task.id;
      leaseToken = claimed.token;
    }

    await acquire();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(workerTimeout, Math.max(1000, deadlineAt - sched["now"]())));

    /**
     * 周期性续租。
     *
     * 续租失败意味着租约已被接手，必须**立刻中止本地执行** ——
     * 继续跑只会在别人的任务上写出未记账的文件。
     * 间隔取租约的 1/3：留出两次重试机会，网络/磁盘抖动不至于误判丢失。
     */
    let renewTimer: ReturnType<typeof setInterval> | undefined;
    if (lease) {
      renewTimer = setInterval(() => {
        const alive = lease.renew(leaseTaskId, worker.id, leaseToken);
        if (!alive) ctrl.abort();
      }, Math.max(1000, Math.floor(lease.leaseMs / 3)));
      /* 不让续租定时器把进程钉住 */
      (renewTimer as { unref?: () => void }).unref?.();
    }

    /** 交还租约（幂等：token 已失效时 complete 返回 false，不影响结果记录）。 */
    const settleLease = (ok: boolean, error?: string): void => {
      if (!lease) return;
      try {
        lease.complete(leaseTaskId, worker.id, leaseToken, { ok, error });
      } catch {
        /* 交还失败不改变本次调度结果 */
      }
    };

    /**
     * 派活前先做可行性检查。
     *
     * 实测：验收写"out/kb-candidates.md 存在"、工具却只有 read/ls，
     * worker 会返 ok=true 且内容完整，只是开头说"我没权限写文件" ——
     * 结果是 4/4 全绿但一个文件都没生成。这种假成功必须在这里拦住，
     * 而且要拦在**花掉 80 秒之前**。
     */
    const feasible = checkAcceptanceFeasible({
      acceptance: subtask.acceptance,
      allowedTools: subtask.boundary.allowedTools,
    });
    if (!feasible.feasible) {
      clearTimeout(timer);
      if (renewTimer) clearInterval(renewTimer);
      release();
      const result: Payload["result"] = {
        ok: false,
        error: `子任务不可执行：${feasible.reason}`,
      };
      sched["emit"]("result", worker.id, opts.orchestratorId, ctx.traceId, result, { ttlMs: 30_000 });
      results.push({ subtask, result, workerId: worker.id });
      /* 判为不可执行要交还租约并标失败：不交还的话这条会一直显示"在跑" */
      settleLease(false, result.error);
      return;
    }

    sched["emit"]("task", opts.orchestratorId, worker.id, ctx.traceId, {
      title: subtask.title,
      instruction: subtask.instruction,
      acceptance: subtask.acceptance,
      tools: subtask.boundary.allowedTools,
      cwdBound: subtask.boundary.allowedDirs?.[0],
    }, { ttlMs: workerTimeout, retryable: false });

    try {
      const result = await worker.run({
        instruction: subtask.instruction,
        boundary: subtask.boundary,
        signal: ctrl.signal,
      });
      sched["emit"]("result", worker.id, opts.orchestratorId, ctx.traceId, result, { ttlMs: 30_000 });
      results.push({ subtask, result, workerId: worker.id });
      settleLease(true);
    } catch (e) {
      const aborted = ctrl.signal.aborted;
      const result: Payload["result"] = {
        ok: false,
        error: aborted ? `超时（${workerTimeout}ms）` : (e as Error).message,
      };
      sched["emit"]("result", worker.id, opts.orchestratorId, ctx.traceId, result, { ttlMs: 30_000 });
      results.push({ subtask, result, workerId: worker.id });
      settleLease(false, result.error);
    } finally {
      clearTimeout(timer);
      if (renewTimer) clearInterval(renewTimer);
      release();
    }
  };

  const hasDeps = subtasks.some((task) => (task.dependsOn?.length ?? 0) > 0);
  if (!hasDeps) {
    /* 起 N 个并发槽，各自从队列取任务 —— 比"分批"更能压缩总时长。 */
    await Promise.all(
      Array.from({ length: Math.min(maxConc, taskQueue.length) }, async () => {
        for (;;) {
          const next = taskQueue.shift();
          if (!next) return;
          await runOne(next);
        }
      }),
    );
  } else {
    const pending = [...subtasks];
    const doneTitles: string[] = [];
    const failedTitles: string[] = [];
    while (pending.length > 0) {
      const gate = releaseReady(pending, doneTitles, failedTitles);
      if (gate.ready.length === 0) {
        for (const held of gate.waiting) {
          skipped.push({ subtask: held.subtask, reason: held.reason });
        }
        break;
      }
      const batch = gate.ready.slice(0, maxConc);
      const batchTitles = new Set(batch.map((task) => task.title));
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        if (batchTitles.has(pending[i].title)) pending.splice(i, 1);
      }
      const before = results.length;
      await Promise.all(batch.map((task) => runOne(task)));
      for (const row of results.slice(before)) {
        if (row.result.ok) doneTitles.push(row.subtask.title);
        else failedTitles.push(row.subtask.title);
      }
    }
  }

  const ok = skipped.length === 0 && results.every((r) => r.result.ok);
  return { results, skipped, ok };
}

/* ═══════════════════ ② 对等模式（蜂群协商） ═══════════════════ */

export interface PeerOptions {
  /** 参与协商的节点（≥2）。 */
  peers: AgentRunner[];
  /** 协商轮数上限。默认 2 —— 再多就会变成聊天，而且烧钱。 */
  maxRounds?: number;
  /** 每轮等待答复的超时。默认 90s（要留足模型思考时间）。 */
  replyTimeoutMs?: number;
  /**
   * 少数派是否保留异议。默认 true。
   *
   * 蜂群的价值不只在"达成一致"，更在**保留分歧** —— 强行统一的
   * 多数决议会把少数派发现的异常抹掉。
   */
  keepDissent?: boolean;
}

export interface PeerOutcome {
  /** 各节点的最终意见。 */
  opinions: Array<{ peerId: string; body: string; via: "claim" | "propose" | "review" }>;
  /** 收敛出的方案（可能是"未收敛"）。 */
  consensus: { reached: boolean; body: string };
  /** 少数派意见（consensus 之外的独立结论）。 */
  dissent: Array<{ peerId: string; body: string }>;
  /** 活锁/超时等异常记录。 */
  anomalies: string[];
}

/**
 * 对等协商：所有节点对同一议题各自给出结论，然后按"多数 + 保留异议"收敛。
 *
 * ## 为什么不做真正的多轮互相辩论（默认只 1~2 轮）
 *
 * 实测过的失败模式：两个 agent 互相"我同意你的补充"但都不下结论，
 * 轮数烧光、预算耗尽、什么也没产出（经典活锁）。所以：
 *   · 轮数默认 2 轮封顶
 *   · 每轮有硬超时
 *   · 超时未答复的节点按"弃权"处理，不阻塞收敛
 *
 * ## 收敛规则
 *
 * 不做语义相似度聚类（不可靠）—— 而是让每个节点在最后一轮**显式
 * 表态** `propose`，主责节点（peers[0]）负责汇总。汇总失败则退化为
 * "保留全部意见 + 标记未收敛"，把判断权交回用户 —— 这比编一个假共识好。
 */
export async function runPeer(
  topic: string,
  opts: PeerOptions,
  ctx: DispatchContext,
  deps: SchedulerDeps = {},
): Promise<PeerOutcome> {
  const sched = new (class extends BaseScheduler {}) (deps);
  const maxRounds = Math.max(1, opts.maxRounds ?? 2);
  const replyTimeout = opts.replyTimeoutMs ?? 90_000;
  const deadlineAt = sched["now"]() + ctx.budgetMs;
  const anomalies: string[] = [];

  const opinions: PeerOutcome["opinions"] = [];

  for (let round = 1; round <= maxRounds; round += 1) {
    if (sched["now"]() >= deadlineAt) {
      anomalies.push(`预算用尽，第 ${round} 轮未执行`);
      break;
    }

    /* 广播议题给所有节点（并发），每节点独立答复。 */
    const asks = await Promise.all(
      opts.peers.map(async (peer) => {
        if (sched["now"]() >= deadlineAt) return { peer, body: "", timedOut: true };
        sched["emit"]("negotiate", "orchestrator", peer.id, ctx.traceId, {
          intent: "propose",
          body: round === 1 ? topic : `其他节点意见：\n${opinions.map((o) => `- ${o.peerId}: ${o.body}`).join("\n")}\n\n请给出你的最终结论。`,
          replyByMs: replyTimeout,
        }, { ttlMs: replyTimeout, retryable: false });

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), replyTimeout);
        try {
          const r = await peer.run({
            instruction: round === 1 ? topic : `议题：${topic}\n\n其他节点意见：\n${opinions.map((o) => `- ${o.peerId}: ${o.body}`).join("\n")}\n\n给出你的最终结论（简短）。`,
            boundary: { allowedTools: [] }, // 协商阶段只读推理
            signal: ctrl.signal,
          });
          return { peer, body: r.output ?? r.error ?? "", timedOut: false };
        } catch (e) {
          const timedOut = ctrl.signal.aborted;
          if (timedOut) anomalies.push(`${peer.id} 第 ${round} 轮答复超时（${replyTimeout}ms），按弃权处理`);
          else anomalies.push(`${peer.id} 第 ${round} 轮失败：${(e as Error).message}`);
          return { peer, body: "", timedOut: true };
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    /* 本轮有效答复写入 opinions（覆盖式：保留每节点最后一轮意见）。 */
    for (const a of asks) {
      if (!a.body) continue;
      const idx = opinions.findIndex((o) => o.peerId === a.peer.id);
      const entry = { peerId: a.peer.id, body: a.body, via: "propose" as const };
      if (idx >= 0) opinions[idx] = entry;
      else opinions.push(entry);
    }

    const answered = asks.filter((a) => a.body).length;
    if (answered < 2) {
      anomalies.push(`第 ${round} 轮只有 ${answered} 个节点有效答复，无法协商`);
      break;
    }
  }

  /**
   * 收敛判定：主责节点必须在最后一轮给出结论。
   *
   * 这里**不做**"文本相似 → 判定一致"的猜测 —— 那类判据在中文短文本
   * 上误判率很高。改为：主责节点已有意见即视为收敛（它是汇总责任人），
   * 其余节点意见当异议保留。
   */
  const primary = opinions[0];
  const consensus = {
    reached: Boolean(primary?.body),
    body: primary?.body ?? "未收敛：没有节点给出有效结论",
  };
  const dissent = (opts.keepDissent === false ? [] : opinions.slice(1));

  return { opinions, consensus, dissent, anomalies };
}

/* ═══════════════════ ③ 流水线（链式） ═══════════════════ */

export interface PipelineStage {
  /** 阶段名（UI 展示用）。 */
  name: string;
  /** 执行该阶段的 agent。 */
  runner: AgentRunner;
  /** 该阶段的边界。 */
  boundary: BoundarySpec;
  /**
   * 由上游产物组装本阶段指令。
   *
   * 显式传入而不是共享上下文：下游看不到上游的对话，
   * 必须靠这个函数把"需要知道的东西"显式传下去。
   */
  buildInstruction: (upstream: { stage: string; output: string; artifacts: string[] }[]) => string;
  /** 该阶段验收标准。 */
  acceptance: string[];
  /** 失败是否中断整条链。默认 true（有依赖时中断才对）。 */
  haltOnFailure?: boolean;
}

export interface PipelineOutcome {
  /** 各阶段结果。 */
  stages: Array<{ stage: string; result: Payload["result"]; durationMs: number }>;
  /** 是否全链成功。 */
  ok: boolean;
  /** 中断位置（第几个 stage 失败），未中断为 null。 */
  haltedAt: string | null;
  /** 中途熔断/超时的说明。 */
  anomalies: string[];
}

/**
 * 链式流水线：按顺序执行，上游产物显式传给下游。
 *
 * ## 为什么要"显式传产物"而不是共享 session
 *
 * 共享 session 看着省事，但会让下游"看到"上游的全部试错过程，
 * 于是重复上游的错误推理；而且上下文膨胀后每阶段成本线性上升。
 * 显式传产物 = 只传结论，链路每段都干净。
 *
 * ## 断链策略
 *
 * `haltOnFailure` 默认 true。但注意：**熔断与超时也必须断链**——
 * 否则下游会拿着空产物继续跑，产出一堆看似正常实则无意义的东西。
 */
export async function runPipeline(
  stages: PipelineStage[],
  ctx: DispatchContext,
  deps: SchedulerDeps = {},
): Promise<PipelineOutcome> {
  const sched = new (class extends BaseScheduler {}) (deps);
  const deadlineAt = sched["now"]() + ctx.budgetMs;
  const upstream: Array<{ stage: string; output: string; artifacts: string[] }> = [];
  const results: PipelineOutcome["stages"] = [];
  const anomalies: string[] = [];

  for (const stage of stages) {
    if (sched["now"]() >= deadlineAt) {
      anomalies.push(`总预算用尽，未执行阶段「${stage.name}」`);
      return { stages: results, ok: false, haltedAt: stage.name, anomalies };
    }

    const instruction = stage.buildInstruction(upstream);
    const startedAt = sched["now"]();
    const remaining = Math.max(5_000, deadlineAt - startedAt);

    /** 与 supervisor 同一道检查：验收要写文件但边界只读 → 断链，别跑。 */
    const feasible = checkAcceptanceFeasible({
      acceptance: stage.acceptance,
      allowedTools: stage.boundary.allowedTools,
    });
    if (!feasible.feasible) {
      const result: Payload["result"] = { ok: false, error: `阶段不可执行：${feasible.reason}` };
      results.push({ stage: stage.name, result, durationMs: 0 });
      sched["emit"]("result", stage.runner.id, "orchestrator", ctx.traceId, result, { ttlMs: 30_000 });
      return { stages: results, ok: false, haltedAt: stage.name, anomalies: [feasible.reason ?? "边界不可行"] };
    }

    sched["emit"]("task", "orchestrator", stage.runner.id, ctx.traceId, {
      title: `流水线阶段：${stage.name}`,
      instruction,
      acceptance: stage.acceptance,
      tools: stage.boundary.allowedTools,
    }, { ttlMs: remaining, retryable: false });

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), remaining);
    let result: Payload["result"];
    try {
      result = await stage.runner.run({ instruction, boundary: stage.boundary, signal: ctrl.signal });
    } catch (e) {
      result = {
        ok: false,
        error: ctrl.signal.aborted ? `阶段超时（${remaining}ms）` : (e as Error).message,
      };
      if (ctrl.signal.aborted) anomalies.push(`阶段「${stage.name}」超时被中止`);
    } finally {
      clearTimeout(timer);
    }

    const durationMs = sched["now"]() - startedAt;
    results.push({ stage: stage.name, result, durationMs });
    sched["emit"]("result", stage.runner.id, "orchestrator", ctx.traceId, result, { ttlMs: 30_000 });

    if (!result.ok) {
      /**
       * 失败即断链（默认）。返回 `haltedAt` 让 UI 能明确显示
       * "卡在第几段"，而不是"跑完了但结果不对"。
       */
      if (stage.haltOnFailure !== false) {
        return { stages: results, ok: false, haltedAt: stage.name, anomalies };
      }
      anomalies.push(`阶段「${stage.name}」失败但配置为继续（haltOnFailure=false）`);
      continue;
    }

    upstream.push({
      stage: stage.name,
      output: result.output ?? "",
      artifacts: result.artifacts ?? [],
    });
  }

  return { stages: results, ok: results.every((r) => r.result.ok), haltedAt: null, anomalies };
}
