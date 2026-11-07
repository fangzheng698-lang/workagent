/**
 * 会话内任务卡的展示决策。
 *
 * 卡片浮在输入框上沿，不进消息流，也不占 composer 的文档流高度。
 * 这里只决定「收成一行还是展开」「列表能拖到多高」「审批在场时让不让位」。
 * 清单内容仍只来自模型的 task_list，用户不能在这张卡上改状态。
 */

export type TaskFloatStatus = "pending" | "doing" | "done" | "paused";

export type TaskFloatItem = {
  id: string;
  text: string;
  status: TaskFloatStatus;
};

/** 展开后列表区的拖拽范围。卡片本身还要加上标题行，不在这个数里。 */
export const TASK_FLOAT_MIN = 120;
export const TASK_FLOAT_MAX = 360;
export const TASK_FLOAT_DEFAULT = 220;

export function clampTaskFloatHeight(n: number): number {
  if (!Number.isFinite(n)) return TASK_FLOAT_DEFAULT;
  return Math.min(TASK_FLOAT_MAX, Math.max(TASK_FLOAT_MIN, Math.round(n)));
}

/**
 * 收起时那一行显示哪一项。
 *
 * 进行中优先：用户要看的是「现在在做哪件」。没有进行中就显示第一条还没做的。
 * 全部完成时回到第一条，标题行的「完成 n/m」已经说明做完了。
 */
export function taskFloatHeadline(items: TaskFloatItem[]): TaskFloatItem | null {
  if (items.length === 0) return null;
  return (
    items.find((it) => it.status === "doing")
    ?? items.find((it) => it.status === "paused")
    ?? items.find((it) => it.status === "pending")
    ?? items[0]
  );
}

export function taskFloatDoneCount(items: TaskFloatItem[]): number {
  return items.filter((it) => it.status === "done").length;
}

/**
 * 圆只在还有事可做时出现。
 * 全部完成、或清单被清空，都不再占角落 —— 做完了再留一颗圆是噪声。
 * 有一项还在 pending / doing，才继续显示。
 */
export function taskFloatVisible(items: TaskFloatItem[]): boolean {
  return items.some((it) => it.status !== "done");
}

/**
 * 审批卡和任务卡都钉在输入框上方。
 * 审批是阻断操作（不点就超时拒绝），任务卡只是进度。两者同时出现时任务卡让位。
 */
export function taskFloatYieldsToApproval(approvalVisible: boolean): boolean {
  return approvalVisible;
}
