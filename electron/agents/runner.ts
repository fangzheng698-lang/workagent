/**
 * 多 Agent 运行入口 —— 把 Orchestrator prompt + 调度器串成一条可执行链。
 *
 * ## 分工
 *
 *   用户目标
 *     ↓ ① 主管（Orchestrator）出 JSON 计划      ← orchestrator-prompt.ts
 *     ↓ ② 校验计划（缺 acceptance 就打回）      ← validatePlan
 *     ↓ ③ 按拓扑调度                            ← scheduler.ts
 *     ↓ ④ 汇总（如实报告未完成）
 *
 * 这个文件只做"串联 + 兜底"，不做决策。所有判断都在被调用的模块里，
 * 这样每一层都能被单独测。
 *
 * ## 为什么主管出错时不重试太多次
 *
 * 主管输出非法 JSON 时重试是合理的（模型偶发）。但**最多两次** ——
 * 如果两次都给不出合法计划，说明目标本身太模糊，继续重试只是烧钱。
 * 此时返回明确的失败原因，让用户补充需求，比循环重试有价值。
 */
import type { Envelope } from "./protocol.js";
import { ORCHESTRATOR_SYSTEM_PROMPT, WORKER_TOPOLOGY_HINTS, validatePlan } from "./orchestrator-prompt.js";
import { runPeer, runPipeline, runSupervisor, type AgentRunner, type PipelineStage, type Subtask } from "./scheduler.js";
import type { BoundarySpec } from "./guardrails.js";

export interface MultiAgentRequest {
  /** 用户目标（自然语言）。 */
  goal: string;
  /** 追踪 id。 */
  traceId: string;
  /** 总预算（毫秒）。 */
  budgetMs?: number;
  /** 可用 worker 数。默认 3。 */
  workerCount?: number;
  /**
   * token 预算 —— 与 `budgetMs`（墙钟）**互相独立**。
   *
   * 为什么两个都要：一个任务可能很快但烧很多（模型啰嗦 + 大量工具结果
   * 灌进上下文），也可能很慢但便宜（等一条长命令）。只掐墙钟管不住前者，
   * 只掐 token 管不住后者。三家官方都只明示了时间/并发，这一项是
   * Cortex 补的（因为网关是内部配额制，token 是真金白银）。
   */
  tokenBudget?: number;
  /** 强制拓扑（跳过主管决策，用于用户显式指定）。 */
  forceTopology?: "supervisor" | "peer" | "pipeline";
}

export interface MultiAgentResult {
  ok: boolean;
  /** 最终汇报（人话，可直接给用户看）。 */
  summary: string;
  /** 实际使用的拓扑。 */
  topology: "supervisor" | "peer" | "pipeline" | null;
  /** 各子任务/阶段的结果（结构化，供 UI 渲染细节）。 */
  details: Array<{
    title: string; ok: boolean; output?: string; error?: string;
    /** 该子任务的 token 用量（用于配额累计与成本展示）。 */
    usage?: { totalTokens?: number };
  }>;
  /** 未完成的部分 —— 必须显式给用户看。 */
  unfinished: Array<{ title: string; reason: string }>;
  /** 全过程消息（事件链）。 */
  messages: Envelope[];
  /** 结构化失败原因（无计划/计划非法/调度异常）。 */
  error?: string;
}

/** 主管决策函数（由 runtime 注入：跑一次只读推理拿 JSON）。 */
export type OrchestratorDecide = (systemPrompt: string, userGoal: string) => Promise<string>;

/** worker 工厂（由 runtime 注入）。 */
export type WorkerFactory = (index: number) => AgentRunner;

/** 从可能带 markdown 围栏的文本里抽出 JSON 对象。 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  /* 模型经常包 ```json ... ```，也可能前后有解释文字。 */
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * 汇总调度结果成一段人话。
 *
 * ## 为什么单独一个函数而不是内联
 *
 * "如实报告未完成"是这个功能的核心承诺。把汇总逻辑抽出来才能对它做
 * 断言（比如"有 skipped 时 summary 必须提到"），内联就没法测。
 */
export function summarizeResult(input: {
  topology: string;
  done: Array<{ title: string; ok: boolean }>;
  unfinished: Array<{ title: string; reason: string }>;
}): string {
  const okCount = input.done.filter((d) => d.ok).length;
  const lines: string[] = [];

  if (input.done.length === 0 && input.unfinished.length === 0) {
    return "没有执行任何子任务（计划为空或全部被跳过）。";
  }

  lines.push(`按「${input.topology}」模式执行：完成 ${okCount}/${input.done.length + input.unfinished.length} 项。`);

  const failed = input.done.filter((d) => !d.ok);
  if (failed.length > 0) {
    lines.push(`失败 ${failed.length} 项：${failed.map((f) => f.title).join("、")}。`);
  }
  if (input.unfinished.length > 0) {
    /* 这一段是硬要求：不许把未完成混进"已完成"。 */
    lines.push(
      `未执行 ${input.unfinished.length} 项（原因）：${input.unfinished.map((u) => `${u.title}（${u.reason}）`).join("；")}。`,
    );
  }
  return lines.join("\n");
}

