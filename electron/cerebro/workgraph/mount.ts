/**
 * 工作图挂载入口。只有 CEREBRO_WORKGRAPH=1 才会被运行时动态加载。
 * 默认启动文件不得出现本目录其他文件名。
 */
import * as path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { WorkGraphStore } from "./store.js";
import { WorkGraphRuntime, type LoopRole } from "./runtime.js";
import { buildWorkGraphTools } from "./pi-tools.js";

export interface MountedGraph {
  taskId: string;
  resumed: boolean;
  resumeText: string | null;
  tools: (
    role: LoopRole | (() => LoopRole),
    afterWrite: (turn: { role: LoopRole; text: string }) => void,
  ) => ToolDefinition[];
}

export function mountWorkGraph(dir: string, title = "复杂任务", taskId?: string): MountedGraph {
  const store = new WorkGraphStore(path.join(dir, "graph.sqlite"));
  const runtime = new WorkGraphRuntime(store);
  const attached = runtime.attach(title, taskId ?? `task-${Date.now().toString(36)}`);
  return {
    taskId: attached.taskId,
    resumed: attached.resumed,
    resumeText: attached.resumeText,
    tools(role, afterWrite) {
      return buildWorkGraphTools(role, {
        taskId: () => attached.taskId,
        runtime,
        afterWrite(reply) {
          const next = runtime.nextTurn(reply);
          if (next) afterWrite(next);
        },
      });
    },
  };
}
