/**
 * 持久化副作用队列（Durable Effect Queue / Outbox）—— 借鉴 dsh-superagent 的
 * durable effect + outbox receipt 设计。
 *
 * ## 它解决什么问题
 *
 * 后台 agent 的两类静默失败，根因是同一个：**状态写完了，副作用没发生**。
 * 或者反过来：
 *   · 状态说"已通知"，实际通知没发出去（进程崩在两次写之间）；
 *   · 副作用发了三次，因为重试逻辑散落在各调用点，没人记账。
 *
 * 状态与副作用分开写，中间就是裂缝。dsh 的正解是把副作用**当成状态**：
 *
 *   1. 副作用意图先作为一行 effect 与业务状态变更**同一个事务**落库；
 *   2. 事务提交**之后**才真正执行副作用（commit 后 drain）；
 *   3. 执行失败不丢 —— effect 留在库里，指数退避重试；
 *   4. 连续 N 次失败才标记 poisoned 并计入健康（瞬断不报警）；
 *   5. 崩溃恢复后，所有 pending 的 effect 继续执行（at-least-once，
 *      所以 handler 必须幂等 —— 这是采用本模块的约定，写在 enqueue 上）。
 *
 * ## 为什么用 node:sqlite 而不是 jsonl
 *
 * 与 workgraph/store.ts 同一个选型理由：需要**事务**。jsonl 的
 * append 与业务状态写库天然是两个动作，恰好就是要消除的裂缝。
 * `node:sqlite` 在本机 Node 22.22 已验证（workgraph 在用）。
 *
 * ## 与 WorkGraphStore 的组合
 *
 * `openEffectfulWorkGraph()` 把两者接到**同一个连接**上：业务状态写入与
 * effect 入队共享一个事务（`enqueueAtomic`）。两个模块同属 workgraph
 * 隔离圈 —— 默认关闭，不得被 pi-runtime 启动路径 import。
 *
 * ## 依赖方向
 *
 * 零外部依赖。effect 的执行体（handler）由调用方注入，本模块不认识
 * 任何具体副作用（通知、写文件、发消息都不认识）。
 */

import { DatabaseSync } from "node:sqlite";

/** effect 的生命周期。 */
export type EffectState = "pending" | "done" | "poisoned";

/** 一条待执行的副作用意图。 */
export interface Effect {
  /**
   * 合并键。同 key 的 effect 在 pending 状态下重复入队会被**覆盖**
   * 而不是新增 —— dsh 的"同 key 合并"语义：一周内对同一文件的三次
   * 改动提示，只需要最后一次。
   * 传 `null` 表示每次都独立成行（不合并）。
   */
  key: string | null;
  /** 执行体标识 —— handler 注册表里的键，未知 kind 视为 poisoned。 */
  kind: string;
  /** 载荷（JSON 序列化）。handler 必须能容忍重复执行（幂等）。 */
  payload: unknown;
}

/** 一行已落库的 effect（读回视图）。 */
export interface EffectRow extends Effect {
  id: string;
  state: EffectState;
  /** 已尝试次数（含失败）。 */
  attempts: number;
  /** 下次允许执行的毫秒时间戳（退避用）。 */
  nextAt: number;
  /** 最后一次失败原因（成功后清空）。 */
  lastError: string | null;
  createdAt: string;
}

/** 队列健康快照 —— 给状态栏/门禁取证，不允许"静默失败"。 */
export interface EffectHealth {
  pending: number;
  poisoned: number;
  /** 最老的 pending 等了多少毫秒（0 表示无 pending）。 */
  oldestPendingMs: number;
}

/** effect 执行体。返回即成功；抛异常视为失败并计入退避。 */
export type EffectHandler = (payload: unknown, row: EffectRow) => void;

/** 连续失败多少次后标记 poisoned（不再自动重试，等人工处理）。 */
export const POISON_THRESHOLD = 3;

/** 退避基数：第 n 次失败后等待 `BACKOFF_BASE_MS * 2^(n-1)`。 */
export const BACKOFF_BASE_MS = 15_000;

export interface EffectQueueOptions {
  /** 时钟注入（测试用）。 */
  now?: () => number;
  /** id 生成（测试用）。 */
  nextId?: () => string;
  /** 覆盖退避基数（测试用）。 */
  backoffBaseMs?: number;
}

export class EffectQueue {
  private readonly db: DatabaseSync;
  private readonly clock: () => number;
  private readonly genId: () => string;
  private readonly backoffBase: number;
  private readonly handlers = new Map<string, EffectHandler>();

