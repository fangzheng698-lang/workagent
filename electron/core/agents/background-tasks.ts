/**
 * 后台任务管理器 —— 让长命令不再阻塞对话。
 *
 * ## 为什么需要它
 *
 * 现在 `!` 命令和 `runShell` 都是**同步等待**：一条 `npm install` 跑 3 分钟，
 * 整个对话就卡 3 分钟，用户看不到任何进展，也没法同时干别的。
 * WorkBuddy 的做法是把这类命令丢到后台，左下角显示"N 个后台任务运行中"，
 * 用户可以继续提问，任务完成后再来收结果。
 *
 * ## 三条设计约束
 *
 * 1. **输出必须可回溯**。后台任务的 stdout/stderr 落在会话目录下的
 *    `.cerebro/tasks/<id>.log`，而不是只存在内存里 —— 进程重启后还能看。
 *    内存里只留尾部（UI 预览用），避免长任务把主进程内存吃满。
 *
 * 2. **必须能杀**。挂着不动的后台任务是定时炸弹（占端口、占 Docker、
 *    占 CPU）。所以每个任务都有 id，`cancel` 走 SIGTERM → 宽限 → SIGKILL。
 *
 * 3. **并发要封顶**。用户在等结果时容易连点几次，没有上限就是几个
 *    重编译同时跑、互相抢磁盘。默认 5，超了直接拒绝并说明原因 ——
 *    排队会让用户以为"点了没反应"。
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export type TaskStatus = "running" | "done" | "failed" | "cancelled" | "interrupted";

export interface BackgroundTask {
  id: string;
  /** 原始命令（UI 显示用，不要截断 —— 用户要能核对跑的是什么）。 */
  command: string;
  status: TaskStatus;
  /** 启动时间（epoch ms）。 */
  startedAt: number;
  /** 结束时间；运行中为 null。 */
  endedAt: number | null;
  /** 退出码；未结束为 null。 */
  exitCode: number | null;
  /** 日志文件绝对路径。 */
  logFile: string;
  /** 输出尾部（最多 8KB，UI 预览用）。 */
  tail: string;
  /** 输出总字节数（判断是否被截断）。 */
  bytes: number;
  /** 失败原因（启动失败/超时被杀等）。 */
  error?: string;
  /** 工作目录（重跑必须回到原目录，否则"续跑"就是换个地方重头跑）。 */
  cwd: string;
  /** 若本任务是对另一任务的续跑，指向被续跑任务的 id。 */
  retriedOf?: string;
}

/** 单任务输出保留在内存里的上限（尾部）。 */
const TAIL_LIMIT = 8 * 1024;

/**
 * 后台任务管理器。
 *
 * 生命周期跟着 PiRuntime 走：`dispose()` 时把所有还在跑的任务杀掉，
 * 否则窗口关了、子进程还在跑 —— 用户下次启动会看到端口被占。
 */
export class BackgroundTaskManager {
  private readonly tasks = new Map<string, BackgroundTask>();
  private readonly children = new Map<string, ChildProcess>();
  /**
   * 任务状态变更订阅（多会话治理 P2：任务面板的增量推送源头）。
   * 回调无参数——订阅方（pi-runtime）收到后发一条 bg-tasks-changed
   * 事件，快照由主进程按需拉取；这里不搬数据，避免回调里拖大对象。
   */
  private readonly updateCbs = new Set<() => void>();
  private seq = 0;

  constructor(
    /** 日志目录（通常在会话的 .cerebro 下）。 */
    private readonly logDir: string,
    /** 并发上限。 */
    private readonly maxConcurrent = 5,
    /** 单任务墙钟上限，默认 30 分钟。 */
    private readonly maxDurationMs = 30 * 60_000,
  ) {
    fs.mkdirSync(logDir, { recursive: true });
    this.restore();
  }

