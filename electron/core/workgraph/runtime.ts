/**
 * 工作图闭环。默认不进对话。
 *
 * 写回是唯一唤醒源：worker 写完一条事实，返回文本里才有下一跳。
 * 下一轮只许读这段文本，不许另查图。队列里还有未完成工作项时，拒绝再派工。
 */

import type { EffectQueue } from "./effects.js";
import type { GraphNode, WorkGraphStore } from "./store.js";

export type LoopRole = "planner" | "worker";

export interface ToolCall {
  role: LoopRole;
  name: string;
  args?: Record<string, unknown>;
}

export interface LoopReply {
  ok: boolean;
  error?: string;
  /** 下一轮唯一可读的内容。 */
  text: string;
  stopped: boolean;
}

export function workGraphEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CEREBRO_WORKGRAPH === "1";
}

export const WORKGRAPH_ACTIVE_NAMES = [
  "graph_overview",
  "add_work",
  "list_facts",
  "record_fact",
  "complete_work",
] as const;

export function activeNamesFor(enabled: boolean, resident: readonly string[]): string[] {
  if (!enabled) return [...resident];
  return [...resident, ...WORKGRAPH_ACTIVE_NAMES.filter((name) => !resident.includes(name))];
}

const PLANNER_TOOLS = ["graph_overview", "add_work", "list_facts"];
const WORKER_TOOLS = ["record_fact", "complete_work", "list_facts"];

/** 一轮只看见本角色的工具。默认关闭时原样返回。 */
export function namesForRole(
  enabled: boolean,
  role: LoopRole,
  names: readonly string[],
): string[] {
  if (!enabled) return [...names];
  const allowed = new Set(role === "planner" ? PLANNER_TOOLS : WORKER_TOOLS);
  const blocked = role === "planner"
    ? new Set(["bash", "powershell", "record_fact", "complete_work"])
    : new Set(["add_work", "graph_overview"]);
  return names.filter((name) => !blocked.has(name) && (!WORKGRAPH_ACTIVE_NAMES.includes(name as typeof WORKGRAPH_ACTIVE_NAMES[number]) || allowed.has(name)));
}

export class WorkGraphRuntime {
  private readonly store: WorkGraphStore;
  /**
   * 副作用队列（可选）。传入后，每次成功写回都会把一条
   * `workgraph.written` effect 与状态变更绑进同一事务 ——
   * 崩溃恢复后这条意图仍在，drain 时才真正通知/导出。
   * 不传 = 行为与加这个功能之前完全一致。
   */
  private readonly effects: EffectQueue | null;

  constructor(store: WorkGraphStore, effects: EffectQueue | null = null) {
    this.store = store;
    this.effects = effects;
  }

  open(title: string, id?: string): string {
    const taskId = this.store.openTask(title, id);
    this.store.addNode({
      taskId,
      kind: "goal",
      title,
      id: id ? `${id}-goal` : undefined,
      status: "open",
    });
    return taskId;
  }

  /**
   * 同一会话重启时接回未完成图。没有这个任务才新建。
   * 已交付或只有空目标时不续跑，避免把做完的任务重新唤醒。
   */
  attach(title: string, taskId: string): { taskId: string; resumed: boolean; resumeText: string | null } {
    if (!this.store.getTask(taskId)) {
      return { taskId: this.open(title, taskId), resumed: false, resumeText: null };
    }
    const nodes = this.store.listNodes(taskId);
    if (!unfinished(nodes)) return { taskId, resumed: false, resumeText: null };
    return { taskId, resumed: true, resumeText: resumeTextFor(nodes) };
  }

  /**
   * 唯一写入口。失败也返回文本，不抛给调用方假装成功。
   */
  call(taskId: string, call: ToolCall): LoopReply {
    const name = call.name;
    if (call.role === "worker" && (name === "add_work" || name === "graph_overview")) {
      return fail("worker 不能派工，也不能改图");
    }
    if (call.role === "planner" && (name === "record_fact" || name === "complete_work" || name === "bash")) {
      return fail("planner 不能执行，也不能替 worker 写回");
    }
    if (name === "graph_overview" || name === "list_facts") return this.read(taskId);
    if (name === "add_work") return this.addWork(taskId, call.args ?? {});
    if (name === "record_fact") return this.recordFact(taskId, call.args ?? {});
    if (name === "complete_work") return this.completeWork(taskId, call.args ?? {});
    return fail(`未知工具：${name}`);
  }

