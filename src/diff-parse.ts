/**
 * 统一 diff 的解析 —— 纯函数、供渲染层使用。
 *
 * ## 主进程侧已经有 diff 了，为什么这里还要解析
 *
 * 主进程只负责把文本**取出来并按行数裁剪**（`electron/cerebro/diff-parse.ts`），
 * 它不关心怎么展示。渲染层的需求不一样：
 *
 * 1. **要能折叠**。一次改动 500 行全铺开会把对话顶走。
 * 2. **要能按"处"分块**。真实 diff 里"删 3 行加 3 行"是交错的，
 *    连着读要在 `-` 和 `+` 之间来回跳，看不出"这一块整体被替换了"。
 * 3. **要丢掉头部噪声**。`diff --git a/x b/x` / `index 3f2a..8b1c` /
 *    `--- a/x` / `+++ b/x` 四行对理解改动毫无帮助，却占掉开头。
 *
 * 所以按 **hunk**（`@@ -1,5 +1,7 @@`）分段 —— 那是 git 的原生结构，
 * 也是用户心智里的"这一处改动"。
 *
 * ## 一个刻意的取舍：不做语法高亮
 *
 * diff 的价值在"哪里变了"，不在"这段代码长什么样"。为了高亮要引入
 * 语法解析器 + 整段上下文，成本远高于收益。用颜色区分增删足够。
 */

/** 一行 diff 的类型。 */
export type DiffLineKind = "add" | "del" | "context";

export type DiffLine = {
  kind: DiffLineKind;
  /** 去掉前缀标记后的正文（`+foo` → `foo`）。 */
  text: string;
  /** 原文件行号（新增行没有旧行号）。 */
  oldNo?: number;
  /** 新文件行号（删除行没有新行号）。 */
  newNo?: number;
};

/** 一个 hunk。 */
export type DiffHunk = {
  /** `@@ -1,5 +1,7 @@` 原始头。 */
  header: string;
  /** header 里 @@ 之后的上下文提示（通常是所属函数签名）。 */
  context: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
};

/** 解析结果。 */
export type ParsedDiff = {
  /** 涉及的文件（从 `+++ b/path` 取）。 */
  files: string[];
  hunks: DiffHunk[];
  /** 原始总行数。 */
  totalLines: number;
};

/**
 * 解析统一 diff。
 *
 * 容错优先：格式不认识的行跳过而不是抛错 —— 这个函数的输入来自外部
 * 工具输出，格式不可控。渲染层崩掉比少显示一行严重得多。
 */
export function parseDiff(raw: string): ParsedDiff {
  const all = raw.split("\n");
  const files: string[] = [];
  const hunks: DiffHunk[] = [];
  let cur: DiffHunk | null = null;

  /* 行号游标：跟着 hunk 头初始化，逐行走 */
  let oldNo = 0;
  let newNo = 0;

  for (const line of all) {
    /* 文件头：`+++ b/src/foo.ts` 或 `+++ /dev/null` */
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim().replace(/^b\//, "");
      if (p && p !== "/dev/null") files.push(p);
      continue;
    }
    /* git 元信息行跳过 —— 不携带改动内容 */
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("new file mode") ||
      line.startsWith("deleted file mode") ||
      line.startsWith("old mode") ||
      line.startsWith("new mode") ||
      line.startsWith("similarity index") ||
      line.startsWith("rename ")
    ) {
      continue;
    }

    /* hunk 头：`@@ -oldStart,oldCount +newStart,newCount @@ context` */
    if (line.startsWith("@@")) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@\s*(.*)$/);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
        cur = { header: line, context: m[3] ?? "", oldStart: oldNo, newStart: newNo, lines: [] };
        hunks.push(cur);
      }
      continue;
    }

    if (!cur) continue;

    /**
     * `\ No newline at end of file` 是 git 的提示，不是内容行。
     * 显示出来会让用户以为真有一行叫这个名字。
     */
    if (line.startsWith("\\")) continue;

    if (line.startsWith("+")) {
      cur.lines.push({ kind: "add", text: line.slice(1), newNo });
      newNo += 1;
    } else if (line.startsWith("-")) {
      cur.lines.push({ kind: "del", text: line.slice(1), oldNo });
      oldNo += 1;
    } else if (line.startsWith(" ")) {
      cur.lines.push({ kind: "context", text: line.slice(1), oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    } else if (line === "") {
      /**
       * 空行在 diff 里通常是**上下文空行**（前缀被工具吃掉）。
       * 当成 context 处理，不丢 —— 丢了会让相邻改动看起来是连着的。
       *
       * 但**末尾那个空行**是 `split("\n")` 的产物（原文以换行结尾），
       * 不是真实内容。把它渲染成一行空白会让每次改动末尾都多出一行，
       * 用户会以为那里真有个空行。
       */
      cur.lines.push({ kind: "context", text: "", oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    }
  }

  /**
   * 去掉每个 hunk 末尾的空上下文行。
   *
   * 这是 `split("\n")` 的产物（原文以换行结尾），不是真实内容。
   * 渲染成一行空白会让每次改动末尾都多出一行，用户会以为那里真有空行。
   *
   * 只去末尾，不 trim 中间 —— 中间的空白行是真实的上下文。
   */
  for (const h of hunks) {
    while (h.lines.length > 0) {
      const last = h.lines[h.lines.length - 1];
      if (last.kind === "context" && last.text === "") h.lines.pop();
      else break;
    }
  }

  return { files, hunks: hunks.filter((h) => h.lines.length > 0), totalLines: all.length };
}

/**
 * 统计增删行数（与主进程 `extractDiffStat` 口径一致）。
 *
 * 保留这个函数是为了让 UI 能拿"解析结果"和"主进程给的 diffStat"
 * 对账：不一致说明解析漏了行，门禁据此能发现。
 */
export function countDiffLines(hunks: DiffHunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.kind === "add") added += 1;
      else if (l.kind === "del") removed += 1;
    }
  }
  return { added, removed };
}

/**
 * 判断一段 diff 是否值得展示。
 *
 * 全是上下文、没有增删的 hunk（只改了行尾符之类）展示出来是噪音：
 * 用户点了"查看改动"却看到一堆没变的内容，会以为功能坏了。
 * 所以这种情况直接不给入口。
 */
export function hasRealChanges(hunks: DiffHunk[]): boolean {
  return hunks.some((h) => h.lines.some((l) => l.kind !== "context"));
}

/**
 * 折叠态的一行摘要："+12 −3 · 2 处改动"。
 */
export function diffSummary(hunks: DiffHunk[]): { added: number; removed: number; hunks: number } {
  const c = countDiffLines(hunks);
  return { ...c, hunks: hunks.length };
}
