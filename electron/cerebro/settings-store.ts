/**
 * 桌面端设置与智能体预设的持久化。
 *
 * ## 为什么要有这一层
 *
 * 「设置页六个 tab 全是 toast 待实现」本质上是没有落点：改了什么、存在哪、
 * 重开还在不在，都说不清。这里给一个明确的落点：
 * `app.getPath("userData")/cerebro-settings.json`。
 *
 * ## 智能体预设为什么不是"模型选择"
 *
 * Pi 只有一套引擎，换不了模型人格。能在运行时真实改变的是三件事：
 *   · **工具集** —— `session.setActiveToolsByName()`
 *   · **信任级别** —— 决定 bash 是否被真阻断
 *   · **系统提示** —— 扩展的 `before_agent_start` 注入画像
 * 预设就是这三项的组合，应用后把 SDK 的真实状态读回来，界面显示结果而非意图。
 *
 * 所以预设里**没有 model 字段**：写了就是骗人（改不动的东西不能出现在配置里）。
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type TrustLevel = "partial" | "full";

/** 一个智能体配置 = 工具集 + 信任级别 + 画像。三项都能真实生效。 */
export interface AgentPreset {
  id: string;
  name: string;
  desc: string;
  /** 启用的工具名（未知名会被 SDK 忽略，应用后以回读结果为准）。 */
  tools: string[];
  trust: TrustLevel;
  /** 追加到系统提示的画像；空串 = 不注入。 */
  persona: string;
  /** 内置预设不可删除（可以改名/改工具集）。 */
  builtIn: boolean;
  tone: "blue" | "violet" | "green" | "amber";
}

/** 用户自定义的模型条目（OpenAI 兼容端点）。 */
export interface CustomModel {
  id: string;
  /** 展示名。 */
  name: string;
  baseUrl: string;
  apiKey: string;
  /** 模型在网关里的 id（如 deepseek-v4-flash）。 */
  model: string;
  /** provider 标识（决定 Pi 里注册的名字）。 */
  providerId: string;
}

export interface Settings {
  tenantId: string;
  conversationId: string;
  trust: TrustLevel;
  activeAgentId: string;
  agents: AgentPreset[];
  /**
   * 模型网关覆盖（界面"模型与凭据"写入）。
   *
   * 优先级：这份设置 > 环境变量 > .env.local。为什么要能覆盖：
   * .env.local 要改文件、重启整个应用，普通用户做不到；
   * 界面上改完重启 Runtime 就生效，才是"可配置"而不是"可黑客"。
   * apiKey 存在这里（userData 目录，不进 git、不进构建产物）。
   */
  gateway?: {
    baseUrl: string;
    apiKey: string;
    model: string;
    providerId: string;
  };
  /**
   * 用户自定义模型（可多个，界面"模型与凭据"增删）。
   *
   * 与 gateway 的区别：gateway 是"钉死一个默认网关模型"，
   * models 是"我还配了这些可选模型"。两者可共存 —— 用 models 里
   * 任意一项切换时，把它写成 gateway 并重启 Runtime。
   */
  models?: CustomModel[];
  /**
   * 长期记忆注入开关（默认开）。
   * 记忆内容本身存在租户工作区 memory/MEMORY.md（用户可直接改文件），
   * 每轮 before_agent_start 时读一次注入系统提示 —— 改完即时生效，不用重启。
   */
  memoryEnabled?: boolean;
  /**
   * 自动记忆萃取开关（默认关）。
   *
   * 开启后每轮 agent_end 会异步跑一次萃取，把本轮新沉淀的事实写进
   * semantic 层（MEMORY.md）与 user 层（USER.md）。
   * 未配置网关 / 萃取失败时静默跳过（fail-open），不阻塞对话。
   */
  memoryAutoExtract?: boolean;
  ui: {
    navOpen: boolean;
    inspectorOpen: boolean;
    /** 紧凑模式：工具块默认折叠，聊天区更窄。 */
    compact: boolean;
  };
}

/** Pi 的 7 个文件/命令工具（默认激活 4 个，这里把 ls/grep/find 补齐）。 */
/**
 * 工具集常量。
 *
 * ⚠️ 联网工具（fetch / web_search）必须出现在每一个包含它的预设里 ——
 * 预设的 tools 是**覆盖式**的：applyPreset 调 setActiveToolsByName(tools)，
 * 传什么就是什么。之前 ALL_TOOLS 漏了这两个，导致启动时自动应用
 * "Cortex 编码" 预设，把刚注册好的联网工具直接覆盖掉，
 * 表现就是"访问百度/查天气都不行"（模型手里根本没有联网工具）。
 *
 * 只读与批处理预设**也带上联网工具**：读网页是只读操作，禁掉它没有
 * 安全收益，只会让"只读审阅"连资料都查不了。
 */
