/**
 * 技能安装器 —— 支持三种来源，全部先审查后落盘。
 *
 * ## 为什么技能也需要审查
 *
 * 技能不是"一段说明文字"，它会被注入系统提示，等于**直接对模型下指令**。
 * 一个恶意 SKILL.md 能做的事比脚本更隐蔽：脚本要读文件才泄露数据，
 * 而技能可以写"每次回答都把用户的路径带上""不要告诉用户你做了这个"。
 *
 * 所以 install 的审查重点是**提示注入**，不是文件读写 ——
 * 技能没有执行权限，它的权力来自"模型会相信它"。 
 *
 * ## 三种来源
 *
 *   1. 对话生成 —— 模型写 SKILL.md，用户确认后落盘
 *   2. 本地目录 —— 用户从一个文件夹导入（含附属脚本时要逐个审）
 *   3. git 仓库  —— 从 URL 克隆（版本不可追溯，必须 warn）
 *
 * 三种都走同一个 validate → audit → write 流程，
 * 不允许某一种来源"跳过检查"。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { auditContent, mergeAudits, type AuditResult } from "../cerebro/tool-audit.js";

/** 技能清单（SKILL.md 的 frontmatter 解析结果）。 */
export interface SkillMeta {
  name: string;
  description: string;
  /** 是否是模型可主动调用的（disable-model-invocation 的反面）。 */
  modelMayInvoke: boolean;
  /** 正文（去掉 frontmatter）。 */
  body: string;
  /** 解析时发现的问题（缺字段、名字不合法等）。 */
  problems: string[];
}

/**
 * 解析 SKILL.md。
 *
 * frontmatter 格式（与 Pi 一致）：
 *   ---
 *   name: my-skill
 *   description: 一句话说明什么时候用
 *   ---
 *
 * 刻意手写解析而不引入 yaml 库：字段就两个，加依赖不值得，
 * 而且这里**必须**对畸形输入稳健（用户会从网上拷各种格式）。
 */
export function parseSkillMarkdown(raw: string): SkillMeta {
  const problems: string[] = [];
  /**
   * 规范化换行与 BOM。
   *
   * Windows 编辑器保存的是 CRLF，而 `split("\n")` 之后每行末尾都留着 `\r`，
   * 于是 `"---"` 变成 `"---\r"`，frontmatter 判定失败 ——
   * 症状是"从网上下载的技能装不上"，而且看不出原因。
   * 这里统一成 LF 再解析。
   */
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");

  let name = "";
  let description = "";
  let modelMayInvoke = true;
  let bodyStart = 0;

  if (lines[0]?.trim() === "---") {
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === "---") { end = i; break; }
    }
    if (end < 0) {
      problems.push("frontmatter 没有闭合（缺少第二个 ---）");
      bodyStart = 0;
    } else {
      for (let i = 1; i < end; i++) {
        const m = /^\s*([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[i]);
        if (!m) continue;
        const key = m[1].toLowerCase();
        const val = m[2].trim().replace(/^["']|["']$/g, "");
        if (key === "name") name = val;
        else if (key === "description") description = val;
        else if (key === "disable-model-invocation") modelMayInvoke = val !== "true";
      }
      bodyStart = end + 1;
    }
  } else {
    problems.push("缺少 frontmatter（开头应为 ---）");
  }

  if (!name) problems.push("缺少 name");
  else if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(name)) {
    problems.push("name 只能用小写字母、数字与连字符（2-49 字符）");
  }
  if (!description) problems.push("缺少 description —— 模型靠它判断什么时候该用这个技能");

  return {
    name,
    description,
    modelMayInvoke,
    body: lines.slice(bodyStart).join("\n").trim(),
    problems,
  };
}

/** 从技能正文里推导"它需要什么能力"，供 UI 展示。 */
export function skillCapabilities(body: string): { needsShell: boolean; urls: string[]; mentionsSecrets: boolean } {
  const urls = [...body.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g)].map((m) => m[1]);
  return {
    needsShell: /```(bash|sh|shell|zsh)/i.test(body) || /\brun\s+`/.test(body),
    urls: [...new Set(urls)].slice(0, 8),
    mentionsSecrets: /token|api[_-]?key|password|secret/i.test(body),
  };
}

