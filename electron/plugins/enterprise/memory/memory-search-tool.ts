/**
 * memory_search —— 模型主动翻长期记忆与日记的检索工具。
 *
 * ## 为什么需要这个工具（注入的盲区）
 *
 * 长期记忆是**全量注入**的（预算内），模型"看得见"所有事实 ——
 * 但只有 ~24KB 预算内的部分。日记**从不注入**（注入会吃掉上下文窗口），
 * 所以"上周二那个 bug 怎么修的"这类跨会话回溯，模型此前无解：
 * 它既看不到日记，也没有工具去翻。
 *
 * `searchPastSessions`（UI 桥）只服务人；这个工具把同一条链路
 * （RecallIndex：FTS5 trigram + LIKE 回退）交给模型。
 *
 * ## 为什么命中要回写 usage
 *
 * 记忆淘汰的数据源是"哪条事实真的被召回过"（衰减引用计数，
 * 见 memory-recall.ts 的 evictionCandidates）。模型检索命中的事实
 * 就是一次真实引用 —— 不回写，淘汰评分就缺了最重要的信号源。
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

/** 当前项目身份，只用来给检索结果标来源，不参与全文检索。 */
export type MemoryProjectContext = {
  id: string;
  name: string;
  root: string;
  linkedDirs: string[];
};

export type MemorySearchHooks = {
  /**
   * 检索记忆事实（MEMORY.md / USER.md / domains）。
   * 异步：接入语义 provider 插槽后内部可能有网络调用（memory-provider.ts）。
   */
  searchFacts: (query: string, limit: number) => Promise<Array<{
    text: string; domain: string; source: string;
  }>>;
  /** 检索日记（跨会话回溯）。 */
  searchDiary: (query: string, limit: number) => Array<{
    text: string; file: string; line: number; day: string;
  }>;
  /** 检索会话轨迹（本会话的命令/拦截/出错证据行）。 */
  searchSessions?: (query: string, limit: number) => Array<{
    text: string; session: string; kind: string; at: string;
  }>;
  /** 命中回写（衰减引用计分的数据源）。失败不抛 —— 回写是增益。 */
  recordHits: (texts: string[], query: string) => void;
  /** 当前项目身份。缺省时全部标为全局，不猜项目。 */
  projectContext?: () => MemoryProjectContext | null;
};

const MEMORY_SEARCH_GUIDE =
  "适用：用户引用过去的对话/决定（'上周说的''之前怎么解决的'）、需要确认自己沉淀过的约定或踩坑记录。不适用：代码里能直接读到的内容（直接 read 文件）。每条结果带来源标签；只有 [本项目] 才是当前项目事实，[全局] / [其他项目] / [用户画像] 只作历史背景。";

export type FactScope = "current-project" | "user-profile" | "global" | "other-project" | "provider";

export type ScopedFact<T extends { text: string; domain: string; source: string }> = T & {
  scope: FactScope;
  label: string;
};

const MEMORY_SOURCE_NOTE =
  "来源说明：只有 [本项目] 属于当前项目；[全局] / [其他项目] / [用户画像] / [语义补充] 只是历史背景，不能当成当前项目的代码路径或结论。";

const SCOPE_RANK: Record<FactScope, number> = {
  "current-project": 0,
  "user-profile": 1,
  global: 2,
  provider: 3,
  "other-project": 4,
};

/**
 * 由事实来源路径判定它属于哪个项目层。
 *
 * 2026-12-10 事故：AI蜜罐会话里的 memory_search 命中 4 条 coding 域 BAS 事实，
 * 输出只有 `(coding)`，模型当成当前项目背景，跑去了 AI BAS Platform。
 * 所以「来源」必须显式成标签，且当前项目的事实排在最前。
 */
export function classifyMemoryFact<T extends { text: string; domain: string; source: string }>(
  hit: T,
  ctx: MemoryProjectContext | null,
): ScopedFact<T> {
  const source = String(hit.source ?? "").replace(/\\/g, "/");
  let scope: FactScope;
  let label: string;
  if (hit.domain === "provider" || source === "provider") {
    scope = "provider";
    label = "语义补充";
  } else if (source.includes("/_projects/")) {
    /* 路径优先：domain=project 只说明它来自某个项目文件，未必是**当前**项目 */
    const pid = source.split("/_projects/")[1]?.split("/")[0] ?? "";
    if (ctx && pid === ctx.id) {
      scope = "current-project";
      label = "本项目";
    } else {
      scope = "other-project";
      label = `其他项目(${pid || "未知"})`;
    }
  } else if (hit.domain === "project") {
    /* 没有路径信息时按运行时约定：recallFactFiles 只收当前项目 MEMORY.md */
    scope = "current-project";
    label = "本项目";
  } else if (/\/USER\.md$/i.test(source)) {
    scope = "user-profile";
    label = "用户画像";
  } else {
    const m = source.match(/\/domains\/([^/]+)\.md$/i);
    scope = "global";
    label = m ? `全局·${m[1]}域` : "全局";
  }
  return { ...hit, scope, label };
}

