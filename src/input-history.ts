/**
 * 输入历史 —— ↑/↓ 调出之前发过的内容。
 *
 * ## 为什么值得单独做
 *
 * 改提示词是最常见的操作："上次那句再改个参数"、"把刚才的要求加一条"。
 * 没有历史的话，用户要么往上翻聊天记录复制，要么重新打一遍。
 * 这是输入框体验里投入产出比最高的一项。
 *
 * ## 三条必须守住的规则
 *
 * 1. **只在光标处于边界时响应**
 *    - ↑ 只在光标在**第一行行首**时取历史，否则它该是正常移动光标
 *    - ↓ 只在**最后一行行尾**时取，否则同样是移动光标
 *    不守这条的话，多行输入里想上下移动光标会突然变成换内容，
 *    用户会以为输入框坏了。
 *
 * 2. **草稿要保住**
 *    开始浏览历史前，把当前没发出去的内容存成"浏览草稿"。
 *    一路按 ↓ 回到末尾时要能恢复它 —— 否则用户翻了两条历史，
 *    自己刚写的东西就没了。
 *
 * 3. **去重且相邻不重复**
 *    连续问两次同一句是很常见的（重试）。历史里留一份就够，
 *    否则按 ↑ 要按好几次才换到上一条不同的内容。
 */

/** 历史上限。 */
export const MAX_HISTORY = 100;

/** 浏览状态：pos = -1 表示没在浏览（停在当前输入）。 */
export type HistoryCursor = {
  /** -1 = 当前输入（草稿）；0 = 最近一条；递增 = 更早 */
  pos: number;
  /** 开始浏览前用户正在写的内容，回到 -1 时恢复。 */
  draft: string;
};

export const EMPTY_CURSOR: HistoryCursor = { pos: -1, draft: "" };

/**
 * 记一条历史。
 *
 * @param history 现有历史（最新的在**前面**）
 * @param text 刚发出的内容
 */
export function pushHistory(history: string[], text: string): string[] {
  const clean = text.trim();
  if (!clean) return history;
  /**
   * 与最新一条相同就不重复记。
   *
   * 只比最新一条而不是全局去重：用户可能隔了 10 条又想问同一句，
   * 那两次之间是不同语境，全局去重会让它"跳"到很早的位置。
   */
  if (history[0] === clean) return history;
  const next = [clean, ...history];
  return next.slice(0, MAX_HISTORY);
}

/**
 * 按 ↑。
 *
 * @param history 历史（最新在前）
 * @param cur 当前浏览状态
 * @param currentInput 用户此刻输入框里的内容（pos === -1 时用来存草稿）
 * @returns 新的游标 + 该显示的内容；没有更早历史时返回 null（保持原样）
 */
export function goOlder(
  history: string[],
  cur: HistoryCursor,
  currentInput: string,
): { cursor: HistoryCursor; text: string } | null {
  if (history.length === 0) return null;
  const nextPos = cur.pos + 1;
  if (nextPos >= history.length) return null;

  /**
   * 第一次按 ↑（pos 从 -1 变成 0）时把当前输入存成草稿。
   * 之后继续按 ↑ 不再覆盖 —— 否则草稿会被历史内容冲掉。
   */
  const draft = cur.pos === -1 ? currentInput : cur.draft;
  return { cursor: { pos: nextPos, draft }, text: history[nextPos] };
}

/**
 * 按 ↓。
 *
 * 回到 -1 时把草稿还回去。这是"翻历史不丢自己写的东西"的关键一步。
 */
export function goNewer(
  history: string[],
  cur: HistoryCursor,
): { cursor: HistoryCursor; text: string } | null {
  if (cur.pos < 0) return null;
  const nextPos = cur.pos - 1;
  return {
    cursor: { pos: nextPos, draft: nextPos === -1 ? "" : cur.draft },
    text: nextPos === -1 ? cur.draft : history[nextPos],
  };
}

/**
 * 输入框是否处于"可以按 ↑ 取历史"的位置。
 *
 * ## 判据为什么是"第一行 + 行首"
 *
 * 多行输入里，光标在第二行按 ↑ 应该是往上移动光标。只有已经在第一行
 * 行首时，↑ 才没有光标可移 —— 那时把它解释成"取历史"才不冲突。
 *
 * 空输入框永远满足（光标必然在唯一那行的行首）。
 */
export function atFirstLineStart(value: string, caret: number): boolean {
  /* 光标之前没有换行，且光标在行首（或整串开头） */
  const before = value.slice(0, caret);
  return !before.includes("\n") && before.trim() === "";
}

/**
 * 是否处于"可以按 ↓ 取更新历史"的位置。
 *
 * 对称地：最后一行 + 行尾之后没有内容。
 */
export function atLastLineEnd(value: string, caret: number): boolean {
  const after = value.slice(caret);
  return !after.includes("\n") && after.trim() === "";
}

/**
 * 一次发送后要重置的状态。
 *
 * 发出去之后游标必须归零，否则下次按 ↑ 会从"上次浏览到的那条"
 * 继续往上跳，而不是从最新开始 —— 用户会觉得漏了一条。
 */
export function resetCursor(): HistoryCursor {
  return EMPTY_CURSOR;
}
