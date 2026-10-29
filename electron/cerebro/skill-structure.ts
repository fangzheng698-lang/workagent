/**
 * 技能结构校验 —— 只看文本，不读盘、不审查安全。
 *
 * 安全审查回答“会不会害人”。这里回答“下次能不能照做”。
 */

export const SKILL_MAX_LINES = 150;

export interface SkillStructureIssue {
  rule: "frontmatter" | "sections" | "steps" | "length";
  message: string;
}

const REQUIRED_SECTIONS = ["触发条件", "执行步骤", "反模式", "验证方法"];
const TOOL_ONLY = /^(read|write|edit|bash|powershell|grep|find|ls|fetch|web_search)$/i;

export function validateSkillStructure(markdown: string): SkillStructureIssue[] {
  const text = String(markdown ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const issues: SkillStructureIssue[] = [];
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!front) {
    issues.push({ rule: "frontmatter", message: "缺少闭合的 frontmatter" });
  } else {
    const name = /^name:\s*([A-Za-z0-9-]+)\s*$/m.exec(front[1])?.[1] ?? "";
    const description = /^description:\s*\S/m.test(front[1]);
    if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(name)) {
      issues.push({ rule: "frontmatter", message: "name 不合法或缺失" });
    }
    if (!description) {
      issues.push({ rule: "frontmatter", message: "缺少 description" });
    }
  }

  const body = text.replace(/<!--[\s\S]*?-->/g, "").replace(/^---\n[\s\S]*?\n---\n?/, "");
  const missing = REQUIRED_SECTIONS.filter((title) => !new RegExp(`^##\\s+${title}`, "m").test(body));
  if (missing.length) issues.push({ rule: "sections", message: `缺少章节：${missing.join("、")}` });

  const steps = [...body.matchAll(/^\d+\.\s+(\S.*)$/gm)]
    .map((match) => match[1].trim())
    .filter((step) => !TOOL_ONLY.test(step));
  if (steps.length < 2) {
    issues.push({ rule: "steps", message: "执行步骤至少要有两条可照做的编号步骤" });
  }

  const lines = text.split("\n").length;
  if (lines > SKILL_MAX_LINES) {
    issues.push({ rule: "length", message: `SKILL.md 有 ${lines} 行，超过 ${SKILL_MAX_LINES} 行` });
  }
  return issues;
}
