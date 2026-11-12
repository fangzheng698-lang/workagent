/**
 * 能力目录 —— 技能 / MCP 的渐进披露。
 *
 * 系统提示里只放目录，不放正文、不放 MCP 工具 schema。
 * 模型先用 capability_search 命中，再 read 技能文件，或让 tool_search 把
 * MCP 工具声明进下一轮。这样装得再多，常驻上下文也不跟着涨。
 *
 * 纯函数，无 IO。单测复制同一份逻辑时以这里为准。
 */

export const SKILL_CATALOG_LIMIT = 24;
export const MCP_CATALOG_LIMIT = 12;
export const SEARCH_RESULT_LIMIT = 5;
export const DESCRIPTION_CLIP = 96;

export interface CatalogSkill {
  name: string;
  description: string;
  filePath?: string;
  disableModelInvocation?: boolean;
  /**
   * 试用期技能（skill_manage 新沉淀、尚未被复用转正）。
   *
   * true = 不进常驻目录（renderSkillCatalog 过滤掉），但 capability_search
   * 仍能搜到——试用期技能若连搜索都不参与，就永远等不到第一次命中，
   * 转正机制死锁。数据流上常驻目录与搜索共用 capabilitySkillList()，
   * 所以过滤发生在各自渲染函数里，而不是数据源上。
   */
  onProbation?: boolean;
}

export interface CatalogMcpServer {
  name: string;
  description?: string;
  enabled?: boolean;
  /** 已探活到的工具数。0 或未填表示还没连上，目录里只报服务器名。 */
  toolCount?: number;
}

export interface CatalogInput {
  skills: readonly CatalogSkill[];
  servers: readonly CatalogMcpServer[];
  /** 本会话已经用过的技能，目录里优先留它们。 */
  pinnedSkills?: readonly string[];
}

export interface SkillSearchHit {
  name: string;
  description: string;
  filePath: string;
  score: number;
}

export interface McpSearchHit {
  name: string;
  description: string;
  toolCount: number;
  score: number;
}

function clip(text: string, max = DESCRIPTION_CLIP): string {
  const t = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

/** 名字命中权重大于描述命中。空查询得 0，不能靠空串把全库捞出来。 */
export function scoreText(query: string, name: string, description: string): number {
  const q = tokens(query);
  if (q.length === 0) return 0;
  const nameTokens = new Set(tokens(name.replace(/[-_]/g, " ")));
  const descTokens = new Set(tokens(description));
  let score = 0;
  for (const t of q) {
    if (nameTokens.has(t) || name.toLowerCase().includes(t)) score += 3;
    if (descTokens.has(t) || description.toLowerCase().includes(t)) score += 1;
  }
  return score;
}

/**
 * 常驻技能目录。
 *
 * 已用过的排前面；其余按名字稳定排序，避免每轮目录抖动把缓存打穿。
 * 超出上限的只报数量，不把名字继续塞进去。
 */
export function selectSkillCatalog(
  skills: readonly CatalogSkill[],
  pinned: readonly string[] = [],
  limit = SKILL_CATALOG_LIMIT,
): { shown: CatalogSkill[]; omitted: number } {
  const visible = skills.filter((s) => s.name && !s.disableModelInvocation && !s.onProbation);
  const pin = new Set(pinned);
  const ranked = [...visible].sort((a, b) => {
    const ap = pin.has(a.name) ? 0 : 1;
    const bp = pin.has(b.name) ? 0 : 1;
    if (ap !== bp) return ap - bp;
    return a.name.localeCompare(b.name);
  });
  return {
    shown: ranked.slice(0, limit),
    omitted: Math.max(0, ranked.length - limit),
  };
}

export function selectMcpCatalog(
  servers: readonly CatalogMcpServer[],
  limit = MCP_CATALOG_LIMIT,
): { shown: CatalogMcpServer[]; omitted: number } {
  const enabled = servers.filter((s) => s.name && s.enabled !== false);
  const ranked = [...enabled].sort((a, b) => a.name.localeCompare(b.name));
  return {
    shown: ranked.slice(0, limit),
    omitted: Math.max(0, ranked.length - limit),
  };
}

/**
 * 替换 Pi 默认的全量 `<available_skills>`。
 *
 * 只留名字和一句描述。文件路径不进常驻提示 —— 命中后再由
 * capability_search 交出来，模型再用 read 读正文。
 */
export function renderSkillCatalog(skills: readonly CatalogSkill[], pinned: readonly string[] = []): string {
  const { shown, omitted } = selectSkillCatalog(skills, pinned);
  if (shown.length === 0 && omitted === 0) {
    return [
      "No skills are installed.",
      "If a task needs a missing skill, call install_capability. Do not invent a SKILL.md path.",
    ].join("\n");
  }
  const lines = [
    "Installed skills, names only. Do not assume a skill's steps from its name.",
    "Call capability_search, then read the returned file, before following a skill.",
    "If none match and the task needs a new capability, call install_capability. Never install without that tool.",
    "",
    "<skill_catalog>",
  ];
  for (const s of shown) {
    lines.push(`  <skill name="${escapeXml(s.name)}">${escapeXml(clip(s.description || "（无描述）"))}</skill>`);
  }
  if (omitted > 0) {
    lines.push(`  <omitted count="${omitted}">use capability_search; these names are not listed</omitted>`);
  }
  lines.push("</skill_catalog>");
  return lines.join("\n");
}

export function renderMcpCatalog(servers: readonly CatalogMcpServer[]): string {
  const { shown, omitted } = selectMcpCatalog(servers);
  if (shown.length === 0 && omitted === 0) return "";
  const lines = [
    "MCP servers are connected but their tools are not declared.",
    "Use tool_search to load a tool before calling it. Do not guess mcp__ names.",
  ];
  for (const s of shown) {
    const n = s.toolCount && s.toolCount > 0 ? `${s.toolCount} tools` : "tools not listed";
    const desc = s.description ? ` — ${clip(s.description, 72)}` : "";
    lines.push(`- ${s.name}: ${n}${desc}`);
  }
  if (omitted > 0) lines.push(`- ${omitted} more servers omitted; use capability_search`);
  return lines.join("\n");
}

export function renderCapabilityNotice(input: CatalogInput): string {
  const skills = renderSkillCatalog(input.skills, input.pinnedSkills);
  const mcp = renderMcpCatalog(input.servers);
  return ["<cerebro-capabilities>", skills, mcp, "</cerebro-capabilities>"].filter(Boolean).join("\n\n");
}

export function searchSkills(
  skills: readonly CatalogSkill[],
  query: string,
  limit = SEARCH_RESULT_LIMIT,
): SkillSearchHit[] {
  return skills
    .filter((s) => s.name && !s.disableModelInvocation)
    .map((s) => ({
      name: s.name,
      description: clip(s.description || ""),
      filePath: s.filePath ?? "",
      score: scoreText(query, s.name, s.description || ""),
    }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit);
}

export function searchMcp(
  servers: readonly CatalogMcpServer[],
  query: string,
  limit = SEARCH_RESULT_LIMIT,
): McpSearchHit[] {
  return servers
    .filter((s) => s.name && s.enabled !== false)
    .map((s) => ({
      name: s.name,
      description: clip(s.description || ""),
      toolCount: s.toolCount ?? 0,
      score: scoreText(query, s.name, s.description || ""),
    }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit);
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
