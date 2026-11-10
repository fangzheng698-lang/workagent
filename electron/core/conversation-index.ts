/**
 * 会话标题索引 —— 把「每次列举都重算标题」变成「读一次、之后查表」。
 *
 * ## 只缓存 title，preview 一律实时算
 *
 * 这是对齐 Claude Code 的结构后改的（它的 `sessions-index.json` 每条只存
 * `summary` + `fileMtime`，preview 不落盘）。理由不是"Claude 这么做所以对"，
 * 而是**缓存对象的更新频率决定了缓存有没有意义**：
 *
 *   title   —— 整个会话只有第一句用户消息能决定它。之后无论追加多少轮，
 *              title 都不变。这是**近乎不可变**的量，缓存命中率接近 100%。
 *   preview —— 每追加一条消息就变。缓存它的结果是"每次都在失效"，
 *              写库开销 + 失效判定开销 ≥ 省下的扫描开销，净收益为负。
 *
 * 第一版把两者一起缓存，实测冷 10ms / 热 9ms —— 差异在噪声里。原因就在这：
 * preview 每条消息都让指纹变，几乎永远不命中。
 *
 * ## 失效判定：四元组而非单个 mtime
 *
 * Claude 用单个 `fileMtime` 就够，因为它的 session 文件是"一轮一个"。
 * Cortex 的 session 是 append-only 的单个 jsonl，**同毫秒内追加**会让
 * mtime 不变而内容变了。所以这里必须带上 `size`：
 *
 *   最新 session 文件名 | size | mtime | 自定义标题签名
 *
 * 任一项变化即失效。判据与 `scanConversationTexts` 的实际输入完全对齐
 * ——它只读最新那个文件的首尾，所以这三项覆盖了它所有可能的输入变化。
 *
 * ## 为什么不做写入侧主动更新
 *
 * 往会话目录写盘的不止运行时一处（用户手改标题、备份还原、测试脚本），
 * 埋点漏一处就是永久脏数据，而且"漏了"没有任何信号。校验式失效多花的
 * 只是一次 statSync（微秒级），换来任何途径的改动都能自愈。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** 索引负责的部分：只有标题。preview 由调用方实时算。 */
export interface CachedTitle {
  title: string;
  /** 用户自定义标题时为 true —— 它来自另一份文件，失效判定要一并覆盖。 */
  titleCustom: boolean;
}

/**
 * 计算缓存指纹。任一成分变化即视为失效。
 *
 * 返回 `null` 表示"无法判定"（目录读不到）——调用方应走实时扫描，
 * 而不是写一条空记录：写空等于把一次瞬时故障永久固化。
 */
