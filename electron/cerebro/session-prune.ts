/**
 * L1 轻量清理（session pruning / microcompact）。
 *
 * ## 这一层解决什么问题
 *
 * 会话里绝大部分体积不是"说过的话"，而是**已经用过的工具输出**：
 * 一次 `read` 的整份文件、一次 `bash` 的几百行日志、一次 `write` 携带的
 * 文件正文。它们在产生的那一轮就被消费掉了，之后一直占着上下文，
 * 直到触发一次完整的 LLM 摘要请求 —— 而摘要请求本身要花掉相当于
 * 整段历史的输入 token（我们已实测：常常吃掉腾出量的 50% 以上）。
 *
 * L1 的做法是**根本不调模型**：把旧的工具输出换成占位符。
 * 这与三款产品的实现一致（WorkBuddy `performMicrocompact`、
 * QClaw `contextPruning`、Claude Code microcompact）。
 *
 * ## 三条硬约束（漏掉任何一条都会伤到真实数据）
 *
 * 1. **只动 toolResult 与 thinking，不碰 user / assistant 的文本**。
 *    用户说过的话、模型给出的结论，是"上下文"本身，不是可回收的缓存。
 *
 * 2. **绝不拆散 toolCall 与它的 toolResult 配对**。
 *    两者的 `toolCallId` 必须能对上，否则 provider 会直接报错。
 *    所以清理只替换 `content`，**不删除消息、不改顺序、不动 id**。
 *
 * 3. **保留最近 N 条**。
 *    模型正在处理的那几轮结果必须原样在。清理"刚用过"的输出，
 *    等于让模型失忆。
 *
 * ## 与缓存的关系（这是本模块最容易被做错的地方）
 *
 * 修剪会改变 prompt 前缀 —— 而 prompt cache 正是按前缀命中的。
 * 实测本机 492 条消息里有 **477 条 `cacheRead > 0`**（命中率 97%），
 * 说明网关真的在用缓存。所以：
 *
 *   **在一份仍然有效的缓存上做修剪，是净亏损。**
 *   省下的 token 是"以后每轮都省"，而代价是"立刻丢掉一次缓存命中"。
 *
 * 因此修剪必须由 `shouldPrune` 把关，只在两种情况下动手：
 *   · 缓存已经过期（反正要重建，顺手修剪不额外损失）；
 *   · 或者修剪能省下的量足够大，大到一次缓存重建的成本可以忽略。
 *
 * 这与 QClaw 的设计一致："Wait for the cache TTL to expire … Reset the TTL"。
 */

/** 被清理的工具结果替换成的占位文本。 */
export const CLEARED_TOOL_RESULT = "[旧工具输出已清理以节省上下文（L1）]";

/** 软修剪时插入的分隔标记。 */
const SOFT_TRIM_MARK = "\n\n[... 中间部分已省略 ...]\n\n";

/**
 * 可被清理的工具。
 *
 * ## 为什么是白名单而不是黑名单
 *
 * 黑名单（"除了 X 都清"）在新增工具时会**默认清理**，
 * 而新工具可能正是模型需要反复参考的那个。白名单漏了新工具时
 * 只是"没清理"（保守），代价小得多。
 *
 * 列表取自 WorkBuddy 的实现，并补上本机实际在用的工具名。
 */
const PRUNABLE_TOOLS = new Set([
  /* 读取类：输出大，且通常在下一轮就被消化完 */
  "read",
  "Read",
  "grep",
  "Grep",
  "glob",
  "Glob",
  "find",
  "ls",
  "search",
  /* 执行类：输出大且高度临时 */
  "bash",
  "Bash",
  "powershell",
  "PowerShell",
  /* 网络类：抓回来的正文很大 */
  "web_fetch",
  "WebFetch",
  "web_search",
  "WebSearch",
  "fetch",
]);

/**
 * 明确**不清理**的工具。
 *
 * 这些的返回值是"事实"而不是"过程"：write 的结果是"写成功了"，
 * edit 的结果是 diff，一旦清掉，模型会以为自己没写过。
 *
 * 白名单已经排除了它们，这里显式列出来是为了让意图可查 ——
 * 将来有人想扩大白名单时，会先看到这份名单。
 */
export const NEVER_PRUNABLE_TOOLS: readonly string[] = [
  "write",
  "Write",
  "edit",
  "Edit",
  "MultiEdit",
  "notebook_edit",
];

