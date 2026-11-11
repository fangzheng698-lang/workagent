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

/**
 * 一条验收标准。key 在同一份目标内稳定，用于手动覆盖的寻址。
 */
export interface Criterion {
  key: string;
  text: string;
}

/**
 * 编辑器里的一条标准：正文 + 可选验证命令。
 *
 * ## 为什么把验证命令放进标准，而不是放一个"验收脚本"字段
 *
 * LobeHub（packages/const/src/verify.ts）把判据分三类：program / agent / llm，
 * 其中 program 就是"跑一条确定性命令看退出码"。这里取它的最小子集：
 * 一条标准最多带一条命令。命令由**宿主**执行，退出码说了算——
 * 模型在回复里打的勾对带命令的标准无效，防止"自评放水"。
 *
 * ## check 是可选的，而且必须保持可选
 *
 * 不是每条标准都能机器判定（"界面不闪烁"没法写命令）。判不了的标准
 * 保持模型自评 + 人审，不假装能自动判——这是诚实边界，不是功能缺失。
 */
export interface CriterionDraft {
  text: string;
  /** 验证命令（可空）。由主进程在会话工作区内执行，退出码 0 = 达标。 */
  check?: string;
}

/** 把字符串或旧格式归一成 CriterionDraft（loadCriteria / 调用方兼容用）。 */
export function normalizeCriterion(x: string | CriterionDraft): CriterionDraft {
  if (typeof x === "string") return { text: x };
  return { text: x.text ?? "", check: x.check?.trim() || undefined };
}

/** 用户正在编辑的一份目标。 */
export interface GoalDraft {
  objective: string;
  criteria: CriterionDraft[];
}

/**
 * 标准判定四态。
 *
 * `errored`（验不了）借自 LobeHub verify.ts 的硬规则：**验证器跑不起来
 * 不是交付判定**。超时、命令不存在、会话外目录被拒——这些都记 errored，
 * 绝不能混进 unmet：一是用户会误以为"做砸了"，二是将来接续跑时
 * errored 绝不允许触发自动重跑（LobeHub 的教训：那会稳定产出盲修轮）。
 */
export type CriterionStatus = "met" | "unmet" | "unknown" | "errored";

export const EMPTY_GOAL: GoalDraft = { objective: "", criteria: [] };/** 第 i 条（0 起）标准的 key。 */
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
 * 标准行末尾的反引号命令段（`` `命令` ``）解析为该条的验证命令，
 * 不带命令段的标准只有文本。
 *
 * 没有列表项时全部算目标、标准为空——那是普通描述，不是结构化目标。
 */
