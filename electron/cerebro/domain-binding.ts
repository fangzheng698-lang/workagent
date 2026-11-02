/**
 * 域绑定 —— 专家激活时才把该域的 MCP 工具并进视野。
 *
 * 未标 domain 的服务器不在这里注入，也不在这里关掉。
 * 这样编码专家的工具名与预设逐字相同，默认对话不被渗透工具淹没。
 *
 * 本模块只做选择，不写 mcp.json，不连 MCP。
 */

import * as fs from "node:fs";

export interface McpServerConfig {
  name: string;
  /** 空或缺省 = 不参与域注入。 */
  domains?: string[];
  /** 该服务器要在命中域时并进活动工具集的名字。 */
  toolNames?: string[];
  enabled?: boolean;
}

export function readMcpCatalog(file: string): McpServerConfig[] {
  if (!file || !fs.existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return [];
  }
  const servers = (raw as { mcpServers?: Record<string, unknown> })?.mcpServers ?? {};
  const out: McpServerConfig[] = [];
  for (const [name, cfg] of Object.entries(servers)) {
    if (!cfg || typeof cfg !== "object") continue;
    const c = cfg as Record<string, unknown>;
    out.push({
      name,
      domains: stringList(c.domains),
      toolNames: stringList(c.toolNames),
      enabled: c.enabled !== false,
    });
  }
  return out;
}

/** 只返回「标了域、且与当前专家域相交」的服务器。未标域的不进、不禁。 */
export function serversVisibleToDomains(
  catalog: readonly McpServerConfig[],
  domains: readonly string[] | undefined,
): McpServerConfig[] {
  const want = new Set((domains ?? []).map(norm).filter(Boolean));
  if (want.size === 0) return [];
  return catalog.filter((server) => {
    if (server.enabled === false) return false;
    const tags = (server.domains ?? []).map(norm).filter(Boolean);
    if (tags.length === 0) return false;
    return tags.some((tag) => want.has(tag));
  });
}

/**
 * 预设工具在前，命中域的 MCP 工具名追加在后。
 * 没有命中时，返回值与 presetTools 逐项相同（新数组，不改入参）。
 */
export function toolsVisibleToExpert(
  presetTools: readonly string[],
  catalog: readonly McpServerConfig[],
  domains: readonly string[] | undefined,
): string[] {
  const out = [...presetTools];
  const seen = new Set(out);
  for (const server of serversVisibleToDomains(catalog, domains)) {
    for (const name of server.toolNames ?? []) {
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function norm(value: string): string {
  return value.trim().toLowerCase();
}
