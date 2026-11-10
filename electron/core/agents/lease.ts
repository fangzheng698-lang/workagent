/**
 * 任务租约状态机 —— 让「跑到一半进程没了」变成可检测、可续跑，而不是静默丢失。
 *
 * ## 它解决的具体缺陷
 *
 * 现在 `scheduler.runSupervisor` 的进度全在内存里：`taskQueue` 数组、
 * `running` 计数、`results` 数组。进程退出（崩溃、用户关窗口、OOM、
 * 系统重启）后，这些**一个都不剩**：
 *
 *   · 用户重开会话只看到「没有正在跑的任务」，不知道有 3 个子任务跑到一半；
 *   · 那 3 个子任务已经花掉的 token 计入配额，但产出无人认领；
 *   · 最糟的是它们可能已经写了文件 —— 重跑会覆盖，不重跑就留下半成品。
 *
 * 这不是"补日志"能解决的：日志能告诉你发生过什么，但不能回答
 * 「现在还有谁在跑、我能不能接手」。后者需要**归属 + 时效**，
 * 也就是租约。
 *
 * ## 为什么租约而不是心跳表
 *
 * 心跳表记录「某进程还活着」，判定靠"多久没心跳"。问题是活着但卡死
 * （死锁、SDK 挂起）的进程会一直写心跳，任务永远不被接手 —— 卡死和
 * 在跑无法区分。
 *
 * 租约相反：**到期即视为无主**，不管持有者是否活着。持有者必须持续
 * 续租才能保住；续不上就自动回到可领取。代价是长任务要定期续租，
 * 换来的是"永远不会有僵尸任务"。
 *
 * ## 为什么 ownership_token 而不是只存 worker_id
 *
 * worker-1 这个 id 会被复用：上一轮的 worker-1 崩了，这一轮新的
 * worker-1 起来了。只按 id 判定，新一轮的 worker-1 会"继承"上一轮
 * 的租约，于是它完成任务后把别人的任务标成 done。
 *
 * token 每次领取时重新生成，校验持有者时**两者都要匹配**。
 *
 * ## 与 effects.ts 的分工
 *
 *   effects.ts —— 副作用不漏（outbox：状态写完，副作用一定发生）
 *   lease.ts   —— 归属不失（租约：任务被谁持有、过期能否接手）
 *
 * 两者正交：effect 是"要发生的事"，lease 是"正在被谁做"。
 */

import { DatabaseSync } from "node:sqlite";

/** 任务状态。比 effects 的 pending/done/poisoned 多一个 running —— 因为要表达"被持有"。 */
export type TaskState = "queued" | "running" | "done" | "failed" | "expired";

export interface TaskRow {
  id: string;
  /** 所属批次（一次 supervisor 调度 = 一个 runId），用于整批恢复。 */
  run_id: string;
  /** 子任务序号（同批次内唯一，回答"哪一个没跑完"）。 */
  seq: number;
  title: string;
  /** 任务的指令与验收（JSON）—— 恢复时要能原样重派。 */
  payload: string;
  state: TaskState;
  /** 持有者标识（worker-1）。未领取为 null。 */
  owner: string | null;
  /** 租约令牌。领取时生成，校验持有者必须匹配。 */
  token: string | null;
  /** 租约到期时刻（毫秒）。running 且 now >= lease_until 即视为无主。 */
  lease_until: number;
  /** 已尝试次数（含失败与过期）。 */
  attempts: number;
  /** 剩余重试配额。降到 0 不再自动续跑。 */
  retry_remaining: number;
  last_error: string | null;
  updated_at: number;
}

/** 一次领取的结果。 */
export type ClaimResult =
  | { ok: true; task: TaskRow; token: string }
  | { ok: false; reason: "not-found" | "already-claimed" | "out-of-retries" | "not-ready" };

export interface LeaseOptions {
  /** 租约时长。任务必须在此期间续租，否则视为无主。 */
  leaseMs?: number;
  /** 领取时的默认重试配额。 */
  defaultRetries?: number;
  /** 时钟注入（测试用）。 */
  now?: () => number;
  /** token 生成（测试用）。 */
  nextToken?: () => string;
}

/** 默认租约 60 秒：足够一次工具调用，又不至于让崩溃后等太久。 */
export const DEFAULT_LEASE_MS = 60_000;

