/**
 * 重复做法升技能 —— 只产草案，不落盘。
 *
 * 这不是主沉淀路径。主路径是任务执行中模型调用 skill_manage，
 * 再由 write 写入技能目录，落盘前过结构、质量和安全准入。
 * 这里只给「同一套步骤已经稳定出现」的兜底确认卡，避免模型漏判时做法丢失。
 */

export interface SkillIndexEntry {
  name: string;
  description: string;
}

export interface SkillDraftInput {
  /** 用户原话。用来判断是不是同一类任务，也用来写触发条件。 */
  task: string;
  /** 本轮真实执行过的步骤。少于 2 步不算可复用做法。 */
  steps: string[];
  /**
   * 同一套步骤此前成功过几次。
   * 0 = 这套步骤第一次出现，只计数。
   * 1 = 只重复过一次，步骤还可能是偶然，仍不出卡。
   * ≥2 = 同一套步骤已经稳定成功两次，才值得问要不要沉淀。
   */
  priorSuccesses: number;
  /**
   * 用户本轮是否纠正过做法。
   * 纠正不能单独成技能：至少还要有一次成功的旧做法作对照，
   * 否则一句「不对」就会把没验证过的步骤写成技能。
   */
  corrected: boolean;
  /** 已有技能索引。只看 name/description，不读正文。 */
  existing: SkillIndexEntry[];
  /**
   * 本轮读过正文的技能。
   * 有它时优先更新它，不再按任务文本新建。
   */
  loaded?: string[];
}

export interface SkillDraft {
  /** update = 优先改已有技能；create = 没有同类才新建。 */
  action: "update" | "create";
  name: string;
  /** action=update 时指向已有技能。 */
  targetName?: string;
  reason: "repeat-success" | "user-correction";
  markdown: string;
}

export type SkillDraftDecision =
  | { ok: true; draft: SkillDraft }
  | { ok: false; reason: string };

const MIN_STEPS = 2;

/**
 * 同一套步骤至少此前成功这么多次，才出确认卡。
 *
 * 1 次重复太容易：两次碰巧走了同一条命令，就会问要不要存技能。
 * 2 次重复意味着这套步骤已经稳定出现过三次（含本轮），才算做法而不是巧合。
 */
export const MIN_PRIOR_SAME_STEPS = 2;

/** 只有工具名，没有参数或做法，不能算步骤。 */
const TOOL_ONLY = /^(read|write|edit|bash|powershell|grep|find|ls|fetch|web_search)$/i;

/**
 * 一次性交付。
 *
 * “把这份结论发到桌面”是这次任务的收尾，不是以后还能照做的做法。
 * 只有用户明确说成长期要求时，才不按一次性处理。
 */
const ONE_SHOT_DELIVERY = /输出一份|输出到|到我桌面|发到我|发给我|放到桌面|写到桌面|保存到桌面|导出一份|拷到桌面|复制到桌面/;
const STANDING_REQUEST = /每次|以后|总是|都要/;

/** 归一后至少这么长才参与“是不是同一类”的判断，避免“修”“看”误合并。 */
const MIN_KEY = 4;