/**
 * ⚠️ **已废弃（2026-10-28）—— 不再被 `runMultiAgent` 调用。**
 *
 * ## 为什么废弃
 *
 * 这个函数的用途是"检测主管拆得太粗并打回"，方向与官方结论相反：
 * Anthropic 明确说多智能体只有三种情形稳定胜出，"Outside these
 * situations, the coordination costs typically exceed the benefits"，
 * 代价 3–10 倍 token；Codex 的 `agents.max_depth` 默认 1、默认不自动 spawn。
 *
 * 更要紧的是它的判据**不成立**："目标里列举了两件事"推不出"这两件事
 * 该并行" —— 它们可能是同一件事的两个阶段（先设计再实现），也可能是
 * 同一个答案的两面（索引为什么快 / 限流为什么必要，本来一次推理就能答完）。
 * 用它强制打回，只会逼模型为了满足机制而制造碎片化子任务。
 *
 * 真正该问的是"要不要进入多智能体"，那已由 `shape.ts` 的 `decideShape()`
 * 在进入调度前决定。既然已经进来了，拆几个由模型按"可独立验收"自己定。
 *
 * ## 为什么保留而不删
 *
 * 1. 它是纯函数、有完整门禁（`verify-agent-runner` 里 6 条断言），
 *    删掉会连带删掉那批断言，减少未来做类似判断时的参考价值。
 * 2. 但**必须**保证没人再调它 —— 否则旧方向会悄悄复活。
 *    `verify-agent-shape` 里有接线断言锁这一点。
 *
 * 原判据（供参考，勿直接复用）：只在「只拆 1 个 + 有并列标记 + 目标够长」
 * 三重条件同时成立时才返回 split=true。
 */
export function looksUnderSplit(goal: string, subtaskCount: number): { split: boolean; reason?: string } {
  if (subtaskCount > 1) return { split: false };
  if (goal.trim().length < 20) return { split: false };

  const markers: string[] = [];
  if (/[(（]\s*1\s*[)）]/.test(goal) || /[(（]\s*①\s*[)）]/.test(goal)) markers.push("编号列举 (1)");
  if (/[①②③④⑤]/.test(goal)) markers.push("圈号列举 ①②");
  if (/第一.{0,6}第二/.test(goal)) markers.push("第一/第二");
  if (/(分别|各自|逐个|逐一)/.test(goal)) markers.push("分别/各自");
  if (/(并且|以及).{0,30}(并且|以及)/.test(goal)) markers.push("多段并列");

  if (markers.length === 0) return { split: false };
  return {
    split: true,
    reason:
      `目标里明显包含多个可独立处理的点（${markers.join("、")}），但你只拆了 1 个子任务。` +
      `这样多 Agent 就退化成单 Agent，协调成本白花。请把它们拆成 2 个以上各自可验收的子任务；` +
      `只有当后一件事确实要用前一件事的产出时才合并。`,
  };
}

/**
 * 跑一次多 agent 协作。
 *
 * 失败路径全部显式：
 *   · 主管给不出 JSON → `error: "主管未返回可解析的计划"`
 *   · 计划缺字段 → `error` 带上具体缺什么
 *   · 调度中异常 → 捕获后仍返回已完成部分 + unfinished
 */
