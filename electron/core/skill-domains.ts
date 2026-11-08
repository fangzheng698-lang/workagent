/**
 * 技能按域过滤 —— 让每个智能体只看得到自己域内的技能。
 *
 * ## 为什么需要它（实测数据）
 *
 * 2026-10-25 抓包（`/tmp/cerebro-provider-request.json`），编码智能体一轮请求：
 *
 *   system prompt 总长         41,429 字符
 *   其中 <available_skills>    36,818 字符（88%）
 *   技能条目                   79 条
 *   与该轮编码任务无关         69 条（87%，baoyu-comic / wecomcli-todo / ab-test-setup …）
 *
 * 也就是说：改个代码，上下文里有近 11k tokens 是别的领域的技能说明。
 * 两个后果，都不是"浪费一点钱"那么轻：
 *   1. **注意力稀释** —— 技能是靠 description 语义匹配来选的，
 *      69 条无关条目把真正该用的那几条埋在噪音里；
 *   2. **域间串味** —— 渗透技能与投标技能同时在场时，
 *      模型可能拿投标的模板去写渗透报告（方法论误用）。
 *
 * ## 设计取舍：为什么按「域」而不是按「技能白名单」
 *
 * 白名单（preset 里列 79 个技能名）不可维护：装一个新技能就要改 N 个预设。
 * 域是可枚举的、稳定的、跟业务语义对齐的 —— 加技能只需标一个域，
 * 加智能体只需声明它属于哪几个域。
 *
 * ## 三条不变量（改这个文件前先读）
 *
 * 1. **fail-open**：过滤结果为空时**不过滤**并 warn。技能全消失比看错技能
 *    更危险 —— 用户看到的是"agent 突然不会做事了"，且没有任何报错。
 * 2. **general 恒在**：跨域通用技能（修 mojibake、恢复 git 文件）对任何域
 *    都有用，永远保留。域过滤只砍"明确属于别的域"的。
 * 3. **只影响"看得到什么"，不影响"能做什么"**：能力的真实边界是工具集 +
 *    信任级别。技能过滤绝不参与安全判定 —— 否则隔离会悄悄改变安全语义。
 */

import * as fs from "node:fs";

/** 跨域通用技能所在的域，永远保留。 */
export const GENERAL_DOMAIN = "general";

/**
 * 域标识。故意用固定字符串而非自由文本：
 * 自由文本三个月后必然出现 "security"/"Security"/"安全" 三个域并存。
 */
export type SkillDomain =
  | "general"
  | "coding"
  | "pentest"
  | "ctf"
  | "bid"
  | "office"
  | "content"
  | "growth"
  | "data"
  | "im";

/** 内置域 + 展示名（设置页用）。 */
export const SKILL_DOMAIN_LABELS: ReadonlyArray<{ id: SkillDomain; label: string }> = [
  { id: "general", label: "通用（恒启用）" },
  { id: "coding", label: "编码 / 工程" },
  { id: "pentest", label: "渗透测试" },
  { id: "ctf", label: "CTF 竞赛" },
  { id: "bid", label: "投标 / 方案" },
  { id: "office", label: "文档办公" },
  { id: "content", label: "内容创作" },
  { id: "growth", label: "增长 / 营销" },
  { id: "data", label: "数据分析" },
  { id: "im", label: "IM 与协作平台" },
];

/** 技能的最小形状（只取过滤需要的字段，便于单测不依赖 SDK 类型）。 */
export interface DomainedSkill {
  name: string;
  description?: string;
  filePath?: string;
}

/**
 * 从 SKILL.md 的 frontmatter 读取 `domain:`。
 *
 * 为什么在过滤时现读文件而不是预先索引：技能目录是用户可随时手改的
 * （连外部仓库克隆进来的也算），索引一旦落后就会出现"改了 domain 不生效"。
 * 只读前 1KB —— frontmatter 必然在最前面，读全文件是浪费。
 *
 * 读失败一律返回 null（fail-open：坏文件不该导致技能被隐藏）。
 */