/** L1 的配置。 */
export interface PruneOptions {
  /**
   * 保留最近的多少条 toolResult 不清理。
   *
   * WorkBuddy 的强制模式用 `keepRecent: 5`（实测调用点
   * `performMicrocompact(t.input, {keepRecent: 5})`）。
   * 5 条大约覆盖"最近两三轮"，正好是模型还在处理的范围。
   */
  keepRecent: number;
  /**
   * 单条工具结果的保留上限（字符）。超过则软修剪（保留首尾）。
   *
   * WorkBuddy 用 1500。这个值不是"越小越好"：太小会把模型需要
   * 复查的错误信息也切掉。
   */
  maxCharsPerResult: number;
}

export const DEFAULT_PRUNE_OPTIONS: PruneOptions = {
  keepRecent: 5,
  maxCharsPerResult: 1_500,
};

/** 一条消息的最小结构（避免依赖 SDK 的具体类型）。 */
interface AnyMessage {
  role?: string;
  content?: unknown;
  toolName?: string;
  [k: string]: unknown;
}

/** 一次修剪的结果统计（给界面与门禁取证）。 */
export interface PruneResult {
  /** 清理后的消息数组（与输入同长度、同顺序）。 */
  messages: unknown[];
  /** 完全清空的条数。 */
  cleared: number;
  /** 做了软修剪的条数。 */
  softTrimmed: number;
  /** 清理 thinking 块的数量（仅统计，不改动 —— 见下）。 */
  thinkingSeen: number;
  /** 估算省下的字符数。 */
  savedChars: number;
  /** 修剪前的总字符数（工具结果 + thinking）。 */
  beforeChars: number;
  /** 修剪后的总字符数。 */
  afterChars: number;
  /** 是否真的做了改动（false 时调用方应沿用原数组，避免无谓的重建）。 */
  changed: boolean;
}

/** 取一条消息内容里的纯文本长度（只算 text 块，与 SDK 序列化同口径）。 */
function textLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    const blk = b as { type?: string; text?: string };
    if (blk.type === "text") n += (blk.text ?? "").length;
  }
  return n;
}

/**
 * 软修剪：保留开头与结尾，中间省略。
 *
 * ## 为什么保留结尾而不是只保留开头
 *
 * 工具输出的**结论通常在末尾**（`grep` 的匹配计数、"共 N 个文件"、
 * 命令的退出信息），而开头往往是格式化的表头。只保留开头会丢掉
 * 最有价值的那几行 —— 这是 WorkBuddy 用截断、QClaw 用 soft-trim
 * 的区别，后者更稳。
 */
function softTrimText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  /* 头 60% / 尾 40%：结论在尾部，但开头也有定位信息 */
  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = maxChars - headLen;
  const head = text.slice(0, headLen);
  const tail = text.slice(text.length - tailLen);
  return `${head}${SOFT_TRIM_MARK}${tail}`;
}

/**
 * 对消息数组做 L1 修剪。
 *
 * ## 为什么返回新数组而不是原地改
 *
 * SDK 的 `context` 事件约定"返回 messages 即替换"。原地改会让
 * session 里持久化的事实被污染 —— 而修剪的原则是**只改发给模型的视图，
 * 不改磁盘上的历史**（QClaw 明确 "in-memory only"）。
 *
 * 所以这里深拷贝被修改的那几条消息，其余原样引用（省内存）。
 */
