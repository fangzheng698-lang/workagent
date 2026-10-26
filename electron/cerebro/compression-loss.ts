/**
 * 压缩会丢失什么 —— 按 SDK 的真实规则计算，而不是凭感觉。
 *
 * ## 为什么需要这个模块
 *
 * 「压缩后会不会丢信息」这个问题有两个坏答案：
 *
 *   1. 「不会，摘要保留了关键信息」—— 这是模型的自述，不是证据。摘要
 *      必然丢东西（否则它就等于原文，压缩没意义）。
 *   2. 「会丢，保真度 87%」—— 编一个分数。摘要长度与信息量不成正比，
 *      给个数会让人过度信任：看到 87% 就以为没问题，而最关键的 13%
 *      可能正是被压掉的那部分。
 *
 * 所以这里只做**可核算的事**：把一次压缩涉及的文本分成三类，
 * 逐类算出字符量，让人看到「哪些字节会被逐字保留、哪些会经过摘要、
 * 哪些确定丢弃」。不判断信息价值，只报告信息流向。
 *
 * ## 三条口径直接来自 SDK 源码（2026-10-26 核实）
 *
 * 逐条对应 `dist/core/compaction/utils.js` 的 `serializeConversation`：
 *
 *   · `[User]: ...`            → 全文（contentText 只取 text 块）
 *   · `[Assistant]: ...`       → 全文（同上）
 *   · `[Assistant tool calls]` → 全部参数，`JSON.stringify` 后**不截断**
 *   · `[Tool result]: ...`     → `truncateForSummary(content, 2000)` ← **硬截断**
 *
 * 以及 `contentText()`（pi-ai/dist/utils/text.js）：
 *   `content.filter(block => block.type === "text")`
 *   → **thinking 块与 image 块根本不会进入摘要请求**
 *
 * ## 一个容易看漏的不对称
 *
 * `estimateTokens()` 对 assistant 消息**把 thinking 字符也算进占用**，
 * 所以 thinking 会推高 token 数、帮忙触发压缩；但 `serializeConversation`
 * **完全不发 thinking**。也就是说：thinking 占了额度，却从不被摘要看到。
 * 这会让人误以为「我的思考过程被总结了」，实际上一字未进。
 */

/** SDK 对单条工具结果的硬上限（`TOOL_RESULT_MAX_CHARS`）。 */
export const TOOL_RESULT_MAX_CHARS = 2_000;

/** 一条消息的文本构成（由调用方从真实会话抽出来）。 */
export interface MessageContentStats {
  /** user / assistant 正文文本字符数。 */
  textChars: number;
  /** thinking 块字符数（**不进摘要**，但计入 token 占用）。 */
  thinkingChars: number;
  /** 工具调用参数的 JSON 字符数（全量进摘要）。 */
  toolCallChars: number;
  /** 工具结果文本字符数（超过上限会被截断）。 */
  toolResultChars: number;
  /** 图片块数量（**不进摘要**）。 */
  imageCount: number;
}

/** 一次压缩的三类信息流向。 */
export interface CompressionLoss {
  /**
   * 逐字保留：切点之后的消息原样留在上下文里。
   * 这部分**完全没有损失**，占多少就是多少。
   */
  verbatim: {
    tokens: number;
    /** 说明为什么这部分是安全的。 */
    note: string;
  };
  /**
   * 经摘要保留：切点之前的内容被序列化后交给摘要模型。
   * 这部分会丢细节 —— 丢多少取决于模型，不取决于代码。
   */
  summarized: {
    /** 实际送进摘要请求的字符数。 */
    sentChars: number;
    /** 原始字符数（含被丢弃/截断的部分）。 */
    originalChars: number;
    /** 其中确定被丢弃或截断的字符数。 */
    lostBeforeSummaryChars: number;
    /** 送进摘要后，再由模型压缩成摘要正文。 */
    summaryChars: number | null;
    /** 摘要正文占送入量的比例（**不是保真度**，见下）。 */
    summaryRatio: number | null;
    note: string;
  };
  /**
   * 确定丢弃：连摘要模型都看不到的内容。
   * 这一类的特点是**可精确计算**，不含任何猜测。
   */
  dropped: {
    /** thinking 字符数。 */
    thinkingChars: number;
    /** 被 2000 字符上限截掉的部分。 */
    toolResultOverflowChars: number;
    /** 图片块数（无法用字符衡量，只能报个数）。 */
    imageCount: number;
    /** 截断涉及的条数（能说明影响面）。 */
    truncatedToolResults: number;
    notes: string[];
  };
}

/** 单条消息的 token 估算（与 SDK 的 `estimateTokens` 同口径：字符 / 4）。 */
export function estimateMessageTokens(m: MessageContentStats): number {
  return Math.ceil(
    (m.textChars + m.thinkingChars + m.toolCallChars + m.toolResultChars) / 4,
  );
}

