/**
 * 消息级操作 —— 纯逻辑，决定「这一轮能做什么」以及「点下去意味着什么」。
 *
 * ## 为什么要有这一层
 *
 * 消息级操作（复制/重新生成/分支）看着只是几个按钮，但它们**都作用于
 * 一段已经发生的对话**，所以每个动作都得回答同一个问题：从哪截断？
 *
 * 这里错一步就是数据事故：
 *   · 重新生成截太早 → 连带删掉用户后面的追问
 *   · 截太晚 → 旧答案残留，模型看到"自己说过的话"再答一遍
 *   · 分支用错 id → Pi 的 navigateTree 找不到入口，静默失败
 *
 * 所以判定全部抽成纯函数，门禁直接 import 验证（`verify:turn`）。
 *
 * ## 一个关键区分：turn 内位置
 *
 * `turn-group.ts` 把一轮拆成 `user / body / answer`，但重新生成需要知道
 * **这一轮的 user 块在全局 blocks 里的哪个位置** —— 那是 Pi 会话树的
 * fork 入口。所以这里要同时拿到 turn 和它在序列里的下标。
 */
import type { TurnGroup } from "./turn-group";

/** 三个消息级动作。 */
export type MessageAction = "copy" | "regenerate" | "branch";

/** 一个动作当前是否可用，以及不可用的原因（用于 tooltip，不静默禁用）。 */
export type ActionAvailability = {
  enabled: boolean;
  /** 不可用时的原因。**必须**给人看懂的话，不允许空字符串。 */
  reason?: string;
};

/**
 * 一轮的答案能否重新生成。
 *
 * ## 判据为什么是"有答案 + 不是活跃轮次"
 *
 * · 没有答案（纯工具轮次）→ 没有"重新生成"的对象。硬做只能重发原问题，
 *   那是「重试」不是「重新生成」，两者语义不同，不能混。
 * · 轮次还在跑 → 重生成要先中止当前执行，用户点它时通常不知道这件事，
 *   容易误伤正在进行的工作。所以忙碌时禁用，并把原因写出来。
 *
 * 注意这里**不看** blocks 里还有没有后续轮次：Pi 的会话树支持从任意
 * user 消息分叉，从中间某轮重新生成是合法操作（后续轮次作为兄弟分支保留）。
 * 但那是「分支」语义，不是「重新生成」—— 见 `regeneratePlan` 的说明。
 */
export function regenerateAvailability(
  turn: TurnGroup,
  opts: { active: boolean },
): ActionAvailability {
  if (opts.active) return { enabled: false, reason: "本轮还在执行，先中止或等它结束" };
  if (!turn.answer) return { enabled: false, reason: "这一轮没有产出答复，没有可重新生成的内容" };
  return { enabled: true };
}

/**
 * 分支是否可用。
 *
 * 分支的本质是"从这一轮的提问处分叉出一条新会话"，所以需要 Pi 会话树里
 * 有这个 user 块的入口 id。历史回填的块（`h0`、`h1`…）**没有真实 entryId**，
 * 这是一个必须诚实说明的限制 —— 点下去只会失败，不如直接禁用并讲清楚。
 *
 * @param entryId 该轮 user 块在 Pi 会话树里的真实入口 id（无则为 undefined）
 * @param hasLaterTurns 这一轮之后是否还有别的轮次
 */
export function branchAvailability(
  entryId: string | undefined,
  opts: { active: boolean; hasLaterTurns: boolean },
): ActionAvailability {
  if (opts.active) return { enabled: false, reason: "本轮还在执行，先中止或等它结束" };
  /**
   * 先判"有没有后续轮次"，再判 entryId。
   *
   * 顺序有讲究：最后一轮不管有没有 entryId 都不该分叉（分叉出来跟
   * 重新生成一样，没有意义）。如果先报 entryId 缺失，用户会去想办法
   * "找回分叉点"，而实际上**这件事本身就不该做**。
   * 先说根本原因，用户才不会走错方向。
   */
  if (!opts.hasLaterTurns) {
    return { enabled: false, reason: "这是最后一轮，没有后续内容可分叉；用「重新生成」" };
  }
  if (!entryId) {
    return { enabled: false, reason: "这条历史消息没有可用的分叉点（仅本会话内新发的消息支持）" };
  }
  return { enabled: true };
}

/**
 * 复制文本的组装。
 *
 * 只复制**答案**，不复制过程（思考/工具）。理由：用户按"复制"通常是要把
 * 结论贴到别处，混进 20 行工具日志会让复制出来的东西没法用。
 * 想复制全过程应该用整段对话导出，那是另一个功能。
 */
export function copyPayload(turn: TurnGroup): string {
  return (turn.answer?.text ?? "").trim();
}

/**
 * 重新生成的执行计划。
 *
 * ## 为什么必须"先截断再发"
 *
 * Pi 的会话是**追加式**的。直接再发一次同样的问题，会变成"用户问了两遍"，
 * 模型看到两条一样的提问会尝试都回答，或者困惑于为什么要重复。
 *
 * 正确做法是回到这一轮 user 块的位置（`navigate(entryId)`，带 summarize
 * 让被丢弃的分支折叠成摘要），然后重新 prompt 同一段文本 —— 对模型来说
 * 这就是"这一问第一次被回答"。
 *
 * ## 返回值为什么带 `truncates`
 *
 * 界面上要能提前告诉用户"这会丢掉后面的 3 轮"。这不是可选的提示 ——
 * 用户点了一个看起来无害的按钮却丢了 3 轮对话，那是数据事故。
 */
export type RegeneratePlan = {
  /** 要重发的原始提问文本。 */
  prompt: string;
  /** 分叉点（这一轮 user 块的 Pi 入口 id）。 */
  entryId?: string;
  /** 会被丢掉的后续轮次数（0 表示这是最后一轮，只是重答）。 */
  discardedTurns: number;
  /** 需要用户确认才能执行。 */
  needsConfirm: boolean;
};

export function regeneratePlan(
  turn: TurnGroup,
  opts: { entryId?: string; laterTurnCount: number },
): RegeneratePlan {
  const prompt = (turn.user.text ?? "").trim();
  const discarded = Math.max(0, opts.laterTurnCount);
  return {
    prompt,
    entryId: opts.entryId,
    discardedTurns: discarded,
    /**
     * 只有"会丢后续轮次"才需要确认。
     *
     * 最后一轮重生成是无损的（只重答这一问），弹确认框是多余的摩擦 ——
     * 用户点"重新生成"就是想重答，不需要再被问一次。
     */
    needsConfirm: discarded > 0,
  };
}

/**
 * 从 blocks 里找出每一轮 user 块的真实位置，供上游算 entryId 用。
 *
 * 历史回填的块 id 形如 `h0` / `h1`（`usePiRuntime` 的 hydrateHistory 生成），
 * 它们**不对应 Pi 会话树里的真实 entry**。这里显式识别这种 id，
 * 让上层能诚实地禁用分支，而不是拿着假 id 去 navigate 然后静默失败。
 */
export function isSyntheticBlockId(id: string): boolean {
  return /^h\d+$/.test(id);
}

/** 一轮之后还有几轮（用于判断"会不会丢东西"）。 */
export function laterTurnCount(turnIndex: number, totalTurns: number): number {
  return Math.max(0, totalTurns - 1 - turnIndex);
}
