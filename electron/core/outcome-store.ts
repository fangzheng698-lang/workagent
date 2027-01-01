/**
 * 结论持久化（Outcome Store）—— 借鉴 Cerebro learned_intent_store.go 的写法。
 *
 * ## 原实现踩过的坑（照抄它的教训）
 *
 * 注释里记得很清楚：
 *   "learned 表此前是纯内存态，harness 重启即全丢 —— 意味着
 *    ① 已转正的规则重启后要重新经历完整学习周期；
 *    ② 被 retract 的坏规则重启后可能因再次误判而复现（负反馈记忆丢失）。"
 *
 * 它给的解法是三条，这里全部照用：
 *   · **写穿（write-through）**：每个写点同步落盘
 *   · **fail-open**：写失败只记日志，绝不阻断主链路
 *   · **启动恢复**：启动时 Restore，不依赖任何内存残留
 *
 * ## 桌面版的对应问题
 *
 * P0 自评 / P1 完成门禁 / P2 绕过审计 的结论原来只在内存里
 * （React state + 一次 IPC 事件），后果：
 *   · 重启后"这轮做过什么检查、发现了什么问题"完全没有痕迹
 *   · 导出轨迹时这三类结论缺失（trajectory 只能读到 trace.jsonl，
 *     而结论从未写进去）
 *   · 审计价值归零 —— 拿不出"历史上绕过过几次"的账
 *
 * ## 存储形态
 *
 * 按会话落到 `<workspace>/.cerebro/outcomes.jsonl`，一行一条，
 * **append-only**。选 jsonl 而不是单个 JSON 对象，理由：
 *   · 追加成本 O(1)，不需要读-改-写整个文件
 *   · 单个文件被写坏时只丢几行，不至于整份历史报废
 *   · 天然可流式读、可 grep、可与 trace.jsonl 并列看待
 *
 * 与 trace.jsonl 的分工：trace 是**原始证据**（谁在什么时候调了什么），
 * outcomes 是**派生结论**（这轮做得怎么样、有没有绕过）。分开的好处是
 * 证据链不被结论污染 —— 结论可能是错的，证据不会。
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** 一条结论记录。 */
export interface OutcomeRecord {
  /** ISO 时间戳。 */
  at: string;
  /** 第几轮（会话内递增）。 */
  turn: number;
  kind: "self_review" | "completion_gate" | "bypass_audit" | "failure_review" | "route_decision" | "route_sample";
  /** 结论主体，结构随 kind 变化。 */
  payload: Record<string, unknown>;
}

/** 存储上限：超过就轮转，避免无限增长。 */
const MAX_LINES = 5_000;

export class OutcomeStore {
  private readonly file: string;
  /** 会话内轮次计数（内存态，重启后从文件里恢复最大值）。 */
  private turn = 0;

  /**
   * @param workspace 会话工作区（结论跟着会话走，不跟着用户走 ——
   *                  "这个项目的这一轮做得怎么样"才有意义）
   */
  constructor(workspace: string) {
    this.file = path.join(workspace, ".cerebro", "outcomes.jsonl");
    this.restoreTurn();
  }

  /**
   * 启动恢复：读出已用到的最大轮次，续着往下编。
   *
   * 为什么要恢复 turn：否则重启后 turn 从 0 开始，新记录会和历史
   * 记录撞号，按 turn 聚合时把两轮混成一轮。
   */
  private restoreTurn(): void {
    try {
      if (!fs.existsSync(this.file)) return;
      const lines = fs.readFileSync(this.file, "utf8").split("\n").filter((l) => l.trim());
      // 只看最后一行就够（轮次单调递增）
      for (let i = lines.length - 1; i >= 0 && i >= lines.length - 50; i--) {
        try {
          const r = JSON.parse(lines[i]) as OutcomeRecord;
          if (typeof r.turn === "number" && r.turn > this.turn) {
            this.turn = r.turn;
            return;
          }
        } catch { /* 坏行跳过 */ }
      }
    } catch {
      // 恢复失败不影响主链路：turn 从 0 重新开始，只是编号不连续
    }
  }

  /** 进入新一轮（每轮用户消息 +1）。 */
  nextTurn(): number {
    this.turn++;
    return this.turn;
  }

  get currentTurn(): number {
    return this.turn;
  }

  /**
   * 写穿一条结论。
   *
   * fail-open：任何异常都吞掉。理由与 Cerebro 一致 ——
   * 持久化失败不该让用户看不到自评结论（内存里那份仍然有效）。
   */
  append(kind: OutcomeRecord["kind"], payload: Record<string, unknown>): void {
    const rec: OutcomeRecord = {
      at: new Date().toISOString(),
      turn: this.turn,
      kind,
      payload,
    };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify(rec)}\n`, "utf8");
      this.rotateIfNeeded();
    } catch (e) {
      console.warn(`[outcome-store] 写入失败（fail-open）：${(e as Error).message}`);
    }
  }

  /**
   * 超过上限则只保留最近 MAX_LINES 行。
   *
   * 为什么不是"整份重写"：轮转是低频操作（到 5000 条才触发），
   * 一次性重写可以接受；而每轮都重写会让写入放大几百倍。
   */
  private rotateIfNeeded(): void {
    try {
      const stat = fs.statSync(this.file);
      // 每行约 200-400 字节，用体积做粗判比逐行数快得多
      if (stat.size < MAX_LINES * 400) return;
      const lines = fs.readFileSync(this.file, "utf8").split("\n").filter((l) => l.trim());
      if (lines.length <= MAX_LINES) return;
      const kept = lines.slice(-MAX_LINES);
      fs.writeFileSync(this.file, `${kept.join("\n")}\n`, "utf8");
      console.log(`[outcome-store] 已轮转：${lines.length} → ${kept.length} 条`);
    } catch {
      // 轮转失败不影响 append 已成功的事实
    }
  }

  /** 读取全部结论（供导出/审计页使用）。 */
  readAll(): OutcomeRecord[] {
    try {
      if (!fs.existsSync(this.file)) return [];
      return fs.readFileSync(this.file, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => {
          try { return JSON.parse(l) as OutcomeRecord; } catch { return null; }
        })
        .filter((r): r is OutcomeRecord => r !== null);
    } catch {
      return [];
    }
  }
}
