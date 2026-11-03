/**
 * 上下文压缩的展示语义。
 *
 * ## 为什么压缩不能和旁注长得一样
 *
 * 原来 `compaction` 和 `notice` 共用 `.compaction-note` 这一个样式，
 * 于是两种完全不同的东西看起来是同一类：
 *
 *   · **notice** 是旁注（"多 Agent 协作完成：2/3 成功"）—— 一行灰色小字，
 *     读不读都不影响理解上下文
 *   · **compaction** 是**分界线** —— 它之前的内容已经被摘要替换了，
 *     模型此后的记忆是压缩后的版本
 *
 * 后果很具体：用户看到一行灰字"上下文已压缩"就滑过去了，然后发现模型
 * 忘了三轮前说过的细节，却不知道**从哪一刻开始忘的**。分界线必须看起来
 * 像一条分界线。
 *
 * ## 这里定义的三件事
 *
 * 1. `compactionView` —— 展示文案（阶段、原因、token 变化），只做纯文本
 * 2. `isCompactionBarrier` —— 它是否构成一道语义分界（开始中不算）
 * 3. `compactionPlacement` —— 压缩块在 turn 分组里的归属
 *
 * 全部是纯函数，门禁能直接 import 验。
 */

/** 压缩原因 → 人话。 */
export type CompactionReason = "manual" | "auto" | "threshold" | string;

export function reasonLabel(reason: CompactionReason | undefined): string {
  switch (reason) {
    case "manual": return "手动触发";
    case "auto": return "自动触发";
    case "threshold": return "接近上限";
    default: return "运行时触发";
  }
}

/** 压缩过程中/完成后的展示形态。 */
export type CompactionView = {
  /** 一行主文案。 */
  title: string;
  /** 次要说明（token 变化 / 这是分界线）。可以为空。 */
  detail: string;
  /** 是否构成语义分界：此前的上下文已被摘要替换。 */
  barrier: boolean;
  /** 进行中（有动画、不构成分界）。 */
  running: boolean;
};

/**
 * 把一个压缩块翻译成展示形态。
 *
 * ## `barrier` 为什么在"进行中"时为 false
 *
 * 压缩还没完成时，上下文**仍然是完整的**。这时候画一条"以上内容已被
 * 摘要替换"的分界线是在撒谎 —— 用户可能据此以为往下翻不到之前的内容了，
 * 于是不再往上找。等进行完成才落分界。
 *
 * @param text 块的原始文本（可能带有 token 变化信息）
 * @param running 是否还在压缩中
 */
/**
 * 这条压缩块是否还在进行中。
 * 失败文案「压缩未完成」里也有「压缩中」，不能用 includes 判断。
 */
export function compactionStillRunning(text: string): boolean {
  return /压缩中/.test(text) && !/未完成/.test(text);
}

/**
 * 一次压缩只留一条分界。
 *
 * 主动压缩挂在「上一轮结束」和「下一条消息发出前」。冷却只在压缩结束后才写，
 * 所以两次判定会在同一毫秒里各插一条「压缩中」。结束事件若只改最后一条，
 * 前面那条就永远停在进行中，和完成条叠在一起。
 *
 * 开始：已有进行中的条就复用，不新增。
 * 结束：所有进行中的条都收掉，只留这一次的完成结果。
 */
export interface CompactionBlock {
  id: string;
  kind: string;
  text?: string;
  at: number;
}

/**
 * 已经有完成条时，前面残留的「压缩中」不再显示。
 *
 * 旧包的结束事件只改最后一条。重开窗口前，这两条都还在内存里。
 * 渲染时收掉，不必等下一次压缩事件。
 */
export function hideStaleRunningCompaction<T extends CompactionBlock>(blocks: T[]): T[] {
  const done = blocks.some(
    (b) => b.kind === "compaction" && !compactionStillRunning(b.text ?? ""),
  );
  if (!done) return blocks;
  const next = blocks.filter(
    (b) => !(b.kind === "compaction" && compactionStillRunning(b.text ?? "")),
  );
  return next.length === blocks.length ? blocks : next;
}

export function applyCompactionEvent<T extends CompactionBlock>(
  blocks: T[],
  event: { phase: "start" | "end"; text: string; at: number },
  nextId: () => string,
): T[] {
  const running = blocks.some(
    (b) => b.kind === "compaction" && compactionStillRunning(b.text ?? ""),
  );
  if (event.phase === "start") {
    if (running) return blocks;
    return [...blocks, { id: nextId(), kind: "compaction", at: event.at, text: event.text } as T];
  }
  const kept = blocks.filter(
    (b) => !(b.kind === "compaction" && compactionStillRunning(b.text ?? "")),
  );
  return [...kept, { id: nextId(), kind: "compaction", at: event.at, text: event.text } as T];
}

export function compactionView(text: string, running: boolean): CompactionView {
  /**
   * token 变化从原始文本里提取。
   *
   * 为什么不改数据结构：压缩文本由 `usePiRuntime` 在事件到达时拼好
   * （那里知道 `tokensBefore/tokensAfter`）。这里只负责**读懂并重新排版**
   * 已经存在的那句话，不动上游。这样历史记录里已有的压缩块也能被
   * 正确格式化，不需要迁移数据。
   */
  const m = text.match(/(\d+)\s*→\s*(\d+)/);
  const before = m ? Number(m[1]) : null;
  const after = m ? Number(m[2]) : null;

  if (running) {
    return {
      title: text || "正在压缩上下文…",
      detail: "完成后此前的详细内容会变成摘要",
      barrier: false,
      running: true,
    };
  }

  const saved = before != null && after != null && before > after
    ? `省下 ${before - after} tok`
    : "";

  return {
    /**
     * 标题统一用「以上内容已压缩为摘要」而不是原文的"上下文已压缩"。
     *
     * 差别在主语：「以上内容」明确指向**它上方的那些轮次**，用户一眼
     * 知道分界在哪；"上下文已压缩"没说清是什么被压了、压的是哪一段。
     */
    title: "以上内容已压缩为摘要",
    detail: [before != null && after != null ? `${before} → ${after} tok` : "", saved]
      .filter(Boolean)
      .join(" · "),
    barrier: true,
    running: false,
  };
}

/**
 * 压缩块在 turn 分组里的归属。
 *
 * ## 为什么它必须"独占"，不能归到某一轮的 body 里
 *
 * 压缩发生在轮与轮之间，不属于任何一轮的"过程"。如果被收进某一轮的
 * 折叠体，用户折叠那一轮时分界线也跟着消失 —— 那正是最不该消失的东西。
 *
 * `turn-group.ts` 的实现与此一致：`compaction` 不在 body 也不在 attached，
 * 而是作为独立的 `block` 分组渲染。这个函数把这个约定显式化，
 * 让门禁能断言"它没有被塞进任何一轮"。
 */
export type CompactionPlacement = "standalone";

export function compactionPlacement(): CompactionPlacement {
  return "standalone";
}
