/**
 * 一轮对话的分组 —— 纯函数，把扁平的 blocks 序列切成「turn / 独立块」。
 *
 * ## 为什么需要它
 *
 * 原来的对话是**扁平的 `ChatBlock[]`**：一轮里 20 次工具调用 + 3 段思考
 * 全部平铺，答案被顶到十几屏之后。用户读到的不是"它做了什么、答了什么"，
 * 而是一份没有边界的流水账。
 *
 * 这里把"一次用户提问"建模成 turn：**一个过程折叠体 + 一个答案**。
 * 过程（思考/工具/压缩/多 Agent 进度）收进折叠体，答案留在外面 ——
 * 折叠一次就只剩想看的结论。
 *
 * ## 为什么在渲染层分组，而不是让主进程发 turn-start
 *
 * 主进程当前只有 `turn-end`（`pi-runtime.ts:1174`），没有 turn 起点事件。
 * 但 `blocks` 里本来就有序地存着 user 块 —— **每一轮必然以 user 块开头**。
 * 从已有数据 derive，比新增一条 IPC 协议更准：历史回填（hydrateHistory）
 * 也能得到同样的分组，而补事件只能覆盖新消息。
 *
 * ## 为什么单独一个文件
 *
 * 门禁必须能**直接 import 真代码**验证分组（而不是手抄判据）。
 * 所以这里零依赖、无 JSX —— ChatPage 只负责渲染。
 */
import type { ChatBlock } from "./usePiRuntime";
import { mergeDenyNotes } from "./approval-note";

/**
 * 过程类块：turn 里"它做了什么"，进折叠体。
 *
 * ⚠️ `compaction` **故意不在这里**。
 *
 * 它曾经在里面，结果是压缩分界线被收进某一轮的折叠体 —— 用户折起那轮，
 * "上下文从哪开始被摘要了"这条线索也跟着消失。压缩不属于任何一轮的过程，
 * 它是会话级的语义分界，见 `groupTurns` 里的显式处理。
 */
const PROCESS_KINDS = new Set([
  "thinking",
  "tool",
  "agent-run",
]);

/** 永不折叠的块：告警、旁注、错误。藏起来等于让问题静默。 */
const ALWAYS_VISIBLE_KINDS = new Set(["notice", "error"]);

/** 折叠体默认展开的规模上限（对齐 pi-desktop 的 ACTIVITY_GROUP_AUTO_OPEN_MAX_ITEMS）。 */
export const TURN_AUTO_OPEN_MAX_ITEMS = 4;

export type TurnGroup = {
  kind: "turn";
  key: string;
  /** 这一轮的稳定标识：用锚定用户块的 id，跨渲染不变。 */
  turnId: string;
  /** 锚定的用户消息 —— turn 的边界。 */
  user: ChatBlock;
  /** 答案：turn 内最后一个有正文的 assistant 块。它永远在折叠体外面。 */
  answer: ChatBlock | null;
  /**
   * 折叠体的内容，**保持原始顺序**：思考、工具、过程性正文、压缩、多 Agent。
   *
   * 顺序是叙事的一部分。把它们按类型分成几个数组会让"先想了什么、
   * 再查了什么、然后说了什么"这个因果链断掉。
   */
  body: ChatBlock[];
  /** 永远可见的告警/旁注，按序，排在折叠体之后。 */
  attached: ChatBlock[];
};

export type TurnOrBlock =
  | TurnGroup
  | { kind: "block"; key: string; block: ChatBlock };

/** 一条 assistant 块是否算"有正文"。空文本块不参与答案竞争。 */
function hasText(b: ChatBlock): boolean {
  return Boolean((b.text ?? "").trim());
}

/** 一条思考块是否仍在流式中（渲染成"思考中"指示器，而不是已完成的行）。 */
export function isLiveThinking(b: ChatBlock): boolean {
  return b.kind === "thinking" && !b.done && Boolean((b.text ?? "").trim());
}

/**
 * 把 blocks 切成 turn 序列。
 *
 * 规则简单且确定：
 *   · `user` 块**开启**一个 turn
 *   · 第一个 user 之前出现的块（历史残片）保持独立，不硬塞给谁
 *   · `compaction` 永远独立成行 —— 它是语义分界线，不能被任何一轮的折叠吃掉
 *   · turn 内的块按"是否过程 / 是否告警 / 是否答案"归档
 */
export function groupTurns(blocks: ChatBlock[]): TurnOrBlock[] {
  const out: TurnOrBlock[] = [];
  let current: { user: ChatBlock; rest: ChatBlock[] } | null = null;

  const flush = () => {
    if (!current) return;
    out.push(buildTurn(current.user, current.rest));
    current = null;
  };

  for (const b of blocks) {
    /**
     * 压缩块**必须先于** turn 归属处理，且会终结当前 turn。
     *
     * ## 为什么它不能留在某一轮的 body 里（这是修掉的一个真缺陷）
     *
     * 原来 `compaction` 在 `PROCESS_KINDS` 里，于是被收进当时那一轮的
     * 折叠体。后果：用户把那一轮折起来，分界线也跟着消失 —— 而分界线
     * 恰恰是"往下读的时候要知道从哪开始模型记不清了"的唯一提示。
     *
     * 语义上它也不属于任何一轮：压缩发生在轮与轮之间，是运行时对
     * 整个会话的维护动作。所以这里先 flush 掉当前 turn，再把它作为
     * 独立的 `block` 分组放进序列，位置就是它在原始块序里的位置。
     */
    if (b.kind === "compaction") {
      flush();
      out.push({ kind: "block", key: b.id, block: b });
      continue;
    }
    if (b.kind === "user") {
      flush();
      current = { user: b, rest: [] };
      continue;
    }
    if (current) {
      current.rest.push(b);
      continue;
    }
    // turn 之前的内容：如实呈现，不改写归属
    out.push({ kind: "block", key: b.id, block: b });
  }
  flush();
  return out;
}