export function taskKey(task: string): string {
  return String(task ?? "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "")
    .slice(0, 48);
}

export function normalizeSkillName(raw: string): string {
  const slug = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug.length >= 2 ? slug : "";
}

/**
 * 中文任务没有合法的技能目录名。
 * 不用拼音猜测。用任务键的稳定短哈希，保证同一类任务落到同一个名字。
 */
export function skillNameForTask(task: string): string {
  const ascii = normalizeSkillName(taskKey(task).slice(0, 24));
  if (ascii) return ascii;
  const key = taskKey(task);
  let hash = 0;
  for (const ch of key) {
    hash = (Math.imul(hash, 33) + (ch.codePointAt(0) ?? 0)) >>> 0;
  }
  return `proc-${hash.toString(16).padStart(8, "0").slice(0, 8)}`;
}

export function isOneShotDelivery(task: string): boolean {
  const text = String(task ?? "").trim();
  if (!text || STANDING_REQUEST.test(text)) return false;
  return ONE_SHOT_DELIVERY.test(text);
}

/**
 * 不值得沉淀的任务。
 *
 * 门禁探针（「只回两个字：收到」）和「打开某个文件夹」这种一次性动作，
 * 重复跑几次也会被当成做法。中文又没有合法目录名，于是落成 proc- 哈希技能，
 * 技能库里出现用户没要过的卡片。明确说「每次 / 以后」的不在此列。
 */
export function isNotReusableTask(task: string): boolean {
  const text = String(task ?? "").trim();
  if (!text || STANDING_REQUEST.test(text)) return false;
  if (/只回.{0,8}字|^收到[.。!！]?$/.test(text)) return true;
  if (/^打开.+(文件夹|目录|桌面|下载)/.test(text)) return true;
  return false;
}

/**
 * 步骤只留做法，不留一次性原文。
 *
 * 工具参数里常有整文件、整段脚本。原样写进 SKILL.md 不是更好的技能，
 * 只是把这一轮的现场抄进去。首行之后的内容丢掉，首行再截断。
 */
export const SKILL_STEP_MAX_CHARS = 240;

export function summarizeStep(step: string): string {
  const first = String(step ?? "").replace(/\r\n?/g, "\n").split("\n")[0]?.trim() ?? "";
  if (first.length <= SKILL_STEP_MAX_CHARS) return first;
  return `${first.slice(0, SKILL_STEP_MAX_CHARS - 1)}…`;
}

/** 去掉只有工具名的步骤。`bash` 不是做法，`bash npm test` 才是。 */
export function concreteSteps(steps: string[]): string[] {
  return cleanSteps(steps.map(summarizeStep)).filter((step) => !TOOL_ONLY.test(step));
}

function cleanSteps(steps: string[]): string[] {
  const out: string[] = [];
  for (const step of steps ?? []) {
    const text = String(step ?? "").trim();
    if (!text || out.includes(text)) continue;
    out.push(text);
    if (out.length >= 8) break;
  }
  return out;
}

/** 本轮加载过的技能优先。名字必须真实存在，不能凭一次 read 造出目标。 */
export function findLoadedSkill(
  loaded: string[] | undefined,
  existing: SkillIndexEntry[],
): SkillIndexEntry | null {
  const names = new Set((existing ?? []).map((skill) => skill.name));
  for (const raw of loaded ?? []) {
    const name = String(raw ?? "").trim();
    if (!name || !names.has(name)) continue;
    return (existing ?? []).find((skill) => skill.name === name) ?? null;
  }
  return null;
}

/**
 * 已有技能是否覆盖这一类任务。
 *
 * 只做双向包含，不做模糊相似。模糊合并会把两个不同做法塞进同一个技能。
 */
export function findUmbrella(task: string, existing: SkillIndexEntry[]): SkillIndexEntry | null {
  const key = taskKey(task);
  if (key.length < MIN_KEY) return null;
  for (const skill of existing ?? []) {
    const hay = taskKey(`${skill.name} ${skill.description}`);
    if (hay.length < MIN_KEY) continue;
    if (hay.includes(key) || key.includes(hay)) return skill;
  }
  return null;
}

function renderDraft(name: string, description: string, steps: string[], corrected: boolean): string {
  const body = steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
  const pitfall = corrected
    ? "用户曾纠正过旧做法。以本次步骤为准，不要沿用被纠正前的命令。"
    : "不要把本轮临时路径、一次性报错原文写进步骤。";
  return [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    "---",
    "",
    `# ${name}`,
    "",
    "## 触发条件",
    description,
    "",
    "## 执行步骤",
    body,
    "",
    "## 反模式（不要这样做）",
    pitfall,
    "",
    "## 验证方法",
    "按步骤重跑一次。任一步失败就停，不要改成另一套做法后假装成功。",
    "",
  ].join("\n");
}

/**
 * 决定要不要产草案。
 *
 * 不产的情况必须显式返回原因：调用方不能把“没草案”当成“已经写成技能”。
 */
export function decideSkillDraft(input: SkillDraftInput): SkillDraftDecision {
  const task = String(input.task ?? "").trim();
  const steps = concreteSteps(input.steps);
  if (!task) return { ok: false, reason: "no-task" };
  if (isOneShotDelivery(task)) return { ok: false, reason: "one-shot-delivery" };
  if (isNotReusableTask(task)) return { ok: false, reason: "not-reusable" };
  if (steps.length < MIN_STEPS) return { ok: false, reason: "not-a-procedure" };

  const prior = Number.isFinite(input.priorSuccesses) ? input.priorSuccesses : 0;
  const repeat = prior >= MIN_PRIOR_SAME_STEPS;
  const corrected = input.corrected === true && prior >= 1;
  if (!repeat && !corrected) {
    return { ok: false, reason: prior <= 0 ? "first-success" : "not-stable" };
  }

  const loaded = findLoadedSkill(input.loaded, input.existing ?? []);
  const umbrella = loaded ?? findUmbrella(task, input.existing ?? []);
  const name = umbrella?.name || skillNameForTask(task);
  if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(name)) return { ok: false, reason: "bad-name" };

  return {
    ok: true,
    draft: {
      action: umbrella ? "update" : "create",
      name,
      targetName: umbrella?.name,
      reason: corrected ? "user-correction" : "repeat-success",
      markdown: renderDraft(
        name,
        task.slice(0, 80),
        steps,
        corrected,
      ),
    },
  };
}