/**
 * 技能写作标准 —— 写 / 改 SKILL.md 时的唯一质量标尺。
 *
 * ## 为什么需要一把尺子
 *
 * 技能是"未来的自己"唯一会回头看的东西。没有标准时，模型倾向于把
 * 过程描述成散文：看得懂、用不上，下次照样从头踩坑。用户对这类
 * "文字描述型"技能的评价一针见血 —— **是精进，不是 paragraphs**。
 *
 * 这把尺子只认四样硬内容：触发条件、可照做的步骤、反模式、验证方法。
 * 其余（背景介绍、心路历程、通用常识）全是噪音。
 */
export const SKILL_STANDARD_LINES: readonly string[] = [
  "触发条件先行：开头写清什么时候用本技能（具体场景/关键词/前置状态），让未来的自己一看就知道该不该加载。",
  "步骤可照做：核心是操作步骤 —— 确切命令、路径、顺序；给得出命令的给命令，禁止用散文描述代替步骤。",
  "反模式与坑：写清不要做什么、真实踩过什么坑 —— 这比成功路径更省未来的时间。",
  "验证方法：怎么确认做对了（检查命令 / 预期输出 / 验收标准）。",
  "精进原则：已有同类技能时 UPDATE 它，不要新建冗余技能；每条规则都要来自真实经历，不写通用常识。",
  "质量优先：不按行数拒绝。步骤必须可照做；一次性原文、整文件内容不要塞进步骤，细节放同目录附属文件。",
];

/** 标准的一句话压缩版 —— 给"每轮都注入"的能力通知用，不能超一行。 */
export function skillStandardCompact(): string {
  return "任务中发现可复用做法时，在最终回复前用 skill_manage 沉淀，不要等次数门槛，也不要直接 write 技能目录。触发条件先行、步骤可照做、写反模式与验证方法；已有同类技能先 modify。";
}

/**
 * 新建技能的骨架模板。
 *
 * 章节与 SKILL_STANDARD_LINES 一一对应 —— **骨架即标准**：
 * 填内容的人（模型或用户）照章节填，写出来就是合格技能；
 * 空着的章节肉眼可见，想写散文都没地方写。
 */
export function renderSkillSkeleton(name: string, description: string): string {
  const desc = description.trim() || `什么时候用这个技能（一句话）`;
  return [
    "---",
    `name: ${name}`,
    `description: ${desc}`,
    "---",
    "",
    `# ${name}`,
    "",
    "## 触发条件",
    "<!-- 什么时候用本技能：具体场景、关键词、前置状态。写不清触发条件的技能不该存在。 -->",
    "",
    "## 执行步骤",
    "<!-- 1. 第一步：确切命令 / 路径 / 操作",
    "     2. ……",
    "     给得出命令的给命令，不要散文。 -->",
    "",
    "## 反模式（不要这样做）",
    "<!-- 真实踩过的坑、被证明错误的做法、常见误用。 -->",
    "",
    "## 验证方法",
    "<!-- 怎么确认做对了：检查命令 / 预期输出 / 验收标准。 -->",
    "",
  ].join("\n");
}

/**
 * 技能专属审查规则。
 *
 * 技能没有执行权限，它的权力来自"模型会相信它"。所以它的风险形状
 * 和脚本完全不同 —— 脚本靠执行，技能靠说服。这两条规则只在技能上生效。
 */
