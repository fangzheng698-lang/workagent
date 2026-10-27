/**
 * 子任务结果回传的摘要化 —— 把 worker 的长输出压成有界预算的蒸馏结论。
 *
 * ## 为什么必须有这一层（外部证据）
 *
 * Anthropic《Effective context engineering for AI agents》明确写了这个模式：
 *
 *   "Each subagent might explore extensively, using tens of thousands of tokens
 *    or more, but returns only a condensed, distilled summary of its work
 *    (often 1,000-2,000 tokens)."
 *
 * Codex 官方 subagents 文档同样把它列为子代理工作流的首要收益：
 *
 *   "Return summaries from subagents instead of raw intermediate output."
 *   并指出污染后果是 context pollution（有用信息被噪声埋掉）
 *   与 context rot（会话越长质量越低）。
 *
 * 所以"回传原始 output"不是"多花点 token"，而是**让主会话随任务数线性劣化**：
 * N 个 worker 各回 5000 字，主会话一次多 1.5 万字，且这些字是探索过程
 * 而非结论 —— 主模型要在噪声里重新找重点。
 *
 * ## 三条设计原则
 *
 * 1. **保结论，弃过程**。worker 的试错、读过的文件、失败的命令都不带回。
 *    带回的是：做成了什么、产物在哪、有什么风险、还差什么。
 *
 * 2. **有界而非截断**。单纯 `slice(0, N)` 会把结论砍在句子中间，而且
 *    砍掉往往正是最关键的尾部（结论常在最后）。这里按**结构**压缩：
 *    先抽要点行，再按预算拼装，超预算时优先保留首尾。
 *
 * 3. **原文不丢，落盘可查**。摘要不是销毁。完整输出写到
 *    `.cerebro/agent-outputs/<traceId>/<worker>.md`，摘要里给出路径——
 *    用户想看细节能点开，主模型需要时能 read。这与 Codex 的
 *    "artifacts 给路径不给正文"一致。
 *
 * ## 为什么不用 LLM 做摘要
 *
 * 用一次模型调用压另一段模型输出，成本与延迟都要翻倍，而且**第二次
 * 摘要会引入幻觉**（摘要模型可能"补全"它以为该有的结论）。这里的目标
 * 是"减 token 不改变事实"，机械抽取比语义重写更安全。
 * 真要做语义摘要，应该由 worker 自己在交活时产出（prompt 里已经要求
 * 它按验收标准自检）—— 那才是第一手，不是转述。
 */

/** 单个子任务回传给主会话的预算（字符）。 */
export const SUMMARY_BUDGET_CHARS = 1200;

/**
 * 整体预算（字符）—— 所有子任务合计的上限。
 *
 * 为什么要有第二层上限：单条 1200 看似安全，但 8 个 worker 就是 9600 字，
 * 一次多出 3000+ tokens。Anthropic 给的参考值是每份摘要 1k-2k tokens，
 * 且明确警告"多个子代理各回详细结果会消耗显著上下文"。
 * 所以先按条压，再按总量摊。
 */
export const TOTAL_BUDGET_CHARS = 6000;

export interface SummarizeInput {
  /** 子任务标题。 */
  title: string;
  ok: boolean;
  /** worker 的原始输出（可能很长）。 */
  output?: string;
  /** 失败原因。 */
  error?: string;
  /** 产出物相对路径。 */
  artifacts?: string[];
  /** 落盘的完整输出版本（若已写文件，给相对路径）。 */
  fullOutputPath?: string;
  /** 该条可分到的预算（由 pickBudgets 计算）。 */
  budget?: number;
}

/**
 * 从长文本里抽"结论型"行。
 *
 * ## 判据为什么是这些
 *
 * 实测观察（`verify-agent-boundary-e2e` 等真实跑）：worker 的最终回复
 * 通常是"几段说明 + 少数几行带结构标记的结论"。结论行的共同特征是：
 *   · 已经是列表项（`-`、`1.`、`*`）—— 模型自己认为这是要点
 *   · 含结论动词（完成/生成/发现/结论/风险/失败/缺少）
 *   · 含产物路径（`.md` `.json` 等）—— 这些是主会话真正要用到的
 *
 * 标题行（`#`）不抽：它们是骨架，抽了反而占预算且无信息量。
 */
