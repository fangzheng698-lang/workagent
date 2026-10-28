/**
 * 目标模式（Goal mode）的纯逻辑。
 *
 * ## 这个模式解决什么
 *
 * chat 是"我问一句它答一句"；plan 是"先看方案再动手"；agents 是"多智能体
 * 分工"。它们都在回答"怎么执行"。还有一种问法没人回答：
 *
 *   **"我只说清要达成什么、怎么算达成，路径你自己定。"**
 *
 * 这就是目标模式。用户写目标 + 验收标准，智能体自主选路径，完成后逐条
 * 自评。适合"我知道我要什么，但不想指定每一步"的任务。
 *
 * ## 为什么验收标准是结构化的，而不是写在正文里
 *
 * 因为要**跟踪**。计划可以看完就扔，验收标准得一条条对照——跑到一半
 * 要知道"还差哪条"。散在正文里的标准没法勾选、没法数进度。
 *
 * ## 为什么自评结果分三态，而不是"过/不过"
 *
 * 模型没说某条标准，可能是忘了、可能是认为显然、也可能是真的没做。
 * 把"没说"算成"没过"会冤枉一次成功的运行；算成"过了"是放水。所以第三态
 * **待定（unknown）**，UI 上明确显示"？"，由用户终审。
 */
import { buildModeBlock } from "./mode-block.js";
import { formatAttachmentList } from "./attachment-note.js";

/** 一条验收标准。key 在同一份目标内稳定，用于手动覆盖的寻址。 */
export interface Criterion {
  key: string;
  text: string;
}

/** 用户正在编辑的一份目标。 */
export interface GoalDraft {
  objective: string;
  criteria: string[];
}

export type CriterionStatus = "met" | "unmet" | "unknown";

export const EMPTY_GOAL: GoalDraft = { objective: "", criteria: [] };

/** 第 i 条（0 起）标准的 key。 */
export function criterionKey(i: number): string {
  return `c${i + 1}`;
}

/**
 * 从一段自由文本里解析出目标与标准（用于粘贴导入）。
 *
 * 规则：**第一条列表项之前的所有非空行是目标**，列表项是标准。
 * 认四种列表形态：`- `、`* `、`1. `、`- [ ] `（勾选框的勾选状态忽略——
 * 粘贴进来的旧清单，勾选状态对"要验收什么"没有意义）。
 *
 * 没有列表项时全部算目标、标准为空——那是普通描述，不是结构化目标。
 */
