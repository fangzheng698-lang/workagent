/**
 * 对话里的两个能力工具：
 *   capability_search  —— 只读，从已装技能 / MCP 里找，不把全文塞进提示词
 *   install_capability —— 安装前必须等用户点审批卡
 *
 * 安装动作由调用方注入。本文件不 spawn、不写盘。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  searchMcp,
  searchSkills,
  type CatalogMcpServer,
  type CatalogSkill,
} from "./capability-catalog.js";
import { planCapabilityInstall, type InstallPlan } from "./capability-install.js";

export interface CapabilityHooks {
  listSkills: () => CatalogSkill[];
  listServers: () => CatalogMcpServer[];
  /** 弹出审批卡。只有用户点允许才返回 true。 */
  confirmInstall: (plan: Extract<InstallPlan, { ok: true }>) => Promise<boolean>;
  install: (plan: Extract<InstallPlan, { ok: true }>) => Promise<{ ok: boolean; error?: string; detail?: string }>;
}

function text(body: string) {
  return {
    content: [{ type: "text" as const, text: body }],
    details: {},
  };
}

export function buildCapabilitySearchTool(hooks: Pick<CapabilityHooks, "listSkills" | "listServers">): ToolDefinition {
  return {
    name: "capability_search",
    label: "查找能力",
    description: "在已安装的技能和 MCP 服务器里按关键词查找。只返回名字、一句描述和技能文件路径，不返回正文，也不声明 MCP 工具。命中技能后用 read 读文件；要用 MCP 工具时再调 tool_search。",
    promptSnippet: "capability_search: 按需查找已安装的技能和 MCP，不把它们的全文放进上下文",
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    promptGuidelines: [
      "做不到时先 capability_search，确认真的没有再提议安装。",
      "不要根据技能名猜测步骤，读到 file 后再执行。",
    ],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "要找的能力，例如 browser、playwright、docx" },
        kind: { type: "string", enum: ["skill", "mcp", "any"], description: "默认 any" },
      },
      required: ["query"],
    },
    execute: async (_id, params) => {
      const p = (params ?? {}) as { query?: string; kind?: string };
      const query = typeof p.query === "string" ? p.query.trim() : "";
      if (!query) return text("缺少 query。");
      const kind = p.kind === "skill" || p.kind === "mcp" ? p.kind : "any";
      const skills = kind === "mcp" ? [] : searchSkills(hooks.listSkills(), query);
      const servers = kind === "skill" ? [] : searchMcp(hooks.listServers(), query);
      if (skills.length === 0 && servers.length === 0) {
        return text(`没有已安装的能力匹配「${query}」。如果这个任务确实做不到，可以提议 install_capability，但必须等用户确认。`);
      }
      const lines = [`查询「${query}」`];
      for (const s of skills) {
        lines.push(`- skill ${s.name}: ${s.description || "（无描述）"}`);
        if (s.filePath) lines.push(`  file: ${s.filePath}`);
      }
      for (const s of servers) {
        lines.push(`- mcp ${s.name}: ${s.toolCount > 0 ? `${s.toolCount} 个工具` : "工具未列出"} ${s.description}`.trim());
        lines.push("  下一步: tool_search，不要猜 mcp__ 工具名");
      }
      return text(lines.join("\n"));
    },
  };
}

export function buildInstallCapabilityTool(hooks: CapabilityHooks): ToolDefinition {
  return {
    name: "install_capability",
    label: "安装能力",
    description: "安装一个缺失的技能、MCP 服务器或插件包，并让它在当前会话可用。调用后会先弹出审批卡；用户拒绝则什么都不写。不能用来放宽自治策略，也不能安装新的内置工具。技能与插件只接受 https 仓库（插件仓库根须含 plugin.json）；MCP 只接受 npm 包名，并固定为延迟暴露。插件安装后重启 Cortex 生效。",
    promptSnippet: "install_capability: 用户确认后安装技能或 MCP，并在当前会话热加载",
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { destructiveHint: false, openWorldHint: true, idempotentHint: false },
    promptGuidelines: [
      "只有 capability_search 确认没有现成能力时才调用。",
      "一次只装一个。不要为了「可能用得上」预装。",
      "用户口头说安装不够，必须走本工具，由审批卡确认。",
    ],
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["skill", "mcp", "plugin"], description: "plugin=装一个插件包（https 仓库，根含 plugin.json）" },
        name: { type: "string", description: "技能名 / MCP 服务器名 / 插件 id（须与 plugin.json 的 id 一致）" },
        reason: { type: "string", description: "现有工具为什么做不到" },
        packageSpec: { type: "string", description: "kind=mcp 时的 npm 包，例如 @playwright/mcp@latest" },
        repoUrl: { type: "string", description: "kind=skill 或 plugin 时的 https 仓库地址" },
      },
      required: ["kind", "name", "reason"],
    },
    execute: async (_id, params) => {
      // 模型参数里的 confirmed 一律无效。先过形状校验，再问用户。
      const shape = planCapabilityInstall({ ...(params as object), confirmed: true }, true);
      if (!shape.ok) return text(shape.error);
      const allowed = await hooks.confirmInstall(shape);
      if (!allowed) return text("用户未确认，未安装。不要改用 bash / npx 自己装。");
      const installed = await hooks.install(shape);
      if (!installed.ok) return text(installed.error || "安装失败");
      return text(installed.detail || `${shape.kind} ${shape.name} 已安装，当前会话可用。`);
    },
  };
}