export function extractKeyLines(text: string, limit = 8): string[] {
  const lines = text.split("\n");
  const scored: Array<{ line: string; score: number; at: number }> = [];

  const conclusionVerbs = /(完成|生成|已写|写入|落盘|发现|结论|建议|风险|注意|失败|缺少|无法|确认|验证)/;
  const artifactExt = /\.(md|txt|json|csv|tsv|html|ya?ml|log|pdf|xlsx?|docx?|py|ts|js|go|rs)\b/i;

  /** 已作为"表头+分隔行"成对消费的下标，避免分隔行被二次判成表头。 */
  const consumed = new Set<number>();

  for (let i = 0; i < lines.length; i += 1) {
    if (consumed.has(i)) continue;
    const raw = lines[i];
    const line = raw.trim();
    if (line === "") continue;
    /* 标题行是骨架，不占预算。 */
    if (/^#{1,6}\s/.test(line)) continue;
    /* 代码围栏内的行不抽：压成摘要会失真，原文落盘可查。 */
    if (/^```/.test(line)) continue;

    /**
     * Markdown 表格行单独处理 —— 抽出来的行必须有表头才有意义。
     *
     * ## 实测撞到的问题（2026-10-28）
     *
     * worker 常把自检结果写成表格：
     *   | 要求 | 状态 |
     *   | --- | --- |
     *   | 文件真实写入 out/x.md | ✅ write 成功 |
     *
     * 旧逻辑把数据行抽成要点，**却把表头和分隔行当噪声丢掉**，
     * 摘要在主会话里变成一堆 `| 文件真实写入… | ✅ |`，
     * 读者根本不知道这两列是什么。压缩不是只减字符，还要保可读。
     *
     * ## 为什么用 consumed 而不是 i += 1
     *
     * 第一版在表头分支里 `i += 1` 跳过分隔行，但外层是 for 循环，
     * 同一次迭代里跳过后，分隔行仍会作为**下一个表头候选**被评估
     * （它的下一行是数据行，不匹配 isHeader，于是落进数据行分支），
     * 结果分隔行以"数据行"身份入列、表头反而在截断时被挤掉。
     * 用 consumed 集合显式标记已消费，语义清楚且不会被循环语义坑。
     */
    if (/^\|/.test(line)) {
      /* 分隔行（|---|---|）无信息量 —— 它只在跟随表头时才有用。 */
      if (/^\|[\s:|-]+\|?$/.test(line)) continue;

      const nextLine = i + 1 < lines.length ? lines[i + 1].trim() : "";
      const isHeader = /^\|[\s:|-]+\|?$/.test(nextLine);

      if (isHeader) {
        /* 表头与分隔行**成组**入列，渲染才是表格。 */
        scored.push({ line, score: 6, at: i });
        scored.push({ line: nextLine, score: 6, at: i + 1 });
        consumed.add(i + 1);
        continue;
      }

      /**
       * 数据行：只有在表头被保留的前提下才有意义。
       * 先按普通要点记分，装配阶段再按"最近的表头是否入选"过滤。
       */
      scored.push({ line, score: 4, at: i });
      continue;
    }

    let score = 0;
    if (/^([-*+]|\d+[.)])\s/.test(line)) score += 3;   // 模型自认的要点
    if (conclusionVerbs.test(line)) score += 2;
    if (artifactExt.test(line)) score += 2;            // 提到产物
    if (/[:：]$/.test(line)) score += 1;                // 引导下文的行，信息密度低但保留
    if (line.length < 12) score -= 1;                  // 过短多半是过渡词

    if (score > 0) scored.push({ line, score, at: i });
  }

  /* 同分时保持原顺序（模型的行序通常就是重要性序）。 */
  const picked = scored
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, limit)
    .sort((a, b) => a.at - b.at);

  /**
   * 表格完整性守卫：若选了数据行但没选到它前面的表头，**把数据行丢掉**。
   * 留一行无表头的表格数据，比不留更糟 —— 读者无法解释它。
   *
   * ## 表头自己不受这道守卫约束（踩过的坑）
   *
   * 第一版对所有 `|` 开头的行都跑 `hasHeaderAbove`，于是**表头行把自己也
   * 判成"没有表头"从而被删掉**，只剩分隔行与数据行 —— 恰好是最坏的结果。
   * 表头是判定基准，不能拿它去满足"必须有表头"的条件。
   * 所以先识别"这一行是不是表头"，是则无条件保留。
   */
  const pickedIdx = new Set(picked.map((p) => p.at));

  /** 该下标是否为表头（下一行是分隔行即算）。 */
  const isHeaderAt = (at: number): boolean => {
    const next = at + 1 < lines.length ? lines[at + 1].trim() : "";
    return /^\|[\s:|-]+\|?$/.test(next);
  };

  const hasHeaderAbove = (at: number): boolean => {
    for (let i = at - 1; i >= 0; i -= 1) {
      const l = lines[i].trim();
      if (/^\|[\s:|-]+\|?$/.test(l)) continue;      // 分隔行
      if (/^\|/.test(l)) return pickedIdx.has(i);   // 找到表头，看它是否入选
      if (l === "") continue;
      return false;                                  // 出了表格区域
    }
    return false;
  };

  return picked
    .filter((p) => {
      if (!/^\|/.test(p.line)) return true;            // 非表格
      if (isHeaderAt(p.at)) return true;               // ★ 表头无条件保留
      if (/^\|[\s:|-]+\|?$/.test(p.line)) return true; // 分隔行跟随表头
      return hasHeaderAbove(p.at);                     // 数据行必须有表头
    })
    .map((s) => s.line);
}

/**
 * 按预算拼装一段有界摘要。
 *
 * 超预算时的取舍顺序（哪段先被牺牲）：
 *   1. 关键行之间的过渡 —— 直接省略，不留 "..."
 *   2. 关键行本身从尾部砍，但**首行永远保留**（通常是"做完了什么"）
 *   3. 还不够就退化为"首行 + 一句说明 + 路径"，绝不留半句
 */
export function buildSummaryText(input: SummarizeInput, budget = SUMMARY_BUDGET_CHARS): string {
  const head = `**${input.title}**${input.ok ? "" : "（失败）"}`;

  if (!input.ok) {
    /* 失败：错误原因是唯一有价值的，必须完整给（要可行动）。 */
    const err = clip(input.error ?? "未说明原因", budget - head.length - 40);
    return `${head}\n${err}`;
  }

  const output = (input.output ?? "").trim();
  const keys = extractKeyLines(output);

  const tail: string[] = [];
  if (input.artifacts?.length) tail.push(`产物：${input.artifacts.join(", ")}`);
  if (input.fullOutputPath) tail.push(`全文：${input.fullOutputPath}`);
  const tailText = tail.length ? `\n${tail.join("；")}` : "";

  /* 短输出直接整段用 —— 压缩有成本，没必要为省几字丢掉脉络。 */
  if (output.length <= budget - head.length - tailText.length - 2) {
    return `${head}\n${output}${tailText}`;
  }

  const room = budget - head.length - tailText.length - 2;
  if (keys.length === 0) {
    /* 抽不出结构 → 保留首尾各一段（结论常在尾部）。 */
    const part = Math.max(80, Math.floor(room / 2) - 6);
    return `${head}\n${clip(output.slice(0, part), part)}\n…\n${clip(output.slice(-part), part)}${tailText}`;
  }

  let used = 0;
  const kept: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const line = keys[i];
    const cost = line.length + 1;
    if (used + cost > room) {
      /* 首行必须留 —— 哪怕它超预算也要留，其余舍弃。 */
      if (i === 0) {
        kept.push(clip(line, room));
        used = room;
      }
      break;
    }
    kept.push(line);
    used += cost;
  }

  const omitted = keys.length - kept.length;
  const more = omitted > 0 ? `\n（另有 ${omitted} 条要点，见全文）` : "";
  return `${head}\n${kept.join("\n")}${more}${tailText}`;
}

/** 截断到 n 字符，尽量在标点/空格处断开（不留半句）。 */
function clip(text: string, n: number): string {
  if (n <= 0) return "";
  if (text.length <= n) return text;
  const cut = text.slice(0, n);
  const lastStop = Math.max(
    cut.lastIndexOf("。"), cut.lastIndexOf("；"), cut.lastIndexOf("\n"),
    cut.lastIndexOf(". "), cut.lastIndexOf("，"),
  );
  /* 断点太靠前（<60%）说明这半句太长，宁可硬切也不留一大截空白。 */
  if (lastStop > n * 0.6) return `${cut.slice(0, lastStop + 1)}…`;
  return `${cut}…`;
}

/**
 * 把总预算摊给各条摘要。
 *
 * ## 分配规则
 *
 * 不给"平均分" —— 一个失败的任务只需要一行错误，而成功的复杂任务
 * 值得更多空间。所以：
 *   · 失败条先拿固定小额（错误原因很短）
 *   · 剩余预算按**输出长度**比例分给成功条，但单条封顶 SUMMARY_BUDGET_CHARS
 *
 * 这样 8 个 worker 全成功时总量接近 TOTAL_BUDGET_CHARS，
 * 而 1 个 worker 时不会浪费剩余预算（它也拿不到超过单条上限）。
 */
export function pickBudgets(items: Array<{ ok: boolean; output?: string }>): number[] {
  const FAIL_BUDGET = 300;
  const failCount = items.filter((i) => !i.ok).length;
  let remain = TOTAL_BUDGET_CHARS - failCount * FAIL_BUDGET;

  const okItems = items.filter((i) => i.ok);
  const totalLen = okItems.reduce((s, i) => s + (i.output?.length ?? 0), 0);

  const budgets: number[] = [];
  for (const it of items) {
    if (!it.ok) {
      budgets.push(FAIL_BUDGET);
      continue;
    }
    if (okItems.length === 0) {
      budgets.push(SUMMARY_BUDGET_CHARS);
      continue;
    }
    const share = totalLen > 0
      ? Math.floor((remain * (it.output?.length ?? 0)) / totalLen)
      : Math.floor(remain / okItems.length);
    budgets.push(Math.max(200, Math.min(SUMMARY_BUDGET_CHARS, share)));
  }
  return budgets;
}
