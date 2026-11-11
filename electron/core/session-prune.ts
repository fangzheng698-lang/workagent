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
  "REPL",
  /* 网络类：抓回来的正文很大 */
  "web_fetch",
  "WebFetch",
  "web_search",
  "WebSearch",
  "fetch",
  /*
   * 写入类也清结果。Pi 把文件正文放在 assistant 的 toolCall.arguments 里，
   * 只清 toolResult 盖不住写入体积；arguments 由 shrinkBulkyArgs 处理。
   * 结果本身通常只是「写成功了」，清掉不会让模型以为没写过 —— 路径和调用还在。
   */
  "write",
  "Write",
  "edit",
  "Edit",
  "MultiEdit",
  "notebook_edit",
]);

/**
 * 明确不参与 L1 清空的工具。
 *
 * 写入类已经不在可清白名单里。这里留空数组，是为了让调用点还能按名字排除。
 * 办公文档没有专用工具：转出来的文本走 read / bash，和普通文件同一套清理规则。
 */
export const NEVER_PRUNABLE_TOOLS: readonly string[] = [];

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
  /**
   * 超过这个年龄的工具结果一律清理，**不看条数**。
   *
   * ## 为什么要这条（对齐 WorkBuddy 的第二条支路）
   *
   * 只看 keepRecent 有个副作用：会话很长时，最近 5 条可能覆盖了几十轮
   * 之前，而更早的结果早就没用了。WorkBuddy 另有一条：
   * `timestamp` 早于 1 小时的结果直接清掉（`p = now - 36e5`），
   * 与 keepRecent 是"或"的关系。
   *
   * 传 null / 0 = 关闭这条（只按条数清）。
   */
  clearOlderThanMs?: number | null;
}

export const DEFAULT_PRUNE_OPTIONS: PruneOptions = {
  keepRecent: 5,
  maxCharsPerResult: 1_500,
  /**
   * 1 小时，与 WorkBuddy 的 `av = 36e5` 一致。
   *
   * 这个值要兼顾两件事：太短会把"上个小时还在改的文件"清掉；
   * 太长则对长会话没有收敛作用。一小时大致对应"用户离开一趟再回来"。
   */
  clearOlderThanMs: 60 * 60 * 1000,
};

/** 工具结果合计超过窗口这个比例就说明容量已经顶破，reason 里写明。 */
export const TOOL_RESULT_BUDGET_RATIO = 0.35;

const ARG_PLACEHOLDER = "[旧工具参数已清理以节省上下文（L1）；路径与调用本身仍在]";
const BULKY_ARG_KEYS = [
  "content",
  "contents",
  "text",
  "new_string",
  "newString",
  "old_string",
  "oldString",
  "file_text",
  "fileText",
];

/** 一条消息的最小结构（避免依赖 SDK 的具体类型）。 */
interface AnyMessage {
  role?: string;
  content?: unknown;
  toolName?: string;
  /** 时间戳可能在消息上，也可能在包装层（实测两种都见过）。 */
  timestamp?: number | string;
  /**
   * 会话文件里的原始结构是 `{ type, message: {...}, timestamp }`，
   * 消息内部还有一份 timestamp。时间窗判据两处都要看。
   */
  message?: { timestamp?: number | string; [k: string]: unknown };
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
      if (PRUNABLE_TOOLS.has(name) && !NEVER_PRUNABLE_TOOLS.includes(name) && len > 0) candidates.push(i);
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

  /*
   * 旧结果整段换成占位符，不论长短。短的 ls 也清：keepRecent 已经保住
   * 模型正在用的最近几条。只清超长的，旧的短输出会在长会话里堆满窗口。
   * 最近 keepRecent 条只在超过 maxChars 时软修剪。
   */
  /**
   * ⚠️ `slice(-keepRecent)` 在 keepRecent=0 时等于 `slice(0)` —— 整个数组。
   * 也就是说"保留 0 条"会变成"全部保留"，清理静默失效。
   * 显式处理 0：没有任何一条算最近。
   */
  const recent = new Set(keepRecent > 0 ? candidates.slice(-keepRecent) : []);
  /**
   * 时间窗：早于这个时刻的工具结果一律清，**即使它落在 keepRecent 里**。
   *
   * WorkBuddy 的判据是 `!((t.timestamp || now) > cutoff)`，也就是拿不到
   * 时间戳就当成"旧"（`|| now` 只在 timestamp 缺失时兜底成当前时间，
   * 而当前时间必然 > cutoff，所以实际效果是"缺时间戳的不清"）。
   * 这里取同样的保守方向：**拿不到时间戳就不清** —— 宁可少清一条，
   * 也不要把一个刚产生的、恰好没带时间戳的结果误清掉。
   */
  const staleBefore =
    typeof opts.clearOlderThanMs === "number" && opts.clearOlderThanMs > 0
      ? Date.now() - opts.clearOlderThanMs
      : null;
  const isStale = (m: AnyMessage): boolean => {
    if (staleBefore === null) return false;
    const raw = (m as { timestamp?: unknown }).timestamp
      ?? (m.message as { timestamp?: unknown } | undefined)?.timestamp;
    const at = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN;
    if (!Number.isFinite(at)) return false;
    return at < staleBefore;
  };

