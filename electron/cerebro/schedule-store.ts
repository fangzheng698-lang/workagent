/**
 * schedule-store —— 定时任务（对标 WorkBuddy automation 的最小集）。
 *
 * ## 语义
 *
 *   · 每条任务 = 一个 prompt + 触发规则（once ISO 时间 / daily HH:MM）；
 *   · 到期触发：切到目标会话（或新建）并发送 prompt——走与手输完全
 *     相同的 runtime.prompt 链路，审批/沙箱策略原样生效；
 *   · once 触发完自动停用；daily 记 lastRun 防同分钟重复触发；
 *   · JSON 持久化 userData/schedules.json，写临时文件原子替换。
 *
 * ## 一期范围（刻意不做）
 *
 * 不做完整 cron 语法（5 段表达式解析是错误温床），只做 once / daily /
 * hourly × N 分钟三档；真实需求出现再加。
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type ScheduleTrigger =
  | { kind: "once"; at: string } // ISO 时间
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "interval"; minutes: number };

export interface ScheduleEntry {
  id: string;
  name: string;
  prompt: string;
  tenantId: string;
  conversationId: string;
  trigger: ScheduleTrigger;
  enabled: boolean;
  lastRunAt?: string;
  lastResult?: string;
  createdAt: string;
}

interface StoredSchedules {
  version: 1;
  entries: ScheduleEntry[];
}

export class ScheduleStore {
  private entries: ScheduleEntry[] = [];
  private timer: NodeJS.Timeout | null = null;
  private firing = false;

  constructor(
    private readonly filePath: string,
    private readonly onFire: (entry: ScheduleEntry) => Promise<string>, // 返回结果摘要
  ) {
    this.load();
  }

  /* ── 持久化 ── */

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as StoredSchedules;
      if (parsed?.version === 1 && Array.isArray(parsed.entries)) this.entries = parsed.entries;
    } catch (e) {
      console.warn(`[schedule] 读取失败（按空表处理）：${(e as Error).message}`);
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      const body: StoredSchedules = { version: 1, entries: this.entries };
      fs.writeFileSync(tmp, JSON.stringify(body, null, 2), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch (e) {
      console.warn(`[schedule] 保存失败：${(e as Error).message}`);
    }
  }

  /* ── CRUD ── */

  list(): ScheduleEntry[] {
    return [...this.entries].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  add(input: Omit<ScheduleEntry, "id" | "enabled" | "createdAt">): ScheduleEntry {
    const entry: ScheduleEntry = {
      ...input,
      id: `sched-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    this.entries.push(entry);
    this.save();
    return entry;
  }

  remove(id: string): boolean {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    const changed = this.entries.length !== before;
    if (changed) this.save();
    return changed;
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const e = this.entries.find((x) => x.id === id);
    if (!e) return false;
    e.enabled = enabled;
    this.save();
    return true;
  }

  /* ── 调度循环：每分钟检查 ── */

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 立即运行一条任务（WorkBuddy「马上执行」）。
   *
   * 走与到期触发完全相同的 onFire 链路——审批与沙箱策略原样生效。
   * 手动触发不改变调度节奏：interval 的下次触发仍按上次**自动**运行算，
   * 所以这里先记下旧 lastRun，跑完恢复。
   */
  async runNow(id: string): Promise<{ ok: boolean; error?: string }> {
    const e = this.entries.find((x) => x.id === id);
    if (!e) return { ok: false, error: "任务不存在" };
    if (this.firing) return { ok: false, error: "上一轮还没跑完，稍后再试" };
    this.firing = true;
    const prevLast = e.lastRunAt;
    try {
      appendFireLog(this.filePath, { at: new Date().toISOString(), id: e.id, name: e.name, phase: "start", manual: true });
      try {
        const result = await this.onFire(e);
        e.lastRunAt = new Date().toISOString();
        e.lastResult = result.slice(0, 500);
      } catch (err) {
        e.lastRunAt = new Date().toISOString();
        e.lastResult = `失败：${(err as Error).message}`.slice(0, 500);
      }
      e.lastRunAt = prevLast ?? e.lastRunAt; // 手动跑不推进 interval 节奏
      // 但 once 任务手动跑完同样算数：停用
      if (e.trigger.kind === "once") e.enabled = false;
      this.save();
      appendFireLog(this.filePath, { at: new Date().toISOString(), id: e.id, name: e.name, phase: "done", result: e.lastResult, manual: true });
      return { ok: true };
    } finally {
      this.firing = false;
    }
  }

  /** 最近触发记录（运行记录抽屉）。日志是逐行 JSON，倒序取最新的。 */
  history(limit = 50): Array<{ at: string; id: string; name: string; phase: string; result?: string; manual?: boolean }> {
    try {
      const raw = fs.readFileSync(`${this.filePath}.log`, "utf8");
      const rows = raw.trim().split("\n").filter(Boolean);
      const out: Array<{ at: string; id: string; name: string; phase: string; result?: string; manual?: boolean }> = [];
      for (let i = rows.length - 1; i >= 0 && out.length < limit * 2; i -= 1) {
        try {
          const r = JSON.parse(rows[i]) as { at: string; id: string; name: string; phase: string; result?: string; manual?: boolean };
          out.push(r);
        } catch { /* 坏行跳过 */ }
      }
      return out.slice(0, limit);
    } catch {
      return [];
    }
  }

  /** 下一次触发时间（设置页展示用）。 */
  nextRunAt(e: ScheduleEntry): string | null {
    if (!e.enabled) return null;
    const now = new Date();
    if (e.trigger.kind === "once") return new Date(e.trigger.at).toISOString();
    if (e.trigger.kind === "daily") {
      const next = new Date(now);
      next.setHours(e.trigger.hour, e.trigger.minute, 0, 0);
      if (next <= now) next.setDate(next.getDate() + 1);
      return next.toISOString();
    }
    const base = e.lastRunAt ? new Date(e.lastRunAt).getTime() : now.getTime() - e.trigger.minutes * 60_000;
    return new Date(base + e.trigger.minutes * 60_000).toISOString();
  }

  /** 到期判定。 */
  private due(e: ScheduleEntry, now: Date): boolean {
    if (!e.enabled) return false;
    if (e.trigger.kind === "once") {
      const at = new Date(e.trigger.at);
      // once：过了触发点且还没跑过
      return at <= now && (!e.lastRunAt || new Date(e.lastRunAt) < at);
    }
    if (e.trigger.kind === "daily") {
      if (e.lastRunAt) {
        const last = new Date(e.lastRunAt);
        if (last.getFullYear() === now.getFullYear() && last.getMonth() === now.getMonth() && last.getDate() === now.getDate()) {
          return false; // 今天已跑
        }
      }
      return now.getHours() === e.trigger.hour && now.getMinutes() === e.trigger.minute;
    }
    // interval：距 lastRun 超过间隔
    const base = e.lastRunAt ? new Date(e.lastRunAt).getTime() : now.getTime() - e.trigger.minutes * 60_000;
    return now.getTime() - base >= e.trigger.minutes * 60_000;
  }

  private async tick(): Promise<void> {
    if (this.firing) return; // 上一轮还没跑完（外部 agent 可能很慢）
    this.firing = true;
    try {
      const now = new Date();
      for (const entry of this.entries) {
        if (!this.due(entry, now)) continue;
        appendFireLog(this.filePath, { at: now.toISOString(), id: entry.id, name: entry.name, phase: "start" });
        try {
          const result = await this.onFire(entry);
          entry.lastRunAt = now.toISOString();
          entry.lastResult = result.slice(0, 500);
        } catch (e) {
          entry.lastRunAt = now.toISOString();
          entry.lastResult = `失败：${(e as Error).message}`.slice(0, 500);
        }
        // once 跑完自动停用
        if (entry.trigger.kind === "once") entry.enabled = false;
        this.save();
        appendFireLog(this.filePath, { at: new Date().toISOString(), id: entry.id, name: entry.name, phase: "done", result: entry.lastResult });
      }
    } finally {
      this.firing = false;
    }
  }
}

/** 触发历史（独立 .log，与 entries 分离——只增不查 UI，排障用）。 */
function appendFireLog(filePath: string, record: Record<string, unknown>): void {
  try {
    fs.appendFileSync(`${filePath}.log`, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    /* 排障日志写失败不影响主链路 */
  }
}