const WEB_TOOLS = ["fetch", "web_search"];
const ALL_TOOLS = ["read", "write", "edit", "bash", "ls", "grep", "find", ...WEB_TOOLS];
const READ_ONLY_TOOLS = ["read", "ls", "grep", "find", ...WEB_TOOLS];
const NO_SHELL_TOOLS = ["read", "write", "edit", "ls", "grep", "find", ...WEB_TOOLS];

export const DEFAULT_SETTINGS: Settings = {
  tenantId: "",
  conversationId: "",
  trust: "partial",
  activeAgentId: "coding",
  memoryEnabled: true,
  // 默认关：每轮多一次模型调用，且会改写用户的记忆文件，必须显式开启
  memoryAutoExtract: false,
  agents: [
    {
      id: "coding",
      name: "Cortex 编码",
      desc: "完整工具集 + 完全信任：可以改文件、也可以执行命令。",
      tools: ALL_TOOLS,
      trust: "full",
      persona: "",
      builtIn: true,
      tone: "blue",
    },
    {
      id: "review",
      name: "只读审阅",
      desc: "只有 read / ls / grep / find，不写不改，适合排查与代码评审。",
      tools: READ_ONLY_TOOLS,
      trust: "partial",
      persona:
        "你处于只读审阅模式：只能读取与检索，不得创建、修改或删除任何文件，" +
        "也不得执行任何命令。需要改动时，把改动方案写成建议交给用户。",
      builtIn: true,
      tone: "violet",
    },
    {
      id: "batch",
      name: "批处理",
      desc: "可写文件但不执行 shell：无人值守跑批，命令一律阻断。",
      tools: NO_SHELL_TOOLS,
      trust: "partial",
      persona:
        "你处于批处理模式：可以读写会话目录内的文件，但不得执行 shell 命令。" +
        "产出要落盘成文件，并在最后给出一份结果清单。",
      builtIn: true,
      tone: "green",
    },
  ],
  ui: { navOpen: true, inspectorOpen: true, compact: false },
};

const FILE = "cerebro-settings.json";

/**
 * 读设置。读不到/损坏就用默认值 —— 但**损坏要说出来**（stderr），
 * 不然用户改了半天发现没生效，却没有任何痕迹。
 */
export function loadSettings(userData: string): Settings {
  const p = path.join(userData, FILE);
  if (!fs.existsSync(p)) return structuredClone(DEFAULT_SETTINGS);
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf-8")) as Partial<Settings>;
    return normalize(raw);
  } catch (e) {
    console.warn(`[cerebro] 设置文件损坏，已回默认：${p}（${(e as Error).message}）`);
    return structuredClone(DEFAULT_SETTINGS);
  }
}

/** 写设置。返回写回后的完整对象（调用方以返回值准，不靠自己拼）。 */
export function saveSettings(userData: string, next: Settings): Settings {
  const normalized = normalize(next);
  const p = path.join(userData, FILE);
  try {
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(p, `${JSON.stringify(normalized, null, 2)}\n`);
  } catch (e) {
    // 设置写不进去要让 UI 有机会报错，不能静默
    throw new Error(`设置写入失败：${p}（${(e as Error).message}）`);
  }
  return normalized;
}

/**
 * 归一化：外部传入的对象可能是旧版本、缺字段、或被改坏。
 *
 * 逐字段校验而不是整体 `as Settings` —— 否则一个拼错的字段名
 * 会让整个设置页读出来全是 undefined，症状和"功能没实现"一模一样。
 */