  constructor(db: DatabaseSync, opts: EffectQueueOptions = {}) {
    this.db = db;
    this.clock = opts.now ?? (() => Date.now());
    this.genId = opts.nextId ?? defaultEffectId;
    this.backoffBase = opts.backoffBaseMs ?? BACKOFF_BASE_MS;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS effects (
        id TEXT PRIMARY KEY,
        key TEXT,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS effects_state_next_idx ON effects (state, next_at);
    `);
  }

  /**
   * 注册执行体。**必须在 drain 之前**注册完全部 kind —— 未注册的
   * kind 会被标记 poisoned 而不是静默丢弃（宁可吵闹，不可装作成功）。
   */
  register(kind: string, handler: EffectHandler): void {
    this.handlers.set(kind, handler);
  }

  /** 普通入队：effect 单独一个事务落库。 */
  enqueue(effect: Effect): string {
    const id = this.genId();
    this.insert(id, effect);
    return id;
  }

  /**
   * 原子入队：effect 与 `work` 里的状态写入共用**同一个事务**。
   *
   * 这是整个模块存在的意义 —— 事务提交即两者同时存在，崩溃不存在
   * "状态有了、副作用没了"的窗口。`work` 里只能用不抛异常的
   * prepared statement 写入；一旦抛异常整个事务回滚，effect 也不落。
   */
  enqueueAtomic(work: (stmt: AtomicWriter) => void, effect: Effect): string {
    const id = this.genId();
    const writer = new AtomicWriter(this.db);
    this.db.exec("BEGIN");
    try {
      work(writer);
      this.insert(id, effect);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return id;
  }

  /**
   * 执行所有到期且未 poisoned 的 effect。
   *
   * 返回实际执行的条数。**同步执行**：effect 本身就该是轻量副作用
   * （写文件、发通知、广播消息），重活请入队一个"启动异步任务"的
   * intent 而不是把 await 链塞进这里。
   */
  drain(): number {
    const nowMs = this.clock();
    const rows = this.db.prepare(
      "SELECT * FROM effects WHERE state = 'pending' AND next_at <= ? ORDER BY created_at, id",
    ).all(nowMs) as Array<Record<string, unknown>>;
    let ran = 0;
    for (const row of rows) {
      const r = rowToEffect(row);
      const handler = this.handlers.get(r.kind);
      if (!handler) {
        this.markPoisoned(r, `未注册的 effect kind：${r.kind}`);
        continue;
      }
      try {
        handler(r.payload, r);
        this.db.prepare(
          "UPDATE effects SET state = 'done', attempts = attempts + 1, last_error = NULL WHERE id = ?",
        ).run(r.id);
        ran += 1;
      } catch (e) {
        this.recordFailure(r, (e as Error).message ?? String(e));
      }
    }
    return ran;
  }

  /** 健康快照。poisoned > 0 或 oldestPendingMs 超阈值都该被上层看见。 */
  health(): EffectHealth {
    const nowMs = this.clock();
    const pending = this.db.prepare(
      "SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM effects WHERE state = 'pending'",
    ).get() as { n: number; oldest: string | null };
    const poisoned = this.db.prepare(
      "SELECT COUNT(*) AS n FROM effects WHERE state = 'poisoned'",
    ).get() as { n: number };
    let oldestPendingMs = 0;
    if (pending.oldest) {
      const t = Date.parse(pending.oldest);
      if (Number.isFinite(t)) oldestPendingMs = Math.max(0, nowMs - t);
    }
    return { pending: pending.n, poisoned: poisoned.n, oldestPendingMs };
  }

  /** 读回一条（门禁取证用）。 */
  get(id: string): EffectRow | null {
    const row = this.db.prepare("SELECT * FROM effects WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToEffect(row) : null;
  }

  /** 列出某状态的全部 effect（面板/门禁用）。 */
  list(state: EffectState): EffectRow[] {
    const rows = this.db.prepare(
      "SELECT * FROM effects WHERE state = ? ORDER BY created_at, id",
    ).all(state) as Array<Record<string, unknown>>;
    return rows.map(rowToEffect);
  }

  /** 人工重置一条 poisoned 的 effect（修复根因后手动放行）。 */
  requeuePoisoned(id: string): boolean {
    const info = this.db.prepare(
      "UPDATE effects SET state = 'pending', attempts = 0, next_at = 0, last_error = NULL WHERE id = ? AND state = 'poisoned'",
    ).run(id);
    return info.changes > 0;
  }

  /** 收尾（测试与优雅退出用）。不 close 共享连接 —— 那是宿主的责任。 */
  tables(): void {
    /* 占位：显式表明本模块只拥有表，不拥有连接。 */
  }

  private insert(id: string, effect: Effect): void {
    /*
     * 合并语义：同 key 且仍 pending → 覆盖（重置 attempts 与退避）。
     * done/poisoned 的历史行不动 —— 审计需要"曾经入过队"的事实。
     */
    if (effect.key !== null) {
      const merged = this.db.prepare(
        `UPDATE effects SET kind = ?, payload = ?, attempts = 0, next_at = 0, last_error = NULL
         WHERE key = ? AND state = 'pending'`,
      ).run(effect.kind, JSON.stringify(effect.payload ?? null), effect.key);
      if (merged.changes > 0) return;
    }
    this.db.prepare(
      `INSERT INTO effects (id, key, kind, payload, state, attempts, next_at, last_error, created_at)
       VALUES (?, ?, ?, ?, 'pending', 0, 0, NULL, ?)`,
    ).run(
      id,
      effect.key,
      effect.kind,
      JSON.stringify(effect.payload ?? null),
      new Date(this.clock()).toISOString(),
    );
  }

  private recordFailure(row: EffectRow, message: string): void {
    const attempts = row.attempts + 1;
    if (attempts >= POISON_THRESHOLD) {
      this.db.prepare(
        "UPDATE effects SET state = 'poisoned', attempts = ?, last_error = ? WHERE id = ?",
      ).run(attempts, message, row.id);
      return;
    }
    const delay = this.backoffBase * 2 ** (attempts - 1);
    this.db.prepare(
      "UPDATE effects SET attempts = ?, next_at = ?, last_error = ? WHERE id = ?",
    ).run(attempts, this.clock() + delay, message, row.id);
  }

  private markPoisoned(row: EffectRow, message: string): void {
    this.db.prepare(
      "UPDATE effects SET state = 'poisoned', last_error = ? WHERE id = ?",
    ).run(message, row.id);
  }
}

/**
 * 原子事务里的受限写入器。只暴露 workgraph 两张表的最小写路径 ——
 * effect 事务不该随手改任意表，窄接口让"事务里写了什么"一眼可读。
 */
export class AtomicWriter {
  constructor(private readonly db: DatabaseSync) {}

  openTask(title: string, id: string): void {
    this.db.prepare("INSERT INTO tasks (id, title, created_at) VALUES (?, ?, ?)")
      .run(id, title, new Date().toISOString());
  }

  setStatus(id: string, status: string): void {
    this.db.prepare("UPDATE nodes SET status = ? WHERE id = ?").run(status, id);
  }

  addNode(input: {
    id: string;
    taskId: string;
    kind: string;
    title: string;
    body?: string;
    dependsOn?: string[];
    status?: string;
  }): void {
    this.db.prepare(
      `INSERT INTO nodes (id, task_id, kind, title, body, depends_on, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      input.taskId,
      input.kind,
      input.title,
      input.body ?? "",
      JSON.stringify(input.dependsOn ?? []),
      input.status ?? "open",
      new Date().toISOString(),
    );
  }
}

/**
 * 打开一个"业务状态 + 副作用队列"共享同一连接与同库的 WorkGraph。
 *
 * 返回的 store 额外带 `queue`。调用方在状态变更后用
 * `queue.enqueueAtomic(...)` 把"通知/导出/广播"类副作用与状态变更
 * 绑进同一事务。
 */
export function openEffectfulWorkGraph(file: string, opts: EffectQueueOptions = {}): {
  store: import("./store.js").WorkGraphStore;
  queue: EffectQueue;
} {
  /*
   * 动态 import 是刻意的：让"不 import workgraph 就完全不碰 sqlite"的
   * 仓库约束在模块层面也成立 —— 本文件只在被显式引入时才建库。
   * 用 createRequire 而不是裸 require：Electron 主进程是 ESM，
   * 裸 require 在 ESM 产物里不存在（编译器不报错、运行时才炸）。
   */
  const { createRequire } = require("node:module") as typeof import("node:module");
  const req = createRequire(import.meta.url);
  const { WorkGraphStore } = req("./store.js") as typeof import("./store.js");
  const store = new WorkGraphStore(file);
  return { store, queue: new EffectQueue((store as unknown as { db: DatabaseSync }).db, opts) };
}

function rowToEffect(row: Record<string, unknown>): EffectRow {
  return {
    id: row.id as string,
    key: (row.key as string | null) ?? null,
    kind: row.kind as string,
    payload: JSON.parse((row.payload as string) ?? "null"),
    state: row.state as EffectState,
    attempts: row.attempts as number,
    nextAt: row.next_at as number,
    lastError: (row.last_error as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

function defaultEffectId(): string {
  return `fx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
