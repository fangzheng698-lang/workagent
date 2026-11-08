/**
 * expert-scanner —— 专家巡检（对齐 WorkBuddy「发现新专家」）。
 *
 * 回答的问题：本机还有哪些**没进 Cortex 的专家**可以拉进来壮大专家团？
 *
 * 扫描源（都是真实存在的目录，读不到就跳过，不编造）：
 *   · ~/.qclaw/agents/ 下每个子目录 —— qclaw 历史专家。有 IDENTITY.md 的算一个
 *     专家（Name/专长/emoji 从里面解析）；没有的目录不是专家（是会话壳）。
 *   · Cortex 自己的 settings.agents —— 用来判重（已导入的不再报）。
 *
 * ## 为什么在主进程扫
 *
 * 渲染层没有 node:fs。而且这些目录在用户主目录下，只有主进程能读。
 *
 * ## 只读铁律
 *
 * 巡检**绝不写**这些目录——它们是别的工具的家。导入是复制语义
 * （在 Cortex settings 里建同名预设），不动源文件。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** 巡检报告里的一条。 */
export interface ScannedExpert {
  /** 来源目录名（如 fangan），导入时作为预设 id 的基。 */
  dir: string;
  /** 展示名（IDENTITY.md 的 Name；没有就用目录名）。 */
  name: string;
  /** 简介（专长列表拼一句；没有则空）。 */
  desc: string;
  /** IDENTITY.md 里的 emoji（可选装饰）。 */
  emoji: string;
  /** 完整路径（详情展示 + 导入时读 persona 用）。 */
  absPath: string;
  /** 是否已导入过（settings.agents 里有同名预设）。 */
  imported: boolean;
  /** 对齐的 Cortex 预设 id（按名字匹配，给 UI「可能就是它」的提示）。 */
  matchedPresetId?: string;
}

/** 读文本文件；不存在/读不了返回空串。 */
function readFileSafe(p: string): string {
  try {
    return fs.readFileSync(p, "utf-8");
  } catch {
    return "";
  }
}

/** IDENTITY.md 的 Name 行（markdown 加粗写法或纯文本写法都认）。 */
function parseName(text: string): string {
  const bold = /- \*\*Name:?\*\*[：:]?\s*(.+)/.exec(text);
  const plain = /Name[：:]\s*(.+)/.exec(text);
  const hit = bold ?? plain;
  return (hit?.[1] ?? "").replace(/[*_~]/g, "").trim();
}

/** 专长段落（`## 专长` 之后的 `- ` 列表），拼成一句简介。 */
function parseSkills(text: string): string {
  const section = /##\s*专长[^\n]*\n([\s\S]*?)(?=\n## |\n$|$)/.exec(text);
  if (!section) return "";
  const items = section[1]
    .split("\n")
    .map((l) => l.replace(/^[-*]\s*/, "").trim())
    .filter((l) => l && !l.startsWith("#"));
  return items.slice(0, 4).join("、");
}

function parseEmoji(text: string): string {
  const m = /-\s*\*\*Emoji:?\*\*[::]?\s*(\S)/.exec(text);
  return m?.[1]?.trim() ?? "";
}

/**
 * 扫描本机专家。
 *
 * @param knownNames 已导入专家的名字集合（判重用）
 */
export function scanLocalExperts(knownNames: Set<string>): { scannedAt: string; root: string; experts: ScannedExpert[] } {
  const root = path.join(os.homedir(), ".qclaw", "agents");
  const experts: ScannedExpert[] = [];
  let ents: fs.Dirent[] = [];
  try {
    ents = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { scannedAt: new Date().toISOString(), root, experts };
  }
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const abs = path.join(root, ent.name);
    const identity = readFileSafe(path.join(abs, "IDENTITY.md"));
    /* 没有 IDENTITY.md 的目录不是专家（qclaw 的会话壳/运行时目录） */
    if (!identity.trim()) continue;
    const name = parseName(identity) || ent.name;
    /**
     * 判重必须**全等**。子串匹配会把「旧·方案专家」也算成已导入——
     * 用户改名是为了绕开重复，不是又造了一个同一个。
     */
    const matched = [...knownNames].find((k) => k === name);
    experts.push({
      dir: ent.name,
      name,
      desc: parseSkills(identity),
      emoji: parseEmoji(identity),
      absPath: abs,
      imported: Boolean(matched),
      matchedPresetId: matched,
    });
  }
  return { scannedAt: new Date().toISOString(), root, experts };
}

/** 读一个外部专家的 persona 素材（IDENTITY 的专长 + AGENTS.md 开头），供导入时拼预设。 */
export function expertPersonaMaterial(absPath: string): { persona: string; desc: string; name: string } {
  const identity = readFileSafe(path.join(absPath, "IDENTITY.md"));
  const agents = readFileSafe(path.join(absPath, "AGENTS.md")).slice(0, 1200);
  const name = parseName(identity);
  const skills = parseSkills(identity);
  const personaParts: string[] = [];
  if (name) personaParts.push(`你是${name}（来自 ${path.basename(absPath)} 的既有专家画像）。`);
  if (skills) personaParts.push(`专长：${skills}。`);
  if (agents.trim()) personaParts.push(`工作约定（摘自 AGENTS.md）：\n${agents.trim()}`);
  return { persona: personaParts.join("\n\n"), desc: skills || name, name: name || path.basename(absPath) };
}
