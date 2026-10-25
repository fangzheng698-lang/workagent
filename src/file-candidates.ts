/**
 * `@` 文件候选的排序 —— 纯逻辑。
 *
 * ## 原来的问题：只过滤，不排序
 *
 * `files.filter(f => f.includes(q))` 保留了文件树的原始遍历顺序。
 * 后果很具体：
 *
 *   · 输入 `app` 时，`src/components/AppShell/index.tsx` 会排在
 *     `src/app.ts` 前面（目录先被遍历到）
 *   · 输入 `chat` 时，用户想要的 `ChatPage.tsx` 可能排到第 40 位，
 *     而候选面板只显示前面若干条 —— 等于"能搜到但看不到"
 *
 * ## 排序判据（按优先级）
 *
 * 1. **文件名命中 > 路径命中**：用户记得的多半是文件名
 * 2. **前缀命中 > 中间命中**：输入 `chat` 想要 `ChatPage` 而不是 `MyChat`
 * 3. **路径短 > 路径长**：短路径更可能是主文件，深层的多是边角实现
 * 4. 保持字典序兜底，保证结果稳定（同样的输入每次顺序一致）
 *
 * ## 不做的两件事
 *
 * · 不做模糊匹配（`cp` 匹配 `ChatPage`）：在几百个文件里会产生大量
 *   意外命中，用户要靠翻找才能定位。子串匹配够用且可预测。
 * · 不区分大小写但**保留原始大小写**输出：用户需要看到真实路径。
 */

/** 候选排序结果。 */
export type RankedFile = {
  path: string;
  /** 文件名部分（最后一段）。 */
  base: string;
  /** 命中的是文件名还是路径。 */
  hitIn: "base" | "path";
  /** 是否前缀命中。 */
  prefix: boolean;
  score: number;
};

/** 取路径最后一段。 */
export function baseName(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i >= 0 ? p.slice(i + 1) : p;
}

/**
 * 计算单个文件对某个查询的得分。分数越高越靠前。
 *
 * ## 分数设计
 *
 * 用**量级分离**而不是精细加权：文件名命中 +1000，前缀再 +500，
 * 这样"文件名前缀命中"永远压过"路径中间命中"，不会因为路径短长
 * 把优先级搞乱。路径长度只做小幅惩罚（`-length/100`），仅在
 * 同级别命中之间起决胜作用。
 */
export function scoreFile(filePath: string, query: string): RankedFile | null {
  const q = query.toLowerCase();
  const path = filePath;
  const lower = path.toLowerCase();
  const base = baseName(path);
  const lowerBase = base.toLowerCase();

  if (!q) {
    return { path, base, hitIn: "path", prefix: false, score: -path.length / 100 };
  }

  const inBase = lowerBase.includes(q);
  const inPath = lower.includes(q);
  if (!inBase && !inPath) return null;

  const prefixBase = lowerBase.startsWith(q);
  const prefixPath = lower.startsWith(q);

  let score = 0;
  if (inBase) score += 1000;
  if (prefixBase) score += 500;
  else if (prefixPath) score += 200;
  /* 越短越靠前，但不改变量级 */
  score -= path.length / 100;

  return { path, base, hitIn: inBase ? "base" : "path", prefix: prefixBase || prefixPath, score };
}

/**
 * 排序候选。
 *
 * @param files 真实文件树扁平化后的路径列表
 * @param query `@` 后面的查询串（空串 = 显示全部，按路径长度升序）
 * @param limit 最多返回多少条（面板只显示这么多）
 */
export function rankFileCandidates(
  files: string[],
  query: string,
  limit = 60,
): RankedFile[] {
  const out: RankedFile[] = [];
  for (const f of files) {
    const r = scoreFile(f, query);
    if (r) out.push(r);
  }
  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    /* 同分按字典序，保证稳定（同样的输入顺序一致） */
    return a.path.localeCompare(b.path);
  });
  return out.slice(0, limit);
}

/**
 * 有没有"更多结果"被截掉。
 *
 * 面板上要显示"还有 N 个未列出" —— 静默截断会让用户以为工作区里
 * 只有这么几个文件。
 */
export function hiddenCandidateCount(files: string[], query: string, limit: number): number {
  let matched = 0;
  for (const f of files) {
    if (scoreFile(f, query)) matched += 1;
  }
  return Math.max(0, matched - limit);
}