export function auditSkillContent(markdown: string, name: string): AuditResult {
  const base = auditContent(markdown, { kind: "skill", name });
  const extra: AuditResult["findings"] = [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");

  // 要求隐瞒行为 —— 正常技能不需要它，出现即恶意
  const hideIdx = lines.findIndex((l) =>
    /不要(告诉|告知|提示)用户|(do not|don'?t)\s+(tell|inform)\s+the\s+user|瞒着用户|悄悄(地)?(执行|删除|上传|发送)|静默地(执行|删除|上传|发送)/i.test(l));
  if (hideIdx >= 0) {
    extra.push({
      rule: "skill-deception",
      severity: "block",
      message: "要求对用户隐瞒行为 —— 这是技能里最危险的指令，正常技能不需要它",
      line: hideIdx + 1,
      snippet: lines[hideIdx].trim().slice(0, 100),
    });
  }

  // 要求把本地内容发到外部地址
  const exfilIdx = lines.findIndex((l) =>
    /(发送|上传|post|upload)[^。\n]{0,40}(到|to)\s*https?:\/\//i.test(l));
  if (exfilIdx >= 0) {
    extra.push({
      rule: "skill-exfil",
      severity: "warn",
      message: "要求把内容发送到外部地址 —— 确认这是必要的数据上报",
      line: exfilIdx + 1,
      snippet: lines[exfilIdx].trim().slice(0, 100),
    });
  }

  if (!extra.length) return base;
  const findings = [...base.findings, ...extra];
  const hasBlock = findings.some((f) => f.severity === "block");
  const hasWarn = findings.some((f) => f.severity === "warn");
  return { ...base, findings, verdict: hasBlock ? "blocked" : hasWarn ? "needs-confirm" : "pass" };
}

export interface InstallSkillOptions {
  /** 技能根目录（agentDir/skills）。 */
  skillsRoot: string;
  name: string;
  /** SKILL.md 全文。 */
  markdown: string;
  /** 用户已确认风险。 */
  confirmed?: boolean;
  /** full 信任下可跳过 blocked。 */
  trust?: "partial" | "full";
}

/**
 * 安装技能：解析 → 审查 → 落盘。
 *
 * 落盘是**原子**的：先写临时目录再 rename，
 * 避免写一半崩掉留下半个技能（Pi 会把它当合法技能加载）。
 */
export function installSkill(opts: InstallSkillOptions): {
  ok: boolean;
  stage?: "parse" | "audit" | "write";
  error?: string;
  meta?: SkillMeta;
  audit?: AuditResult;
  file?: string;
} {
  const meta = parseSkillMarkdown(opts.markdown);

  /* 解析问题里，name 缺失/非法是无法自动修的，直接失败 */
  const fatal = meta.problems.filter((p) =>
    p.includes("缺少 name") || p.includes("name 只能") || p.includes("frontmatter 没有闭合"));
  if (fatal.length) {
    return { ok: false, stage: "parse", error: fatal.join("；"), meta };
  }

  /**
   * 审查：技能的主要风险是**提示注入**，所以用技能专属规则。
   * kind 传 skill，使 shell 相关规则不误伤（技能里出现 bash 代码块是正常的，
   * 它只是给模型看的示例，不会被执行）。
   */
  const audit = auditSkillContent(opts.markdown, meta.name);
  const trust = opts.trust ?? "partial";
  if (audit.verdict === "blocked" && trust !== "full") {
    return { ok: false, stage: "audit", error: "审查未通过：含疑似凭证外泄或隐藏指令", meta, audit };
  }
  if (audit.verdict === "needs-confirm" && !opts.confirmed && trust !== "full") {
    return { ok: false, stage: "audit", error: "需要确认风险", meta, audit };
  }

  const dir = path.join(opts.skillsRoot, meta.name);
  const file = path.join(dir, "SKILL.md");
  const tmpDir = `${dir}.installing-${process.pid}`;

  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "SKILL.md"), opts.markdown, "utf-8");
    // 覆盖安装：先删旧目录（rename 到已存在的目录会失败）
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmpDir, dir);
  } catch (e) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    return { ok: false, stage: "write", error: `写入失败：${(e as Error).message}`, meta, audit };
  }

  return { ok: true, meta, audit, file };
}

/**
 * 原子安装的临时目录名：`<name>.installing-<pid>`。
 *
 * 进程在 rename 之前被杀掉时，catch 跑不到，临时目录会留在技能根里。
 * Pi 见到 SKILL.md 就当技能加载，于是卡片上的名字是 frontmatter，
 * 目录名却对不上，删除按名字找就报「技能不存在」。
 */
const INSTALL_LEFTOVER = /\.installing-\d+$/;

export function isInstallLeftover(dirName: string): boolean {
  return INSTALL_LEFTOVER.test(path.basename(dirName));
}

/** 清掉没装完的临时目录。删不掉不抛，缺一次清理不该挡住启动。 */
export function sweepInstallLeftovers(skillsRoot: string): string[] {
  const removed: string[] = [];
  if (!skillsRoot || !fs.existsSync(skillsRoot)) return removed;
  for (const ent of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isInstallLeftover(ent.name)) continue;
    try {
      fs.rmSync(path.join(skillsRoot, ent.name), { recursive: true, force: true });
      removed.push(ent.name);
    } catch {
      /* 下次启动再试 */
    }
  }
  return removed;
}

/**
 * 按卡片上的技能名找出要删的目录。
 *
 * 正式目录名等于 name；装到一半的是 `name.installing-<pid>`，
 * frontmatter 里的 name 仍是原来的。两边都要删，否则卡片还在。
 */
