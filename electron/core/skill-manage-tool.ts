/**
 * 任务中的技能沉淀工具。
 *
 * 对齐 WorkBuddy 的 SkillManage：模型在任务执行中自己判断要不要沉淀，
 * 工具只签发路径和许可，不替模型写正文，也不按成功次数出确认卡。
 * 真正写入仍走 write/edit，并在落盘前过结构、质量和安全准入。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface SkillManageHooks {
  list: () => Array<{ name: string; description: string; agentCreated: boolean; file: string }>;
  beginCreate: (name: string) =>
    | { ok: true; dir: string; file: string; template: string }
    | { ok: false; error: string };
  beginModify: (name: string) =>
    | { ok: true; dir: string; file: string }
    | { ok: false; error: string };
  /** 删除是不可逆动作。由运行时先弹审批卡，用户允许才真删。 */
  remove: (name: string) => Promise<{ ok: true; file: string } | { ok: false; error: string }>;
}

/** 与准入要求一致：照抄模板就能过 frontmatter 检查。 */
function skillTemplate(name: string): string {
  return [
    "---",
    `name: ${name}`,
    "description: <这个技能做什么、什么时候触发。写具体，别写“辅助工具”。>",
    "disable: false",
    "agent_created: true",
    "---",
    "",
    `# ${name}`,
    "",
    "## 触发条件",
    "<!-- 什么时候用本技能：具体场景、关键词、前置状态。 -->",
    "",
    "## 执行步骤",
    "1. <!-- 确切命令 / 路径 / 操作，给得出命令的给命令 -->",
    "2. <!-- …… -->",
    "",
    "## 反模式（不要这样做）",
    "- <!-- 真实踩过的坑 -->",
    "",
    "## 验证方法",
    "- <!-- 检查命令 / 预期输出 -->",
    "",
  ].join("\n");
}

function text(body: string) {
  return {
    content: [{ type: "text" as const, text: body }],
    details: {},
  };
}

export function buildSkillManageTool(hooks: SkillManageHooks): ToolDefinition {
  return {
    name: "skill_manage",
    label: "沉淀技能",
    description: "在任务执行中沉淀、修改或列出可复用技能。create/modify 只返回技能路径和本轮写入许可，不写文件。随后用 write 把完整 SKILL.md 写到返回路径。不要用它沉淀一次性交付。",
    promptSnippet: "skill_manage: 任务中自己沉淀可复用做法，再 write SKILL.md",
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { destructiveHint: false, openWorldHint: false, idempotentHint: false },
    promptGuidelines: [
      "较大的多步任务、难缠的排错、或明显可复用的工作流，在最终回复前调用。",
      "create 之后必须立刻 write 完整 SKILL.md，不要留下占位符。",
      "已有同类技能用 modify，不要新建一份近重复技能。",
      "事实写记忆。一次性交付、探针回复、打开某个文件夹，不调用本工具。",
      "写成功的技能会自动挂到当前专家。不要为了挂技能再去新建专家。",
    ],
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "create", "modify", "delete"],
          description: "list 列已有技能；create 签发新技能路径；modify 签发已有技能的改写许可；delete 删除模型自己沉淀的技能",
        },
        name: { type: "string", description: "技能名。create/modify/delete 必填，只能是小写字母、数字和连字符" },
      },
      required: ["action"],
    },
    execute: async (_id, params) => {
      const p = (params ?? {}) as { action?: string; name?: string };
      const action = p.action;
      const name = typeof p.name === "string" ? p.name.trim() : "";
      if (action === "list") {
        const skills = hooks.list();
        if (skills.length === 0) return text("还没有技能。");
        const lines = [`已有技能 ${skills.length} 个：`];
        for (const skill of skills.slice(0, 30)) {
          lines.push(`- ${skill.name}${skill.agentCreated ? " [agent_created]" : ""}`);
          lines.push(`  ${skill.description || "（无描述）"}`);
          lines.push(`  ${skill.file}`);
        }
        if (skills.length > 30) lines.push(`其余 ${skills.length - 30} 个未展开。`);
        return text(lines.join("\n"));
      }
      if (!name) return text(`action=${action ?? "?"} 必须提供 name。`);
      if (action === "create") {
        const created = hooks.beginCreate(name);
        if (!created.ok) return text(created.error);
        return text([
          `技能目录：${created.dir}`,
          `SKILL.md：${created.file}`,
          "本轮已允许 write 这个文件。其他路径仍不能直接写进技能库。",
          "",
          "接下来：",
          "1. 用 write 把完整 SKILL.md 写到上面的路径。填满每一节，不要留占位符。",
          "2. frontmatter 必须保留 name、description、agent_created: true。",
          "3. 正文必须有触发条件、执行步骤、反模式、验证方法。步骤给命令，不写散文。",
          "4. 写完再给最终回复。没写成就不要声称已经沉淀。",
          "",
          "模板：",
          created.template,
        ].join("\n"));
      }
      if (action === "modify") {
        const opened = hooks.beginModify(name);
        if (!opened.ok) return text(opened.error);
        return text([
          `技能目录：${opened.dir}`,
          `SKILL.md：${opened.file}`,
          "本轮已允许 write 或 edit 这个文件。",
          "先 read，再改。name、description、agent_created: true 不能删。",
          "改完的全文仍要过结构、质量和安全准入，不过就不写入。",
        ].join("\n"));
      }
      if (action === "delete") {
        const removed = await hooks.remove(name);
        if (!removed.ok) return text(removed.error);
        return text(`已删除模型沉淀的技能：${removed.file}`);
      }
      return text(`不认识的 action「${String(action)}」。只支持 list、create、modify、delete。`);
    },
  };
}
