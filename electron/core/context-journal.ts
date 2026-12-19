/**
 * 注入日志（context-journal）—— "模型可见即已记录"的 Cortex 形态。
 *
 * ## 范围裁定（为什么只记这 20%）
 *
 * DSH 的等式是"历史即日志"。Cortex 的模型可见内容由两层组成：
 *
 *   · **会话消息层** —— Pi SDK 的 SessionManager 已经全量落盘
 *     （用户消息最先落盘、assistant 嵌入完整 stream、压缩摘要是
 *     顶层条目）。这一层 SDK 已满足不变量，**不重复造**。
 *   · **注入层** —— 每轮动态拼进 system prompt 的内容：智能体画像、
 *     用户画像、长期记忆、能力通知、目录、近轮结论。这些进了模型
 *     的眼睛，但**不在任何会话日志里**——SDK 不知道它们存在。
 *
 * 本模块只记第二层。这就是"模型可见即已记录"在 Cortex 的最小完整形态：
 * 补上 SDK 不管的 20%，而不是在 SDK 外再造一个 SessionManager。
 *
 * ## 格式
 *
 * JSONL，一行一条，落会话私有区 `.cerebro/journal.jsonl`（与 trace
 * 同一隔离边界）。每条带 turn 序号、注入发生时的块名与字节量，以及
 * **内容哈希**——审计时能证明"当时的注入就是这份内容"，而不是事后
 * 可以重写的自由文本。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

/** journal 一条记录。blocks 只存哈希与长度，不存全文——全文已在
 *  各自的源头文件（MEMORY.md / USER.md / outcomes.jsonl）里，journal
 *  只需证明"当时注入的是这份内容的哈希"。 */
export interface JournalEntry {
  type: "injection";
  /** 轮次序号（runtime 的 turnCount）。 */
  turn: number;
  /** 会话 id（跨会话审计时定位）。 */
  conversationId: string;
  /** 注入时刻。 */
  at: string;
  /** 逐块清单：名字 + 字节量 + sha256（前 16 位足够审计对账）。 */
  blocks: Array<{ name: string; bytes: number; hash: string }>;
  /** 合计注入字节量（不含标签本身）。 */
  totalBytes: number;
}

/** 会话私有 journal 路径。 */
export function journalPath(sessionDir: string): string {
  return path.join(sessionDir, ".cerebro", "journal.jsonl");
}

/** 单块哈希（sha256 前 16 位）。 */
export function blockHash(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex").slice(0, 16);
}

/**
 * 从 before_agent_start 组装出的 blocks 生成一条 journal 记录并落盘。
 *
 * 写失败**不抛错**：journal 是审计增强，不是主链路——失败只 warn，
 * 会话照常跑（fail-open，与 trace 同一纪律）。
 */
export function appendInjectionEntry(
  sessionDir: string,
  turn: number,
  conversationId: string,
  blocks: Array<{ name: string; content: string }>,
): void {
  try {
    const entries = blocks
      .filter((b) => b.content && b.content.trim())
      .map((b) => ({
        name: b.name,
        bytes: Buffer.byteLength(b.content, "utf-8"),
        hash: blockHash(b.content),
      }));
    if (entries.length === 0) return;
    const record: JournalEntry = {
      type: "injection",
      turn,
      conversationId,
      at: new Date().toISOString(),
      blocks: entries,
      totalBytes: entries.reduce((s, e) => s + e.bytes, 0),
    };
    const p = journalPath(sessionDir);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, JSON.stringify(record) + "\n", "utf-8");
  } catch {
    /* fail-open：journal 失败不阻断会话 */
  }
}

/** 读取一份 journal（审计/恢复用）。文件不存在返回空数组——没注入过是正常态。 */
export function readJournal(sessionDir: string): JournalEntry[] {
  try {
    const raw = fs.readFileSync(journalPath(sessionDir), "utf-8");
    return raw
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as JournalEntry);
  } catch {
    return [];
  }
}

/** 块名常量（写入与审计两侧共用，防拼写漂移）。 */
export const JOURNAL_BLOCK_NAMES = {
  agentProfile: "agent-profile",
  userProfile: "user-profile",
  /** 当前项目名/根目录/关联目录与指代规则。 */
  project: "project-identity",
  memory: "long-term-memory",
  /** 项目根/工作区根的 AGENTS.md 规约。记进 journal 是为了审计「当时注入了哪份规约」。 */
  instructions: "project-instructions",
  invariants: "project-invariants",
  capability: "capability-notice",
  catalog: "capability-catalog",
  outcome: "outcome-notice",
  /** 本轮注入的授权范围快照（审计要证明"当时注入的是这份授权"）。 */
  scope: "engagement-scope",
} as const;
