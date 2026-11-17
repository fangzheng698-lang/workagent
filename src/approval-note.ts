/**
 * 审批结果旁注 —— 文本与合并规则。纯函数，零依赖（除 ChatBlock 类型）。
 *
 * ## 为什么要有这一层
 *
 * 原来每次审批结束都往对话里推一张**全宽蓝卡**：「已允许执行（仅本次）」。
 * 一次任务里连续放行五次，轮次尾部就堆出五张大卡（用户截图反馈：
 * "允许的多了满屏都是这个信息"，答案被顶走）。
 *
 * 而"允许"这件事在**点掉卡片的一瞬间就已经传达完了**：
 *   · 审批卡消失 = 决定已生效
 *   · 紧接着的工具卡从 running 走到 ok = "它真的执行了"的证据
 * 再补一条长住对话的蓝卡，占的是答案的位置，信息量是零。
 *
 * ## 现在的规则
 *
 *   · 允许（仅本次）—— **不留痕**。高频动作，留痕必刷屏
 *   · 允许（本会话）—— 留一行灰字。它改变了**后续行为**（同类命令不再问），
 *     不写下来用户就无从知道自己授权过什么；同一工具只留一次
 *   · 拒绝 —— 留一行灰字并**合并计数**，和会话授权一样限时消失。
 *     模型少做的那件事，工具行上的「已拦截」已经写着；再常驻一句
 *     「已拒绝执行」对用户没有新信息（用户反馈：有提示就行，过段时间消失）
 *
 * ## 为什么合并放在这里、而不是事件处理里
 *
 * 连续拒绝三次是三行灰字，仍然占屏；合并成「已拒绝执行 ×3」只有一行。
 * 但事件层根本不相邻 —— 两次审批之间夹着工具块，判"上一条是不是拒绝"
 * 永远判不中。渲染层把它们统一归到本轮尾部（`turn-group.ts` 的 attached），
 * 那里才是它们真正相邻的地方。
 */
import type { ChatBlock } from "./usePiRuntime";

/** 拒绝目标的展示上限：命令可能很长，旁注只留能认出是哪一条的长度。 */
const TARGET_MAX = 64;

/** 折叠空白并截断 —— 旁注是一行字，任何换行都会把它撑成一块。 */
export function compactTarget(target: string): string {
  const flat = (target ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= TARGET_MAX) return flat;
  return `${flat.slice(0, TARGET_MAX)}…`;
}

export type DenyInfo = { tool: string; target: string; count: number };

/**
 * 拒绝旁注的文案。
 *
 * 只在 `count > 1` 时加「×N（最近：…）」：单次拒绝要的是"拒了哪条"，
 * 多次要的是"拒了好几条，最近这条是这个"。两者都塞进一句话里会互相稀释。
 */
export function denyNoteText(d: DenyInfo): string {
  const head = d.count > 1 ? `已拒绝执行 ×${d.count}` : "已拒绝执行";
  const detail = [d.tool, compactTarget(d.target)].filter(Boolean).join(" ");
  if (!detail) return head;
  return d.count > 1 ? `${head}（最近：${detail}）` : `${head} · ${detail}`;
}

/** 会话级授权的文案。按工具一行，重复点击由调用方去重。 */
export function sessionGrantText(tool: string): string {
  return `已按会话授权：后续同类 ${tool || "命令"} 自动放行`;
}

/**
 * 审批结果 → 要落进对话的块。
 *
 * 这是**唯一**决定"审批留下了什么"的地方，门禁直接验它：
 * 允许（仅本次）必须返回空数组 —— 一旦有人把那张蓝卡加回来，门禁立刻红。
 */
export function approvalOutcomeBlocks(
  outcome: { allowed: boolean; scope: "once" | "session" },
  meta: { tool: string; target: string } | undefined,
  mkId: () => string,
  at: number,
): ChatBlock[] {
  if (outcome.allowed) {
    if (outcome.scope !== "session") return [];
    return [
      {
        id: mkId(),
        kind: "notice",
        at,
        quiet: true,
        ephemeral: true,
        text: sessionGrantText(meta?.tool ?? ""),
      },
    ];
  }
  const tool = meta?.tool ?? "";
  const target = meta?.target ?? "";
  const deny: DenyInfo = { tool, target, count: 1 };
  return [
    {
      id: mkId(),
      kind: "notice",
      at,
      quiet: true,
      ephemeral: true,
      deny,
      text: denyNoteText(deny),
    },
  ];
}

/**
 * 把相邻的拒绝旁注合并成一条（count 累加，明细取最近一次）。
 *
 * 只合并**相邻**的：中间隔着别的旁注（比如多 Agent 完成提示）时不合并 ——
 * 那意味着时间上并不连续，硬合并会把两段不同的上下文缝在一起。
 */
export function mergeDenyNotes(list: ChatBlock[]): ChatBlock[] {
  const out: ChatBlock[] = [];
  for (const b of list) {
    const last = out[out.length - 1];
    if (b.deny && last?.deny) {
      const merged: DenyInfo = { ...b.deny, count: last.deny.count + b.deny.count };
      out[out.length - 1] = { ...last, deny: merged, text: denyNoteText(merged) };
      continue;
    }
    out.push(b);
  }
  return out;
}

/**
 * 点了已失效的审批卡。
 *
 * 这是点击瞬间的反馈，不是对话内容。以前每次点击都往对话里推一张
 * 全宽蓝卡，连点几次就占掉大半个窗口。现在只留一行灰字，重复点击
 * 合并计数，到点由调用方收掉。
 */
export const STALE_APPROVAL_TEXT =
  "这张审批已经失效，点击没有生效。等模型重新发起后再点「允许本次」。";

/** 一次就一句；连点才加次数，避免几张一样的卡。 */
export function staleApprovalText(count: number): string {
  return count > 1 ? `${STALE_APPROVAL_TEXT}（已点 ${count} 次）` : STALE_APPROVAL_TEXT;
}

/**
 * 把「点了失效卡」写进对话，且全会话只留一条。
 *
 * 不看是否相邻：两次点击之间会夹着工具行，按相邻合并合不上。
 * 后一次点击只刷新次数，并沿用原来的 id，方便调用方重置消失计时。
 */
export function noteStaleApproval(
  blocks: ChatBlock[],
  mkId: () => string,
  at: number,
): { blocks: ChatBlock[]; id: string; fresh: boolean } {
  const hit = blocks.find((b) => b.staleApproval);
  if (hit?.staleApproval) {
    const count = hit.staleApproval.count + 1;
    return {
      fresh: false,
      id: hit.id,
      blocks: blocks.map((b) => (
        b.id === hit.id
          ? { ...b, at, staleApproval: { count }, text: staleApprovalText(count) }
          : b
      )),
    };
  }
  const id = mkId();
  return {
    fresh: true,
    id,
    blocks: [
      ...blocks,
      {
        id,
        kind: "notice",
        at,
        quiet: true,
        ephemeral: true,
        staleApproval: { count: 1 },
        text: staleApprovalText(1),
      },
    ],
  };
}
