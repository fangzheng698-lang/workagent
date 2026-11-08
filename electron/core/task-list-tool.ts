/**
 * task_list —— 模型用来维护「同一个对话里的多项任务」的工具。
 *
 * 它不执行任何任务，只改一份内存清单并通过回调推给 UI。
 * 所以它是只读注解：不弹审批、不碰文件系统、不进沙箱。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  holdPaused,
  markTask,
  replaceTasks,
  TASK_LIST_GUIDE,
  type TaskListState,
  type TaskStatus,
} from "./task-list.js";

export type TaskListHooks = {
  get: () => TaskListState;
  set: (next: TaskListState) => void;
};

const STATUSES = new Set<TaskStatus>(["pending", "doing", "done"]);

function asStatus(v: unknown): TaskStatus | undefined {
  return typeof v === "string" && STATUSES.has(v as TaskStatus) ? (v as TaskStatus) : undefined;
}

export function buildTaskListTool(hooks: TaskListHooks): ToolDefinition {
  return {
    name: "task_list",
    label: "任务清单",
    description: `维护当前对话的任务清单，让用户看到多项任务的实时进度。${TASK_LIST_GUIDE}`,
    promptSnippet: "task_list: 列出并更新当前对话的多项任务进度",
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    promptGuidelines: [
      /*
       * 拆不拆由两个判据决定，不是「一句话里有几个动词」：
       * ① 用户诉求：用户是否明确要了多件彼此独立、能分别验收的事；
       * ② 任务复杂度：单个任务是否复杂到需要多阶段 / 多轮工具 / 多份交付物。
       * 旧规则只写「一句话包含多项要做的事就列出来」，模型于是把
       * 「查一下 XX 规则库」这种单一提问的执行步骤（采集→核对→输出）
       * 也拆成 3 条任务卡，还顺手把隔壁 task 工具的「默认 2-3 个」
       * 当成了清单条数。实测 2026-11-07 task-1793979881403。
       */
      "task_list 拆不拆看两件事：① 用户诉求——用户是否明确要了多件彼此独立、可分别验收的事；② 任务复杂度——单个任务是否复杂到需要多阶段、多轮工具或多份交付物。命中其一才调用，两个都不命中就直接做，不要列清单。",
      "task_list 不要把单一诉求的执行步骤拆成清单：「先查 → 再核对 → 最后输出」是同一件事的内部步骤，不是多项任务；一句话能答完、只需一次工具的小事一律不拆。",
      "task_list 确实要拆时，只列用户看得懂、能独立验收的事项，按复杂度取 2-3 条即可，不要为凑数硬拆。",
      "task_list 每完成一项就再调一次，把该项标为 done；不要攒到最后一起标。",
    ],
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          description: "完整清单。给出时替换当前清单（同名项保留已有状态，除非显式带 status）。",
          items: {
            type: "object",
            properties: {
              text: { type: "string", description: "任务一句话描述" },
              status: { type: "string", enum: ["pending", "doing", "done"] },
            },
            required: ["text"],
          },
        },
        done: { type: "string", description: "把这一项标为已完成（文本需与清单一致）" },
        doing: { type: "string", description: "把这一项标为进行中" },
      },
    },
    execute: async (_id, params) => {
      const p = (params ?? {}) as {
        tasks?: Array<{ text?: string; status?: string }>;
        done?: string;
        doing?: string;
      };
      let next = hooks.get();
      if (Array.isArray(p.tasks)) {
        next = replaceTasks(
          next,
          p.tasks
            .filter((t) => t && typeof t.text === "string")
            .map((t) => ({ text: t.text as string, status: asStatus(t.status) })),
        );
      }
      if (typeof p.doing === "string" && p.doing.trim()) next = markTask(next, p.doing, "doing");
      if (typeof p.done === "string" && p.done.trim()) next = markTask(next, p.done, "done");
      next = holdPaused(hooks.get(), next);
      hooks.set(next);
      const done = next.items.filter((it) => it.status === "done").length;
      const lines = next.items.map((it) => {
        const mark = it.status === "done" ? "x" : it.status === "doing" ? ">" : " ";
        return `[${mark}] ${it.text}`;
      });
      return {
        content: [{
          type: "text" as const,
          text: lines.length
            ? `任务清单已更新（${done}/${next.items.length} 完成）：\n${lines.join("\n")}`
            : "任务清单已清空。",
        }],
        details: { count: next.items.length, done },
      };
    },
  } as ToolDefinition;
}
