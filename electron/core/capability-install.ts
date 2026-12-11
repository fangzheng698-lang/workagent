/**
 * 对话安装的纯判定。
 *
 * 模型说「安装」不算授权。只有用户在审批卡上点了允许，调用方才会把
 * confirmed=true 传进来。这里再挡一层：缺确认、来源不清、包名不合法，
 * 一律不进入安装器。
 */

export type InstallKind = "skill" | "mcp" | "plugin";

export interface InstallRequest {
  kind?: unknown;
  name?: unknown;
  /** 用户已经在审批卡上确认。模型自己填 true 无效，调用方必须覆盖。 */
  confirmed?: unknown;
  source?: unknown;
  packageSpec?: unknown;
  repoUrl?: unknown;
  reason?: unknown;
}

export type InstallPlan =
  | {
      ok: true;
      kind: InstallKind;
      name: string;
      source: "git" | "npx";
      packageSpec?: string;
      repoUrl?: string;
      reason: string;
    }
  | { ok: false; error: string };

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{1,48}$/;
const MCP_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,48}$/;
const PKG = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9._+-]+)?$/;
/** 插件 id 与 manifest 的 ID_RE 同规则（小写字母数字连字符，2-64 位）。 */
const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{1,63}$/;

export function planCapabilityInstall(raw: InstallRequest, confirmedByUser: boolean): InstallPlan {
  if (!confirmedByUser) {
    return { ok: false, error: "未经用户确认，拒绝安装。请先弹出审批卡。" };
  }

  const kind = raw.kind === "skill" || raw.kind === "mcp" || raw.kind === "plugin" ? raw.kind : null;
  if (!kind) return { ok: false, error: "kind 只能是 skill、mcp 或 plugin。内置工具不能靠安装获得。" };

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (kind === "skill" && !SKILL_NAME.test(name)) {
    return { ok: false, error: "技能名只能用小写字母、数字和连字符。" };
  }
  if (kind === "mcp" && !MCP_NAME.test(name)) {
    return { ok: false, error: "MCP 名只能用字母、数字、连字符和下划线。" };
  }
  if (kind === "plugin" && !PLUGIN_ID.test(name)) {
    return { ok: false, error: "插件 id 只能用小写字母、数字和连字符（2-64 位），须与 plugin.json 的 id 一致。" };
  }

  const reason = typeof raw.reason === "string" ? raw.reason.trim().slice(0, 240) : "";
  if (!reason) return { ok: false, error: "必须说明为什么现有能力不够，不能空装。" };

  if (kind === "mcp") {
    const spec = typeof raw.packageSpec === "string" ? raw.packageSpec.trim() : "";
    if (!PKG.test(spec) || spec.includes("://") || spec.includes("..")) {
      return { ok: false, error: "MCP 只接受 npm 包名，不接受 URL、本地路径或命令。" };
    }
    return { ok: true, kind, name, source: "npx", packageSpec: spec, reason };
  }

  // skill 与 plugin 同源：都从 https git 仓库来
  const repo = typeof raw.repoUrl === "string" ? raw.repoUrl.trim() : "";
  if (!/^https:\/\/[^\s]+$/.test(repo)) {
    return {
      ok: false,
      error: kind === "plugin" ? "插件只接受 https 仓库地址（仓库根须含 plugin.json）。" : "技能只接受 https 仓库地址。模型现写的正文不从这条工具落盘。",
    };
  }
  return { ok: true, kind, name, source: "git", repoUrl: repo, reason };
}

/**
 * 常驻工具。MCP 工具（mcp__ 前缀）不在这里。
 * 启动后把「全部已注册工具」设成激活，会把延迟工具提前声明进上下文。
 *
 * codemode 在这里：真实轮次已证明内层 write 进 tool_call 闸。
 * 不放进来的话 setActiveToolsByName 会把它留在未激活，模型看不见。
 */
