/**
 * 会话内搜索 —— 纯逻辑。
 *
 * ## 为什么搜索必须在本地算，不能交给模型
 *
 * "我刚才说到哪了"这类查找，本质是**在已有文本里定位**。交给模型意味着
 * 一次网络往返、token 开销、以及可能编造一段不存在的内容。本地匹配是
 * 确定性的、即时的、零成本 —— 这种能力没有任何理由绕路。
 *
 * ## 搜什么
 *
 * 三类内容都要能搜到，否则会出现"我明明看到过这句话却搜不出来"：
 *
 *   · 用户提问
 *   · 模型答复
 *   · **过程里的工具参数/结果**（"那个 build 报错"通常只能在 bash 输出里找到）
 *
 * 思考默认**不搜**：它是草稿，混进来会让结果噪音很大（模型想到什么词都往里写）。
 * 但提供开关 —— 排查"它当时为什么这么判断"时需要。
 *
 * ## 命中之后怎么跳
 *
 * 返回命中的轮次/块 id，调用方据此滚动并高亮。**不改折叠状态语义**：
 * 用 `revealFor` 展开目标轮次，但那是瞬时的（见 `disclosure-choice.ts`），
 * 用户的既有选择不被污染。
 */
import type { ChatBlock } from "./usePiRuntime";
import { splitUserAttachments } from "./attachment-note";
import type { TurnOrBlock } from "./turn-group";

/** 一个命中位置。 */
export type SearchHit = {
  /** 唯一键：块 id（同块多次命中用 offset 区分）。 */
  key: string;
  blockId: string;
  /** 所属轮次（顶层块如压缩分隔行为 null）。 */
  turnId: string | null;
  /** 命中内容属于哪类，用于结果列表上标注。 */
  where: "question" | "answer" | "tool" | "notice" | "thinking";
  /** 命中位置附近的片段（已截断）。 */
  snippet: string;
  /** 命中词在片段内的偏移，供高亮。 */
  matchStart: number;
  matchLength: number;
};

/** 搜索选项。 */
export type SearchOptions = {
  /** 是否搜思考正文。默认 false（噪音大）。 */
  includeThinking?: boolean;
  /** 大小写敏感。默认 false。 */
  caseSensitive?: boolean;
  /** 最多返回多少条（防止超长会话一次性渲染上千条）。 */
  limit?: number;
};

/** 片段前后保留的字符数。 */
const CONTEXT_CHARS = 42;

/**
 * 在文本里找出所有命中并切成片段。
 *
 * ## 关键：在 lower 副本上定位，在**原文**上切片
 *
 * 大小写不敏感搜索时，如果直接对 `text.toLowerCase()` 切片段，返回给用户的
 * 就是小写化的文本 —— 原文的 `EPIPE` 会变成 `epipe`。用户看到的片段
 * 与他记忆中的内容不一致，会怀疑"这真是我说过的吗"。
 *
 * 所以：`haystack` 只用来找位置，所有 `slice` 都作用在 `text` 上。
 * 前提是 lower 变换不改变长度（`toLowerCase` 对绝大多数文字成立；
 * 少数特殊字符如 `İ` 会改变长度，那种极端情况下高亮会偏一位，
 * 但不会崩 —— 比整段被小写好得多）。
 */
function snippets(
  text: string,
  haystack: string,
  needle: string,
  baseKey: string,
  make: (key: string, snippet: string, matchStart: number) => SearchHit,
): SearchHit[] {
  const out: SearchHit[] = [];
  if (!needle) return out;
  let from = 0;
  while (out.length < 20) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    const start = Math.max(0, idx - CONTEXT_CHARS);
    const end = Math.min(text.length, idx + needle.length + CONTEXT_CHARS);
    /** 切片用原文，保留大小写与原始排版。 */
    const raw = text.slice(start, end).replace(/\s+/g, " ");
    /** 命中点按压平空白后的前缀长度重算（压平会改变偏移）。 */
    const before = text.slice(start, idx).replace(/\s+/g, " ");
    out.push(make(`${baseKey}@${idx}`, raw, before.length));
    from = idx + needle.length;
  }
  return out;
}

/**
 * 搜集所有可搜索的文本片段。
 *
 * 顺序即结果顺序：按会话时间顺序，用户从上往下扫最自然。
 */