/**
 * 默认重试配额 2 次。
 *
 * 为什么不是无限：一个必然失败的任务（边界不可行、验收写错）会
 * 无限占用 worker，而且每次都烧 token。2 次足以覆盖"瞬断/被抢占"，
 * 再失败就归 failed 等人工判断。
 */
export const DEFAULT_RETRIES = 2;

let seq = 0;
function defaultToken(): string {
  seq += 1;
  return `${Date.now().toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export class TaskLeaseStore {
  private readonly db: DatabaseSync;
  private readonly clock: () => number;
  private readonly genToken: () => string;
  readonly leaseMs: number;
  private readonly defaultRetries: number;

  constructor(db: DatabaseSync, opts: LeaseOptions = {}) {
    this.db = db;
    this.clock = opts.now ?? (() => Date.now());
    this.genToken = opts.nextToken ?? defaultToken;
    this.leaseMs = opts.leaseMs ?? DEFAULT_LEASE_MS;
    this.defaultRetries = opts.defaultRetries ?? DEFAULT_RETRIES;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_leases (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        title TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued',
        owner TEXT,
        token TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        retry_remaining INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_leases_run_idx ON task_leases (run_id, seq);
      CREATE INDEX IF NOT EXISTS task_leases_claim_idx ON task_leases (state, lease_until);
      CREATE UNIQUE INDEX IF NOT EXISTS task_leases_run_seq_idx ON task_leases (run_id, seq);
    `);
    this.migrate();
  }

  /**
   * 旧库补列。
   *
   * 为什么要这一步：桌面应用升级后旧的 sqlite 还在，`CREATE TABLE IF NOT
   * EXISTS` 不会补新列。缺列的直接后果是运行时报 "no such column"，
   * 而用户看到的只是"任务列表打不开"，无从排查。
   */
  private migrate(): void {
    try {
      const cols = new Set(
        (this.db.prepare("PRAGMA table_info(task_leases)").all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      const wanted: Array<[string, string]> = [
        ["owner", "TEXT"],
        ["token", "TEXT"],
        ["lease_until", "INTEGER NOT NULL DEFAULT 0"],
        ["attempts", "INTEGER NOT NULL DEFAULT 0"],
        ["retry_remaining", "INTEGER NOT NULL DEFAULT 0"],
        ["last_error", "TEXT"],
      ];
      for (const [name, type] of wanted) {
        if (!cols.has(name)) this.db.exec(`ALTER TABLE task_leases ADD COLUMN ${name} ${type}`);
      }
    } catch {
      /* 迁移失败不阻断：新建库本就没有缺列问题 */
    }
  }

  /**
   * 登记一批任务（幂等）。
   *
   * `INSERT OR IGNORE` + 唯一索引 (run_id, seq)：同一个 runId 重复登记
   * 不会产生重复行。这一点很关键 —— 崩溃恢复时会把整批重新登记一遍，
   * 若产生重复，队列里就会出现两个 seq=0 的任务，同时被两个 worker 领走。
   */
  enqueueBatch(
    runId: string,
    tasks: Array<{ seq: number; title: string; payload: unknown }>,
  ): number {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO task_leases
         (id, run_id, seq, title, payload, state, lease_until, attempts, retry_remaining, updated_at)
       VALUES (?, ?, ?, ?, ?, 'queued', 0, 0, ?, ?)`,
    );
    const now = this.clock();
    let added = 0;
    for (const t of tasks) {
      const r = stmt.run(
        `${runId}#${t.seq}`,
        runId,
        t.seq,
        t.title,
        JSON.stringify(t.payload ?? null),
        this.defaultRetries,
        now,
      );
      /* changes = 1 表示真的插入了；0 表示已存在 */
      if (Number((r as { changes?: number }).changes ?? 0) > 0) added += 1;
    }
    return added;
  }

  /**
   * 领取一个可执行任务。
   *
   * ## 为什么用一条 UPDATE ... RETURNING 而不是先查再改
   *
   * 先 SELECT 再 UPDATE 是两个事务，中间窗口足够另一个 worker 领走同一条。
   * 症状是"两个 worker 跑同一个子任务"——两边都写文件、两边都报成功。
   * SQLite 的单语句原子性可以消除这个窗口。
   *
   * ## 可领取的三个条件
   *
   *   1. `state = 'queued'` —— 新任务；
   *   2. `state = 'running' AND lease_until <= now` —— 租约过期，视为无主；
   *   3. `retry_remaining > 0` —— 还有重试配额（否则归 failed）。
   *
   * ## 排序为什么是 attempts 优先，而不是 seq 优先
   *
   * 只按 `seq` 排序会**饿死整批**：一个必然超时的任务每次过期都排在
   * 队首，被反复重领，后面的任务永远轮不到。实测（retries=5，
   * 2 个任务）：连续 5 次领取全是同一个坏任务，好任务 0 次。
   *
   * 改成「attempts 升序」后，没尝试过的任务（attempts=0）永远排在
   * 重派任务（attempts≥1）之前 —— 整批至少能各自跑一次，坏任务
   * 只在没人可派时才被重试。这是"先保证覆盖，再保证重试"。
   */
  claim(owner: string): ClaimResult {
    const now = this.clock();
    const token = this.genToken();

    /* 先把配额耗尽的过期任务关掉，避免它们反复出现在可领取集合里 */
    this.db
      .prepare(
        `UPDATE task_leases
           SET state = 'failed',
               last_error = COALESCE(last_error, '重试配额耗尽'),
               updated_at = ?
         WHERE state = 'running' AND lease_until <= ? AND retry_remaining <= 0`,
      )
      .run(now, now);

    const row = this.db
      .prepare(
        `UPDATE task_leases
           SET state = 'running',
               owner = ?,
               token = ?,
               lease_until = ?,
               attempts = attempts + 1,
               retry_remaining = retry_remaining - 1,
               updated_at = ?
         WHERE id = (
           SELECT id FROM task_leases
            WHERE (state = 'queued' OR (state = 'running' AND lease_until <= ?))
              AND retry_remaining > 0
            ORDER BY attempts ASC, run_id, seq
            LIMIT 1
         )
         RETURNING *`,
      )
      .get(owner, token, now + this.leaseMs, now, now) as TaskRow | undefined;

    if (!row) {
      /**
       * 没领到要区分原因：配额耗尽和"本来就没活"对用户是两件事。
       * 这里只做粗粒度判定，精确原因由 report() 提供。
       */
      const running = this.db
        .prepare("SELECT COUNT(*) AS n FROM task_leases WHERE state = 'running' AND lease_until > ?")
        .get(now) as { n: number };
      return { ok: false, reason: Number(running.n) > 0 ? "already-claimed" : "not-ready" };
    }
    return { ok: true, task: row, token };
  }

  /**
   * 领取**指定**任务（按 id）。
   *
   * ## 为什么需要它，而不是让调用方自己挑
   *
   * `claim()` 从整批里挑一条可领的，适合"谁空谁上"的拉模型。但
   * supervisor 是**派模型**：它已经决定"现在跑 subtask[3]"，需要的是
   * "把第 3 条租给我"，而不是"随便给我一条"。
   *
   * 用 claim() 凑合的下场：领到 seq=1 却在跑 subtask[3] 的内容，完成时
   * 标的是错的条目。所以这里提供按 id 精确领取，语义与派发一一对应。
   *
   * 返回 false 表示这条当前不可领（被别人持有且未过期 / 配额耗尽 /
   * 已是终态）。调用方应跳过它，而不是换一条跑。
   */
  claimSpecific(taskId: string, owner: string): ClaimResult {
    const now = this.clock();
    const token = this.genToken();

    /* 配额耗尽的过期任务先归 failed，避免状态含糊 */
    this.db
      .prepare(
        `UPDATE task_leases
           SET state = 'failed',
               last_error = COALESCE(last_error, '重试配额耗尽'),
               updated_at = ?
         WHERE state = 'running' AND lease_until <= ? AND retry_remaining <= 0`,
      )
      .run(now, now);

    const row = this.db
      .prepare(
        `UPDATE task_leases
           SET state = 'running',
               owner = ?,
               token = ?,
               lease_until = ?,
               attempts = attempts + 1,
               retry_remaining = retry_remaining - 1,
               updated_at = ?
         WHERE id = ?
           AND (state = 'queued' OR (state = 'running' AND lease_until <= ?))
           AND retry_remaining > 0
         RETURNING *`,
      )
      .get(owner, token, now + this.leaseMs, now, taskId, now) as TaskRow | undefined;

    if (!row) {
      const cur = this.db
        .prepare("SELECT state, retry_remaining FROM task_leases WHERE id = ?")
        .get(taskId) as { state?: string; retry_remaining?: number } | undefined;
      if (!cur) return { ok: false, reason: "not-found" };
      if (Number(cur.retry_remaining ?? 0) <= 0) return { ok: false, reason: "out-of-retries" };
      if (cur.state === "running") return { ok: false, reason: "already-claimed" };
      return { ok: false, reason: "not-ready" };
    }
    return { ok: true, task: row, token };
  }

  /**
   * 续租。返回 false 表示租约已丢（被别人接手或已过期）。
   *
   * 调用方拿到 false 必须**立刻停止工作**：继续跑等于两个 worker
   * 同时改同一批文件，而且自己的产出不会被记录。
   */
  renew(taskId: string, owner: string, token: string): boolean {
    const now = this.clock();
    const r = this.db
      .prepare(
        `UPDATE task_leases
           SET lease_until = ?, updated_at = ?
         WHERE id = ? AND state = 'running' AND owner = ? AND token = ?`,
      )
      .run(now + this.leaseMs, now, taskId, owner, token);
    return Number((r as { changes?: number }).changes ?? 0) > 0;
  }

  /**
   * 交还任务（成功/失败）。
   *
   * 校验 owner + token：一个已经丢了租约的 worker 不能把别人的任务
   * 标成 done。这一步比续租更重要 —— 续租失败但结果照写，等于用
   * 过期身份篡改了新一轮的状态。
   */
  complete(
    taskId: string,
    owner: string,
    token: string,
    result: { ok: boolean; error?: string },
  ): boolean {
    const now = this.clock();
    const r = this.db
      .prepare(
        `UPDATE task_leases
           SET state = ?, last_error = ?, owner = NULL, token = NULL, lease_until = 0, updated_at = ?
         WHERE id = ? AND state = 'running' AND owner = ? AND token = ?`,
      )
      .run(
        result.ok ? "done" : "failed",
        result.ok ? null : (result.error ?? "未说明原因"),
        now,
        taskId,
        owner,
        token,
      );
    return Number((r as { changes?: number }).changes ?? 0) > 0;
  }

  /** 读取一个批次（恢复时用）。 */
  batch(runId: string): TaskRow[] {
    return this.db
      .prepare("SELECT * FROM task_leases WHERE run_id = ? ORDER BY seq")
      .all(runId) as unknown as TaskRow[];
  }

  /**
   * 盘点一批任务的真实进度。
   *
   * 这是"不静默"的核心：用户重开会话时，界面必须能回答
   * 「上次跑了几件、成了几件、几件还在飞、几件没跑」。没有这个，
   * 用户只能猜。
   */
  report(runId: string): {
    total: number;
    done: number;
    failed: number;
    running: number;
    queued: number;
    /** 租约已过期、等待接手 */
    stale: number;
    /** 还没跑完的任务标题（给用户看"缺什么"） */
    outstanding: string[];
  } {
    const rows = this.batch(runId);
    const now = this.clock();
    let done = 0;
    let failed = 0;
    let running = 0;
    let queued = 0;
    let stale = 0;
    const outstanding: string[] = [];
    for (const r of rows) {
      if (r.state === "done") done += 1;
      else if (r.state === "failed") failed += 1;
      else if (r.state === "queued") {
        queued += 1;
        outstanding.push(r.title);
      } else if (r.state === "running") {
        if (r.lease_until <= now) {
          stale += 1;
          outstanding.push(r.title);
        } else {
          running += 1;
        }
      }
    }
    return { total: rows.length, done, failed, running, queued, stale, outstanding };
  }

  /** 进程启动时的清理：把"上次进程留下的 running"全部降级为可领取。 */
  reclaimOrphans(runId?: string): number {
    const now = this.clock();
    const sql = runId
      ? `UPDATE task_leases SET state = 'queued', owner = NULL, token = NULL, lease_until = 0, updated_at = ?
         WHERE state = 'running' AND lease_until <= ? AND run_id = ?`
      : `UPDATE task_leases SET state = 'queued', owner = NULL, token = NULL, lease_until = 0, updated_at = ?
         WHERE state = 'running' AND lease_until <= ?`;
    const args = runId ? [now, now, runId] : [now, now];
    const r = this.db.prepare(sql).run(...(args as never[]));
    return Number((r as { changes?: number }).changes ?? 0);
  }
}