  /** 给运行时注入的下一轮正文。没有可领工作时明确说没有。 */
  wakeText(taskId: string): string {
    return render(this.store.listNodes(taskId));
  }

  /**
   * 写回本身就是唤醒。对应 ARTEX 的 NotifyDone：
   * 图变了就通知规划者，不要求当场还有可领工作。
   * 正文只带这一次返回的文本，不在这里重读图。
   */
  continuation(reply: LoopReply): string | null {
    return this.nextTurn(reply)?.text ?? null;
  }

  /**
   * 一轮结束该交给谁。写回交给规划者；派工成功交给执行者。
   * 失败、停止、没有可领工作都不切角色。
   */
  nextTurn(reply: LoopReply): { role: LoopRole; text: string } | null {
    if (!reply.ok || reply.stopped) return null;
    if (reply.text.includes("事实 fact-for-")) {
      return {
        role: "planner",
        text: [
          "上一轮已写回。只根据下面这段决定下一步，不要另查图。",
          "若已写回事实已经满足目标，派一项「交付」。不要自己调用 complete_work。",
          "若还要验证，调用 add_work，只写下一步标题，不要自填事实编号。",
          reply.text,
        ].join("\n"),
      };
    }
    const ready = /已派工\s+([\w-]+)/.exec(reply.text);
    if (!ready) return null;
    return {
      role: "worker",
      text: [
        "已派工。只执行下面这一项，不要再派工。",
        "若标题是交付，调用 complete_work，summary 必须引用已写回的事实原文。",
        "否则调用 record_fact，写回真实结果。",
        `当前工作项 ${ready[1]}`,
        reply.text,
      ].join("\n"),
    };
  }

  private read(taskId: string): LoopReply {
    return { ok: true, text: this.wakeText(taskId), stopped: false };
  }

  private addWork(taskId: string, args: Record<string, unknown>): LoopReply {
    const nodes = this.store.listNodes(taskId);
    if (nodes.some((node) => node.kind === "work" && node.status === "open" && depsMet(node, nodes))) {
      return fail("已有可领工作，先写回，拒绝再派工");
    }
    const title = text(args.title);
    if (!title) return fail("add_work 缺少 title");
    const supplied = stringList(args.dependsOn);
    if (supplied.length > 0) return fail("事实编号只能来自上一轮写回文本，不能自填");
    const dependsOn = factsIn(args.wakeText).filter((id) =>
      nodes.some((node) => node.kind === "fact" && node.id === id && node.status === "done"),
    );
    const before = new Set(nodes.map((node) => node.id));
    this.store.addNode({ taskId, kind: "work", title, dependsOn });
    const created = this.store.listNodes(taskId).find((node) => node.kind === "work" && !before.has(node.id));
    return {
      ok: true,
      text: created ? `已派工 ${created.id}：${created.title}` : this.wakeText(taskId),
      stopped: false,
    };
  }

  private recordFact(taskId: string, args: Record<string, unknown>): LoopReply {
    const workId = text(args.workId);
    const work = workId ? this.store.getNode(workId) : null;
    if (!work || work.taskId !== taskId || work.kind !== "work") {
      return fail("record_fact 必须带当前工作项 id");
    }
    if (work.status === "done") return fail("该工作项已写回");
    const nodes = this.store.listNodes(taskId);
    if (!depsMet(work, nodes)) return fail("依赖未满足，拒绝写回");
    const body = text(args.body);
    if (!body) return fail("事实正文不能为空");
    const factTitle = text(args.title) || work.title;
    const factId = `fact-for-${work.id}`;
    /*
     * 有队列时走原子路径：状态变更与 effect 同事务提交。
     * 没有队列时保持原有的两次写入（行为不变）。
     */
    if (this.effects) {
      this.effects.enqueueAtomic(
        (w) => {
          w.setStatus(work.id, "done");
          w.addNode({ taskId, kind: "fact", title: factTitle, body, status: "done", id: factId });
        },
        { key: `written:${taskId}`, kind: "workgraph.written", payload: { taskId, factId, title: factTitle } },
      );
    } else {
      this.store.setStatus(work.id, "done");
      this.store.addNode({ taskId, kind: "fact", title: factTitle, body, status: "done", id: factId });
    }
    return { ok: true, text: this.wakeText(taskId), stopped: false };
  }

