/**
 * 任务面板聚合核心（多会话治理 P2，设计方案 §2.2）。
 *
 * 这是纯聚合函数：把「每个会话的后台任务快照 + 会话忙态 + 待决审批数」
 * 合成一张跨会话总览。**面板只是视图（G4）**——这里不做任何裁决，
 * 不新造任务语义，停止永远走现有 cancelBackgroundTask 路由。
 *
 * 抽成零依赖核心的原因与 host-retire.ts 相同：聚合规则值得单测
 * （归属、去重、排序、耗时口径），而 main.ts 里长着测不了。
 */

import type { BackgroundTask, TaskStatus } from "./core/agents/background-tasks.js";

/** 单个会话的原始输入（main.ts 按会话路由取回后喂进来）。 */
export interface TaskHubSessionInput {
  /** 侧栏同款会话 id（归属是治理的最低要求）。 */
  convId: string;
  /** 会话忙态（sessionBusy）——面板的「多 agent 一屏总览」要区分在跑/空闲。 */
  busy: boolean;
  /** 该会话待决审批数（与收件箱联动）。 */
  waitingApprovals: number;
  /** 该会话的后台任务（BackgroundTaskManager.all()）。 */
  tasks: BackgroundTask[];
}

/** 面板一行任务：BackgroundTask + 会话归属 + 现算耗时。 */
export interface TaskHubRow {
  convId: string;
  id: string;
  command: string;
  status: TaskStatus;
  startedAt: number;
  endedAt: number | null;
  /** running = now - startedAt；已结束 = endedAt - startedAt。渲染层直接用。 */
  durationMs: number;
  exitCode: number | null;
  error?: string;
  bytes: number;
  cwd: string;
  retriedOf?: string;
  logFile: string;
  /** 输出尾部预览（BackgroundTaskManager 已裁到 8KB）。 */
  tail: string;
}

/** 会话级摘要（面板头部的总览行）。 */
export interface TaskHubSessionSummary {
  convId: string;
  busy: boolean;
  waitingApprovals: number;
  runningTasks: number;
}

export interface TaskSnapshot {
  /** running 优先，其余按启动时间倒序（最新的失败在上面，最老的垫底）。 */
  rows: TaskHubRow[];
  /** 运行中任务总数（入口角标的数据源）。 */
  runningTotal: number;
  /** 会话摘要（与 rows 去重口径一致）。 */
  sessions: TaskHubSessionSummary[];
}

/**
 * 聚合多会话任务快照。
 *
 * 同一 convId 可能被提交多次（宿主登记表 sessionHosts 与停放表 parked
 * 同时持有同一 runtime）：只取第一份，否则任务双计、角标虚高。
 *
 * @param now 耗时口径的"当前时刻"，测试注入用；生产走 Date.now()。
 */
export function buildTaskSnapshot(inputs: TaskHubSessionInput[], now: number = Date.now()): TaskSnapshot {
  const seen = new Set<string>();
  const rows: TaskHubRow[] = [];
  const sessions: TaskHubSessionSummary[] = [];

  for (const input of inputs) {
    if (!input || !input.convId || seen.has(input.convId)) continue;
    seen.add(input.convId);

    let runningTasks = 0;
    for (const t of input.tasks ?? []) {
      if (!t || typeof t.id !== "string") continue;
      if (t.status === "running") runningTasks += 1;
      const end = t.endedAt ?? now;
      rows.push({
        convId: input.convId,
        id: t.id,
        command: t.command,
        status: t.status,
        startedAt: t.startedAt,
        endedAt: t.endedAt,
        durationMs: Math.max(0, end - t.startedAt),
        exitCode: t.exitCode,
        ...(t.error !== undefined ? { error: t.error } : {}),
        bytes: t.bytes,
        cwd: t.cwd,
        ...(t.retriedOf !== undefined ? { retriedOf: t.retriedOf } : {}),
        logFile: t.logFile,
        tail: t.tail,
      });
    }
    sessions.push({
      convId: input.convId,
      busy: input.busy === true,
      waitingApprovals: Math.max(0, input.waitingApprovals ?? 0),
      runningTasks,
    });
  }

  /* running 排最前；其余按启动时间倒序——在跑的永远一眼可见。 */
  rows.sort((a, b) => {
    if ((a.status === "running") !== (b.status === "running")) return a.status === "running" ? -1 : 1;
    return b.startedAt - a.startedAt;
  });

  return {
    rows,
    runningTotal: rows.filter((r) => r.status === "running").length,
    sessions,
  };
}