/** 当前项目优先，其他项目垫底；同档保持原检索顺序。 */
export function rankScopedFacts<T extends { scope: FactScope }>(hits: T[]): T[] {
  return hits
    .map((h, i) => ({ h, i }))
    .sort((a, b) => SCOPE_RANK[a.h.scope] - SCOPE_RANK[b.h.scope] || a.i - b.i)
    .map(({ h }) => h);
}

export function buildMemorySearchTool(hooks: MemorySearchHooks): ToolDefinition {
  return {
    name: "memory_search",
    label: "记忆检索",
    description: `全文检索长期记忆与历史日记（跨会话回溯）。${MEMORY_SEARCH_GUIDE}`,
    promptSnippet: "memory_search: 在长期记忆与历史日记里检索过去的结论与约定",
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    promptGuidelines: [
      "用户提到'上次/之前/上周'做过什么而上下文里没有时，先用 memory_search 查，不要凭记忆编。",
      "查询写关键词即可（支持中文）；时间词（上周/昨天/N 天前）会自动转成日期过滤。",
      "结果里的 [全局] / [其他项目] / [用户画像] 只作历史背景，不要当成当前项目的代码路径或结论。",
    ],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索词，如 'auth bug 续租' 或 'pandoc 纸张'" },
        scope: {
          type: "string",
          enum: ["all", "facts", "diary", "sessions"],
          description: "检索范围：all=记忆+日记（默认），facts=只记忆，diary=只日记，sessions=本会话轨迹（执行过的命令/拦截/出错）",
        },
        limit: { type: "number", description: "每类最多返回几条（默认 8，上限 20）" },
      },
      required: ["query"],
    },
    execute: async (_id, params) => {
      const p = (params ?? {}) as { query?: string; scope?: string; limit?: number };
      const query = String(p.query ?? "").trim();
      if (!query) {
        return {
          content: [{ type: "text" as const, text: "query 不能为空。" }],
          details: { hits: 0 },
        };
      }
      const limit = Math.min(Math.max(Number(p.limit) || 8, 1), 20);
      const scope = ["facts", "diary", "sessions"].includes(String(p.scope)) ? String(p.scope) : "all";

      const sections: string[] = [];
      let factHits: Array<{ text: string; domain: string; source: string }> = [];
      let diaryHits: Array<{ text: string; file: string; line: number; day: string }> = [];
      let sessionHits: Array<{ text: string; session: string; kind: string; at: string }> = [];
      if (scope !== "diary" && scope !== "sessions") {
        try {
          factHits = await hooks.searchFacts(query, limit);
        } catch {
          factHits = [];
        }
        if (factHits.length) {
          const ctx = hooks.projectContext?.() ?? null;
          const scoped = rankScopedFacts(factHits.map((h) => classifyMemoryFact(h, ctx)));
          sections.push(
            `【长期记忆 · 已标来源】\n${MEMORY_SOURCE_NOTE}\n${scoped
              .map((h) => `- [${h.label}] ${h.text}`)
              .join("\n")}`,
          );
        }
      }
      if (scope !== "facts" && scope !== "sessions") {
        try {
          diaryHits = hooks.searchDiary(query, limit);
        } catch {
          diaryHits = [];
        }
        if (diaryHits.length) {
          sections.push(
            `【历史日记 · 跨会话记录，非当前项目事实】\n${diaryHits
              .map((h) => `- [${h.day}] ${h.text}`)
              .join("\n")}`,
          );
        }
      }
      if ((scope === "sessions" || scope === "all") && hooks.searchSessions) {
        try {
          sessionHits = hooks.searchSessions(query, limit);
        } catch {
          sessionHits = [];
        }
        if (sessionHits.length) {
          sections.push(
            `【本会话轨迹】\n${sessionHits
              .map((h) => `- [${h.kind}] ${h.text.slice(0, 180)}`)
              .join("\n")}`,
          );
        }
      }
      // 命中回写：事实被模型真正检索引用了一次。失败只打日志（回写是增益）。
      if (factHits.length) {
        try {
          hooks.recordHits(factHits.map((h) => h.text), query);
        } catch {
          /* 增益失败不影响检索结果 */
        }
      }

      const text = sections.length
        ? sections.join("\n\n")
        : "没有检索到相关记忆、日记或轨迹。可以换一组关键词再试，或直接查看记忆文件原文。";
      return {
        content: [{ type: "text" as const, text }],
        details: { facts: factHits.length, diary: diaryHits.length, sessions: sessionHits.length },
      };
    },
  } as ToolDefinition;
}