export function parseGoalDraft(raw: string): GoalDraft {
  const lines = raw.split("\n");
  const objectiveLines: string[] = [];
  const criteria: CriterionDraft[] = [];
  let inList = false;

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const m = /^(?:[-*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(t);
    if (m) {
      inList = true;
      const raw = m[1].trim();
      if (!raw) continue;
      /* 行尾反引号命令段 → check。只认"末尾一段"，中途的代码引用不算。 */
      const cm = /^(.*)\s+`([^`]+)`\s*$/.exec(raw);
      criteria.push(cm ? { text: cm[1].trim(), check: cm[2].trim() } : { text: raw });
      continue;
    }
    /* 列表开始后遇到的非列表行：忽略（多半是列表间的说明段） */
    if (inList) continue;
    objectiveLines.push(t);
  }

  return { objective: objectiveLines.join("\n"), criteria };
}

/** 目标能不能发：必须有目标正文 + 至少一条有正文的标准（命令可空）。 */
export function isValidGoal(draft: GoalDraft): { ok: boolean; reason?: string } {
  if (!draft.objective.trim()) return { ok: false, reason: "先写要达成的目标" };
  const real = draft.criteria.map((c) => normalizeCriterion(c).text.trim()).filter(Boolean);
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
 *
 * ## 为什么验证命令不进提示词
 *
 * 命令由宿主执行，判定与模型的回复无关。写进去只会诱导模型去"执行命令
 * 然后汇报结果"——那是抢宿主的活，而且它汇报的退出码没有证据链。模型
 * 只需要知道：这类标准它不用打勾。
 */
export function formatGoalPrompt(
  objective: string,
  criteria: Array<string | CriterionDraft>,
  attachments: Array<string | { path: string; isDir?: boolean }> = [],
): string {
  const normed = criteria.map(normalizeCriterion);
  const list = normed.map((c, i) => `${i + 1}. ${c.text.trim()}`).join("\n");
  /**
   * 附件统一走 `formatAttachmentList`：目录/压缩包/视频需要标注"该怎么读"，
   * 只给路径的话模型会直接 `read` 一个目录（必然报错，白烧一轮）。
   * 兼容老的 `string[]` 入参，避免所有调用点被迫改写。
   */
  const items = attachments.map((a) => (typeof a === "string" ? { path: a } : a));
  const files = items.length > 0 ? `\n\n相关文件：\n${formatAttachmentList(items)}` : "";
  const hasChecks = normed.some((c) => c.check);
  /**
   * 带验证命令的标准：宿主会跑，模型不必自评。必须明说，否则模型会
   * 按老习惯给每条都打勾——打了勾会被宿主判定覆盖，但多余的勾会让
   * 用户误以为这条也是"模型自己认的"。
   */
  const checkNote = hasChecks
    ? `\n\n其中标了验证命令的标准**不用你自评**——宿主会自动执行命令并判定，你只负责把工作做完。`
    : "";
  /**
   * 模式声明统一走 `buildModeBlock("goal")`，不再在这里手拼
   * `[工作模式：目标]` —— 两处都写会让新增模式时容易漏掉一边，
   * 且措辞会各自漂移（这里保留目标模式特有的验收块格式，
   * 因为要插入用户填的标准原文）。
   */
  return (
    `${buildModeBlock("goal")}\n` +
    `目标：\n${objective.trim()}\n\n` +
    `验收标准：\n${list}${files}${checkNote}\n\n` +
    `请自主选择实现路径去达成上面的目标。完成后对**没有验证命令**的标准逐条自评，` +
    `并在回复末尾输出验收块，格式必须严格如下（标准行用上面的原文，一行一条，` +
    `顺序不限；带验证命令的标准不要写进验收块）：\n\n` +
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
  /** 验不了条数（验证命令跑不起来/超时/被拒）。UI 显示"验不了"。 */
  errored: number;
  /** 验证命令还在跑。不算未达标，也不算待定。 */
  running: number;
}

/** 统计进度。manual 是用户手动覆盖（key → 是否达标）。running 是验证尚未返回。 */
export function goalProgress(
  statuses: Array<CriterionStatus | "running">,
  manual: Record<string, boolean> = {},
): GoalProgress {
  let met = 0;
  let pending = 0;
  let errored = 0;
  let running = 0;
  statuses.forEach((s, i) => {
    const key = criterionKey(i);
    const eff = key in manual ? (manual[key] ? "met" : "unmet") : s;
    if (eff === "met") met += 1;
    if (eff === "unknown") pending += 1;
    if (eff === "errored") errored += 1;
    if (eff === "running") running += 1;
  });
  return { met, total: statuses.length, pending, errored, running };
}

/** 状态的中文标签（UI 与门禁共用一份，避免两处措辞不一致）。 */
export function statusLabel(s: CriterionStatus): string {
  return s === "met"
    ? "已达标"
    : s === "unmet"
      ? "未达标"
      : s === "errored"
        ? "验不了"
        : "待定";
}

/* ── 观察式续跑（observe-only）──
 *
 * dsh-superagent 的 accept mode 纪律本地化：主动行为**先只记录**，
 * 行为对了几次才升级为真执行。这里记录的是"如果续跑开着，会重发什么"。
 * 绝不自动再开一轮——那一步要有真实误判数据后才允许讨论。
 */

/** 一条观察记录里"会重发"的标准。 */
export interface WouldRerunItem {
  key: string;
  text: string;
  /** 该条的验证命令（无命令的自评未达标也记，供人看）。 */
  check: string | null;
  status: Exclude<CriterionStatus, "met">;
}

/** 一条"如果续跑开着会做什么"的计划（纯数据，不携带任何执行权）。 */
export interface ObserveRerunPlan {
  /** 未达标 → 建议重发哪条标准的上下文。 */
  wouldRerun: WouldRerunItem[];
  /** 验不了 → 建议先修验证器再判（对应 LobeHub recover_verification 分支）。 */
  wouldRecheck: WouldRerunItem[];
}

/**
 * 观察式续跑计划：回合结束后对照发出去的标准算"该不该续、续什么"。
 *
 * ## 为什么 unknown 不入桶
 *
 * unknown 是"模型没说"，可能的下一步是问模型或人审，不是重跑工作；
 * 塞进 wouldRerun 会让"格式没写对"变成"整条工作重做"。
 *
 * ## 为什么全 met 必须返回 null
 *
 * 零噪音纪律（dsh 000-philosophy）：健康状态不占任何人的注意力。
 * 目标全部达标时，观察层必须完全沉默——一条记录也不该有。
 */
export function planObserveRerun(
  criteria: CriterionDraft[],
  statuses: Array<CriterionStatus | "running">,
  manual: Record<string, boolean> = {},
): ObserveRerunPlan | null {
  const plan: ObserveRerunPlan = { wouldRerun: [], wouldRecheck: [] };
  criteria.forEach((c, i) => {
    const raw = statuses[i];
    if (!raw || raw === "running") return; /* 还在验的不判定、不入桶 */
    const key = criterionKey(i);
    /* 有效状态 = 手动覆盖之后的。用户已终审的条目不再打扰。 */
    const eff: CriterionStatus = key in manual ? (manual[key] ? "met" : "unmet") : raw;
    if (eff === "met") return;
    if (eff === "unknown") return;
    const item: WouldRerunItem = {
      key,
      text: c.text.trim(),
      check: c.check?.trim() || null,
      status: eff,
    };
    if (eff === "errored") plan.wouldRecheck.push(item);
    else plan.wouldRerun.push(item);
  });
  if (plan.wouldRerun.length === 0 && plan.wouldRecheck.length === 0) return null;
  return plan;
}

/**
 * 单条标准的最终判定。
 *
 * ## 判定顺序（写死，模型插不了队）
 *
 * 1. 用户手动覆盖最高——用户看了输出说不达标，宿主跑出来的"通过"
 *    也不能盖回去（用户可能知道命令没测到的东西）。
 * 2. 有退出码 → 退出码说了算。0 = met，非 0 = unmet。模型打的勾
 *    **完全忽略**：它没有执行命令，它的勾只是猜测。
 * 3. 命令验不了（超时/找不到/会话外）→ errored。不算 unmet：
 *    LobeHub 的教训——验证器故障混进交付判定会引发盲修轮，还会
 *    让用户误以为工作做砸了。
 * 4. 没有命令 → 模型自评（met/unmet），没写 → unknown。
 */
export function evaluateCriterion(input: {
  /** 宿主执行结果。null = 没有验证命令。 */
  exitCode: number | null;
  /** 命令是否根本没能执行（spawn 失败/超时/目录被拒）。 */
  errored: boolean;
  /** 模型自评（parseVerdicts 的结果）。 */
  selfVerdict: CriterionStatus;
  /** 用户手动覆盖（key 在 manual 里即生效）。 */
  manual: Record<string, boolean>;
  /** 该条标准的 key。 */
  key: string;
}): CriterionStatus {
  if (input.key in input.manual) return input.manual[input.key] ? "met" : "unmet";
  if (input.errored) return "errored";
  if (input.exitCode !== null) return input.exitCode === 0 ? "met" : "unmet";
  return input.selfVerdict;
}

/* ── 验收标准的按会话持久化 ──
 *
 * 为什么单独存而不并进 prompt 草稿：标准是结构化的（数组），prompt 草稿
 * 是纯文本。混存要么改格式要么丢结构。键名带会话 id，与 draft.ts 同构。
 */

type Store = Pick<Storage, "getItem" | "setItem">;

const criteriaKey = (convId: string) => `cortex.criteria.${convId}`;

export function saveCriteria(store: Store, convId: string, criteria: CriterionDraft[]): void {
  try {
    /* 只存非空字段，旧版本读新数据不炸（老代码 filter typeof string 后
       纯文本条目仍在；带命令的条目会被老版本丢掉 check——单向兼容）。 */
    const body = criteria.map((c) =>
      c.check ? { text: c.text, check: c.check } : c.text,
    );
    store.setItem(criteriaKey(convId), JSON.stringify(body));
  } catch {
    /* 配额满就只在内存里留，不影响编辑 */
  }
}

/**
 * 读回标准。**必须兼容旧格式**：存量会话存的是 `string[]`，读出来
 * 归一成 `{ text, check: undefined }`，老会话打开时标准不丢、行为不变。
 */
export function loadCriteria(store: Store, convId: string): CriterionDraft[] {
  try {
    const raw = store.getItem(criteriaKey(convId));
    if (!raw) return [];
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    const out: CriterionDraft[] = [];
    for (const item of v) {
      if (typeof item === "string") {
        if (item.trim()) out.push({ text: item });
        continue;
      }
      if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
        const o = item as { text: string; check?: unknown };
        out.push(
          normalizeCriterion({ text: o.text, check: typeof o.check === "string" ? o.check : undefined }),
        );
      }
    }
    return out;
  } catch {
    return [];
  }
}
