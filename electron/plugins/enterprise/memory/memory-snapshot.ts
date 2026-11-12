/**
 * 会话内记忆冻结快照。
 *
 * 记忆写出后立刻落盘，但已经发给模型的系统提示不能中途改。
 * 中途改会让前缀缓存失效，也会让模型在同一轮里看到“写到一半”的记忆。
 *
 * 这不是 Pi 的压缩。Pi 的 compaction 照旧。
 * 这里只决定 Cortex 自己追加的记忆块用哪一版文本。
 */

export interface MemorySnapshot {
  /** 本轮发给模型的记忆正文。null = 还没冻结，应读磁盘。 */
  text: string | null;
  /** 冻结时的会话代数。换会话必须作废。 */
  generation: number;
}

export function emptyMemorySnapshot(): MemorySnapshot {
  return { text: null, generation: -1 };
}

/**
 * 取本轮应注入的记忆。
 *
 * 已冻结且代数相同 → 用快照，不读磁盘上刚写出的新内容。
 * 未冻结、或换了会话 → 用 live，调用方再负责冻结。
 */
export function resolveMemoryInjection(
  snapshot: MemorySnapshot | null | undefined,
  generation: number,
  live: string,
): { text: string; snapshot: MemorySnapshot; frozen: boolean } {
  const current = snapshot ?? emptyMemorySnapshot();
  if (current.text != null && current.generation === generation) {
    return { text: current.text, snapshot: current, frozen: true };
  }
  return {
    text: live,
    snapshot: { text: live, generation },
    frozen: false,
  };
}

/**
 * 什么时候必须丢掉快照。
 *
 * 换会话、用户手改并保存、关闭记忆：下一轮必须看到新内容。
 * 自动萃取落盘不在此列 —— 那正是要冻住的写入。
 *
 * ## 为什么"切域"借用 `session`
 *
 * 2026-11-12：切域（`setSkillDomains`）原先**没有**作废入口，于是域切了、
 * 技能 reload 了、注入的却还是上一域的 `domains/*.md`。作废的语义是
 * "下次注入必须重读盘"，与换会话完全同类，所以复用 `session` 而不新增
 * 枚举值 —— 新增一个值只是给同一件事多加一个名字，调用方还容易漏。
 */
export function shouldInvalidateSnapshot(
  reason: "session" | "manual-save" | "disabled" | "extract" | "budget",
): boolean {
  return reason !== "extract";
}