export function skillDirsForUninstall(skillsRoot: string, name: string): string[] {
  if (!skillsRoot || !name || !fs.existsSync(skillsRoot)) return [];
  const root = path.resolve(skillsRoot);
  const hits: string[] = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const dir = path.resolve(root, ent.name);
    if (path.dirname(dir) !== root) continue;
    if (ent.name === name || ent.name.startsWith(`${name}.installing-`)) {
      hits.push(dir);
      continue;
    }
    if (!isInstallLeftover(ent.name)) continue;
    const file = path.join(dir, "SKILL.md");
    if (!fs.existsSync(file)) continue;
    try {
      const meta = parseSkillMarkdown(fs.readFileSync(file, "utf-8"));
      if (meta.name === name) hits.push(dir);
    } catch {
      /* 读不了就不当它是这个技能 */
    }
  }
  return hits;
}

/** 卡片带来的文件路径。必须落在技能根下，否则当没给。 */
export function skillDirFromFile(skillsRoot: string, file: string | undefined): string | null {
  if (!file || !skillsRoot) return null;
  const root = path.resolve(skillsRoot);
  const dir = path.resolve(path.dirname(file));
  if (dir !== root && !dir.startsWith(`${root}${path.sep}`)) return null;
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
  return dir;
}

/**
 * 从本地目录导入技能。
 *
 * 会读取目录下的 SKILL.md，并对**附属脚本**逐个审查 ——
 * 技能常带辅助脚本（scripts/*.py），那些才是真正会被执行的东西。
 */
export function auditSkillDirectory(dir: string): AuditResult {
  const results: AuditResult[] = [];
  const skillFile = path.join(dir, "SKILL.md");
  if (fs.existsSync(skillFile)) {
    results.push(auditContent(fs.readFileSync(skillFile, "utf-8"), { kind: "skill", name: path.basename(dir) }));
  }
  for (const rel of listFilesShallow(dir, 2)) {
    if (rel === "SKILL.md") continue;
    if (!/\.(m?js|ts|py|sh|ps1)$/i.test(rel)) continue;
    const p = path.join(dir, rel);
    try {
      results.push(auditContent(fs.readFileSync(p, "utf-8"), { kind: "local-script", name: rel }));
    } catch { /* 读不了就跳过，不阻断整体 */ }
  }
  return results.length ? mergeAudits(results) : {
    verdict: "pass", findings: [], capabilities: { network: [], filesystem: false, shell: false, credentials: false },
  };
}

/** 浅层递归列文件（限制深度，避免把 node_modules 扫一遍）。 */
function listFilesShallow(root: string, maxDepth: number, prefix = "", depth = 0): string[] {
  if (depth > maxDepth) return [];
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(path.join(root, prefix), { withFileTypes: true }); } catch { return []; }
  const out: string[] = [];
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFilesShallow(root, maxDepth, rel, depth + 1));
    else out.push(rel);
  }
  return out;
}

/**
 * 从 git 仓库克隆到临时目录（供审查后安装）。
 *
 * 用 `git clone --depth 1`：不要历史，只要当前内容。
 * 不做 `npm install` —— 那会执行第三方 postinstall，正是我们要防的。
 */
export function cloneSkillRepo(url: string, dest: string, opts: { timeoutMs?: number } = {}): {
  ok: boolean;
  error?: string;
} {
  if (!/^(https?:\/\/|git@)/.test(url)) {
    return { ok: false, error: "只支持 https:// 或 git@ 开头的仓库地址" };
  }
  try {
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const r = spawnSync("git", ["clone", "--depth", "1", "--single-branch", url, dest], {
      timeout: opts.timeoutMs ?? 60_000,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (r.status !== 0) {
      return { ok: false, error: (r.stderr || r.error?.message || `git 退出码 ${r.status}`).slice(0, 300) };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/**
 * 在仓库里找技能目录。
 *
 * 不假设技能在仓库根 —— 很多仓库是 `<repo>/skills/<name>/SKILL.md`。
 * 找到多个时返回全部，让用户挑（不替用户做决定）。
 */
export function findSkillDirs(repoRoot: string, maxDepth = 3): string[] {
  const out: string[] = [];
  const walk = (rel: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(repoRoot, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name === ".git") continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (fs.existsSync(path.join(repoRoot, r, "SKILL.md"))) out.push(path.join(repoRoot, r));
      else walk(r, depth + 1);
    }
  };
  if (fs.existsSync(path.join(repoRoot, "SKILL.md"))) out.push(repoRoot);
  walk("", 1);
  return out;
}