function buildTurn(user: ChatBlock, rest: ChatBlock[]): TurnGroup {
  /**
   * 答案的判定：turn 内**最后一个有正文的 assistant**。
   *
   * 为什么不是"第一个"或"全部"：模型可能交替输出"解释一段 → 调工具 →
   * 再解释"。中间那些解释是过程的一部分（它们解释的是即将执行的动作），
   * 只有最后落地的才是对这一问的回答。
   *
   * 这一条也保证了"纯工具轮次"不会凭空造出答案 —— 没有正文就没有 answer，
   * 折叠体的 header 会带着状态继续可见（失败/待办不能被藏）。
   */
  let answer: ChatBlock | null = null;
  for (let i = rest.length - 1; i >= 0; i -= 1) {
    const b = rest[i];
    if (b.kind === "assistant" && hasText(b)) {
      answer = b;
      break;
    }
  }

  const body: ChatBlock[] = [];
  const attached: ChatBlock[] = [];
  for (const b of rest) {
    if (b === answer) continue;
    if (ALWAYS_VISIBLE_KINDS.has(b.kind)) {
      attached.push(b);
      continue;
    }
    /**
     * 空文本 assistant 块（历史里纯 toolCall 轮次的产物）不进 body：
     * 它渲染出来是一个只有边框的空壳，既不算过程也不算答案。
     */
    if (b.kind === "assistant" && !hasText(b)) continue;
    if (PROCESS_KINDS.has(b.kind) || b.kind === "assistant") {
      body.push(b);
      continue;
    }
    // 兜底：意料之外的块类型不丢，归为附注
    attached.push(b);
  }

  return {
    kind: "turn",
    key: `turn-${user.id}`,
    turnId: user.id,
    user,
    answer,
    body,
    /**
     * 附注在这里合并连续拒绝。
     *
     * 事件层不相邻（两次审批之间夹着工具块），归到本轮尾部后才真正相邻 ——
     * 所以"三次拒绝显示成一行 ×3"只能在这一层做，见 `approval-note.ts`。
     */
    attached: mergeDenyNotes(attached),
  };
}

/**
 * 折叠体里有几步是**当前可见**的。
 *
 * 这个数字决定两件事：为 0 时不画折叠体（没有可展开的内容，画个空箭头
 * 是纯噪音）；大于阈值时默认收起。
 *
 * `showThinking` 为 false 时已完成的思考不占步数 —— 用户明确表示不想看
 * 推理，它就不该把折叠体撑到"看起来有很多东西"。
 */
export function visibleStepCount(
  body: ChatBlock[],
  opts: { showThinking: boolean; live: boolean },
): number {
  let n = 0;
  for (const b of body) {
    if (b.kind === "thinking") {
      if (opts.showThinking || isLiveThinking(b)) n += 1;
      continue;
    }
    if (b.kind === "assistant" && !hasText(b)) continue;
    n += 1;
  }
  return n;
}

/**
 * 折叠体首次渲染是否展开。
 *
 * 规则（对齐 pi-desktop `activity-group-folding.ts` 的语义）：
 *   · 本**轮**还在跑 → 展开。工作进行中折起来，用户就看不到在做什么了
 *   · 步数 ≤ 4 → 展开。小规模折起来省不了什么，反而多一次点击
 *   · 其余（已完成且规模大）→ 收起
 *
 * ## 为什么"含思考"不单独触发展开
 *
 * 我第一版把「含可见思考 → 展开」写成硬条件，E2E 立刻证明它是错的：
 * 一个 6 步的长轮次因为带一段推理就永远展开，规模判断完全失效 ——
 * 用户最想折起来的那种长轮次反而折不起来。
 *
 * pi-desktop 的 `visibleReasoning` 条件是在**分组层面**生效的：它防止
 * 「隐藏思考制造一个空的分组外壳」。而这一层（整轮）的展开与否，
 * 应当由活跃度和规模决定。推理内容在折叠体内，展开一次就能看到，
 * 不需要因为它存在就把整轮撑开。
 *
 * 换句话说：`showThinking` 控制**推理行渲不渲染**，不控制**整轮折不开开**。
 * 两件事混在一起会让开关产生意想不到的副作用。
 */
export function turnStartsOpen(
  steps: number,
  opts: { live: boolean },
): boolean {
  if (steps === 0) return false;
  return opts.live || steps <= TURN_AUTO_OPEN_MAX_ITEMS;
}