export function readSkillDomainTag(filePath: string): string | null {
  if (!filePath) return null;
  try {
    const head = fs.readFileSync(filePath, "utf-8").slice(0, 1024);
    // 只在 frontmatter 区内找，避免正文里出现 "domain:" 被误当成标签
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head.replace(/^\uFEFF/, ""));
    if (!fm) return null;
    const m = /^\s*domain\s*:\s*(.+)$/m.exec(fm[1]);
    if (!m) return null;
    const v = m[1].trim().replace(/^["']|["']$/g, "").toLowerCase();
    return v || null;
  } catch {
    return null;
  }
}

/**
 * 关键词推断（**只用于生成建议，不参与运行时过滤**）。
 *
 * 为什么不做成运行时启发式：按名字猜域必然误判 ——
 * `security-audit` 是编码域的工具，`security-center` 却是渗透域的；
 * 一旦猜错，用户在渗透任务里就找不到它，且没有任何提示。
 * 所以推断只用来生成一份**可审阅的**候选表，最终配置由人或脚本写入索引。
 */
const DOMAIN_KEYWORDS: ReadonlyArray<{ domain: SkillDomain; kws: string[] }> = [
  { domain: "pentest", kws: ["pentest", "exploit", "vuln", "nmap", "burp", "sqli", "xss", "cve", "红队", "渗透", "漏洞"] },
  { domain: "ctf", kws: ["ctf", "pwn", "reverse", "crypto-challenge", "flag", "misc-challenge", "夺旗"] },
  { domain: "bid", kws: ["bid", "tender", "标书", "投标", "方案", "proposal", "rfi", "rfp"] },
  { domain: "office", kws: ["docx", "xlsx", "pptx", "pdf", "pandoc", "office", "word", "excel", "slide", "文档"] },
  { domain: "content", kws: ["baoyu", "copywriting", "article", "illustrator", "comic", "infographic", "cover-image", "xhs", "wechat", "post-to"] },
  { domain: "data", kws: ["analytics", "sql", "pandas", "chart", "dashboard", "ab-test", "metrics", "数据"] },
  { domain: "coding", kws: ["coding", "code", "debug", "test", "git", "repo", "build", "deploy", "refactor", "lint", "typescript", "docker", "trace", "诊断"] },
];

/** 推断建议域；命中不了返回 general（宁可通用，不要乱归域）。 */
export function inferSkillDomain(name: string, description = ""): SkillDomain {
  const hay = `${name} ${description}`.toLowerCase();
  for (const { domain, kws } of DOMAIN_KEYWORDS) {
    if (kws.some((k) => hay.includes(k))) return domain;
  }
  return GENERAL_DOMAIN;
}

/**
 * 解析一个技能的真实域：frontmatter 标签 > 索引表 > general。
 *
 * ## 为什么索引要同时按 name 和目录名查（真实踩坑）
 *
 * Pi 的 `skill.name` 取自 SKILL.md 的 frontmatter `name:`，**不等于**
 * 目录名。实测：目录 `prd-writing/`，frontmatter 里写的是
 * `name: Agent PRD撰写辅助Skill` —— 索引按目录名登记，查 `skill.name`
 * 永远查不到，于是整批技能静默落入 general（恒保留），
 * 过滤看起来"生效了"（79→18），但那 18 条里有一半是本该校验掉的。
 *
 * 症状极隐蔽：不报错、不漏日志，只是技能数比预期多。
 *
 * 所以按两个键依次查：先 frontmatter name（作者本意），再目录名
 * （我们的出厂索引习惯按目录写）。任一命中即可。
 */
export function resolveSkillDomain(
  skill: DomainedSkill,
  index: Record<string, string> = {},
): string {
  const tagged = readSkillDomainTag(skill.filePath ?? "");
  if (tagged) return tagged;
  const byName = index[skill.name];
  if (typeof byName === "string" && byName.trim()) return byName.trim().toLowerCase();
  const dirKey = skillDirName(skill.filePath ?? "");
  if (dirKey) {
    const byDir = index[dirKey];
    if (typeof byDir === "string" && byDir.trim()) return byDir.trim().toLowerCase();
  }
  return GENERAL_DOMAIN;
}

/** 从 `<...>/skills/<dir>/SKILL.md` 取出 `<dir>`；取不到返回空串。 */
export function skillDirName(filePath: string): string {
  if (!filePath) return "";
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) return "";
  const last = parts[parts.length - 1];
  // filePath 是 SKILL.md 时，目录名是倒数第二段
  return last.toLowerCase() === "skill.md" ? (parts[parts.length - 2] ?? "") : "";
}

/**
 * 按域过滤技能。**这是唯一被运行时调用的函数。**
 *
 * @param skills   当前加载器扫出来的全部技能
 * @param domains  preset 声明的域；`undefined` = 不过滤（向后兼容）
 * @param index    技能名 → 域的手工索引（可选）
 *
 * 返回过滤后的列表 + 一份"发生了什么"的说明，供 UI 与日志使用 ——
 * 静默过滤是最难排查的故障形态，所以被砍掉多少必须能说出来。
 */
export function filterSkillsByDomain<T extends DomainedSkill>(
  skills: T[],
  domains: string[] | undefined,
  index: Record<string, string> = {},
): { skills: T[]; total: number; kept: number; dropped: string[]; failOpen: boolean } {
  const total = skills.length;
  // 未声明域 = 不过滤。老配置（含刚升级的用户）行为完全不变。
  if (!domains || domains.length === 0) {
    return { skills, total, kept: total, dropped: [], failOpen: false };
  }
  const allow = new Set(domains.map((d) => String(d).trim().toLowerCase()).filter(Boolean));
  allow.add(GENERAL_DOMAIN);

  const kept: T[] = [];
  const dropped: string[] = [];
  for (const s of skills) {
    const d = resolveSkillDomain(s, index);
    if (allow.has(d)) kept.push(s);
    else dropped.push(`${s.name}(${d})`);
  }

  /**
   * fail-open：一个都不剩说明配置错了（域名字打错 / 分类全错）。
   * 此时保持全量并标记 failOpen，让调用方 warn —— 而不是让智能体
   * 手里空无一物。这正是"宁可见错，不可不见"。
   */
  if (kept.length === 0 && total > 0) {
    return { skills, total, kept: total, dropped: [], failOpen: true };
  }
  return { skills: kept, total, kept: kept.length, dropped, failOpen: false };
}
