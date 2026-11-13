/**
 * Anthropic 官方办公四件套的出厂副本与补种。
 *
 * ## 为什么要补种，而不是只放 userData
 *
 * Pi 只扫 `agentDir/skills`。桌面端配了网关时 agentDir 是
 * `userData/agent`，那是本机目录，不进 git、重装即丢。
 * 四件套（pptx / docx / xlsx / pdf）因此必须有一份随仓库走的副本，
 * 启动时缺哪件补哪件。
 *
 * ## 为什么缺才补，已有不覆盖
 *
 * 用户可能改过自己的 SKILL.md，或故意卸掉某一件。
 * 覆盖会把用户改动冲掉；每次启动都重拷也会把「我删了」变成「又回来了」。
 * 所以判据是目录里已经有一份可解析的 SKILL.md 就跳过。
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** 出厂四件套的目录名，与 frontmatter name 一致。 */
export const OFFICE_SKILL_NAMES = ["pptx", "docx", "xlsx", "pdf"] as const;

/**
 * 工程纪律四件套。来自 mattpocock/skills 的摘录，不是整仓。
 *
 * 只留 Cortex 能消费的：诊断环、接缝上的 TDD、追问正文、用户显式调用的入口。
 * 不带 issue-tracker 工作流（implement / to-spec / triage / wayfinder）。
 * grill-me 自带 disable-model-invocation，不会进每轮提示。
 */
export const ENGINEERING_SKILL_NAMES = ["diagnosing-bugs", "tdd", "grilling", "grill-me"] as const;

export type OfficeSkillName = (typeof OFFICE_SKILL_NAMES)[number];

export interface OfficeSkillSeedResult {
  /** 本次新拷进去的技能名。 */
  seeded: string[];
  /** 目标里已有 SKILL.md，未动。 */
  skipped: string[];
  /** 源目录缺这件，无法补。 */
  missing: string[];
}

/**
 * 出厂副本在哪。
 *
 * 打包后 electron-builder 把 `resources/skills` 放到 `process.resourcesPath/skills`
 * （extraResources，不进 asar，fs.cpSync 读得到）。
 * 开发时 appPath 就是仓库根，副本在 `resources/skills`。
 * 两条都没有时仍返回开发路径，调用方按 missing 处理，不抛。
 */
export function resolveBundledOfficeSkillsDir(opts: {
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  cwd: string;
}): string {
  if (opts.isPackaged) {
    const packaged = path.join(opts.resourcesPath, "skills");
    if (fs.existsSync(packaged)) return packaged;
  }
  const candidates = [
    path.join(opts.appPath, "resources", "skills"),
    path.join(opts.cwd, "resources", "skills"),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

export function seedOfficeSkills(skillsRoot: string, sourceDir: string): OfficeSkillSeedResult {
  return seedNamedSkills(skillsRoot, sourceDir, OFFICE_SKILL_NAMES);
}

/** 与办公四件套同一条规则：缺才补，已有不覆盖，源缺失不抛。 */
export function seedEngineeringSkills(skillsRoot: string, sourceDir: string): OfficeSkillSeedResult {
  return seedNamedSkills(skillsRoot, sourceDir, ENGINEERING_SKILL_NAMES);
}

/**
 * 把 `sourceDir/<name>` 补进 `skillsRoot/<name>`。
 *
 * 只在目标没有 SKILL.md 时拷贝。源缺失记入 missing，不抛 ——
 * 缺一件技能不该让整个运行时起不来。
 */
function seedNamedSkills(
  skillsRoot: string,
  sourceDir: string,
  names: readonly string[],
): OfficeSkillSeedResult {
  const seeded: string[] = [];
  const skipped: string[] = [];
  const missing: string[] = [];

  for (const name of names) {
    const src = path.join(sourceDir, name);
    const dest = path.join(skillsRoot, name);
    const srcSkill = path.join(src, "SKILL.md");
    const destSkill = path.join(dest, "SKILL.md");
    if (!fs.existsSync(srcSkill)) {
      missing.push(name);
      continue;
    }
    if (fs.existsSync(destSkill)) {
      skipped.push(name);
      continue;
    }
    fs.mkdirSync(skillsRoot, { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
    seeded.push(name);
  }

  return { seeded, skipped, missing };
}