export function pruneMessages(
  messages: unknown[],
  opts: PruneOptions = DEFAULT_PRUNE_OPTIONS,
): PruneResult {
  const keepRecent = Math.max(0, opts.keepRecent);
  const maxChars = Math.max(200, opts.maxCharsPerResult);

  /* 1. 找出所有可清理的 toolResult 下标（跳过不认识的工具） */
  const candidates: number[] = [];
  let thinkingSeen = 0;
  let beforeChars = 0;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as AnyMessage;
    if (!m || typeof m !== "object") continue;

    if (m.role === "toolResult") {
      const name = String(m.toolName ?? "");
      const len = textLength(m.content);
      beforeChars += len;
      if (PRUNABLE_TOOLS.has(name) && len > 0) candidates.push(i);
      continue;
    }

    /* thinking 块：只统计，不在这一层改动 —— 理由见文件末尾注释 */
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b && typeof b === "object" && (b as { type?: string }).type === "thinking") {
          thinkingSeen += 1;
          beforeChars += ((b as { thinking?: string }).thinking ?? "").length;
        }
      }
    }
  }

  if (candidates.length === 0) {
    return {
      messages,
      cleared: 0,
      softTrimmed: 0,
      thinkingSeen,
      savedChars: 0,
      beforeChars,
      afterChars: beforeChars,
      changed: false,
    };
  }

  /* 2. 最后 keepRecent 条候选保持不动（模型正在用） */
  const prunableIdx = candidates.slice(0, Math.max(0, candidates.length - keepRecent));

  if (prunableIdx.length === 0) {
    return {
      messages,
      cleared: 0,
      softTrimmed: 0,
      thinkingSeen,
      savedChars: 0,
      beforeChars,
      afterChars: beforeChars,
      changed: false,
    };
  }

  /* 3. 逐条处理：先软修剪，仍然超限则整条清空 */
  const out = [...messages];
  let cleared = 0;
  let softTrimmed = 0;
  let savedChars = 0;

  for (const i of prunableIdx) {
    const m = messages[i] as AnyMessage;
    const original = m.content;
    const originalLen = textLength(original);

    if (originalLen <= maxChars) {
      /*
       * 没超上限的短结果**不清**。
       *
       * 这是与"全清"最重要的区别：一条 200 字符的 `ls` 输出，
       * 清掉它省不了空间，却可能正好是模型需要的那两行文件名。
       * 只清真正占地方的，才叫"清理"而不是"遗忘"。
       */
      continue;
    }

    /*
     * 判断是否值得软修剪：
     * 只有当软修剪后仍显著更短时才做，否则整条清空更划算。
     */
    const trimmed = softTrimText(
      typeof original === "string" ? original : textOfContent(original),
      maxChars,
    );
    const trimmedLen = trimmed.length;

    if (trimmedLen >= originalLen * 0.8) {
      /* 修剪收益不足 20%：直接清空 */
      out[i] = { ...m, content: [{ type: "text", text: CLEARED_TOOL_RESULT }] };
      cleared += 1;
      savedChars += originalLen - CLEARED_TOOL_RESULT.length;
    } else {
      out[i] = { ...m, content: [{ type: "text", text: trimmed }] };
      softTrimmed += 1;
      savedChars += originalLen - trimmedLen;
    }
  }

  const changed = cleared + softTrimmed > 0;
  return {
    messages: changed ? out : messages,
    cleared,
    softTrimmed,
    thinkingSeen,
    savedChars,
    beforeChars,
    afterChars: beforeChars - savedChars,
    changed,
  };
}

/** 把 content 拍平成纯文本（用于软修剪）。 */
function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: string } => !!b && typeof b === "object" && (b as { type?: string }).type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

/**
 * 缓存状态（由调用方从真实 usage 里提取）。
 *
 * ## 为什么需要这四个字段
 *
 * 修剪的收益是"以后每轮省 savedTokens"，代价是"这一轮丢掉一次缓存命中"。
 * 要判断哪边大，必须知道：
 *   · 上一轮缓存命中了多少 token（`lastCacheRead`）—— 这是放弃掉的价值；
 *   · 距离上次请求过了多久（`msSinceLastResponse`）—— 判断是否已过期；
 *   · 模型/网关的缓存 TTL（`ttlMs`）—— 同上；
 *   · 当前上下文总 token（`contextTokens`）—— 用于估算省下的比例。
 */
export interface CacheState {
  lastCacheRead: number;
  msSinceLastResponse: number | null;
  /** null = 未知（未知时按"可能有效"处理，保守） */
  ttlMs: number | null;
  contextTokens: number;
}

/** 修剪决策。 */
export interface PruneDecision {
  prune: boolean;
  reason: string;
}

