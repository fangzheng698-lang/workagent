/**
 * 压缩后重读策略 —— 决定「压完了该把哪些文件取回来」。
 *
 * ## 为什么需要（问题的准确形态）
 *
 * Pi 的压缩摘要会在正文里附 `<read-files>` / `<modified-files>` 清单，
 * 也就是**模型知道读过哪些文件**。但清单只有路径，没有内容 ——
 * 压缩后模型看到的是「改过 a.ts」，却不知道 a.ts 现在长什么样。
 * 于是它要么凭记忆改（可能改在早已变化的代码上），要么重新 read 一遍
 * （多花一轮工具调用，且要自己判断读哪个）。
 *
 * Anthropic 的 Claude Code 对此的做法是：压缩后自动重读最近修改过的
 * 最多 5 个文件。这里对齐那个思路，但**必须先解决它的副作用**（见下）。
 *
 * ## 为什么不能"清单里有就全读"（本机实测数据）
 *
 * 拿真实 trace 统计被读写过的文件：中位 12KB、均值 22KB、最大 61KB。
 * 若把一次压缩涉及的文件全重读，合计约 **33k token** —— 比压缩省下来的
 * 还多。压缩腾出空间、重读又填回去，等于白压。
 *
 * 所以这里的核心是**预算优先于完整**：
 *   · 硬上限（默认 8k token）：超出就停，不因为"该读"而突破；
 *   · 单文件上限（默认 4k）：大文件读一部分没有意义（看到的不是全文，
 *     反而更容易误判），直接跳过并在结果里说明；
 *   · 按"最可能需要"排序：modified > read，且修改时间新的优先。
 *
 * ## 为什么宁可不读，也不读半个文件
 *
 * 这与记忆预算那边同一条原则：注入半截内容比不注入更危险 ——
 * 模型会基于残缺内容下结论，且不自知。所以超限的处理是**整条跳过**，
 * 而不是截断。跳过的文件在返回结果里明确列出，让上层能如实告知。
 */

/** 一个候选文件。 */
export interface RecallCandidate {
  /** 绝对路径（或工作区相对路径，原样保留）。 */
  path: string;
  /** 被修改过（write/edit）还是只读过（read）。修改过的优先级更高。 */
  modified: boolean;
  /** 文件字节数（拿不到时给 null，此时按"可能很大"处理）。 */
  bytes?: number | null;
  /** 最后修改时间（ISO 或毫秒），用于同类内排序。 */
  mtimeMs?: number | null;
}

/** 预算与筛选参数。 */
export interface RecallOptions {
  /** 总 token 预算（默认 8000）。 */
  budgetTokens?: number;
  /** 单文件 token 上限（默认 4000）。 */
  perFileTokens?: number;
  /** 最多读几个文件（默认 5，对齐 Claude Code）。 */
  maxFiles?: number;
}

export const DEFAULT_RECALL_OPTIONS: Required<RecallOptions> = {
  budgetTokens: 8_000,
  perFileTokens: 4_000,
  maxFiles: 5,
};

/**
 * 字节 → token 的估算。
 *
 * 用 `bytes / 4` 而不是字符数：这里拿到的就是文件字节数（不用读内容，
 * 一个 stat 就够）。对英文为主的源码这是准的；对中文它会**低估**
 * （UTF-8 中文 3 字节/字，而 token 密度更高）。所以预算判断上再留
 * 一道保守余量 —— 见 estimateAwareTokens。
 */
export function bytesToTokens(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 4);
}

/**
 * 保守的 token 估算：按"中文占比可能不低"再上调。
 *
 * 为什么不用简单的 bytes/4：UTF-8 中文是 3 字节/字，而 1 个中文字大约
 * 0.6~1 个 token，所以 3 字节 → 约 1 token，即**bytes/3** 更接近中文。
 * 取 bytes/3 作为上限估计，宁可少读一个文件，也不要在中文大文件上
 * 把预算打穿（打穿的后果是重读把压缩效果抵消掉）。
 */
export function conservativeTokens(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 3);
}

/** 筛选结果。 */
export interface RecallPlan {
  /** 要读的文件（按优先级排好，直接按序读即可）。 */
  picked: RecallCandidate[];
  /** 被跳过的文件及原因（必须如实上报，不能静默丢弃）。 */
  skipped: Array<{ path: string; reason: string }>;
  /** 预计占用 token（保守估计）。 */
  estimatedTokens: number;
  /** 预算上限。 */
  budgetTokens: number;
  /** 一句话摘要，用于界面/日志。 */
  summary: string;
}

/**
 * 排出重读计划。
 *
 * 排序规则（越靠前越可能马上要用）：
 *   1. 修改过的优先于只读过的 —— 改过的文件后续还要接着改；
 *   2. 同类内按 mtime 新→旧 —— 最近动过的才是当前工作对象；
 *   3. 拿不到 mtime 时保持原顺序（稳定，不制造随机性）。
 *
 * 超预算的处理是**整条跳过**并记录原因，绝不截断文件内容
 * （半截内容比没有更危险，见文件头注释）。
 */