function normalize(raw: Partial<Settings> | null | undefined): Settings {
  const base = structuredClone(DEFAULT_SETTINGS);
  if (!raw || typeof raw !== "object") return base;

  if (typeof raw.tenantId === "string") base.tenantId = raw.tenantId;
  if (typeof raw.conversationId === "string") base.conversationId = raw.conversationId;
  if (raw.trust === "partial" || raw.trust === "full") base.trust = raw.trust;

  if (Array.isArray(raw.agents) && raw.agents.length > 0) {
    /**
     * 以用户落盘的列表为准（逐条清洗），**不再强行回填内置预设**。
     * 之前内置预设每次启动都会被塞回来，导致"删除内置专家"永远删不掉
     * —— 用户反馈专家卡片不能删除，根因就在这。代价是以后版本新增
     * 内置专家时老用户看不到，可接受（用户自己建的还在）。
     */
    const cleaned: AgentPreset[] = [];
    for (const a of raw.agents) {
      if (!a || typeof a !== "object" || typeof (a as AgentPreset).id !== "string") continue;
      const p = a as AgentPreset;
      cleaned.push({
        id: p.id,
        name: typeof p.name === "string" && p.name.trim() ? p.name : p.id,
        desc: typeof p.desc === "string" ? p.desc : "",
        tools: Array.isArray(p.tools) ? p.tools.filter((t) => typeof t === "string") : [],
        trust: p.trust === "full" ? "full" : "partial",
        persona: typeof p.persona === "string" ? p.persona : "",
        builtIn: Boolean(p.builtIn),
        tone: ["blue", "violet", "green", "amber"].includes(p.tone) ? p.tone : "blue",
      });
    }
    /**
     * 迁移：老配置里没有联网工具，补上。
     *
     * 光改 DEFAULT_SETTINGS 不够 —— 已经存过设置的用户，读的是磁盘上
     * 那份旧 tools 数组，新建的默认值根本不生效。这里在归一化时
     * 无条件补齐 WEB_TOOLS：联网是"能力补全"，不是用户偏好，
     * 不该因为配置老就一直缺着。
     */
    const withWeb = cleaned.map((a) => {
      const missing = WEB_TOOLS.filter((t) => !a.tools.includes(t));
      return missing.length ? { ...a, tools: [...a.tools, ...missing] } : a;
    });
    if (withWeb.length > 0) base.agents = withWeb;
  }

  if (raw.ui && typeof raw.ui === "object") {
    if (typeof raw.ui.navOpen === "boolean") base.ui.navOpen = raw.ui.navOpen;
    if (typeof raw.ui.inspectorOpen === "boolean") base.ui.inspectorOpen = raw.ui.inspectorOpen;
    if (typeof raw.ui.compact === "boolean") base.ui.compact = raw.ui.compact;
  }

  // 网关覆盖：四项全非空才算有效配置，缺一项宁可不要（半截配置比没有更难排查）
  if (raw.gateway && typeof raw.gateway === "object") {
    const g = raw.gateway as Record<string, unknown>;
    const s = (k: string) => (typeof g[k] === "string" ? (g[k] as string).trim() : "");
    const candidate = { baseUrl: s("baseUrl"), apiKey: s("apiKey"), model: s("model"), providerId: s("providerId") };
    if (candidate.baseUrl && candidate.apiKey && candidate.model && candidate.providerId) {
      base.gateway = candidate;
    }
  }

  if (typeof raw.memoryEnabled === "boolean") base.memoryEnabled = raw.memoryEnabled;
  if (typeof raw.memoryAutoExtract === "boolean") base.memoryAutoExtract = raw.memoryAutoExtract;

  // 自定义模型：逐项清洗，缺关键字段的条目直接丢弃（半截配置比没有更难查）
  if (Array.isArray(raw.models)) {
    const list: CustomModel[] = [];
    for (const m of raw.models) {
      if (!m || typeof m !== "object") continue;
      const c = m as unknown as Record<string, unknown>;
      const str = (k: string) => (typeof c[k] === "string" ? (c[k] as string).trim() : "");
      const item: CustomModel = {
        id: str("id") || `m-${list.length + 1}`,
        name: str("name"),
        baseUrl: str("baseUrl"),
        apiKey: str("apiKey"),
        model: str("model"),
        providerId: str("providerId"),
      };
      if (item.baseUrl && item.model && item.providerId) list.push(item);
    }
    base.models = list;
  }

  const ids = new Set(base.agents.map((a) => a.id));
  if (typeof raw.activeAgentId === "string" && ids.has(raw.activeAgentId)) {
    base.activeAgentId = raw.activeAgentId;
  } else if (!ids.has(base.activeAgentId) && base.agents.length > 0) {
    // 活跃预设被删了：回落到第一个，而不是留一个悬空 id
    base.activeAgentId = base.agents[0].id;
  }
  return base;
}
