/**
 * 目标模式观察式续跑记录（observe-only ledger）。
 *
 * ## 这是什么、不是什么
 *
 * 每当一个目标回合结束且存在未达标/验不了的标准，把"如果续跑开着
 * 会重发什么"追加成一条本地记录。它**只是记录**：
 *
 *   · 不自动重发任何 prompt（那是 dsh observe → auto 的第二步，
 *     要等误判数据说话）；
 *   · 不参与任何判定（验收状态不读这里）；
 *   · 存在的唯一目的是变成审计证据——翻看"这一周有多少目标没过、
 *     卡在哪条"，决定要不要、以及怎么开真正的续跑。
 *
 * ## 为什么 JSONL 追加而不是 JSON 全量改写
 *
 * 记录是一次写入永不修改的（append-only ledger，dsh Disposition 同型）。
 * 追加单行崩溃最多丢最后一行；全量改写崩溃会丢整个文件。
 *
 * ## 上限与裁剪（不复制 dsh 的已知缺陷）
 *
 * dsh 文档自己承认 trigger/disposition/decision 无界增长。这里 1MB 封顶：
 * 超限裁掉最老的一半。观察记录的价值在"最近的模式"，一年前的
 * "would rerun"对决策没有贡献。
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** 单条记录字段截断——记录是给人翻的，不是全量日志。 */
const TEXT_LIMIT = 500;
const OUT_LIMIT = 2000;
/** 文件超过 MAX_BYTES 时裁到 KEEP_BYTES（保最新）。 */
const MAX_BYTES = 1024 * 1024;
const KEEP_BYTES = 512 * 1024;

export interface GoalObserveEntry {
  at: string; /* 主进程盖时间戳，渲染层传的不作数 */
  conversationId: string;
  objective: string;
  wouldRerun: Array<{ key: string; text: string; check: string | null; status: string }>;
  wouldRecheck: Array<{ key: string; text: string; check: string | null; status: string }>;
}

const clip = (s: string, n: number) => {
  const t = String(s ?? "");
  return t.length > n ? t.slice(0, n) + "…" : t;
};

const sanitizeItems = (
  items: GoalObserveEntry["wouldRerun"],
): GoalObserveEntry["wouldRerun"] =>
  (Array.isArray(items) ? items : []).slice(0, 20).map((it) => ({
    key: clip(it?.key, 20),
    text: clip(it?.text, TEXT_LIMIT),
    check: it?.check ? clip(it.check, OUT_LIMIT) : null,
    status: clip(it?.status, 20),
  }));

export class GoalObserveStore {
  constructor(private readonly filePath: string) {}

  /** 追加一条记录。每次调用都盖新时间戳（main 进程时钟是唯一可信源）。 */
  append(entry: Omit<GoalObserveEntry, "at">): GoalObserveEntry {
    const full: GoalObserveEntry = {
      ...entry,
      conversationId: clip(entry.conversationId, 100),
      objective: clip(entry.objective, TEXT_LIMIT),
      wouldRerun: sanitizeItems(entry.wouldRerun),
      wouldRecheck: sanitizeItems(entry.wouldRecheck),
      at: new Date().toISOString(),
    };
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.appendFileSync(this.filePath, JSON.stringify(full) + "\n", "utf8");
      this.trimIfNeeded();
    } catch {
      /* 记录失败绝不能打断对话主链路——观察层是旁路，fail-silent 有意 */
    }
    return full;
  }

  /** 最新的在前；解析失败的行跳过（部分写入的最后一行）。 */
  list(limit = 50): GoalObserveEntry[] {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const raw = fs.readFileSync(this.filePath, "utf8");
      const out: GoalObserveEntry[] = [];
      for (const line of raw.split("\n").reverse()) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line) as GoalObserveEntry);
        } catch {
          /* 跳过坏行 */
        }
        if (out.length >= limit) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  /** 1MB 封顶：一次性裁掉最老的一半。裁剪失败不影响本条已写入。 */
  private trimIfNeeded(): void {
    try {
      const st = fs.statSync(this.filePath);
      if (st.size <= MAX_BYTES) return;
      const raw = fs.readFileSync(this.filePath, "utf8");
      const lines = raw.split("\n").filter(Boolean);
      let kept: string[] = [];
      let bytes = 0;
      for (let i = lines.length - 1; i >= 0; i--) {
        bytes += Buffer.byteLength(lines[i], "utf8") + 1;
        if (bytes > KEEP_BYTES) break;
        kept.unshift(lines[i]);
      }
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, kept.join("\n") + (kept.length ? "\n" : ""), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch {
      /* 裁剪失败下次再试 */
    }
  }
}