  /**
   * 持久化任务索引：`<logDir>/tasks.json`。
   *
   * 为什么必须落盘：日志文件本来就写在磁盘（设计约束 1），但任务**列表**
   * 以前只在内存 —— 重启后日志还在，用户却看不到"之前跑了什么、跑没跑完"，
   * 等于静默丢失。这是 2026-12-11 长时任务评估里最大的洞。
   *
   * 原子写（tmp + rename）：写一半崩溃不能留下损坏索引，那会让重启恢复
   * 把所有历史任务一起弄丢 —— 比不持久化更糟。
   */
  private persist(): void {
    try {
      const idx = path.join(this.logDir, "tasks.json");
      const tmp = `${idx}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.all(), null, 2), "utf-8");
      fs.renameSync(tmp, idx);
    } catch {
      /* 持久化失败不阻断任务运行；内存态仍然可用 */
    }
  }

  /**
   * 启动恢复：读上一轮的任务索引。
   *
   * 上一轮 `running` 的任务此刻不可能还活着（dispose/进程退出已终止它们），
   * 标记为 `interrupted` 让用户**看得见**"重启打断了这个任务"——绝不静默
   * 消失，也绝不擅自重跑（重跑什么命令必须由用户决定）。
   */
  private restore(): void {
    try {
      const idx = path.join(this.logDir, "tasks.json");
      if (!fs.existsSync(idx)) return;
      const arr: BackgroundTask[] = JSON.parse(fs.readFileSync(idx, "utf-8"));
      if (!Array.isArray(arr)) return;
      const now = Date.now();
      for (const t of arr) {
        if (!t || typeof t.id !== "string" || typeof t.logFile !== "string") continue;
        if (t.status === "running") {
          t.status = "interrupted";
          t.endedAt = now;
          t.error = "应用重启，任务中断（输出日志已保留）";
        }
        /* tail 回填：从日志尾部重读 8KB，UI 预览不因重启而空 */
        try {
          const st = fs.statSync(t.logFile);
          const fd = fs.openSync(t.logFile, "r");
          try {
            const len = Math.min(TAIL_LIMIT, st.size);
            const buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, st.size - len);
            t.tail = buf.toString("utf8");
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          /* 日志文件缺失则 tail 保持原样/为空 */
        }
        this.tasks.set(t.id, t);
      }
    } catch {
      /* 索引损坏就当作没有历史 —— 不阻断本次会话 */
    }
  }

  /** 当前运行中的任务（UI 胶囊数据源）。 */
  running(): BackgroundTask[] {
    return [...this.tasks.values()].filter((t) => t.status === "running");
  }

  /**
   * 订阅任务状态变更（启动/结束/取消都会触发）。返回退订函数。
   * 观察者异常绝不影响任务链路本身——面板收不到推送是体验问题，
   * 任务跑一半被回调炸掉是事故。
   */
  onUpdate(cb: () => void): () => void {
    this.updateCbs.add(cb);
    return () => this.updateCbs.delete(cb);
  }

  private notify(): void {
    for (const cb of this.updateCbs) {
      try {
        cb();
      } catch {
        /* 观察者异常不外溢 */
      }
    }
  }

  /** 全部任务（UI 面板）。按启动时间倒序。 */
  all(): BackgroundTask[] {
    return [...this.tasks.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  get(id: string): BackgroundTask | undefined {
    return this.tasks.get(id);
  }

  /**
   * 启动一个后台任务。
   *
   * 返回 `ok:false` 时**不要静默降级成同步执行** —— 用户点的是"后台跑"，
   * 静默改成阻塞执行是行为不一致，比明确报错更让人困惑。
   */
  start(
    command: string,
    cwd: string,
    retriedOf?: string,
  ): { ok: true; task: BackgroundTask } | { ok: false; error: string } {
    const running = this.running();
    if (running.length >= this.maxConcurrent) {
      return {
        ok: false,
        error:
          `已有 ${running.length} 个后台任务在跑（上限 ${this.maxConcurrent}）。` +
          `请先等待或取消其中一个：${running.map((t) => t.id).join(", ")}`,
      };
    }
    if (!command.trim()) return { ok: false, error: "命令为空" };

    this.seq += 1;
    const id = `bg-${Date.now().toString(36)}-${this.seq}`;
    const logFile = path.join(this.logDir, `${id}.log`);

    let fd: number;
    try {
      fd = fs.openSync(logFile, "a");
    } catch (e) {
      return { ok: false, error: `无法创建日志文件：${(e as Error).message}` };
    }

    const task: BackgroundTask = {
      id,
      command,
      status: "running",
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      logFile,
      tail: "",
      bytes: 0,
      cwd,
      ...(retriedOf ? { retriedOf } : {}),
    };
    this.tasks.set(id, task);
    this.persist();
    this.notify();

    let child: ChildProcess;
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        env: { ...process.env, CEREBRO_SESSION_DIR: cwd },
        detached: false,
      });
    } catch (e) {
      fs.closeSync(fd);
      task.status = "failed";
      task.error = `启动失败：${(e as Error).message}`;
      task.endedAt = Date.now();
      return { ok: true, task };
    }
    this.children.set(id, child);

    const append = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      task.bytes += Buffer.byteLength(text);
      try {
        fs.writeSync(fd, text);
      } catch {
        /* 写盘失败不能影响进程收尾；内存 tail 仍可用 */
      }
      /* 只保留尾部，防止长任务把内存吃满。 */
      const merged = task.tail + text;
      task.tail = merged.length > TAIL_LIMIT ? merged.slice(-TAIL_LIMIT) : merged;
    };

    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    /** 墙钟保护：跑太久一律杀掉，避免僵尸。 */
    const killer = setTimeout(() => {
      if (task.status === "running") {
        task.error = `超出时长上限（${Math.round(this.maxDurationMs / 60000)} 分钟），已终止`;
        this.cancel(id);
      }
    }, this.maxDurationMs);

    const finish = (status: TaskStatus, exitCode: number | null, error?: string) => {
      clearTimeout(killer);
      if (task.status !== "running") return;
      task.status = status;
      task.exitCode = exitCode;
      task.endedAt = Date.now();
      if (error) task.error = error;
      try { fs.closeSync(fd); } catch { /* 已关闭 */ }
      this.children.delete(id);
      this.persist();
      this.notify();
    };

    child.on("error", (e) => finish("failed", null, `进程错误：${e.message}`));
    child.on("close", (code, signal) => {
      if (task.status === "cancelled") finish("cancelled", code);
      else if (signal) finish("failed", code, `被信号 ${signal} 终止`);
      else finish(code === 0 ? "done" : "failed", code);
    });

    return { ok: true, task };
  }

  /**
   * 续跑一个被中断的任务：用**原命令 + 原目录**再起一个新任务。
   *
   * 只对 `interrupted` 开放：`failed` 的重跑是"再试一次"（用户重新发命令
   * 就行，语义不同），`done`/`cancelled` 不该跑。旧任务保持 interrupted
   * 不改状态 —— 它是历史事实，重跑是一条**新的**记录（retriedOf 串起来），
   * 不是原地复活：原地改状态会让"上次中断了"这件事从 UI 上消失。
   */
  retry(id: string): { ok: true; task: BackgroundTask } | { ok: false; error: string } {
    const old = this.tasks.get(id);
    if (!old) return { ok: false, error: `找不到任务 ${id}` };
    if (old.status !== "interrupted") {
      return { ok: false, error: `只有「重启时中断」的任务能续跑，${id} 当前是 ${old.status}` };
    }
    return this.start(old.command, old.cwd, id);
  }

  /**
   * 取消任务：SIGTERM → 宽限 3s → SIGKILL。
   *
   * 为什么不直接 SIGKILL：SIGTERM 给进程机会清理（删临时文件、释放端口、
   * 回滚半成品）。直接 KILL 会留下脏状态，下次跑更容易莫名失败。
   */
  cancel(id: string): boolean {
    const child = this.children.get(id);
    const task = this.tasks.get(id);
    if (!child || !task || task.status !== "running") return false;
    task.status = "cancelled";
    task.endedAt = Date.now();
    this.notify();
    try {
      child.kill("SIGTERM");
    } catch { /* 已退出 */ }
    const hardKill = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
    }, 3000);
    child.once("close", () => clearTimeout(hardKill));
    return true;
  }

  /** 读完整日志（UI 展开详情时用）。 */
  readLog(id: string, maxBytes = 256 * 1024): { ok: boolean; content: string; truncated: boolean } {
    const task = this.tasks.get(id);
    if (!task) return { ok: false, content: "", truncated: false };
    try {
      const st = fs.statSync(task.logFile);
      if (st.size <= maxBytes) {
        return { ok: true, content: fs.readFileSync(task.logFile, "utf8"), truncated: false };
      }
      /* 超限取尾部：最近输出比开头有用得多。 */
      const fd = fs.openSync(task.logFile, "r");
      try {
        const buf = Buffer.alloc(maxBytes);
        fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
        return { ok: true, content: buf.toString("utf8"), truncated: true };
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      return { ok: false, content: `读取日志失败：${(e as Error).message}`, truncated: false };
    }
  }

  /** 退出时清场：所有还在跑的都杀掉。 */
  dispose(): void {
    for (const id of [...this.children.keys()]) {
      try {
        this.children.get(id)?.kill("SIGKILL");
      } catch { /* 已退出 */ }
    }
    this.children.clear();
    for (const t of this.tasks.values()) {
      if (t.status === "running") {
        t.status = "cancelled";
        t.endedAt = Date.now();
        t.error = "应用退出，任务被终止";
      }
    }
    this.persist();
  }
}