export function parseGoalDraft(raw: string): GoalDraft {
  const lines = raw.split("\n");
  const objectiveLines: string[] = [];
  const criteria: string[] = [];
  let inList = false;

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const m = /^(?:[-*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(t);
    if (m) {
      inList = true;
      const text = m[1].trim();
      if (text) criteria.push(text);
      continue;
    }
    /* 列表开始后遇到的非列表行：忽略（多半是列表间的说明段） */
    if (inList) continue;
    objectiveLines.push(t);
  }

  return { objective: objectiveLines.join("\n"), criteria };
}

/** 目标能不能发：必须有目标正文 + 至少一条验收标准。 */
export function isValidGoal(draft: GoalDraft): { ok: boolean; reason?: string } {
  if (!draft.objective.trim()) return { ok: false, reason: "先写要达成的目标" };
  const real = draft.criteria.map((c) => c.trim()).filter(Boolean);
  if (real.length === 0) return { ok: false, reason: "至少写一条验收标准——否则这只是普通对话" };
  return { ok: true };
}

/**
 * 拼出目标模式发送给运行时的提示词。
 *
 * ## 为什么把验收块格式写死在提示词里
 *
 * 没有固定格式，就得靠语义理解去猜"它认为自己做到没有"——猜错的代价是
 * 用户看到一个绿色的勾，实际没做。固定格式 + 严格解析，解析不出就是
 * 待定，不会放水。
 */
export function formatGoalPrompt(
  objective: string,
  criteria: string[],
  attachments: Array<string | { path: string; isDir?: boolean }> = [],
): string {
  const list = criteria.map((c, i) => `${i + 1}. ${c.trim()}`).join("\n");
  /**
   * 附件统一走 `formatAttachmentList`：目录/压缩包/视频需要标注"该怎么读"，
   * 只给路径的话模型会直接 `read` 一个目录（必然报错，白烧一轮）。
   * 兼容老的 `string[]` 入参，避免所有调用点被迫改写。
   */
  const items = attachments.map((a) => (typeof a === "string" ? { path: a } : a));
  const files = items.length > 0 ? `\n\n相关文件：\n${formatAttachmentList(items)}` : "";
  /**
   * 模式声明统一走 `buildModeBlock("goal")`，不再在这里手拼
   * `[工作模式：目标]` —— 两处都写会让新增模式时容易漏掉一边，
   * 且措辞会各自漂移（这里保留目标模式特有的验收块格式，
   * 因为要插入用户填的标准原文）。
   */
  return (
    `${buildModeBlock("goal")}\n` +
    `目标：\n${objective.trim()}\n\n` +
    `验收标准：\n${list}${files}\n\n` +
    `请自主选择实现路径去达成上面的目标。完成后逐条自评，并在回复末尾输出验收块，` +
    `格式必须严格如下（标准行用上面的原文，一行一条，顺序不限）：\n\n` +
    `[验收]\n` +
    `- [x] 第一条标准原文\n` +
    `- [ ] 第二条标准原文\n\n` +
    `已达标打 [x]，未达标打 [ ]。**没有十足把握的标准不要打 [x]**——` +
    `宁可留空由用户确认，也不要虚报。不要在验收块里增删行或改格式。`
  );
}

/**
 * 标准化用于比对的文本：**去掉所有空白**。
 *
 * 为什么连字符间空格一起去掉：标准是中英混排的（"无新增 warning"），
 * 模型引用时空格可有可无（"无新增warning"）。只压缩不消除的话，
 * 这两种写法对不上，一条明明达标的标准会变待定。
 */
function norm(s: string): string {
  return s.replace(/\s+/g, "");
}

/**
 * 从回复正文里解析验收块。
 *
 * ## 为什么按文本匹配而不是按行号
 *
 * 提示词说了"顺序不限"——模型按自己的逻辑重排标准是允许的。按行号对会
 * 把重排误判成全部未达标。
 *
 * ## 为什么找不到就是 unknown 而不是 unmet
 *
 * 没输出验收块的原因很多：忘了、被截断、把格式记错。一刀切算"未达标"
 * 会让用户以为智能体在汇报失败，其实只是没按格式说话。unknown 显示"？"，
 * 把判断权还给用户。
 */
export function parseVerdicts(text: string, criteria: string[]): CriterionStatus[] {
  const lines = text.split("\n");
  const byNorm = new Map<string, CriterionStatus>();
  let inBlock = false;
  let seenHeader = false;

  for (const line of lines) {
    const t = line.trim();
    if (!inBlock) {
      /* 验收头：独立一行。半角/全角括号、markdown 标题号都认——
         模型爱用哪种是它的自由，解析端不该因此漏掉整块。 */
      if (/^[#*\s]*[\[【]?验收[\]】]?[:：]?\s*$/.test(t)) {
        inBlock = true;
        seenHeader = true;
      }
      continue;
    }
    const m = /^(?:[-*]|\d+[.)])\s+\[([ xX])\]\s*(.+)$/.exec(t);
    if (m) {
      byNorm.set(norm(m[2]), m[1] === " " ? "unmet" : "met");
      continue;
    }
    /* 块内的非勾选行：空行跳过，其他内容意味着块结束 */
    if (t) break;
  }

  if (!seenHeader) return criteria.map(() => "unknown");
  return criteria.map((c) => byNorm.get(norm(c)) ?? "unknown");
}

export interface GoalProgress {
  met: number;
  total: number;
  /** 待定条数——UI 要显示"？"，不能混进未达标里。 */
  pending: number;
}

/** 统计进度。manual 是用户手动覆盖（key → 是否达标）。 */
export function goalProgress(
  statuses: CriterionStatus[],
  manual: Record<string, boolean> = {},
): GoalProgress {
  let met = 0;
  let pending = 0;
  statuses.forEach((s, i) => {
    const key = criterionKey(i);
    const eff = key in manual ? (manual[key] ? "met" : "unmet") : s;
    if (eff === "met") met += 1;
    if (eff === "unknown") pending += 1;
  });
  return { met, total: statuses.length, pending };
}

/** 状态的中文标签（UI 与门禁共用一份，避免两处措辞不一致）。 */
export function statusLabel(s: CriterionStatus): string {
  return s === "met" ? "已达标" : s === "unmet" ? "未达标" : "待定";
}

/* ── 验收标准的按会话持久化 ──
 *
 * 为什么单独存而不并进 prompt 草稿：标准是结构化的（数组），prompt 草稿
 * 是纯文本。混存要么改格式要么丢结构。键名带会话 id，与 draft.ts 同构。
 */

type Store = Pick<Storage, "getItem" | "setItem">;

const criteriaKey = (convId: string) => `cortex.criteria.${convId}`;

export function saveCriteria(store: Store, convId: string, criteria: string[]): void {
  try {
    store.setItem(criteriaKey(convId), JSON.stringify(criteria));
  } catch {
    /* 配额满就只在内存里留，不影响编辑 */
  }
}

export function loadCriteria(store: Store, convId: string): string[] {
  try {
    const raw = store.getItem(criteriaKey(convId));
    if (!raw) return [];
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