  private completeWork(taskId: string, args: Record<string, unknown>): LoopReply {
    const decision = acceptDelivery(this.store.listNodes(taskId), {
      title: text(args.title) || "交付",
      summary: text(args.summary),
    });
    if (!decision.ok) return fail(decision.reason);
    this.store.addNode({
      taskId,
      kind: "deliverable",
      title: decision.title,
      body: decision.summary,
      status: "done",
    });
    const nodes = this.store.listNodes(taskId);
    const goal = nodes.find((node) => node.kind === "goal" && node.status !== "done");
    if (goal) this.store.setStatus(goal.id, "done");
    return {
      ok: true,
      text: `${this.wakeText(taskId)}\n目标已交付，闭环停止。`,
      stopped: true,
    };
  }
}

/** 通用收工。必须引用已写回事实原文，不认识漏洞或证据类型。 */
export function acceptDelivery(
  nodes: readonly GraphNode[],
  input: { title: string; summary: string },
): { ok: true; title: string; summary: string } | { ok: false; reason: string } {
  const summary = input.summary.trim();
  if (!summary) return { ok: false, reason: "交付摘要不能为空，拒绝收工" };
  const facts = nodes.filter((node) => node.kind === "fact" && node.status === "done" && node.body.trim());
  if (facts.length === 0) return { ok: false, reason: "还没有已写回事实，拒绝收工" };
  const cited = facts.find((node) => summary.includes(node.body.trim()));
  if (!cited) return { ok: false, reason: "交付摘要没有引用已写回事实原文，拒绝收工" };
  return { ok: true, title: input.title.trim() || "交付", summary };
}

export function bindWrittenFact(store: WorkGraphStore, taskId: string, wakeText: string): LoopReply {
  const factId = /事实\s+(fact-for-[\w-]+)/.exec(wakeText)?.[1];
  if (!factId) return fail("写回文本里没有事实编号，不能派下一步");
  const known = store.listNodes(taskId).some((node) => node.kind === "fact" && node.id === factId && node.status === "done");
  if (!known) return fail("写回文本里的编号不是已写回事实，拒绝旁路绑定");
  const pending = store.listNodes(taskId).find((node) => node.kind === "work" && node.status === "open");
  if (!pending) return fail("没有等待绑定的下一步");
  store.setDependsOn(pending.id, [factId]);
  const runtime = new WorkGraphRuntime(store);
  return { ok: true, text: runtime.wakeText(taskId), stopped: false };
}

/** 有未完成工作，或已写回事实但还没交付，才算可续跑。 */
export function unfinished(nodes: readonly GraphNode[]): boolean {
  if (nodes.some((node) => node.kind === "deliverable" || (node.kind === "goal" && node.status === "done"))) {
    return false;
  }
  return nodes.some((node) =>
    (node.kind === "work" && node.status !== "done") ||
    (node.kind === "fact" && node.status === "done"),
  );
}

export function resumeTextFor(nodes: readonly GraphNode[]): string {
  return [
    "同一会话中断前的工作图还在。只根据下面这段继续，不要另开一套步骤。",
    "若已有可领工作，不要重复派工。",
    "若已写回事实已经满足目标，派一项「交付」。不要自己调用 complete_work。",
    render(nodes),
  ].join("\n");
}

function render(nodes: readonly GraphNode[]): string {
  const ready = nodes.filter((node) => node.kind === "work" && node.status === "open" && depsMet(node, nodes));
  const facts = nodes.filter((node) => node.kind === "fact" && node.status === "done");
  const waiting = nodes.filter((node) => node.kind === "work" && node.status === "open" && !depsMet(node, nodes));
  const lines = [
    ready.length > 0
      ? ready.map((node) => `可领工作 ${node.id}：${node.title}`).join("\n")
      : "没有可领的工作",
    facts.length > 0
      ? facts.map((node) => `事实 ${node.id}：${node.body}`).join("\n")
      : "还没有事实",
  ];
  if (waiting.length > 0) {
    lines.push(waiting.map((node) => `等待依赖 ${node.id}：${node.dependsOn.join(",") || "未绑定"}`).join("\n"));
  }
  return lines.join("\n");
}

function depsMet(work: GraphNode, nodes: readonly GraphNode[]): boolean {
  const done = new Set(nodes.filter((node) => node.kind === "fact" && node.status === "done").map((node) => node.id));
  return work.dependsOn.every((id) => done.has(id));
}

function fail(error: string): LoopReply {
  return { ok: false, error, text: error, stopped: false };
}

function factsIn(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return [...value.matchAll(/事实\s+(fact-for-[\w-]+)/g)].map((match) => match[1]);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}
