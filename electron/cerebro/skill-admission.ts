/**
 * 自动沉淀的准入 —— skill-creator、质量评审、安全评审的运行时形态。
 *
 * 那三份东西原来不在这条路上：
 *   · skill-creator 是一份 SKILL.md。模型没 read 它，自动沉淀就不会执行它。
 *   · 质量评审是 src/skill-score.ts，只给开发期门禁扫盘，主进程不能 import src。
 *   · 安全评审在安装器里。新建草案以前只过结构校验，安全审查被绕开了。
 *
 * 所以这里不指望模型“想起来用技能”。落盘前必须走这三关。
 * 行数不是其中一关。
 */

import { auditSkillContent } from "./skill-installer.js";
import { validateSkillStructure, type SkillStructureIssue } from "./skill-structure.js";

/** 与开发期质量门禁同一条红线。低于此分不配当下次要照做的工作流。 */
export const SKILL_ADMISSION_MIN_SCORE = 60;

export interface SkillAdmission {
  ok: boolean;
  /** 给人看的失败原因。通过时为空。 */
  error: string;
  score: number;
  structure: SkillStructureIssue[];
  security: "pass" | "needs-confirm" | "blocked";
}

const SOFT = ["建议", "可以考虑", "根据情况", "灵活把握", "视情况而定", "酌情", "尽量"];

/**
 * 三关都过才允许写。
 *
 * 安全 blocked 直接拒绝，不因为“用户关了确认卡”就跳过。
 * needs-confirm 不在这里放行：自动沉淀没有第二次确认，有警告就不当合格技能。
 */
export function admitGeneratedSkill(markdown: string): SkillAdmission {
  const text = String(markdown ?? "");
  const structure = validateSkillStructure(text);
  const security = auditSkillContent(text, frontName(text) || "generated-skill").verdict;
  const score = scoreWorkflow(text, structure.length === 0);
  const reasons: string[] = [];
  if (structure.length) reasons.push(structure.map((issue) => issue.message).join("；"));
  if (security === "blocked") reasons.push("安全评审未通过");
  /**
   * needs-confirm 是“装之前给人看一眼”，不是“这不是技能”。
   * 自动沉淀默认还有确认卡。在这里再拒一次，合格工作流永远写不进去：
   * 步骤里出现 bash，安全规则就会报“可执行命令”。
   */
  if (score < SKILL_ADMISSION_MIN_SCORE) reasons.push(`质量评审 ${score} 分，低于 ${SKILL_ADMISSION_MIN_SCORE}`);
  return {
    ok: reasons.length === 0,
    error: reasons.join("；"),
    score,
    structure,
    security,
  };
}

function frontName(text: string): string {
  return /^name:\s*([A-Za-z0-9-]+)\s*$/m.exec(text)?.[1] ?? "";
}

/**
 * 工作流质量，不是行数。
 *
 * 只认 skill-creator 要求的四件事：何时触发、步骤可照做、有坑、失败了怎么办。
 * 散文、软化词、只有工具名，都会把分打到红线下。
 */
function scoreWorkflow(markdown: string, structured: boolean): number {
  const body = markdown.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  let score = structured ? 40 : 0;
  const steps = [...body.matchAll(/^\d+\.\s+(\S.*)$/gm)].map((m) => m[1].trim());
  const concrete = steps.filter((step) => !/^(read|write|edit|bash|powershell|grep|find|ls|fetch|web_search)$/i.test(step));
  if (concrete.length >= 2) score += 25;
  if (concrete.some((step) => /\/|`|[a-z][\w.-]*\s+\S|\.[\w]+/i.test(step))) score += 15;
  if (/失败时|失败则|失败后|如果失败|若失败|失败就|报错|否则|重试/.test(body)) score += 10;
  if (/^##\s+反模式/m.test(body) && /不要/.test(body)) score += 10;
  const soft = SOFT.reduce((n, word) => n + (body.split(word).length - 1), 0);
  score -= Math.min(20, soft * 5);
  if (concrete.length === 0) score = Math.min(score, 30);
  return Math.max(0, Math.min(100, score));
}