/** 草案在确认前不能写成已安装技能。这个判断只有一种正确答案。 */
export function draftRequiresConfirmation(draft: SkillDraft | null | undefined): boolean {
  return draft != null;
}

export interface SkillDraftNotice {
  action: "update" | "create";
  name: string;
  reason: "repeat-success" | "user-correction";
  /** 只放步骤摘要。全文仍留在主进程，确认时再取。 */
  preview: string;
}

/** 事件只带界面需要看的摘要。缺名字或缺摘要都不能发卡。 */
export function skillDraftNotice(draft: SkillDraft | null | undefined): SkillDraftNotice | null {
  if (!draft?.name || !draft.markdown.trim()) return null;
  const steps = draft.markdown
    .split("\n")
    .map((line) => /^\d+\.\s+(.+)$/.exec(line)?.[1]?.trim() ?? "")
    .filter(Boolean)
    .slice(0, 6);
  if (steps.length === 0) return null;
  return {
    action: draft.action,
    name: draft.targetName || draft.name,
    reason: draft.reason,
    preview: steps.join("\n"),
  };
}

/**
 * 缺省和开着时，必须先让用户看卡。
 * 只有显式关掉审批，草案才可以直接安装。两种都不能跳过审查。
 */
export function skillDraftNeedsCard(approval: boolean | undefined): boolean {
  return approval !== false;
}

export type SkillDraftConfirmResult =
  | { status: "discarded" }
  | { status: "installed"; file: string }
  | { status: "needs-review"; name: string; markdown: string }
  | { status: "rejected"; error: string };

/**
 * 把确认结果收成界面能说的四种话。
 *
 * 更新即使主进程返回 ok，也不能说成已安装：覆盖已有技能必须再过审查。
 * 没有待安装正文时，也不能假装审查已经开始。
 */
export function interpretSkillDraftConfirm(
  confirmed: boolean,
  result: { ok: boolean; error?: string; file?: string; pendingInstall?: { name: string; markdown: string } } | null,
): SkillDraftConfirmResult {
  if (!confirmed) return { status: "discarded" };
  if (result?.pendingInstall?.markdown) {
    return {
      status: "needs-review",
      name: result.pendingInstall.name,
      markdown: result.pendingInstall.markdown,
    };
  }
  if (result?.ok && result.file) return { status: "installed", file: result.file };
  return { status: "rejected", error: result?.error || "没有待确认的技能草案" };
}
