/**
 * task_list —— 模型用来维护「同一个对话里的多项任务」的工具。
 *
 * 它不执行任何任务，只改一份内存清单并通过回调推给 UI。
 * 所以它是只读注解：不弹审批、不碰文件系统、不进沙箱。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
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
      "用户一句话里包含多项要做的事时，先调用 task_list 把它们列出来，再逐项做。",
      "每完成一项就再调一次，把该项标为 done；不要攒到最后一起标。",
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