export function fingerprintOf(convDir: string): string | null {
  const sessionsDir = path.join(convDir, ".cerebro", "sessions");
  let files: string[];
  try {
    files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return null;
  }
  const latest = files.at(-1) ?? "";
  let size = 0;
  let mtime = 0;
  if (latest) {
    try {
      const st = fs.statSync(path.join(sessionsDir, latest));
      size = st.size;
      mtime = Math.floor(st.mtimeMs);
    } catch {
      return null;
    }
  }
  /*
   * 自定义标题存在独立文件里，它的改动也必须触发失效。
   *
   * ⚠️ 文件名是 `title.txt`，不是 `title.json` —— 第一版按 `.json` 判，
   * 而 `readCustomTitle` 读的是 `.txt`，于是"用户改名后标题不更新"：
   * 指纹没变、缓存命中、旧标题一直显示。这类错配只看一端永远发现不了。
   */
  let customSig = "0";
  try {
    const st = fs.statSync(path.join(convDir, ".cerebro", "title.txt"));
    customSig = `1:${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch {
    /* 没有自定义标题是常态 */
  }
  return `${latest}|${size}|${mtime}|${customSig}`;
}

export class ConversationTitleIndex {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    /*
     * WAL：多窗口（独立进程）同时列举时读不阻塞写。
     * 不开 WAL 时第二个窗口的读会被第一个的写锁挡住，症状是
     * "开两个窗口后侧栏偶发卡住"。
     */
    try {
      this.db.exec("PRAGMA journal_mode = WAL");
    } catch {
      /* 老版本 node:sqlite 不支持就退回默认 */
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conv_titles (
        conv_dir TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        title_custom INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
    this.dropLegacyPreviewColumn();
  }

  /**
   * 清掉第一版留下的表。
   *
   * 第一版表名 `conv_texts`、多一个 `preview` 列。留着它会让"升级后
   * preview 仍然停在旧值"——因为读路径已经换成实时算，但库里那份
   * 旧数据仍在被人手 grep / 导出 `/tmp` 时误当成现值。
   * 索引是纯缓存，删了立刻重建，没有任何数据价值。
   */
  private dropLegacyPreviewColumn(): void {
    try {
      this.db.exec("DROP TABLE IF EXISTS conv_texts");
    } catch {
      /* 老库没有这张表 */
    }
  }

  /**
   * 取一条缓存；未命中或指纹不符返回 null。
   *
   * 读失败一律当未命中（fail-open）：索引是加速层，坏了只该慢，不该错。
   */
  get(convDir: string, fingerprint: string): CachedTitle | null {
    try {
      const row = this.db
        .prepare("SELECT fingerprint, title, title_custom FROM conv_titles WHERE conv_dir = ?")
        .get(convDir) as { fingerprint?: string; title?: string; title_custom?: number } | undefined;
      if (!row) return null;
      if (row.fingerprint !== fingerprint) return null;
      return {
        title: String(row.title ?? ""),
        titleCustom: Number(row.title_custom ?? 0) === 1,
      };
    } catch {
      return null;
    }
  }

  put(convDir: string, fingerprint: string, value: CachedTitle): void {
    try {
      this.db
        .prepare(
          `INSERT INTO conv_titles (conv_dir, fingerprint, title, title_custom, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(conv_dir) DO UPDATE SET
             fingerprint = excluded.fingerprint,
             title = excluded.title,
             title_custom = excluded.title_custom,
             updated_at = excluded.updated_at`,
        )
        .run(convDir, fingerprint, value.title, value.titleCustom ? 1 : 0, Date.now());
    } catch {
      /* 写失败不阻断列举：下一轮重算即可 */
    }
  }

  /**
   * 清理已不存在的会话记录。
   *
   * 不做这件事的话库只增不减：删掉 500 条会话后库仍留着 500 行。
   * 按"存活集合"删除，而不是按时间 —— 会话可能几个月不动但仍有效。
   */
  pruneMissing(aliveDirs: Set<string>): void {
    try {
      const rows = this.db.prepare("SELECT conv_dir FROM conv_titles").all() as Array<{
        conv_dir: string;
      }>;
      const del = this.db.prepare("DELETE FROM conv_titles WHERE conv_dir = ?");
      for (const r of rows) {
        if (!aliveDirs.has(r.conv_dir)) del.run(r.conv_dir);
      }
    } catch {
      /* fail-open */
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* 已关闭 */
    }
  }
}

/**
 * 带索引的标题读取。
 *
 * `computeTitle` 只在未命中时调用（由调用方注入实时扫描，本模块无业务依赖）。
 * `computePreview` **每次都会调用** —— 它不缓存，见文件头说明。
 *
 * 两者分开传而不是让调用方合成一个函数，是为了让"谁被缓存、谁没被缓存"
 * 在签名上就一目了然：读代码的人不会误以为 preview 也被缓存了。
 */
export function readWithTitleIndex(
  index: ConversationTitleIndex | null,
  convDir: string,
  computeTitle: () => CachedTitle,
  computePreview: () => string,
): CachedTitle & { preview: string } {
  /* preview 永远实时算 —— 它每条消息都变，缓存净收益为负 */
  const preview = computePreview();
  if (!index) return { ...computeTitle(), preview };

  const fp = fingerprintOf(convDir);
  if (fp) {
    const hit = index.get(convDir, fp);
    if (hit) return { ...hit, preview };
  }
  const fresh = computeTitle();
  /* 指纹算不出来时不写库：避免把故障瞬间的空值固化成缓存 */
  if (fp) index.put(convDir, fp, fresh);
  return { ...fresh, preview };
}
