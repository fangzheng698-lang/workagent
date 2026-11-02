/**
 * 工作模式 → 主会话约束块的**唯一**组装点。
 *
 * ## 为什么必须统一（改造前是散的）
 *
 * 改造前，四种模式对主会话的"约束"是三套互不相干的写法：
 *
 *   · `chat`  —— 什么都不加（靠 SDK 默认行为）
 *   · `plan`  —— 在 ChatPage 里手拼 `[工作模式：计划]…`
 *   · `goal`  —— 在 goal.ts 的 `formatGoalPrompt()` 里手拼
 *   · `agents` —— **没有**约束块；只有在被形态判定拦下时临时补一句
 *                `[执行形态：单智能体]`
 *
 * 后果很具体：`agents` 模式正常执行时，主会话的模型完全不知道
 * "这次是多智能体协作、你看不到子任务细节"。它只会按普通对话的方式
 * 回答，于是用户看到"2/2 完成"的提示条，正文却像没发生过协作。
 *
 * ## 统一的原则
 *
 * 1. **一个入口**：`buildModeBlock()` 是所有模式约束的唯一来源。
 *    任何新模式加进来，只需要在这里加一个分支，而不是去 ChatPage 里
 *    再拼一段字符串。
 * 2. **纯函数、可单测**：不依赖 React、不读全局状态。这样才能用门禁
 *    锁住"每种模式都必须有约束块"这类不变量。
 * 3. **描述事实，不发指令**：约束块告诉模型"现在的执行方式是什么、
 *    你能看到什么、你看不到什么"。不要写成"你必须…"——那会和主管的
 *    prompt 抢方向盘（主管已经有一套完整职责说明）。
 *
 * ## 与 `ORCHESTRATOR_SYSTEM_PROMPT` 的分工
 *
 * 两者不是同一个东西，也不该合并：
 *   · `ORCHESTRATOR_SYSTEM_PROMPT` 给**主管**：它负责拆解分派，
 *     不碰文件、不调工具。
 *   · `buildModeBlock()` 给**主会话**：用户对话的那个 agent。
 *     在 agents 模式下它变成了"结果的呈现者"，要知道自己
 *     拿不到子任务过程，只能汇总。
 *
 * 合并会让主管的"不许亲自下场"污染主会话（主会话必须能动手），
 * 也会让主会话的"可以追问细节"污染主管。这是**角色不同**，不是重复。
 */
import type { WorkMode } from "./modes.js";

/** agents 模式下，交给主会话的协作结果快照。 */
export interface AgentsOutcome {
  /** 形态判定结论（single / subagent / multi-agent / peer）。 */
  shape: string;
  /** 拓扑（supervisor / pipeline / peer），未进多智能体时为 null。 */
  topology: string | null;
  /** 成功 / 总数。 */
  okCount: number;
  total: number;
  /** 各子任务标题与成败。 */
  details: Array<{ title: string; ok: boolean }>;
  /** 未完成的子任务及原因。 */
  unfinished: Array<{ title: string; reason: string }>;
  /** 成本口径（如 "3–10×"）。 */
  costFactor?: string;
  /** 形态判定给出的理由（用于向用户解释"为什么没拆"）。 */
  reason?: string;
  /** 全文落盘路径（让模型知道细节在哪）。 */
  outputPaths?: string[];
}

/**
 * 组装某种模式对主会话的约束块。
 *
 * 返回空字符串表示"该模式不需要额外约束"（只有 chat 是这种情况）。
 * **不要**为了对称给 chat 也编一段 —— 默认行为就是对的，
 * 多余的约束只会让模型多绕一步。
 */
export function buildModeBlock(mode: WorkMode, outcome?: AgentsOutcome): string {
  switch (mode) {
    case "chat":
      return "";

    case "plan":
      /**
       * 计划模式：只出方案，不动手。
       * 这一段从 ChatPage 里搬过来，措辞保持原样 —— 它已被真实使用验证过。
       */
      return (
        `[工作模式：计划]\n` +
        `请只输出计划：要做什么、分几步、每步的产出与验收标准、有哪些风险。\n` +
        `**不要修改任何文件、不要执行任何命令**，等我确认后再执行。`
      );

    case "goal":
      /**
       * 目标模式的完整约束（含验收块格式）由 `formatGoalPrompt()` 组装，
       * 因为它要插入用户填的验收标准原文。这里只声明模式，
       * 避免两处都写验收格式导致不一致。
       */
      return (
        `[工作模式：目标]\n` +
        `路径由你自主决定。完成后必须按验收块自评，没有十足把握的不要打 [x]。`
      );

    case "agents":
      return buildAgentsBlock(outcome);

    case "graph":
      return (
        `[工作模式：图]\n` +
        `当前是规划者。先调用 add_work 派下一项工作，不要自己执行。\n` +
        `写回之后再决定下一步。没有已写回事实原文时，不要调用 complete_work。`
      );
  }
}