export function planFileRecall(
  candidates: RecallCandidate[],
  opts?: RecallOptions,
): RecallPlan {
  const o = { ...DEFAULT_RECALL_OPTIONS, ...(opts ?? {}) };
  /** 非法预算按"不限制"处理：宁可多读，也不要静默变成不读。 */
  const budget = Number.isFinite(o.budgetTokens) && o.budgetTokens > 0 ? o.budgetTokens : Number.POSITIVE_INFINITY;
  const perFile = Number.isFinite(o.perFileTokens) && o.perFileTokens > 0 ? o.perFileTokens : Number.POSITIVE_INFINITY;
  const maxFiles = Number.isFinite(o.maxFiles) && o.maxFiles > 0 ? o.maxFiles : Number.POSITIVE_INFINITY;

  const skipped: Array<{ path: string; reason: string }> = [];
  /** 去重时按路径合并，保留**更强**的标记。 */
  const byPath = new Map<string, RecallCandidate>();
  /** 保持首次出现顺序（Map 迭代序 = 插入序，稳定）。 */
  const order: string[] = [];

  for (const c of candidates ?? []) {
    const p = String(c?.path ?? "").trim();
    if (!p) {
      skipped.push({ path: "", reason: "路径为空，无法重读" });
      continue;
    }
    const prev = byPath.get(p);
    if (!prev) {
      byPath.set(p, { ...c, path: p });
      order.push(p);
      continue;
    }
    /**
     * 同一路径可能同时出现在 readFiles 与 modifiedFiles。
     *
     * 必须**合并成一条**并保留更强的标记（modified=true），否则：
     *   · 读两遍白占预算；
     *   · 若先遇到 read 版本，会把它当"只读过"排在后面，
     *     而它恰恰是刚改过、最该优先重读的文件。
     */
    byPath.set(p, {
      ...prev,
      modified: prev.modified || Boolean(c.modified),
      bytes: typeof c.bytes === "number" ? c.bytes : prev.bytes,
      mtimeMs:
        typeof c.mtimeMs === "number" && (typeof prev.mtimeMs !== "number" || c.mtimeMs > prev.mtimeMs)
          ? c.mtimeMs
          : prev.mtimeMs,
    });
  }
  const cleaned = order.map((p) => byPath.get(p)!).filter(Boolean);

  /* 排序：modified 优先，其次 mtime 新→旧，最后保持原序。 */
  const ordered = cleaned
    .map((c, i) => ({ c, i }))
    .sort((a, b) => {
      if (a.c.modified !== b.c.modified) return a.c.modified ? -1 : 1;
      const am = typeof a.c.mtimeMs === "number" ? a.c.mtimeMs : -1;
      const bm = typeof b.c.mtimeMs === "number" ? b.c.mtimeMs : -1;
      if (am !== bm) return bm - am;
      return a.i - b.i;
    })
    .map((x) => x.c);

  const picked: RecallCandidate[] = [];
  let used = 0;
  for (const c of ordered) {
    if (picked.length >= maxFiles) {
      skipped.push({ path: c.path, reason: `已达文件数上限（${maxFiles} 个）` });
      continue;
    }
    /** 拿不到大小时按"大概率超单文件上限"处理：不猜它有内容，宁可漏读。 */
    const bytes = typeof c.bytes === "number" && Number.isFinite(c.bytes) ? c.bytes : null;
    if (bytes === null) {
      skipped.push({ path: c.path, reason: "取不到文件大小，跳过以免打穿预算" });
      continue;
    }
    if (bytes === 0) {
      skipped.push({ path: c.path, reason: "文件为空或已不存在" });
      continue;
    }
    const cost = conservativeTokens(bytes);
    if (cost > perFile) {
      skipped.push({
        path: c.path,
        reason: `单文件约 ${cost} tok，超过单文件上限 ${perFile} tok（读一部分会误导，故跳过）`,
      });
      continue;
    }
    if (used + cost > budget) {
      skipped.push({
        path: c.path,
        reason: `总预算不足（已用 ${used} + 需 ${cost} > ${budget} tok）`,
      });
      continue;
    }
    picked.push(c);
    used += cost;
  }

  const summary =
    picked.length === 0
      ? `不重读任何文件（候选 ${cleaned.length} 个，全部超限或不可用）`
      : `重读 ${picked.length} 个文件（约 ${used} tok / 预算 ${budget === Number.POSITIVE_INFINITY ? "不限" : budget}）` +
        (skipped.length > 0 ? `，跳过 ${skipped.length} 个` : "");

  return { picked, skipped, estimatedTokens: used, budgetTokens: budget, summary };
}
