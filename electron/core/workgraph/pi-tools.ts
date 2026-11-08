/**
 * 把工作图工具挂进 Pi。只有显式开启时才会被运行时 import。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { LoopRole, WorkGraphRuntime } from "./runtime.js";

export interface WorkGraphToolHost {
  taskId: () => string;
  runtime: WorkGraphRuntime;
  /** 写回或派工成功后，由宿主按下一轮角色刷新工具面。 */
  afterWrite?: (reply: { ok: boolean; text: string; stopped: boolean }) => void;
  /** 事务提交后执行已落库的副作用。没有队列时不传。 */
  drainEffects?: () => number;
}

export function buildWorkGraphTools(
  role: LoopRole | (() => LoopRole),
  host: WorkGraphToolHost,
): ToolDefinition[] {
  const current = typeof role === "function" ? role : () => role;
  const names = ["graph_overview", "add_work", "list_facts", "record_fact", "complete_work"];
  return names.map((name) => tool(name, current, host));
}

function describe(name: string): string {
  if (name === "add_work") return "派下一条工作。只写 title。不要自填事实编号；编号只能来自上一轮写回文本里的 wakeText。";
  if (name === "record_fact") return "写回当前工作项的真实结果。必须带 workId 和 body。不要派工。";
  if (name === "complete_work") return "已写回事实满足目标时才调用。summary 必须引用已写回事实原文；没有引用会被拒绝。";
  if (name === "graph_overview" || name === "list_facts") return "只读当前工作图。不要把它当成另查图的旁路。";
  return "工作图闭环工具。默认对话不可见。";
}

function tool(name: string, role: () => LoopRole, host: WorkGraphToolHost): ToolDefinition {
  return {
    name,
    label: name,
    description: describe(name),
    promptSnippet: name,
    exposure: "direct",
    defaultActive: true,
    parameters: { type: "object", additionalProperties: true },
    async execute(_id: string, params: unknown) {
      const reply = host.runtime.call(host.taskId(), {
        role: role(),
        name,
        args: params && typeof params === "object" ? params as Record<string, unknown> : {},
      });
      if (name === "record_fact" || name === "add_work" || name === "complete_work") host.afterWrite?.(reply);
      /* 写回已随状态提交。这里才执行副作用，失败留在队列里重试。 */
      if (name === "record_fact" && reply.ok) host.drainEffects?.();
      return {
        content: [{ type: "text", text: reply.text }],
        details: reply,
      };
    },
  };
}