/**
 * agents 模式的约束块 —— 分"协作已发生"和"被拦回单干"两种。
 *
 * ## 为什么要区分这两种
 *
 * `single` 不是失败，是**产品决策**：官方数据是多智能体贵 3–10 倍，
 * 这类任务拆开纯亏。但如果不告诉模型"刚才被判定为不该拆"，
 * 它会以为自己在多智能体里，回答时凭空说"我的子任务们…"——那就是幻觉。
 */
function buildAgentsBlock(outcome?: AgentsOutcome): string {
  const head = `[执行形态：多智能体协作]`;

  if (!outcome) {
    /**
     * 没有结果快照时的兜底（理论上不该走到：agents 模式必先跑协作）。
     * 说清"你在协作模式"，不要编造具体结果。
     */
    return (
      `${head}\n` +
      `本轮由主管拆解并分派子任务。你看不到子任务的过程，` +
      `只会在下面拿到最终结果。请如实汇总，不要编造未给出的细节。`
    );
  }

  if (outcome.shape === "single") {
    return (
      `[执行形态：单智能体]\n` +
      `系统判定本任务不需要拆成多个智能体${outcome.reason ? `（${outcome.reason}）` : ""}。\n` +
      `**不要去假设存在子任务或分工**，也不要声称与其它智能体协作过。` +
      `直接完成即可。`
    );
  }

  const lines: string[] = [head];

  /** 拓扑与成本：让模型知道这次走的是哪条路、代价多大。 */
  if (outcome.topology) {
    lines.push(`拓扑：${outcome.topology}`);
  }
  if (outcome.costFactor) {
    lines.push(`相对单智能体的成本：${outcome.costFactor}`);
  }

  /** 完成情况：把"几成几"直接摆出来，避免模型自己算错。 */
  lines.push(`完成情况：${outcome.okCount}/${outcome.total} 个子任务成功。`);
  if (outcome.details.length > 0) {
    const rows = outcome.details.map((d) => `- ${d.ok ? "✅" : "❌"} ${d.title}`).join("\n");
    lines.push(`子任务：\n${rows}`);
  }
  if (outcome.unfinished.length > 0) {
    const rows = outcome.unfinished.map((u) => `- ${u.title}：${u.reason}`).join("\n");
    lines.push(`**未完成**：\n${rows}`);
  }

  /**
   * 全文路径：模型据此可以按需 read 细节，而不是让用户自己去找。
   * 这是"摘要 + 全文可查"两段式的后半段 —— 只给摘要不给路径，
   * 模型永远只能看到压缩后的那几句。
   */
  if (outcome.outputPaths && outcome.outputPaths.length > 0) {
    lines.push(
      `子任务全文（需要细节时用 read 工具读）：\n` +
      outcome.outputPaths.map((p) => `- ${p}`).join("\n"),
    );
  }

  /**
   * 汇总要求。这里刻意**不重复**主管 prompt 的职责说明 ——
   * 主管已经知道要如实报告；主会话只需要知道"我要基于这些结果回答用户"。
   */
  lines.push(
    ``,
    `请基于以上结果直接回答用户。**不要重复罗列子任务清单**（用户已经看到了），` +
    `只说结论、产物位置、以及没做成的部分。未完成的不要模糊带过。`,
  );

  return lines.join("\n");
}

/**
 * 判断某模式是否需要主会话额外约束（供门禁断言"没有模式被漏掉"）。
 *
 * 单独导出而不是让门禁去读 `switch`，是为了让"新增模式忘了加约束"
 * 变成**编译期/门禁期**错误，而不是运行时静默少一段提示。
 */
export function modeNeedsBlock(mode: WorkMode): boolean {
  return mode !== "chat";
}