export const RESIDENT_TOOLS = [
  "read", "write", "edit", "ls", "grep", "find",
  "bash", "powershell",
  "fetch", "web_search",
  "task_list",
  "capability_search",
  "install_capability",
  "skill_manage",
  "tool_search",
  "codemode",
  /**
   * 召回工具必须常驻。
   *
   * `memory_search` 在 `sessionToolsFor` 里注册得好好的，但**没进这份清单**
   * 就会被启动后的 `setActiveToolsByName(residentToolNames(...))` 踢回未激活——
   * 注册表里有、模型看不见，和上面浏览器工具踩过的是同一个坑。
   *
   * 后果是"记忆一直在写、从来没被读过"：萃取每轮都往 MEMORY.md / domains
   * 里落事实，RecallIndex 也建好了，但模型手里没有检索入口，于是
   * "上次那个 xxx 怎么改的"只能凭上下文猜。沉淀与召回必须成对出现，
   * 只沉淀不召回等于把资产锁在柜子里。
   *
   * 它只读、无审批面（memory-search-tool.ts 的 exposure 声明），
   * 放常驻不会带来权限或误操作风险，成本只有一行 description。
   */
  "memory_search",
  /**
   * 两套浏览器是平台原语，不是专家自选工具。
   *
   * customTools 不在 allowlist 里就不会被选中。以前只挂进 sessionToolsFor，
   * 启动后再 setActiveToolsByName(residentToolNames) 会把 cortex_browser_* /
   * cortex_chrome_* 留在未激活——注册表里有，模型看不见，于是「打开网页」
   * 被旁路掉。名字必须和工具桥的前缀一致。
   */
  "cortex_browser_open",
  "cortex_browser_list_tabs",
  "cortex_browser_close_tab",
  "cortex_browser_snapshot",
  "cortex_browser_navigate",
  "cortex_browser_click",
  "cortex_browser_type",
  "cortex_browser_press",
  "cortex_browser_scroll",
  "cortex_browser_select_option",
  "cortex_browser_wait_for",
  "cortex_browser_evaluate",
  "cortex_browser_screenshot",
  "cortex_browser_fill_fields",
  "cortex_browser_submit_secret",
  "cortex_browser_set_environment",
  "cortex_browser_recording_start",
  "cortex_browser_recording_stop",
  "cortex_browser_request_takeover",
  "cortex_chrome_status",
  "cortex_chrome_launch",
  "cortex_chrome_attach",
  "cortex_chrome_detach",
  "cortex_chrome_list_pages",
  "cortex_chrome_open",
  "cortex_chrome_navigate",
  "cortex_chrome_snapshot",
  "cortex_chrome_click",
  "cortex_chrome_type",
  "cortex_chrome_press",
  "cortex_chrome_scroll",
  "cortex_chrome_evaluate",
  "cortex_chrome_screenshot",
  /**
   * task：模型自派子代理的入口。
   *
   * 它进常驻名单是**必须的** —— customTools 不在 allowlist 里就不会被
   * 选中（`residentToolNames` 是过滤器），模型完全看不到它。详见
   * `task-tool.ts` 里那段"踩过的坑"。
   *
   * 成本约束不靠藏起来，靠描述里的明确警告 + decideShape 的实际拦截。
   */
  "task",
  /**
   * delegate_task / delegate_parallel：把自包含子任务委派给外部 agent CLI。
   *
   * 与 task 同一个坑：sessionToolsFor 注册了、不在常驻名单就会被
   * setActiveToolsByName 踢成未激活，模型看不见（2026-12-11 端到端基准
   * 实测：tool_search 搜不到、prompt 明说也调不了）。委派是外部进程，
   * 有 CEREBRO_DELEGATE_TOOLS=0 一键总闸与独立审批面，常驻不放大风险。
   */
  "delegate_task",
  "delegate_parallel",
] as const;

/**
 * 工作图工具不进默认常驻名单。
 * 只有显式开启闭环后，运行时才把这些名字并进激活集。
 */
export const WORKGRAPH_TOOL_NAMES = [
  "graph_overview",
  "add_work",
  "list_facts",
  "record_fact",
  "complete_work",
] as const;

export function residentToolNames(available: readonly string[]): string[] {
  const known = new Set(available);
  return RESIDENT_TOOLS.filter((name) => known.has(name));
}

/**
 * 专家预设只列文件/命令工具。套用预设时如果原样替换激活集，
 * 浏览器原语会被摘掉，模型又看不见。这里把已注册的两套浏览器工具补回去。
 * 未注册的不补（CEREBRO_BROWSER_TOOLS=0 / CEREBRO_CHROME_TOOLS=0）。
 */
export function withBrowserTools(requested: readonly string[], available: readonly string[]): string[] {
  const known = new Set(available);
  const extra = RESIDENT_TOOLS.filter(
    (name) => (name.startsWith("cortex_browser_") || name.startsWith("cortex_chrome_")) && known.has(name),
  );
  return [...new Set([...requested.filter((name) => known.has(name)), ...extra])];
}