export async function runMultiAgent(
  req: MultiAgentRequest,
  deps: {
    decide: OrchestratorDecide;
    makeWorker: WorkerFactory;
    onMessage?: (m: Envelope) => void;
  },
): Promise<MultiAgentResult> {
  const budgetMs = req.budgetMs ?? 600_000;
  const workerCount = Math.max(1, Math.min(req.workerCount ?? 3, 8));
  const messages: Envelope[] = [];
  const collect = (m: Envelope) => {
    messages.push(m);
    deps.onMessage?.(m);
  };

  /* ── ① 主管出计划（最多 2 次） ── */
  let plan: ReturnType<typeof validatePlan> | null = null;
  let lastErrors: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let raw: string;
    try {
      /**
       * 第二次尝试时把错误回灌给主管 —— 只说"再试一次"通常得到同样的错。
       */
      const goal = attempt === 1
        ? req.goal
        : `${req.goal}\n\n[系统] 你上次的输出有以下问题，请修正后重新输出：\n${lastErrors.join("\n")}`;
      raw = await deps.decide(ORCHESTRATOR_SYSTEM_PROMPT, goal);
    } catch (e) {
      return {
        ok: false, summary: "", topology: null, details: [], unfinished: [], messages,
        error: `主管决策失败：${(e as Error).message}`,
      };
    }

    const parsed = validatePlan(extractJson(raw));
    if (parsed.ok && parsed.plan) {
      /**
       * 机制层兜底：只在**计划自相矛盾**时打回，不再要求"必须拆成多个"。
       *
       * ## 为什么这里的方向改了（2026-10-28）
       *
       * 旧逻辑用 `looksUnderSplit()` 在"目标里有 (1)(2) 却只拆 1 个子任务"
       * 时**强制打回**，逼模型多拆。而官方把"随便拆"定为反模式：
       *
       *   · Anthropic：多智能体只有三种情形稳定胜出（上下文污染/可并行/
       *     需专业化），"Outside these situations, the coordination costs
       *     typically exceed the benefits"，代价 3–10 倍 token。
       *   · Codex：`agents.max_depth` 默认 1，"doesn't spawn subagents
       *     automatically"。
       *
       * "目标里列举了两件事"**不等于**"这两件事该并行"——它们可能是
       * 同一件事的两个阶段，也可能是同一个答案的两面。强制打回会让
       * 模型为了满足机制而制造碎片化子任务，交接丢上下文。
       *
       * 现在只保留一条真正有价值的打回理由：**声明可并行但存在 dependsOn**。
       * 那是逻辑矛盾（并行与依赖不能共存），必须让模型说清楚。
       * 至于"拆得够不够细"，交由形态判定（`decideShape`）在进入本函数前
       * 决定要不要进多智能体 —— 进来了就说明值得拆，拆几个由模型按
       * "可独立验收"原则自己定。
       */
      if (attempt === 1) {
        const conflict = parallelWithDeps(parsed.plan);
        if (conflict) {
          lastErrors = [conflict];
          continue;
        }
      }
      plan = parsed;
      break;
    }
    lastErrors = parsed.errors;
  }

/**
 * 检测「声明 supervisor（并行）但子任务间有 dependsOn」的逻辑矛盾。
 *
 * ## 为什么只保留这一条打回理由
 *
 * 这一个是**不可调和的矛盾**：supervisor 的语义就是并行执行，
 * 而 dependsOn 的语义是"后一个要用前一个的产出"。两条同时成立时，
 * 调度器无论怎么做都错 —— 按并行跑会让下游基于过时输入干活，
 * 按串行跑又与声明的拓扑不符。
 *
 * 相比之下"拆得够不够细"是**口味问题**，没有唯一正确答案，
 * 不该由机制强制。
 *
 * 返回 null 表示没有矛盾。
 */
