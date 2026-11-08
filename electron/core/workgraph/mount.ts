/**
 * 工作图挂载入口。只有 CEREBRO_WORKGRAPH=1 才会被运行时动态加载。
 * 默认启动文件不得出现本目录其他文件名。
 */
import * as path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { EffectQueue } from "./effects.js";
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
  /*
   * 生产路径必须带队列。不带的话 record_fact 仍走旧的两次写，
   * 状态与副作用之间的裂缝只在测试里消失，用户会话里还在。
   * 队列与图共用同一连接，写回与 effect 才能落在同一个事务。
   */
  const queue = new EffectQueue(store.queueAccessForTest());
  queue.register("workgraph.written", (payload) => {
    const fact = payload as { taskId?: string; factId?: string; title?: string };
    console.log(
      `[workgraph] 写回已落地 task=${fact.taskId ?? "?"} fact=${fact.factId ?? "?"} ${fact.title ?? ""}`.trim(),
    );
  });
  /* 上次崩溃留下的 pending 在这里继续执行，不另开一条恢复通道。 */
  const recovered = queue.drain();
  if (recovered > 0) console.log(`[workgraph] 恢复执行 ${recovered} 条未完成写回`);
  const runtime = new WorkGraphRuntime(store, queue);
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
        drainEffects: () => queue.drain(),
      });
    },
  };
}