  const out = [...messages];
  let cleared = 0;
  let softTrimmed = 0;
  let savedChars = 0;

  for (const i of candidates) {
    const m = messages[i] as AnyMessage;
    const original = m.content;
    const originalLen = textLength(original);
    if (textOfContent(original) === CLEARED_TOOL_RESULT) continue;
    /* 超龄的一律整条清空，不再享受 keepRecent 保护 */
    if (!recent.has(i) || isStale(m)) {
      out[i] = { ...m, content: [{ type: "text", text: CLEARED_TOOL_RESULT }] };
      cleared += 1;
      savedChars += Math.max(0, originalLen - CLEARED_TOOL_RESULT.length);
      continue;
    }
    if (originalLen <= maxChars) continue;
    const trimmed = softTrimText(
      typeof original === "string" ? original : textOfContent(original),
      maxChars,
    );
    out[i] = { ...m, content: [{ type: "text", text: trimmed }] };
    softTrimmed += 1;
    savedChars += originalLen - trimmed.length;
  }

  const argSaved = shrinkOldToolCallArgs(out, candidates, recent);
  savedChars += argSaved;

  const changed = cleared + softTrimmed > 0 || argSaved > 0;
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

/**
 * 旧写入/编辑调用的正文参数换成占位符。路径和调用 id 保留。
 * 最近 keepRecent 条对应的调用不动，模型还可能要对照刚才写的内容。
 */
function shrinkOldToolCallArgs(messages: unknown[], candidateIdx: number[], recent: Set<number>): number {
  const oldIds = new Set<string>();
  for (const i of candidateIdx) {
    if (recent.has(i)) continue;
    const id = (messages[i] as AnyMessage).toolCallId;
    if (typeof id === "string" && id) oldIds.add(id);
  }
  if (oldIds.size === 0) return 0;
  let saved = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as AnyMessage;
    if (!m || !Array.isArray(m.content)) continue;
    let touched = false;
    const next = m.content.map((block) => {
      if (!block || typeof block !== "object") return block;
      const b = block as { type?: string; id?: string; arguments?: Record<string, unknown> };
      if (b.type !== "toolCall" || !b.id || !oldIds.has(b.id) || !b.arguments) return block;
      const args = { ...b.arguments };
      let local = 0;
      for (const key of BULKY_ARG_KEYS) {
        const v = args[key];
        if (typeof v !== "string" || v === ARG_PLACEHOLDER) continue;
        local += v.length;
        args[key] = ARG_PLACEHOLDER;
      }
      if (local === 0) return block;
      saved += Math.max(0, local - ARG_PLACEHOLDER.length);
      touched = true;
      return { ...b, arguments: args };
    });
    if (touched) messages[i] = { ...m, content: next };
  }
  return saved;
}

/** 工具结果合计是否已经顶破窗口预算。窗口未知时不猜。 */
export function toolResultOverBudget(toolTokens: number, contextWindow: number): { over: boolean; reason: string } {
  if (!contextWindow || contextWindow <= 0) {
    return { over: false, reason: "窗口未知，不按容量门归因" };
  }
  const cap = Math.floor(contextWindow * TOOL_RESULT_BUDGET_RATIO);
  if (toolTokens > cap) {
    return { over: true, reason: `工具结果约 ${toolTokens} tok，超过窗口 ${contextWindow} 的 ${Math.round(TOOL_RESULT_BUDGET_RATIO * 100)}%（${cap}）` };
  }
  return { over: false, reason: `工具结果约 ${toolTokens} tok，未超过窗口预算 ${cap}` };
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
 * 最小收益门槛（token）。
 *
 * 即使修剪"免费"（缓存已过期或从未建立），省得太少也不值得动：
 * 切前缀会让模型丢掉近处上下文的连续性，收益不足以抵这个扰动。
 * 实测单会话最多省 7,870 tok —— 门槛定在 8_000 意味着绝大多数
 * 会话（97 个里 96 个）根本不该触发修剪，与离线分析结论一致。
 */
export const MIN_PRUNE_REWARD_TOKENS = 8_000;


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
   * 最小收益门槛：省得太少一律不动，无论缓存状态。
   *
   * 为什么放在过期/未建立判断**之前**：过期只说明"修剪不额外损失"，
   * 不说明"值得修"。省 5000 tok 就去切前缀，即使免费也是净扰动 ——
   * 模型丢掉的是可参考的历史连续性，换来的节省量级太小。
   */
  if (savedTokens < MIN_PRUNE_REWARD_TOKENS) {
    return {
      prune: false,
      reason: `只省 ${savedTokens} tok，不足一轮门槛 ${MIN_PRUNE_REWARD_TOKENS} tok，不值得扰动上下文`,
    };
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
      reason: `缓存已过期（间隔 ${Math.round((state.msSinceLastResponse ?? 0) / 1000)}s ≥ TTL ${Math.round((state.ttlMs ?? 0) / 1000)}s），省 ${savedTokens} tok 已过门槛，修剪不额外损失`,
    };
  }

  if (state.lastCacheRead <= 0) {
    return {
      prune: true,
      reason: `上一轮没有缓存命中（缓存未建立），省 ${savedTokens} tok 已过门槛，修剪无损失`,
    };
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
