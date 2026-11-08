/**
 * 工作图引擎。默认关闭，且不得被 pi-runtime 的启动路径 import。
 *
 * planner 只派工，worker 领一条、写回后停。
 * 依赖未满足的工作项不会被领取。派工工具不在 worker 的工具表里。
 */

import type { GraphNode, WorkGraphStore } from "./store.js";

export type WorkRole = "planner" | "worker";

export const DISPATCH_TOOLS = ["add_work"] as const;
export const PLANNER_BLOCKED = ["bash"] as const;

export interface RoleToolDecision {
  tools: string[];
  rejected: string[];
}

/** 角色契约在工具层，不在提示词。 */
export function toolsForRole(role: WorkRole, requested: readonly string[]): RoleToolDecision {
  const blocked = new Set<string>(role === "planner" ? PLANNER_BLOCKED : DISPATCH_TOOLS);
  const tools: string[] = [];
  const rejected: string[] = [];
  for (const name of requested) {
    if (blocked.has(name)) rejected.push(name);
    else tools.push(name);
  }
  return { tools, rejected };
}

export function dispatchAllowed(role: WorkRole): boolean {
  return role === "planner";
}

export interface WorkProposal {
  title: string;
  dependsOn?: string[];
}

export interface WorkerResult {
  factTitle: string;
  factBody?: string;
}

export interface EngineHooks {
  plan: (nodes: GraphNode[]) => WorkProposal[];
  run: (work: GraphNode, tools: string[]) => WorkerResult;
}

export interface TickResult {
  claimed: string[];
  writtenFacts: string[];
  skipped: string[];
}

const WORKER_TOOLS = ["bash", "read", "record_fact"];

export class WorkGraphEngine {
  private readonly store: WorkGraphStore;
  private readonly hooks: EngineHooks;

  constructor(store: WorkGraphStore, hooks: EngineHooks) {
    this.store = store;
    this.hooks = hooks;
  }

  /**
   * 一轮：只领取依赖已满足的 open work。没有可领的，才让 planner 派工。
   * planner 派出来的、依赖未满足的，留在图里，本轮不领。
   */
  tick(taskId: string): TickResult {
    const before = this.store.listNodes(taskId);
    const ready = claimable(before);
    if (ready.length === 0) {
      for (const proposal of this.hooks.plan(before)) {
        this.store.addNode({
          taskId,
          kind: "work",
          title: proposal.title,
          dependsOn: proposal.dependsOn ?? [],
        });
      }
    }
    const claimed: string[] = [];
    const writtenFacts: string[] = [];
    const skipped: string[] = [];
    const nodes = this.store.listNodes(taskId);
    for (const work of claimable(nodes)) {
      const decision = toolsForRole("worker", WORKER_TOOLS);
      if (decision.rejected.length > 0) {
        throw new Error(`worker 工具表含禁止项：${decision.rejected.join(",")}`);
      }
      this.store.setStatus(work.id, "claimed");
      const result = this.hooks.run(work, decision.tools);
      const fact = this.store.addNode({
        taskId,
        kind: "fact",
        title: result.factTitle,
        body: result.factBody ?? "",
        status: "done",
        id: `fact-for-${work.id}`,
      });
      this.store.setStatus(work.id, "done");
      claimed.push(work.id);
      writtenFacts.push(fact.id);
    }
    for (const work of this.store.listNodes(taskId)) {
      if (work.kind === "work" && work.status === "open" && !depsMet(work, this.store.listNodes(taskId))) {
        skipped.push(work.id);
      }
    }
    return { claimed, writtenFacts, skipped };
  }
}

export function claimable(nodes: readonly GraphNode[]): GraphNode[] {
  return nodes.filter((node) => node.kind === "work" && node.status === "open" && depsMet(node, nodes));
}

function depsMet(work: GraphNode, nodes: readonly GraphNode[]): boolean {
  const doneFacts = new Set(
    nodes.filter((node) => node.kind === "fact" && node.status === "done").map((node) => node.id),
  );
  return work.dependsOn.every((id) => doneFacts.has(id));
}