function collect(turns: TurnOrBlock[], opts: Required<Omit<SearchOptions, "limit">>): Array<{
  blockId: string;
  turnId: string | null;
  where: SearchHit["where"];
  text: string;
}> {
  const out: Array<{ blockId: string; turnId: string | null; where: SearchHit["where"]; text: string }> = [];
  for (const item of turns) {
    if (item.kind === "block") {
      const entry = entryOf(item.block, opts);
      if (entry) out.push({ ...entry, turnId: null });
      continue;
    }
    const t = item;
    out.push({
      blockId: t.user.id,
      turnId: t.turnId,
      where: "question",
      text: splitUserAttachments(t.user.text ?? "").text,
    });
    if (t.answer) {
      out.push({
        blockId: t.answer.id,
        turnId: t.turnId,
        where: "answer",
        text: t.answer.text ?? "",
      });
    }
    /**
     * `trailing` 必须一起搜：答案之后才执行的命令，其报错同样属于这一轮。
     * 漏掉它会让"搜得到命令、搜不到结果"变成静默的数据缺口。
     *
     * `?? []` 不是冗余：外部构造的 turn 对象（历史缓存、测试夹具）可能
     * 早于 trailing 字段存在，展开 undefined 会让**整次搜索**抛错，
     * 连提问和答案都搜不到 —— 代价远大于兼容一个可选字段。
     */
    for (const b of [...t.body, ...(t.trailing ?? []), ...t.attached]) {
      const entry = entryOf(b, opts);
      if (entry) out.push({ ...entry, turnId: t.turnId });
    }
  }
  return out;
}

function entryOf(
  b: ChatBlock,
  opts: Required<Omit<SearchOptions, "limit">>,
): { blockId: string; turnId: null; where: SearchHit["where"]; text: string } | null {
  if (b.kind === "tool" && b.call) {
    /**
     * 工具要搜**参数 + 结果 + 错误**三处。
     *
     * 只搜参数的话，"那个 build 报错"就找不到 —— 报错文本在结果里；
     * 只搜结果的话，"我让它读哪个文件"也找不到。
     */
    const text = [b.call.arg, b.call.result, b.call.error].filter(Boolean).join("\n");
    return text ? { blockId: b.id, turnId: null, where: "tool", text } : null;
  }
  if (b.kind === "notice" || b.kind === "error") {
    const text = b.text ?? "";
    return text ? { blockId: b.id, turnId: null, where: "notice", text } : null;
  }
  if (b.kind === "thinking") {
    if (!opts.includeThinking) return null;
    const text = b.text ?? "";
    return text ? { blockId: b.id, turnId: null, where: "thinking", text } : null;
  }
  /**
   * compaction 也搜：用户会想"上次压缩在哪"。
   * 归到 notice 类，因为它在 UI 上是同一种"系统说明"。
   */
  if (b.kind === "compaction") {
    const text = b.text ?? "";
    return text ? { blockId: b.id, turnId: null, where: "notice", text } : null;
  }
  return null;
}

/**
 * 执行搜索。
 *
 * ## 空查询返回空结果，不返回全部
 *
 * 有的产品"空搜索显示所有消息"。这里不这么做：用户清空搜索框是想
 * **退出搜索**，而不是想看一份完整目录。返回空让 UI 自然地收起结果面板。
 *
 * ## 结果上限
 *
 * 超长会话里搜一个"的"字能命中几千处。默认截到 50 条，并在 UI 上说明
 * "还有更多未显示" —— 不静默截断。
 */
export function searchConversation(
  turns: TurnOrBlock[],
  query: string,
  opts: SearchOptions = {},
): SearchHit[] {
  const q = query.trim();
  if (!q) return [];

  const o: Required<Omit<SearchOptions, "limit">> = {
    includeThinking: opts.includeThinking ?? false,
    caseSensitive: opts.caseSensitive ?? false,
  };
  const limit = opts.limit ?? 50;
  const needle = o.caseSensitive ? q : q.toLowerCase();

  const hits: SearchHit[] = [];
  for (const entry of collect(turns, o)) {
    const hay = o.caseSensitive ? entry.text : entry.text.toLowerCase();
    const found = snippets(entry.text, hay, needle, entry.blockId, (key, snippet, matchStart) => ({
      key,
      blockId: entry.blockId,
      turnId: entry.turnId,
      where: entry.where,
      snippet,
      matchStart,
      matchLength: needle.length,
    }));
    hits.push(...found);
    if (hits.length >= limit) break;
  }
  return hits.slice(0, limit);
}

/**
 * 从命中反推它所在的块，供滚动定位。
 *
 * 独立成函数是因为调用方常常只有 `blockId`（比如从结果列表点了某一项），
 * 需要再查到 DOM 元素。
 */
export function hitTargetId(hit: SearchHit): string {
  return hit.blockId;
}

/** 结果按类别分组时的顺序（问题 → 答案 → 工具 → 提示 → 思考）。 */
export const HIT_WHERE_LABEL: Record<SearchHit["where"], string> = {
  question: "提问",
  answer: "答复",
  tool: "工具",
  notice: "提示",
  thinking: "思考",
};