function parallelWithDeps(plan: {
  topology: string;
  subtasks: Array<{ title: string; dependsOn?: string[] }>;
}): string | null {
  if (plan.topology !== "supervisor") return null;
  const dependent = plan.subtasks.filter((s) => (s.dependsOn?.length ?? 0) > 0);
  if (dependent.length === 0) return null;
  return (
    `你声明 topology="supervisor"（并行），但这些子任务标了 dependsOn：` +
    `${dependent.map((s) => s.title).join("、")}。` +
    `并行与依赖不能共存 —— 要么改成 "pipeline"（按依赖链串行），` +
    `要么去掉 dependsOn 并把依赖信息写进子任务的 instruction 里。`
  );
}

  if (!plan?.ok || !plan.plan) {
    return {
      ok: false, summary: "", topology: null, details: [], unfinished: [], messages,
      error: `主管两次都没给出合法计划：${lastErrors.join("；")}`,
    };
  }

  const p = plan.plan;
  /** 强制拓扑优先（用户显式指定时不该被模型覆盖）。 */
  const topology = req.forceTopology ?? p.topology;

  /* ── ② 按拓扑调度 ── */
  try {
    if (topology === "supervisor") {
      const subtasks: Subtask[] = p.subtasks.map((s) => ({
        title: s.title,
        instruction: `${WORKER_TOPOLOGY_HINTS.supervisor}\n\n---\n\n${s.instruction}`,
        acceptance: s.acceptance,
        boundary: (s.boundary ?? {}) as BoundarySpec,
      }));
      const workers = Array.from({ length: Math.min(workerCount, subtasks.length) }, (_, i) => deps.makeWorker(i));
      /**
       * 并发上限要取**三重最小**：模型建议 / 配额上限 / 实际子任务数。
       *
       * 为什么不能直接用 `p.concurrency`：那是主管模型自己填的数，它
       * 倾向"多派几个更保险"，而并发是成本线性放大器。此前这里没有任何
       * 夹持，等于把并发控制权完全交给了模型 —— 配额层算出的
       * maxConcurrent 从未生效。
       *
       * 为什么还要跟 `subtasks.length` 取小：主管可能只拆了 2 件却填
       * concurrency=20，多出来的槽位没有任务可跑，纯属噪声。
       */
      const { resolveLimits } = await import("./quota.js");
      const quotaMax = resolveLimits().maxConcurrent;
      const effectiveConcurrency = Math.max(
        1,
        Math.min(p.concurrency ?? quotaMax, quotaMax, subtasks.length),
      );
      const out = await runSupervisor(subtasks, {
        orchestratorId: "orchestrator",
        workers,
        maxConcurrency: effectiveConcurrency,
      }, { traceId: req.traceId, budgetMs }, { onMessage: collect });

      const details = out.results.map((r) => ({
        title: r.subtask.title, ok: r.result.ok, output: r.result.output, error: r.result.error,
        /**
         * usage 必须透传 —— 配额层的 token 预算靠它累计。
         * 第一版 pi-runner 已经填了，但这里组装 details 时丢掉了，
         * 于是上层永远拿到 undefined，`?? 0` 恒为 0，token 预算空转。
         */
        ...(r.result.usage ? { usage: r.result.usage } : {}),
      }));
      const unfinished = out.skipped.map((s) => ({ title: s.subtask.title, reason: s.reason }));
      return {
        ok: out.ok, topology, details, unfinished, messages,
        summary: summarizeResult({ topology, done: details, unfinished }),
      };
    }

    if (topology === "pipeline") {
      const stages: PipelineStage[] = p.subtasks.map((s, i) => ({
        name: s.title,
        runner: deps.makeWorker(i),
        boundary: (s.boundary ?? {}) as BoundarySpec,
        acceptance: s.acceptance,
        buildInstruction: (upstream) => {
          const head = `${WORKER_TOPOLOGY_HINTS.pipeline}\n\n`;
          if (upstream.length === 0) return `${head}---\n\n${s.instruction}`;
          const ctx = upstream
            .map((u) => `【${u.stage} 的产出】\n${u.output.slice(0, 2000)}${u.artifacts.length ? `\n产出物：${u.artifacts.join(", ")}` : ""}`)
            .join("\n\n");
          return `${head}---\n\n${ctx}\n\n---\n\n你的任务：${s.instruction}`;
        },
      }));
      const out = await runPipeline(stages, { traceId: req.traceId, budgetMs }, { onMessage: collect });

      const details = out.stages.map((s) => ({
        title: s.stage, ok: s.result.ok, output: s.result.output, error: s.result.error,
      }));
      /* 断链之后没执行的阶段要显式列出（否则用户以为都跑了）。 */
      const executed = new Set(out.stages.map((s) => s.stage));
      const unfinished = [
        ...p.subtasks.filter((s) => !executed.has(s.title)).map((s) => ({
          title: s.title,
          reason: out.haltedAt ? `上游「${out.haltedAt}」中断，本阶段未执行` : "预算用尽未执行",
        })),
        ...out.anomalies.map((a) => ({ title: "链路告警", reason: a })),
      ];
      return {
        ok: out.ok, topology, details, unfinished, messages,
        summary: summarizeResult({ topology, done: details, unfinished }),
      };
    }

    /* peer：把子任务当作"多视角议题"。 */
    const topic = `${req.goal}\n\n请从你的专业视角给出判断与依据。`;
    const peers = Array.from({ length: Math.min(workerCount, 4) }, (_, i) => deps.makeWorker(i));
    const out = await runPeer(topic, { peers, maxRounds: 2 }, { traceId: req.traceId, budgetMs }, { onMessage: collect });

    const details = out.opinions.map((o) => ({ title: o.peerId, ok: true, output: o.body }));
    const unfinished = [
      ...(out.consensus.reached ? [] : [{ title: "共识", reason: out.consensus.body }]),
      ...out.anomalies.map((a) => ({ title: "协商告警", reason: a })),
    ];
    const summary = [
      `按「peer」模式协商：${out.opinions.length} 个节点给出意见。`,
      `主责结论：${out.consensus.body.slice(0, 500)}`,
      ...(out.dissent.length > 0
        ? [`保留 ${out.dissent.length} 条异议：${out.dissent.map((d) => `${d.peerId}：${d.body.slice(0, 200)}`).join(" / ")}`]
        : []),
      ...(unfinished.length > 0 ? [`异常：${unfinished.map((u) => `${u.title}（${u.reason}）`).join("；")}`] : []),
    ].join("\n");

    return { ok: out.consensus.reached, topology, details, unfinished, messages, summary };
  } catch (e) {
    return {
      ok: false, summary: "", topology, details: [], unfinished: [], messages,
      error: `调度异常：${(e as Error).message}`,
    };
  }
}