/**
 * 计算一次压缩的信息流向。
 *
 * @param before 切点之前的消息（会被摘要）
 * @param after  切点之后的消息（逐字保留）
 * @param summaryChars 实际生成的摘要正文长度（未生成则 null）
 *
 * ## 为什么用「字符」而不是「条数」表达
 *
 * 条数没有意义：一条 `write` 调用可能携带 35k 字符的整个文件，而十条
 * `read` 可能加起来只有 2k。用条数会让人对损失量产生完全错误的印象
 * （本次实测的真实会话就是这种分布：33 次调用里只有 2 次 `write`，
 * 却占了 71k 字符里的 71k —— 几乎全部）。
 */
export function analyzeCompressionLoss(
  before: MessageContentStats[],
  after: MessageContentStats[],
  summaryChars: number | null,
): CompressionLoss {
  /* ── 逐字保留：切点之后，原样还在 ── */
  const verbatimTokens = (after ?? []).reduce((s, m) => s + estimateMessageTokens(m), 0);

  /* ── 切点之前：算清「送进摘要」与「根本进不去」 ── */
  let textChars = 0;
  let thinkingChars = 0;
  let toolCallChars = 0;
  let toolResultChars = 0;
  let imageCount = 0;
  let truncatedToolResults = 0;

  for (const m of before ?? []) {
    textChars += m.textChars;
    thinkingChars += m.thinkingChars;
    toolCallChars += m.toolCallChars;
    imageCount += m.imageCount;

    if (m.toolResultChars <= TOOL_RESULT_MAX_CHARS) {
      toolResultChars += m.toolResultChars;
    } else {
      /* 超限的那条只送出 2000 字符，其余被截掉 —— 这是 SDK 的固定行为 */
      toolResultChars += TOOL_RESULT_MAX_CHARS;
      truncatedToolResults += 1;
    }
  }

  /*
   * 送入量 = 正文 + 工具调用参数 + 被截断后的工具结果。
   *
   * thinking 与图片**不在其中** —— 这不是估算，而是 serializeConversation
   * 的选择性行为（走 contentText，只保留 type === "text"）。
   */
  const sentChars = textChars + toolCallChars + toolResultChars;

  const originalToolResultChars = (before ?? []).reduce((s, m) => s + m.toolResultChars, 0);
  const toolResultOverflowChars = originalToolResultChars - toolResultChars;

  /*
   * 原始量 = 送进去的 + 丢掉的。用于让「损失占比」有分母。
   *
   * 注意 thinking 也算在原始量里：它确实占了上下文预算（estimateTokens
   * 会算它），也确实会被压缩「处理掉」，只是处理方式是**直接不发给模型**。
   */
  const originalChars = sentChars + thinkingChars + toolResultOverflowChars;

  const notes: string[] = [];
  if (thinkingChars > 0) {
    notes.push(
      `thinking 共 ${thinkingChars.toLocaleString()} 字符：计入上下文占用、会推高压缩触发，` +
        `但**不会进入摘要请求**（serializeConversation 只取 text 块）。` +
        `也就是说思考过程被当作"从未说过"。`,
    );
  }
  if (toolResultOverflowChars > 0) {
    notes.push(
      `${truncatedToolResults} 条工具结果超过 ${TOOL_RESULT_MAX_CHARS} 字符上限，` +
        `共截掉 ${toolResultOverflowChars.toLocaleString()} 字符。` +
        `被截掉的部分摘要模型看不到 —— 它只能基于前 ${TOOL_RESULT_MAX_CHARS} 字符推断。`,
    );
  }
  if (imageCount > 0) {
    notes.push(
      `${imageCount} 个图片块不会进入摘要（contentText 只保留 text）。` +
        `压缩后模型不知道曾经看过图。`,
    );
  }
  if (toolCallChars > 0) {
    notes.push(
      `工具调用参数共 ${toolCallChars.toLocaleString()} 字符，**全量进入摘要**（不截断）。` +
        `因此 write 类调用携带的文件正文会被摘要模型看到 —— 但它是"原始材料"，` +
        `不保证出现在摘要正文里。`,
    );
  }

  const summaryRatio =
    summaryChars !== null && sentChars > 0 ? summaryChars / sentChars : null;

  return {
    verbatim: {
      tokens: verbatimTokens,
      note:
        `切点之后的消息原样保留（受 keepRecentTokens 约束）。` +
        `这部分不含任何损失 —— 它是唯一可以当作"没变过"的区间。`,
    },
    summarized: {
      sentChars,
      originalChars,
      lostBeforeSummaryChars: thinkingChars + toolResultOverflowChars,
      summaryChars,
      summaryRatio,
      note:
        `切点之前的 ${sentChars.toLocaleString()} 字符被序列化后交给摘要模型。` +
        (summaryRatio !== null
          ? `摘要正文 ${summaryChars!.toLocaleString()} 字符，占 ${(summaryRatio * 100).toFixed(1)}%。` +
            `**这个比例不是保真度** —— 它只说明压缩比，` +
            `无法说明被丢掉的细节重不重要（摘要 3000 字可能完整保住验收标准，` +
            `也可能全是废话而漏掉关键决策）。`
          : `摘要尚未生成，压缩比未知。`),
    },
    dropped: {
      thinkingChars,
      toolResultOverflowChars,
      imageCount,
      truncatedToolResults,
      notes,
    },
  };
}
