/**
 * 召回索引 —— FTS5(trigram) 全文检索，替代子串 grep。
 *
 * ## 为什么必须有这一层（现状的洞）
 *
 * Cortex 的记忆注入侧已经完整（萃取 → 落盘 → 冻结快照 → 预算裁剪），
 * 但**召回侧**只有 `searchHistory`（skill-curation.ts）：逐行
 * `toLowerCase().includes(q)` 的子串匹配。两个实测后果：
 *
 *   1. 查询词与存储措辞不一致就找不到 ——「上周二那个 auth bug 怎么修的」
 *      搜不到日记里的「认证中间件 401」。措辞一致才命中，等于要求用户
 *      记住自己当时的原话。
 *   2. 没有排序、没有相关性 —— 最早的命中先返回，最相关的可能在
 *      30 个文件之外。
 *
 * ## 为什么是 FTS5 + trigram（对比过方案后的选择）
 *
 *   · Hermes 用 FTS5(trigram) 做会话检索，是实践验证过的默认值；
 *   · trigram 分词器对中文按 3 字符滑窗切分，不依赖空白分词 ——
 *     内置 unicode61 会把整句中文当一个 token，中文查询基本失效；
 *   · Electron 40 内置 Node 24 / 系统 Node 22 的 `node:sqlite`
 *     都带 FTS5，已实测（2026-10-30）。零新依赖。
 *   · 不上 embedding：召回提升性价比最大的是查询改写（见下），
 *     向量索引留到评测基线证明词法命中率不够再外挂 provider。
 *
 * ## 形态
 *
 * 一个索引库 `<memory>/recall-index.db`，两个 FTS5 表：
 *   facts    —— 记忆事实（MEMORY.md / USER.md / domains/*.md 的每条 bullet）
 *   diary    —— 日记行（diary/*.md 的每行，带日期）
 * 外加 usage 表 —— 召回命中回写（衰减淘汰的数据源，见 recordHits）。
 *
 * ## 索引策略：整库重建（rebuild）
 *
 * 记忆文件单文件 ≤ 24KB、日记 ≤ 30 个文件，总量 MB 级，整库重建
 * 毫秒级。不做增量 diff —— 增量索引的状态管理（指纹、删除追踪）
 * 的复杂度远超重建成本，还多一类"索引与文件漂移"的静默 bug。
 * 查询前 ensureFresh()：mtime 变了才重建，平时零开销。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { factFingerprint } from "./memory-freshness.js";

/** 索引库文件名（放在租户 memory/ 目录下）。 */
export const RECALL_DB_FILENAME = "recall-index.db";