/**
 * 是否值得修剪。
 *
 * ## 实测结论：不按这个判据做，L1 全是亏的
 *
 * 我在接入运行时**之前**先用真实会话离线跑了一遍（`scripts/analyze-prune.mjs`），
 * 结果直接否定了"有就修剪"这套：
 *
 *     97 个会话，只有 7 个有可清理内容
 *     合计可省 15,935 tok（占工具输出总量的 17.1%）
 *     单会话最多省 7,870 tok
 *
 * 而实测缓存命中：492 条消息里 477 条 `cacheRead > 0`，单次常达
 * 1.2 万 ~ 1.4 万 token。按 1.5 倍余量算，打破缓存需要省出 ≥19,500 tok。
 *
 *     **满足该门槛的会话：0 / 97。**
 *
 * 也就是说：如果无脑修剪，每一次都在用 1.3 万 token 的缓存命中
 * 去换几千 token 的节省 —— **全亏**。
 *
 * 这条判据不是"优化"，是这个功能成不成立的前提。
 *
 * ## 为什么默认"不修剪"
 *
 * 修剪的一次性代价是**丢掉缓存**，收益是"以后每轮都省"。
 * 只有当收益方足够大、或者代价本来就已发生（缓存已过期）时才划算。
 *
 * @param savedTokens 本次修剪预计能省下的 token
 * @param state 当前缓存状态
 */
export function shouldPrune(savedTokens: number, state: CacheState): PruneDecision {
  if (savedTokens <= 0) {
    return { prune: false, reason: "没有可清理的内容" };
  }

  /*
   * 情况 A：缓存已过期或从未命中 → 修剪不额外损失任何东西，直接做。
   *
   * "已过期"的判据：有 TTL 且间隔超过它。TTL 未知时**不**假定已过期
   * —— 未知就意味着可能还有效，保守起见走 B 分支的成本比较。
   */
  const expired =
    state.ttlMs !== null &&
    state.msSinceLastResponse !== null &&
    state.msSinceLastResponse >= state.ttlMs;

  if (expired) {
    return {
      prune: true,
      reason: `缓存已过期（间隔 ${Math.round((state.msSinceLastResponse ?? 0) / 1000)}s ≥ TTL ${Math.round((state.ttlMs ?? 0) / 1000)}s），修剪不额外损失`,
    };
  }

  if (state.lastCacheRead <= 0) {
    return { prune: true, reason: "上一轮没有缓存命中（缓存未建立），修剪无损失" };
  }

  /*
   * 情况 B：缓存可能仍有效 → 必须证明"省下的 > 打破缓存重建的成本"。
   *
   * 重建成本 ≈ 一次 cacheRead 的量（因为要重新把同样多的前缀发一遍
   * 才能重建缓存）。所以要求 savedTokens 至少达到 lastCacheRead 的
   * 一个倍数 —— 用 1.0 是"打平"，实际应留余量，取 1.5。
   *
   * 为什么不是 1.0：缓存命中还有延迟收益（命中时推理更快），
   * 而这部分难以量化。留 50% 余量是保守估计。
   */
  const CACHE_BREAK_COST_RATIO = 1.5;
  const needed = Math.ceil(state.lastCacheRead * CACHE_BREAK_COST_RATIO);

  if (savedTokens >= needed) {
    return {
      prune: true,
      reason: `可省 ${savedTokens} tok ≥ 打破缓存成本 ${needed} tok（上轮命中 ${state.lastCacheRead} × ${CACHE_BREAK_COST_RATIO}）`,
    };
  }

  return {
    prune: false,
    reason: `只省 ${savedTokens} tok，不足打破缓存的成本 ${needed} tok（上轮命中 ${state.lastCacheRead}）`,
  };
}

/**
 * 字符数 → token 估算。
 *
 * 与 SDK 的 `estimateTokens` 同口径（chars / 4）。
 * 用同一口径是为了让这里的"省了多少"与压缩那边报的数字可直接相加。
 */
export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

/*
 * ── 为什么不清理 thinking ──
 *
 * thinking 块确实占体积（实测某会话占原始量的 40%），而且从不进摘要
 * （见 compression-loss.ts）。但 L1 **不改它**，理由是：
 *
 * 1. thinking 块与 assistant 消息的 text/toolCall 是**同一条消息的兄弟块**，
 *    删掉它会改变消息结构。而 provider 对"带 thinking 的 assistant 消息"
 *    有签名校验（Anthropic 的 thinking 块带 signature），改结构可能被拒。
 * 2. 对比：Claude Code 在压缩路径里也**不删** thinking，只用
 *    "replayed thinking is often not part of the model's live context" 来解释。
 *
 * 所以这里只统计、不改动，把"thinking 占比很高"这个事实交给上层决定
 * （比如提示用户换到 reasoning 更省的模型）。
 */
