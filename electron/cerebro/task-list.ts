/**
 * 会话内任务清单 —— 同一个对话里推进多项任务时的真实进度。
 *
 * ## 为什么需要单独一份状态，而不是从正文里猜
 *
 * 计划模式已有 `plan-steps.ts`：从最后一条 assistant 正文里抽出列表，
 * 人手勾选。那解决的是"看计划"。截图里的能力是另一件事：
 * 对话**正在执行**时，清单浮在输入框上方，每完成一项就打勾，
 * 底部显示「完成 18 / 19」。
 *
 * 进度必须来自模型的显式更新，不能按"第 N 轮 = 第 N 步"推断：
 * 一项任务可能连着几次工具调用，一轮也可能只是在解释。猜出来的勾
 * 会在用户面前跳，比没有清单更糟。
 *
 * ## 边界
 *
 * 清单是展示，不是执行调度。它不启动后台任务、不并行跑多项。
 * 模型调用 `task_list` 报告"我打算做这些 / 这一项做完了"，
 * UI 只渲染这份报告。
 */

export type TaskStatus = "pending" | "doing" | "done";

export type TaskItem = {
  /** 稳定键。模型用 content 更新时按文本匹配，匹配不上就追加。 */
  id: string;
  text: string;
  status: TaskStatus;
};

export type TaskListState = {
  items: TaskItem[];
  /** 单调递增，渲染层用它判断"这是更新还是重复事件"。 */
  revision: number;
};

const MAX_ITEMS = 24;
const MAX_TEXT = 80;

export function emptyTaskList(): TaskListState {
  return { items: [], revision: 0 };
}

function clip(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
}

/**
 * 用模型给的完整清单替换当前清单。
 *
 * 已有项按文本复用 id 与状态：模型重发清单时不该把已完成的项打回待办。
 * 显式带了 status 的以显式为准 —— 那是模型在改状态，不是在重发。
 */
export function replaceTasks(
  state: TaskListState,
  incoming: Array<{ text: string; status?: TaskStatus }>,
): TaskListState {
  const prev = new Map(state.items.map((it) => [it.text, it]));
  const seen = new Set<string>();
  const items: TaskItem[] = [];
  for (const raw of incoming) {
    const text = clip(raw.text ?? "");
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const old = prev.get(text);
    items.push({
      id: old?.id ?? `t${state.revision + 1}-${items.length}`,
      text,
      status: raw.status ?? old?.status ?? "pending",
    });
    if (items.length >= MAX_ITEMS) break;
  }
  return { items, revision: state.revision + 1 };
}

/**
 * 按文本把一项标成完成（或进行中）。找不到就追加，不静默丢弃：
 * 模型说"做完了 X"而清单里没有 X，用户仍然该看到 X。
 */
export function markTask(
  state: TaskListState,
  text: string,
  status: TaskStatus,
): TaskListState {
  const clipped = clip(text);
  if (!clipped) return state;
  const idx = state.items.findIndex((it) => it.text === clipped);
  if (idx < 0) {
    if (state.items.length >= MAX_ITEMS) return state;
    return {
      revision: state.revision + 1,
      items: [
        ...state.items,
        { id: `t${state.revision + 1}-n`, text: clipped, status },
      ],
    };
  }
  const items = state.items.map((it, i) => (i === idx ? { ...it, status } : it));
  return { items, revision: state.revision + 1 };
}

export function taskListSummary(items: TaskItem[]): { done: number; total: number; label: string } {
  const done = items.filter((it) => it.status === "done").length;
  return { done, total: items.length, label: `完成 ${done} / ${items.length}` };
}

/** 给模型的使用说明。放进工具 description，不另开系统提示块。 */
export const TASK_LIST_GUIDE =
  "同一个对话里要完成多项任务时，先用 task_list 列出全部任务（status 省略即为待办），" +
  "开始做某一项时把它标为 doing，做完立刻标为 done。不要在正文里再写一份进度清单。";