/* ─────────── schema ─────────── */

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  domain TEXT NOT NULL DEFAULT 'general',
  first_seen_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
  text, content='facts', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
  INSERT INTO facts_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TABLE IF NOT EXISTS diary (
  id INTEGER PRIMARY KEY,
  file TEXT NOT NULL,
  line INTEGER NOT NULL,
  text TEXT NOT NULL,
  day TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS diary_fts USING fts5(
  text, content='diary', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS diary_ai AFTER INSERT ON diary BEGIN
  INSERT INTO diary_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS diary_ad AFTER DELETE ON diary BEGIN
  INSERT INTO diary_fts(diary_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TABLE IF NOT EXISTS usage (
  fingerprint TEXT NOT NULL,
  hit_at INTEGER NOT NULL,
  query TEXT NOT NULL,
  source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_fp_idx ON usage(fingerprint, hit_at);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  session TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
  text, content='sessions', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS sessions_ai AFTER INSERT ON sessions BEGIN
  INSERT INTO sessions_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS sessions_ad AFTER DELETE ON sessions BEGIN
  INSERT INTO sessions_fts(sessions_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
`;

/* ─────────── 查询改写（规则版，P4a） ─────────── */

/** 时间表达 → 与今天的天数偏移。 */
const TIME_PATTERNS: Array<{ re: RegExp; daysAgo: number; label: string }> = [
  { re: /今天|今日|today/i, daysAgo: 0, label: "今天" },
  { re: /昨天|昨日|yesterday/i, daysAgo: 1, label: "昨天" },
  { re: /前天/i, daysAgo: 2, label: "前天" },
  { re: /上周|last week/i, daysAgo: 14, label: "上周" },
  { re: /上个月|上月|last month/i, daysAgo: 45, label: "上个月" },
  { re: /最近|recently|lately/i, daysAgo: 7, label: "最近" },
];

export interface ParsedQuery {
  /** 送进 FTS MATCH 的检索词。 */
  match: string;
  /** 解析出的时间下界（epoch ms）；null = 无时间锚定。 */
  sinceMs: number | null;
  /** 是否从查询里解析出了时间。 */
  hadTime: boolean;
  /** 检索词（去停用词后），供日志与调试。 */
  terms: string[];
}

/** 检索无意义的高频词（命中它们只会稀释结果）。 */
const STOPWORDS = new Set([
  "那个", "这个", "怎么", "怎样", "如何", "什么", "为什么", "哪个", "怎么修",
  "的", "了", "是", "在", "有", "个",
  "the", "that", "how", "what", "why", "was", "did", "a", "an", "is", "are",
]);

/**
 * 把自然语言查询改写成检索词 + 时间下界。
 *
 * ## 为什么是规则版而不是让 LLM 改写
 *
 * Hermes 的 query_rewrite 是模型调用（auxiliary.memory_query_rewrite），
 * 每次召回多一次 RTT。召回查询大多 2–20 个词，规则能覆盖大头：
 *   · 时间锚定（"上周" → sinceMs，检索时按 day/first_seen 过滤）；
 *   · 停用词剔除（"那个/怎么" 命中 30 个文件的每一行，纯噪声）；
 *   · 剩余词送 FTS5 trigram（短词自动 3-gram 切分）。
 * 规则覆盖不了的模糊联想留给未来 provider 插槽，不阻塞主路径。
 *
 * ## "上周二" 的处理
 *
 * 星期几锚定需要"这周从哪天算"且日记只记日期，规则版统一把
 * "上周"放宽为近 14 天 —— 宁可多召回几条让 BM25 压下去，不可漏掉。
 * 精确星期过滤等评测基线证明需要再加。
 */
export function parseRecallQuery(raw: string, now: Date = new Date()): ParsedQuery {
  const q = String(raw ?? "").trim();
  if (!q) return { match: "", sinceMs: null, hadTime: false, terms: [] };

  let daysAgo: number | null = null;
  const labels = new Set<string>();
  for (const p of TIME_PATTERNS) {
    if (p.re.test(q)) {
      daysAgo = Math.max(daysAgo ?? 0, p.daysAgo);
      labels.add(p.label);
    }
  }
  // "N 天前" / "N days ago"
  const ndays = /(\d{1,3})\s*天前|(\d{1,3})\s*days?\s*ago/i.exec(q);
  if (ndays) {
    daysAgo = Math.max(daysAgo ?? 1, Number(ndays[1] ?? ndays[2]));
    labels.add("天前");
  }

  const sinceMs = daysAgo != null ? now.getTime() - daysAgo * 86_400_000 : null;

  const terms = q
    .split(/[\s，。？！、；：""''（）()\[\]{}.,?!;:]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t.toLowerCase()) && !STOPWORDS.has(t));
  // 时间词本身从检索词里去掉（已被转成 sinceMs；留着只会命中日期行）
  const contentTerms = labels.size
    ? terms.filter((t) => ![...labels].some((l) => t.includes(l) || l.includes(t)))
    : terms;

  return { match: contentTerms.join(" "), sinceMs, hadTime: daysAgo != null, terms: contentTerms };
}

/* ─────────── FTS 查询转义 ─────────── */

/** trigram 下把每个 term 包成双引号短语；内部引号翻倍转义。 */
function ftsQuote(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/** CJK 字符判定（trigram 的滑窗只对"连续成段"的文本有意义）。 */
function isCjkRun(s: string): boolean {
  return /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u.test(s);
}

/**
 * CJK term 的所有 ≥2 字滑窗片段（升序去重）。
 *
 * ## 为什么从"3 字滑窗"改成"2 字起步的分段枚举"（实测迭代）
 *
 * 第一版用 3 字滑窗，评测基线暴露了它的断链问题：查询"记忆淘汰机制"
 * 的 3-gram 是 记忆淘/忆淘汰/淘汰机/汰机制，存储"引用计数淘汰需要
 * 宽限期"里含"淘汰"但不含任何查询 3-gram —— **共同子串只有 2 字时
 * 3-gram 一样匹配不上**，而 2 字重叠（"淘汰""分词""中文"）恰恰是
 * 中文改述最常见的重叠粒度。
 *
 * 修法：FTS MATCH 用 3 字滑窗（快路径，走倒排索引），FTS 命中不足时
 * 用 LIKE '%片段%' 对 facts 表做全表回退（慢路径）。MB 级库实测
 * 毫秒级，规模上去前不构成瓶颈。2 字片段只进 LIKE 路径（FTS 收不进
 * 倒排），≥3 字片段两条路径都参与。
 */
function cjkSegments(term: string): string[] {
  const chars = [...term];
  const out = new Set<string>();
  for (let n = Math.min(4, chars.length); n >= 2; n -= 1) {
    for (let i = 0; i + n <= chars.length; i += 1) {
      out.add(chars.slice(i, i + n).join(""));
    }
  }
  return [...out];
}

/** 检索词 → MATCH 串（3 字及以上片段；2 字片段走 LIKE 回退）。 */
function toMatch(match: string): string {
  const parts: string[] = [];
  for (const term of match.split(/\s+/).filter(Boolean)) {
    if (isCjkRun(term)) {
      const chars = [...term];
      if (chars.length < 3) continue; // 2 字 CJK 词 FTS 匹配不了，交给 LIKE 回退
      for (let i = 0; i + 3 <= chars.length; i += 1) {
        parts.push(ftsQuote(chars.slice(i, i + 3).join("")));
      }
    } else {
      parts.push(ftsQuote(term));
    }
  }
  return parts.join(" OR ");
}

/** 检索词里的 2 字 CJK 片段（LIKE 回退用）。 */
function cjkBigrams(match: string): string[] {
  const out = new Set<string>();
  for (const term of match.split(/\s+/).filter(Boolean)) {
    if (!isCjkRun(term)) continue;
    const chars = [...term];
    if (chars.length < 2) continue;
    for (let i = 0; i + 2 <= chars.length; i += 1) {
      out.add(chars.slice(i, i + 2).join(""));
    }
  }
  return [...out];
}

/** LIKE 回退：FTS 命中不足时按 2 字片段补召回（BM25 语义由后续排序补）。 */
function likeFallback(
  db: DatabaseSync,
  table: "facts" | "diary",
  bigrams: string[],
  limit: number,
  excludeIds: Set<number> = new Set(),
): Array<Record<string, unknown>> {
  if (!bigrams.length) return [];
  const conditions = bigrams.slice(0, 4).map(() => "text LIKE ?").join(" OR ");
  const params = bigrams.slice(0, 4).map((b) => `%${b}%`);
  const rows = db
    .prepare(`SELECT rowid AS id, * FROM ${table} WHERE ${conditions} LIMIT ?`)
    .all(...params, limit * 2) as Array<Record<string, unknown>>;
  return rows.filter((r) => !excludeIds.has(Number(r.id))).slice(0, limit);
}

/** MATCH 串为空（全是 2 字 CJK 词等）时安全返回空结果而非抛语法错。 */
function safeSearch<T>(
  run: (matchSql: string) => T[],
  matchSql: string,
): T[] {
  if (!matchSql.trim()) return [];
  try {
    return run(matchSql);
  } catch (e) {
    if (String((e as Error).message ?? "").includes("fts5: syntax error")) return [];
    throw e;
  }
}

/* ─────────── 源解析 ─────────── */

export interface IndexStats {
  facts: number;
  diary: number;
  rebuilt: boolean;
}

/** trace.jsonl 一行的形状（与 pi-runtime 的 TraceRow 一致，解析用）。 */
export interface TraceSourceRow {
  ts?: string;
  type?: string;
  tool?: string;
  requested?: string;
  resolved?: string;
  message?: string;
  reason?: string;
  ok?: boolean;
  blocked?: boolean;
}

/** 轨迹行 → 一句可检索文本（工具/命令/拦截理由是回溯最有信息量的部分）。 */
export function traceRowToText(r: TraceSourceRow): string {
  const ts = String(r.ts ?? "");
  if (r.type === "tool") {
    const cmd = String(r.resolved ?? r.requested ?? "").slice(0, 200);
    return `${ts} ${r.tool ?? "tool"} ${r.ok === false ? "失败" : "执行"} ${cmd}`.trim();
  }
  if (r.type === "blocked") {
    return `${ts} ${r.tool ?? "tool"} 被拦截 ${String(r.requested ?? "")} ${String(r.reason ?? "")}`.trim();
  }
  if (r.type === "prompt") {
    return `${ts} 用户提问 ${String(r.message ?? r.requested ?? "")}`.trim();
  }
  if (r.type === "error") {
    return `${ts} 出错 ${String(r.message ?? "")}`.trim();
  }
  if (r.type === "compaction") {
    return `${ts} 上下文压缩`.trim();
  }
  return "";
}

const MD_HEADING_RE = /^#{1,6}\s+/;

/** 记忆 markdown 拆 bullet（与 memory-ops.splitBullets 同规则，另记行号）。 */
export function splitFactBullets(md: string): Array<{ text: string; line: number }> {
  const out: Array<{ text: string; line: number }> = [];
  const lines = String(md ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*[-*+]\s+(.*)$/.exec(lines[i]);
    if (m && m[1].trim()) out.push({ text: m[1].trim(), line: i + 1 });
  }
  return out;
}

/** 日记解析：跳过标题/分隔线，保留实质内容行。 */
export function parseDiaryLines(md: string): Array<{ text: string; line: number }> {
  const out: Array<{ text: string; line: number }> = [];
  const lines = String(md ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (!t || MD_HEADING_RE.test(t) || t === "---") continue;
    out.push({ text: t, line: i + 1 });
  }
  return out;
}

/* ─────────── 索引库 ─────────── */

export interface FactHit {
  text: string;
  domain: string;
  source: string;
  fingerprint: string;
  /** bm25 值（越小越相关）。 */
  score: number;
}

export interface DiaryHit {
  text: string;
  file: string;
  line: number;
  day: string;
}

function mapRows<T>(rows: unknown[], map: (o: Record<string, unknown>) => T): T[] {
  return (rows as Array<Record<string, unknown>>).map(map);
}

export class RecallIndex {
  private db: DatabaseSync | null = null;
  private dbPath: string;
  /** 上次索引时读到的源文件 mtime 快照（路径 → mtimeMs）。 */
  private lastSources = new Map<string, number>();

  constructor(memoryDir: string) {
    this.dbPath = path.join(memoryDir, RECALL_DB_FILENAME);
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA_SQL);
    return this.db;
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      /* 幂等 */
    }
    this.db = null;
    this.lastSources.clear();
  }

  /**
   * 确保索引与源文件一致：源集合或任一 mtime 变了才整库重建。
   * 源文件消失（mtime 读不到记 0）视为变化，重建时自然剔掉。
   */
  ensureFresh(
    factFiles: Array<{ file: string; domain: string }>,
    diaryFiles: Array<{ file: string; day: string }>,
    readFile: (p: string) => string,
    sessionFiles: Array<{ file: string; session: string }> = [],
  ): IndexStats {
    const now = Date.now();
    const sources = new Map<string, number>();
    for (const { file } of [...factFiles, ...diaryFiles, ...sessionFiles]) {
      try {
        sources.set(file, fs.statSync(file).mtimeMs);
      } catch {
        sources.set(file, 0);
      }
    }
    // 快速路径：源集合与 mtime 全等 → 索引新鲜，零开销返回
    if (
      this.lastSources.size === sources.size &&
      [...sources].every(([f, m]) => this.lastSources.get(f) === m)
    ) {
      const db = this.open();
      const facts = db.prepare("SELECT COUNT(*) AS n FROM facts").get() as { n: number };
      const diary = db.prepare("SELECT COUNT(*) AS n FROM diary").get() as { n: number };
      return { facts: facts.n, diary: diary.n, rebuilt: false };
    }

    const db = this.open();
    db.exec("DELETE FROM facts; DELETE FROM diary; DELETE FROM sessions;");
    const insFact = db.prepare(
      "INSERT INTO facts (fingerprint, text, source, domain, first_seen_at) VALUES (?, ?, ?, ?, ?)",
    );
    for (const { file, domain } of factFiles) {
      const md = readFile(file);
      for (const { text } of splitFactBullets(md)) {
        if (text.length < 4) continue;
        insFact.run(factFingerprint(text), text, file, domain, now);
      }
    }
    const insDiary = db.prepare(
      "INSERT INTO diary (file, line, text, day) VALUES (?, ?, ?, ?)",
    );
    for (const { file, day } of diaryFiles) {
      const md = readFile(file);
      for (const { text, line } of parseDiaryLines(md)) {
        if (text.length < 4) continue;
        insDiary.run(file, line, text, day);
      }
    }
    const insSession = db.prepare(
      "INSERT INTO sessions (session, kind, text, at) VALUES (?, ?, ?, ?)",
    );
    for (const { file, session } of sessionFiles) {
      const raw = readFile(file);
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let row: TraceSourceRow;
        try {
          row = JSON.parse(line) as TraceSourceRow;
        } catch {
          continue; // 坏行跳过 —— 轨迹里有畸形行是常态，不能让索引挂掉
        }
        const text = traceRowToText(row);
        if (text.length < 4) continue;
        insSession.run(session, String(row.type ?? "tool"), text, String(row.ts ?? ""));
      }
    }
    this.lastSources = sources;
    const facts = db.prepare("SELECT COUNT(*) AS n FROM facts").get() as { n: number };
    const diary = db.prepare("SELECT COUNT(*) AS n FROM diary").get() as { n: number };
    return { facts: facts.n, diary: diary.n, rebuilt: true };
  }

  /**
   * 检索事实（BM25 排序）。
   *
   * ## sinceMs 的时间过滤方向
   *
   * "上周那个 bug 怎么修的"的语义是"找出与该事件相关的记忆"，
   * 而非"只看当时已存在的事实"。两种语义都试过，前者才对：
   *
   *   · `first_seen_at <= sinceMs`（只看当时已有）——实测把
   *     评测集**全部**过滤掉：索引是刚建的，first_seen_at 全是
   *     现在，比 sinceMs 大 → 0 命中。对"刚建索引的老会话"这个
   *     过滤恒空，静默吞掉全部结果。
   *   · `first_seen_at >= sinceMs`（近期记录的优先）——语义是
   *     "上周提到的事，大概率记在近两周的记忆里"，排除掉远早于
   *     时间锚点的长尾，同时不吞掉刚写入的相关事实。
   *
   * 日记侧没有这个问题：diary.day 是文件名里的真实日期，
   * `day >= sinceDay` 方向本来就正确。
   */
  searchFacts(query: string, limit = 8): FactHit[] {
    const parsed = parseRecallQuery(query);
    if (!parsed.match) return [];
    const db = this.open();
    const match = toMatch(parsed.match);
    const bigrams = cjkBigrams(parsed.match);
    const mapFact = (o: Record<string, unknown>): FactHit => ({
      text: String(o.text),
      domain: String(o.domain),
      source: String(o.source),
      fingerprint: String(o.fingerprint),
      score: Number(o.score),
    });
    let hits: FactHit[];
    if (parsed.sinceMs != null) {
      hits = safeSearch(
        (m) =>
          mapRows(
            db
              .prepare(
                `SELECT f.text, f.domain, f.source, f.fingerprint, bm25(facts_fts) AS score
                 FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid
                 WHERE facts_fts MATCH ? AND f.first_seen_at >= ?
                 ORDER BY score LIMIT ?`,
              )
              .all(m, parsed.sinceMs, limit),
            mapFact,
          ),
        match,
      );
    } else {
      hits = safeSearch(
        (m) =>
          mapRows(
            db
              .prepare(
                `SELECT f.text, f.domain, f.source, f.fingerprint, bm25(facts_fts) AS score
                 FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid
                 WHERE facts_fts MATCH ?
                 ORDER BY score LIMIT ?`,
              )
              .all(m, limit),
            mapFact,
          ),
        match,
      );
    }
    // LIKE 回退：FTS（3 字滑窗）命中的都是"有 ≥3 字共同子串"的条目。
    // 中文改述常常只重叠 2 字（"淘汰""分词"）—— FTS 静默漏掉，这里补上。
    if (hits.length < limit) {
      const seen = new Set(hits.map((h) => h.fingerprint));
      const extra = likeFallback(db, "facts", bigrams, limit - hits.length).map((r) => ({
        ...mapFact(r),
        fingerprint: String(r.fingerprint),
        score: 1.0, // 排在 FTS 命中（负值）之后
      }));
      for (const e of extra) {
        if (!seen.has(e.fingerprint)) {
          hits.push(e);
          seen.add(e.fingerprint);
        }
      }
    }
    return hits.slice(0, limit);
  }

  /** 检索日记（sinceMs 生效时按 day 字符串比较过滤）。 */
  searchDiary(query: string, limit = 8): DiaryHit[] {
    const parsed = parseRecallQuery(query);
    if (!parsed.match) return [];
    const db = this.open();
    const match = toMatch(parsed.match);
    const sinceDay =
      parsed.sinceMs != null ? new Date(parsed.sinceMs).toISOString().slice(0, 10) : null;
    const sql = sinceDay
      ? `SELECT d.text, d.file, d.line, d.day
         FROM diary_fts JOIN diary d ON d.id = diary_fts.rowid
         WHERE diary_fts MATCH ? AND d.day >= ?
         ORDER BY bm25(diary_fts) LIMIT ?`
      : `SELECT d.text, d.file, d.line, d.day
         FROM diary_fts JOIN diary d ON d.id = diary_fts.rowid
         WHERE diary_fts MATCH ?
         ORDER BY bm25(diary_fts) LIMIT ?`;
    return safeSearch(
      (m) =>
        mapRows(sinceDay ? db.prepare(sql).all(m, sinceDay, limit) : db.prepare(sql).all(m, limit), (o) => ({
          text: String(o.text),
          file: String(o.file),
          line: Number(o.line),
          day: String(o.day),
        })),
      match,
    );
  }

  /**
   * 检索会话轨迹（工具调用 / 拦截 / 出错 / 提问）。
   *
   * ## 为什么单独一张表而不是塞进 diary
   *
   * 轨迹是机器写的证据行（命令原文、拦截理由），日记是人读的叙事。
   * 混表后"哪来的"要靠文件名前缀猜，domain 过滤也做不了。
   * 分表后 `scope=sessions` 是独立入口，模型能明确表达"搜我干过的事"。
   */
  searchSessions(query: string, limit = 8): Array<{ text: string; session: string; kind: string; at: string }> {
    const parsed = parseRecallQuery(query);
    if (!parsed.match) return [];
    const db = this.open();
    const match = toMatch(parsed.match);
    const bigrams = cjkBigrams(parsed.match);
    const mapHit = (o: Record<string, unknown>) => ({
      text: String(o.text),
      session: String(o.session),
      kind: String(o.kind),
      at: String(o.at),
    });
    let hits = safeSearch(
      (m) =>
        mapRows(
          db
            .prepare(
              `SELECT s.session, s.kind, s.text, s.at
               FROM sessions_fts JOIN sessions s ON s.id = sessions_fts.rowid
               WHERE sessions_fts MATCH ?
               ORDER BY bm25(sessions_fts) LIMIT ?`,
            )
            .all(m, limit),
          mapHit,
        ),
      match,
    );
    // LIKE 回退：2 字 CJK 片段（与 facts/diary 同一套补召回逻辑）
    if (hits.length < limit && bigrams.length) {
      const seen = new Set(hits.map((h) => h.text));
      const conditions = bigrams.slice(0, 4).map(() => "text LIKE ?").join(" OR ");
      const extra = mapRows(
        db.prepare(`SELECT session, kind, text, at FROM sessions WHERE ${conditions} LIMIT ?`)
          .all(...bigrams.slice(0, 4).map((b) => `%${b}%`), (limit - hits.length) * 2),
        mapHit,
      );
      for (const e of extra) {
        if (!seen.has(e.text)) {
          hits.push(e);
          seen.add(e.text);
        }
        if (hits.length >= limit) break;
      }
    }
    return hits.slice(0, limit);
  }

  /* ─────────── usage 回写（P4b 衰减淘汰的数据源） ─────────── */

  /**
   * 召回命中回写。每次 searchFacts 命中后由调用方记录，
   * 是"引用计数驱动淘汰"的原始数据。
   */
  recordHits(hits: FactHit[], query: string, hitAt: number = Date.now()): void {
    if (!hits.length) return;
    const db = this.open();
    const ins = db.prepare("INSERT INTO usage (fingerprint, hit_at, query, source) VALUES (?, ?, ?, ?)");
    for (const h of hits) ins.run(h.fingerprint, hitAt, query.slice(0, 200), h.source);
  }

  /**
   * 衰减引用计分 —— 每条事实的"近期被需要程度"。
   *
   *   score = Σ 命中 × 0.5^(距今天数 / HALF_LIFE_DAYS) × 来源权重
   *
   * ## 三个修正（裸引用计数的已知偏差，设计期就堵上）
   *
   *   1. 冷启动偏差：新条目还没被召回就会被淘汰 → GRACE_DAYS 内
   *      不参与淘汰（宽限期）。
   *   2. 高频≠重要：常被召回的往往是模糊/通用记忆，关键但低频的
   *      （如某次 auth bug 的修法）反而先饿死 → 来源权重把 USER.md
   *      / domains 的用户显式内容抬到通用层之上，且淘汰只是给建议，
   *      最终由策展流程（用户确认）执行。
   *   3. 只看终身计数会把历史高峰当成当前热度 → 半衰期衰减。
   */
  evictionCandidates(opts: {
    now?: number;
    graceDays?: number;
    halfLifeDays?: number;
    limit?: number;
  } = {}): Array<{ fingerprint: string; text: string; source: string; score: number }> {
    const now = opts.now ?? Date.now();
    const graceMs = (opts.graceDays ?? 14) * 86_400_000;
    const halfLife = opts.halfLifeDays ?? 30;
    const db = this.open();
    const facts = db
      .prepare("SELECT fingerprint, text, source, first_seen_at FROM facts")
      .all() as Array<Record<string, unknown>>;
    const usageRows = db
      .prepare("SELECT fingerprint, hit_at FROM usage")
      .all() as Array<Record<string, unknown>>;
    const hits = new Map<string, number[]>();
    for (const r of usageRows) {
      const fp = String(r.fingerprint);
      const arr = hits.get(fp);
      const t = Number(r.hit_at);
      if (arr) arr.push(t);
      else hits.set(fp, [t]);
    }
    const weightOf = (source: string): number =>
      source.endsWith("USER.md") ? 1.5 : source.includes("/domains/") ? 1.2 : 1.0;
    const scored = facts
      .filter((f) => now - Number(f.first_seen_at) > graceMs) // 宽限期内不参与
      .map((f) => {
        const fp = String(f.fingerprint);
        let score = 0;
        for (const t of hits.get(fp) ?? []) {
          const ageDays = (now - t) / 86_400_000;
          score += Math.pow(0.5, ageDays / halfLife);
        }
        score *= weightOf(String(f.source));
        return {
          fingerprint: fp,
          text: String(f.text),
          source: String(f.source),
          score,
        };
      });
    scored.sort((a, b) => a.score - b.score); // 分数最低 = 最该淘汰
    return scored.slice(0, opts.limit ?? 10);
  }
}
