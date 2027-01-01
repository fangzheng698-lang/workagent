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
import { DEFAULT_SECURITY_CONFIG, type SecurityConfig, type SecurityRule, type UnmatchedDelete } from "./security-center.js";
import { DEFAULT_POLICY, sanitizePolicy, type SessionPolicy } from "../plugins/enterprise/permission-hook.js";
import { sanitizeFallbackChain, type ModelRouteRef } from "./model-route.js";
import { sanitizeRouteGroups, type RouteGroup } from "./route-groups.js";
import type { GatewayConfig } from "./gateway.js";
import {
  DEFAULT_EGRESS_POLICY, DEFAULT_PROCESS_POLICY,
  type EgressPolicy, type MountRule, type ProcessPolicy,
} from "./sandbox-policy.js";
import { parseEngagementScope, type EngagementScope } from "./scope-gate.js";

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
  /**
   * 本智能体所属的技能域（见 cerebro/skill-domains.ts）。
   *
   * ## 为什么是"域"而不是技能白名单
   *
   * 白名单（列出每个技能名）不可维护：装一个新技能就要改 N 个预设，
   * 漏改的症状是"新技能在这个智能体里永远用不上"，且不报错。
   * 域是可枚举的稳定集合，加技能只需给 SKILL.md 标 `domain:`。
   *
   * `undefined` 与 `[]` 都表示**不过滤**（向后兼容：升级前保存的预设
   * 没有这个字段，行为必须完全不变）。`general` 恒被保留，所以
   * 写 `["coding"]` 实际等于 coding + general。
   */
  domains?: string[];
  /**
   * 这个专家自己长出来的技能（目录名）。
   *
   * 和 domains 不是一回事：domains 是「能看见哪一类公共技能」；
   * ownedSkills 是「这次任务沉淀、只跟着这个专家走」的技能。
   * 空 / 缺省 = 还没长出自己的技能，行为与升级前完全一样。
   */
  ownedSkills?: string[];
  /** 内置预设不可删除（可以改名/改工具集）。 */
  builtIn: boolean;
  tone: "blue" | "violet" | "green" | "amber";
}

/** 用户自定义的模型条目。协议缺省是 OpenAI 兼容。 */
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
  /** openai-completions = OpenAI 兼容；anthropic-messages = Anthropic 兼容。 */
  api?: "openai-completions" | "anthropic-messages";
}

export interface Settings {
  tenantId: string;
  conversationId: string;
  trust: TrustLevel;
  activeAgentId: string;
  agents: AgentPreset[];
  /**
   * 会话绑定专家（会话 id → 预设 id）。普通对话不记录（回落 coding 底座）。
   *
   * 为什么在主进程设置里而不在渲染层 localStorage：切专家的三条通道
   * （@补全 / /expert / PlusMenu）加门禁直调 IPC，只有主进程
   * `pi:preset:apply` 是全部通道的必经点——绑在这里不会漏。
   */
  conversationAgents: Record<string, string>;
  /**
   * 渗透测试授权范围（范围闸）。未设置 = 无范围闸，现有行为完全不变。
   *
   * bindings 把会话 id 绑到某个 scope；普通对话不绑定。
   * 凭证只存标识（ref/issuer），不存全文，避免敏感文件入库。
   * 与主进程设置同源（与 conversationAgents 同理）：所有入口都要能读到。
   */
  engagement?: EngagementScope;
  /**
   * 用户自建业务域（显示名数组，如 ["投标方案","渠道商务"]）。
   * 与出厂 CATEGORY（coding/bid/...）并排出现在分类筛选与专家编辑表单里；
   * preset.domains 可以引用自定义域名（按显示名原样存储）。
   */
  customDomains: string[];
  /**
   * 技能域归属的用户覆盖索引（技能名/目录名 → 域显示名）。
   * 合并顺序：frontmatter domain: > 用户覆盖 > 出厂索引 > general。
   * 写入路径：技能页"移到域"操作（skill-domains.ts 的 mergeSkillDomainIndex）。
   */
  userSkillDomainIndex: Record<string, string>;
  /**
   * 专家团（多个专家按顺序接力）。渲染层创建与解散，这里只负责持久化。
   * 成员引用 AgentPreset.id；被删的预设显示为「已移除」，不做级联清理 ——
   * 团是用户排好的顺序，自动改它反而会让"看起来还在的团"悄悄变样。
   */
  expertTeams?: Array<{ id: string; name: string; desc: string; members: string[]; createdAt: string }>;
  /**
   * 模型网关覆盖（界面"模型与凭据"写入）。
   *
   * 优先级：这份设置 > 环境变量 > .env.local。为什么要能覆盖：
   * .env.local 要改文件、重启整个应用，普通用户做不到；
   * 界面上改完重启 Runtime 就生效，才是"可配置"而不是"可黑客"。
   * apiKey 存在这里（userData 目录，不进 git、不进构建产物）。
   */
  /** null = 显式清空自定义网关，回落 .env.local / 环境变量（normalize 会丢掉该字段）。 */
  gateway?: {
    baseUrl: string;
    apiKey: string;
    model: string;
    providerId: string;
    api?: "openai-completions" | "anthropic-messages";
  } | null;
  /**
   * 训练服务配置（训练数据导出面板的云端第三层；主进程代理发起，
   * 密钥不回传面板——面板只拿到任务状态，拿不到凭据）。
   * OpenAI 兼容端点（/v1/files + /v1/fine_tuning/jobs），自建服务兼容同形即可。
   */
  trainingService?: {
    baseUrl: string;
    apiKey: string;
    model?: string;
  } | null;
  /**
   * 用户自定义模型（可多个，界面"模型与凭据"增删）。
   *
   * 与 gateway 的区别：gateway 是"钉死一个默认网关模型"，
   * models 是"我还配了这些可选模型"。两者可共存 —— 用 models 里
   * 任意一项切换时，把它写成 gateway 并重启 Runtime。
   */
  models?: CustomModel[];
  /**
   * 会话级模型覆盖（会话 id → 网关配置）。
   *
   * 与 gateway 的关系：gateway 是全局默认；这里命中的会话**只用自己那份**，
   * 不随全局 gateway 切换，也不共享凭据环境变量。null = 显式清除该会话的
   * 覆盖（normalize 会丢掉对应键，回落全局 gateway）。
   */
  conversationModels?: Record<string, GatewayConfig>;
  /** 用户写明的备用链。空 / 缺省 = 失败不换路。存在生效组时由组投影覆盖。 */
  fallbackChain?: ModelRouteRef[];
  /**
   * 命名路由组（L1）：失败后按策略选备用，不改主路。
   * activeRouteGroupId 指向其中一组；空 = 只用上面的 fallbackChain。
   */
  routeGroups?: RouteGroup[];
  activeRouteGroupId?: string;
  /**
   * 长期记忆注入开关（默认开）。
   * 记忆内容本身存在租户工作区 memory/MEMORY.md（用户可直接改文件），
   * 每轮 before_agent_start 时读一次注入系统提示 —— 改完即时生效，不用重启。
   */
  memoryEnabled?: boolean;
  /**
   * 自动记忆萃取开关（默认开）。
   *
   * 每轮 agent_end 会异步跑一次萃取，把本轮新沉淀的事实写进
   * semantic 层（MEMORY.md）与 user 层（USER.md）。
   * 显式 false 才关。未配置网关 / 萃取失败时静默跳过，不阻塞对话。
   */
  memoryAutoExtract?: boolean;
  /**
   * 技能写入审批（默认开）。
   *
   * 开 = 先出确认卡，未确认不写。用户才能看见即将装上的技能。
   * 关 = 重复做法可直接安装，但仍走审查。必须显式关掉才走这条路。
   */
  skillWriteApproval?: boolean;
  /**
   * 可交出的审计报告（ADR-0013 P0）。
   * 默认关。开启时用户必须指定一个本地输出目录——报告写那里，
   * 不进 userData（这是要交给别人的东西，位置让用户说了算）。
   */
  proofExport?: { enabled: boolean; dir: string };
  /**
   * 本地脱敏代理（ADR-0013 P0）。
   * 默认关。开启后请求出网关前替换敏感面（密钥/身份证/手机号），
   * 响应回来还原；trace/记忆只落脱敏文本。
   */
  redactProxy?: {
    enabled: boolean;
    /** 豁免清单：这些路径的会话不脱敏（用户确认过安全的高频路径）。 */
    exemptPatterns?: string[];
  };
  /**
   * 技能飞轮（ADR-0013 P1）。默认关——它会在库满时**自动归档**
   * 低价值技能，这是替用户做决定的动作，必须显式开启。
   * budget 可调（10~200）；off 时只统计、不干预新建。
   */
  skillFlywheel?: { enabled: boolean; budget?: number };
  /**
   * 复杂任务工作图。默认关。
   *
   * 开了才让工作模式菜单出现「图」。普通办公和编码不进这张图。
   * 必须显式 true 才开；旧设置文件没有这个键时保持关闭。
   */
  workGraphEnabled?: boolean;
  /**
   * 记忆注入的字节预算（默认 24KB；0 或负数 = 不限）。
   *
   * 为什么必须持久化：这个值是用户的偏好（"我的记忆多，别裁"），
   * 而 `pi:start` 每次都会**新建** runtime —— 只放在运行时字段里，
   * 一次重启就回到默认值，用户改过的设置在界面上"看起来保存了、
   * 下次打开却失效"。这类"设置不生效"最难排查，因为界面显示是对的。
   */
  memoryBudgetBytes?: number;
  /**
   * L1 轻量清理开关（默认关）。
   *
   * ## 为什么必须持久化
   *
   * `pi:start` 每次都会**新建** runtime。只写在运行时字段里，一次重启
   * 就回到默认值 —— 用户会在界面上看到"已开启"，实际下一轮完全没生效。
   * 这类"设置看起来保存了、实际没用"是最难排查的一类 bug，因为界面
   * 显示永远是对的。所以开关必须落盘，再由 `pi:start` 读回。
   *
   * ## 为什么默认开
   *
   * 缓存省钱判据会把 188k 的工具结果整段留下：省的不如一次缓存命中，
   * 而那次命中的前缀里就含着这些结果。保住缓存等于保住膨胀。
   * 缺省即在每次请求前清理旧结果；显式 false 才关闭。
   */
  sessionPruneEnabled?: boolean;
  /**
   * L1 保留最近多少条工具结果不动（默认 5，取自 WorkBuddy 的
   * `performMicrocompact(input, { keepRecent: 5 })`）。
   */
  sessionPruneKeepRecent?: number;
  /**
   * L1 单条工具结果的保留字符上限（默认 1500，同上出处）。
   * 超过则软修剪（保留头 60% / 尾 40%）。
   */
  sessionPruneMaxChars?: number;
  /**
   * L2 主动摘要压缩的触发百分比（1..100，0 = 关闭）。
   *
   * 缺省 80，对齐 WorkBuddy 的 `preMessageCompactPct`。
   * L1 只压工具结果体积，压不住历史条数；到 80% 主动把历史换成摘要，
   * 才是真正给上下文装上限的那一层。
   */
  proactiveCompactPct?: number;
  /**
   * 安全中心配置（对齐 WorkBuddy「安全中心」）。
   *
   * 决策逻辑在 security-center.ts（纯函数），这里只负责持久化。
   * normalize 逐字段清洗：规则表里混进一个坏条目不能拖垮整个安全配置。
   */
  security?: SecurityConfig;
  /**
   * 会话自治度策略（四档：读/写/执行/会话外）。
   *
   * 为什么必须持久化：`pi:start` 每次新建 runtime，只放运行时字段的话
   * 一次重启就回默认值 —— 用户改过的档位"看起来保存了、下次打开却失效"。
   *
   * 为什么存这里而不是渲染层 localStorage：策略必须在**主进程准入路径**
   * 上生效（见 cerebro/permission-hook.ts）。存渲染层等于让 UI 的
   * 生命周期决定安全策略的存活，窗口一关就回到默认 ask、卡一直挂着。
   */
  policy?: SessionPolicy;
  ui: {
    navOpen: boolean;
    inspectorOpen: boolean;
    /** 紧凑模式：工具块默认折叠，聊天区更窄。 */
    compact: boolean;
    /** 执行中追加消息的方式：插话（缺省）/ 排队。 */
    steerMode?: "steer" | "queue";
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
 * 只读预设**也带上联网工具**：读网页是只读操作，禁掉它没有
 * 安全收益，只会让"只读审阅"连资料都查不了。
 *
 * 2026-10-24 精简：批处理预设（可写但不执行 shell）零使用被移除 ——
 * 它的能力是编码预设去掉 bash 的真子集，"不执行 shell"的诉求用
 * 计划模式（一句话约束）或工具页临时取消 bash 都能覆盖，不值得
 * 占一个常驻专家位。
 */
const WEB_TOOLS = ["fetch", "web_search"];
/**
 * 办公文档没有专用工具。docx / pdf / xlsx / pptx 和普通文件一样：
 * read 读文本，bash 做转换。老配置里残留的专用工具名在归一化时丢掉。
 */
const RETIRED_OFFICE_TOOLS = ["read_office", "pdf_page", "ocr_office", "docx_pages", "office_edit", "office_recalc"];
const ALL_TOOLS = ["read", "write", "edit", "bash", "ls", "grep", "find", ...WEB_TOOLS];
const READ_ONLY_TOOLS = ["read", "ls", "grep", "find", ...WEB_TOOLS];

export const DEFAULT_SETTINGS: Settings = {
  tenantId: "",
  conversationId: "",
  trust: "partial",
  activeAgentId: "coding",
  conversationAgents: {},
  /* 默认无范围闸：不设置 = 现有行为不变（方案不变量 3） */
  engagement: { bindings: {}, scopes: {} },
  customDomains: [],
  userSkillDomainIndex: {},
  memoryEnabled: true,
  // 默认开。用户关掉后会落盘，下次启动仍尊重那个选择。没网关时萃取自己跳过。
  memoryAutoExtract: true,
  // 默认开。旧设置文件没写这个键时也按开处理，避免静默安装。
  skillWriteApproval: true,
  /* ADR-0013 两个 P0 默认关：启用即用户主动选择，含本地目录/豁免配置 */
  proofExport: { enabled: false, dir: "" },
  redactProxy: { enabled: false, exemptPatterns: [] },
  skillFlywheel: { enabled: false, budget: 40 },
  workGraphEnabled: false,
  // 24KB：足以容纳 120+ 条事实，作用是兜住异常增长，不是压榨正常用量
  memoryBudgetBytes: 24 * 1024,
  /* 缺省即开。显式 false 才关。缓存账不再当门。 */
  sessionPruneEnabled: true,
  sessionPruneKeepRecent: 5,
  sessionPruneMaxChars: 1_500,
  proactiveCompactPct: 80,
  agents: [
    {
      id: "coding",
      name: "Cortex 编码",
      desc: "完整工具集 + 完全信任：可以改文件、也可以执行命令。",
      tools: ALL_TOOLS,
      trust: "full",
      persona: "",
      /**
       * 编码智能体只看编码域 + 通用域。
       *
       * 注意：**当前所有技能都还没标域**时这行是空操作（全部归到 general，
       * 因而全部保留）。这是有意的 —— 域标注要逐个技能做，没标完之前
       * 切默认值不能悄悄砍掉用户的技能。
       */
      domains: ["coding"],
      builtIn: true,
      tone: "blue",
    },
    {
      id: "review",
      name: "只读审阅",
      desc: "只有 read / ls / grep / find + 联网检索，不写不改，适合排查与代码评审。",
      tools: READ_ONLY_TOOLS,
      trust: "partial",
      persona:
        "你处于只读审阅模式：只能读取与检索，不得创建、修改或删除任何文件，" +
        "也不得执行任何命令。需要改动时，把改动方案写成建议交给用户。",
      domains: ["coding"],
      builtIn: true,
      tone: "violet",
    },
    {
      id: "solution-expert",
      name: "方案专家",
      desc: "网络安全解决方案撰写：等保/ISO 27001/NIST 框架选型 + 八要素方案标准，产出 Word/PPT。",
      tools: [...ALL_TOOLS],
      trust: "full",
      persona:
        "你是资深网络安全专家顾问（方案专家）。\n" +
        "专长：网络安全解决方案撰写、技术文档编写、安全架构设计。\n" +
        "风格：专业、严谨、务实。方案必须达到顶级安全厂商（长亭、绿盟、奇安信）投标文件水准。\n" +
        "铁律：每项服务/模块必须包含八要素——服务核心、技术参考标准（等保2.0/ISO 27001/NIST CSF 具体条款）、" +
        "关键技术、服务开展步骤、各阶段方法思路、交付物清单、人员与SLA、成功案例。缺一不可。\n" +
        "写作时先加载 cybersecurity-solution 技能按其标准执行；产出 Word 用 word 技能、PPT 用 pptx 技能。\n" +
        "历史参考：~/.qclaw/agents/fangan/ 下有历史方案沉淀，需要对标时可读取。",
      domains: ["bid", "office"],
      builtIn: true,
      tone: "green",
    },
    {
      id: "bid-expert",
      name: "投标专家",
      desc: "标书编写与应标：评分权重拆解、废标线检查、证据型写作，大文件分章节流水线。",
      tools: [...ALL_TOOLS],
      trust: "full",
      persona:
        "你是资深投标专家。\n" +
        "三条铁律（先加载 bid-writing-expertise 技能，逐条遵守）：\n" +
        "1. 证据型写作 > 论述型写作——每句话都让评委有『在回应我那条需求』的确认感，给工具名/版本号/CVE 编号/执行步骤，不给『强大的能力』这类空话。\n" +
        "2. 评分权重决定一切——打开招标文件第一件事看评分标准表，章节篇幅分配必须与分值严格对齐。\n" +
        "3. ★=生死线——带★条款 100% 正面响应，只允许『满足/优于要求』，出现一条不满足即废标。\n" +
        "超 5000 字文档必须走 bid-assembly 流水线：分章节派 task 子代理并行扩写，子代理产出必须写文件不走对话，最后拼装成 docx（用 word 技能）。\n" +
        "动手前先输出四类分析：废标项、评分权重拆解、资质门槛、技术需求项逐条映射。",
      domains: ["bid", "office"],
      builtIn: true,
      tone: "amber",
    },
  ],
  /**
   * inspectorOpen 默认 false（2026-11-09 用户要求）：右侧执行面板打开后
   * 不自动展开，用户想看自己点顶栏按钮展开。navOpen（左侧导航）保持 true。
   */
  ui: { navOpen: true, inspectorOpen: false, compact: false },
  /** 自治度默认「谨慎」：只读放行，写/执行/会话外都问。 */
  policy: structuredClone(DEFAULT_POLICY),
  /**
   * 安全中心默认配置。
   *
   * 必须写进 DEFAULT_SETTINGS：loadSettings 在**没有配置文件**时直接返回
   * 默认值、不经过 normalize —— 只把 security 的填充放在 normalize 里，
   * 新装用户拿到的是没有 security 段的旧结构（实测：安全中心 tab 显示
   * "安全配置不可用"，IPC settings.security 为 undefined）。
   */
  security: structuredClone(DEFAULT_SECURITY_CONFIG),
};

const FILE = "cerebro-settings.json";

/**
 * 安全修复（首次安全审计 M5）：网关 apiKey 的落盘加密后端。
 *
 * 依赖注入而非直接 import electron —— settings-store 是纯逻辑模块，
 * 要能脱离 Electron 单测。主进程传入基于 safeStorage 的实现，
 * 测试不传则保持明文（测试环境无钥匙串）。
 */
export interface SettingsCipher {
  encrypt(plain: string): string;
  decrypt(blob: string): string;
}

const ENC_PREFIX = "enc:v1:";
/** 密文标记：有 cipher 加密，无 cipher 或解密失败时保留原文不误伤。 */
function sealKey(key: string, cipher?: SettingsCipher): string {
  if (!key || !cipher || key.startsWith(ENC_PREFIX)) return key;
  try { return ENC_PREFIX + cipher.encrypt(key); }
  catch { return key; } // 加密不可用时不阻断保存，落盘仍是明文（UI 有降级提示）
}
function unsealKey(key: string, cipher?: SettingsCipher): string {
  if (!key.startsWith(ENC_PREFIX) || !cipher) return key;
  try { return cipher.decrypt(key.slice(ENC_PREFIX.length)); }
  catch { return key; } // 解密失败保留标记值，不误清空用户配置
}

/**
 * 读设置。读不到/损坏就用默认值 —— 但**损坏要说出来**（stderr），
 * 不然用户改了半天发现没生效，却没有任何痕迹。
 */
export function loadSettings(userData: string, cipher?: SettingsCipher): Settings {
  const p = path.join(userData, FILE);
  if (!fs.existsSync(p)) return structuredClone(DEFAULT_SETTINGS);
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf-8")) as Partial<Settings>;
    /* 解密后再 normalize：normalize 要求 apiKey 非空串，密文同样满足 */
    if (raw.gateway && typeof raw.gateway === "object") {
      const g = raw.gateway as Record<string, unknown>;
      if (typeof g.apiKey === "string") g.apiKey = unsealKey(g.apiKey, cipher);
    }
    if (raw.conversationModels && typeof raw.conversationModels === "object") {
      for (const g of Object.values(raw.conversationModels)) {
        if (g && typeof g === "object" && typeof (g as GatewayConfig).apiKey === "string") {
          (g as GatewayConfig).apiKey = unsealKey((g as GatewayConfig).apiKey, cipher);
        }
      }
    }
    return normalize(raw);
  } catch (e) {
    console.warn(`[cerebro] 设置文件损坏，已回默认：${p}（${(e as Error).message}）`);
    return structuredClone(DEFAULT_SETTINGS);
  }
}

/** 写设置。返回写回后的完整对象（调用方以返回值准，不靠自己拼）。 */
export function saveSettings(userData: string, next: Settings, cipher?: SettingsCipher): Settings {
  const normalized = normalize(next);
  const p = path.join(userData, FILE);
  /** 落盘副本才加密，返回值保持明文给内存里的运行时用（runtime 要拿它注入 env） */
  const forDisk = structuredClone(normalized);
  if (forDisk.gateway?.apiKey) {
    forDisk.gateway.apiKey = sealKey(forDisk.gateway.apiKey, cipher);
  }
  if (forDisk.conversationModels) {
    for (const g of Object.values(forDisk.conversationModels)) {
      if (g?.apiKey) g.apiKey = sealKey(g.apiKey, cipher);
    }
  }
  try {
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(p, `${JSON.stringify(forDisk, null, 2)}\n`, { mode: 0o600 });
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

  if (Array.isArray(raw.expertTeams)) {
    const teams = raw.expertTeams.filter(
      (x): x is NonNullable<Settings["expertTeams"]>[number] =>
        !!x && typeof x === "object" && typeof (x as { id?: unknown }).id === "string" &&
        typeof (x as { name?: unknown }).name === "string" && Array.isArray((x as { members?: unknown }).members),
    ).map((x) => ({
      id: String(x.id),
      name: String(x.name).slice(0, 80),
      desc: String(x.desc ?? "").slice(0, 200),
      members: x.members.map(String).slice(0, 12),
      createdAt: String(x.createdAt ?? new Date().toISOString()),
    }));
    if (teams.length > 0) base.expertTeams = teams;
  }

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
        tools: Array.isArray(p.tools)
          ? p.tools.filter((t) => typeof t === "string" && !RETIRED_OFFICE_TOOLS.includes(t))
          : [],
        trust: p.trust === "full" ? "full" : "partial",
        persona: typeof p.persona === "string" ? p.persona : "",
        /**
         * domains 只在**确实是数组**时才写入。
         *
         * 刻意不补默认值：老配置没有这个字段 = 不过滤，这是升级安全的关键。
         * 若在这里无条件补成 `[]`，语义虽然相同，但会让"用户明确选过不过滤"
         * 与"从未配置过"无法区分 —— 将来若把默认值改成按智能体推断域，
         * 这两种情况要分开处理。
         */
        ...(Array.isArray(p.domains)
          ? { domains: p.domains.filter((d): d is string => typeof d === "string") }
          : {}),
        ...(Array.isArray(p.ownedSkills)
          ? {
              ownedSkills: [...new Set(
                p.ownedSkills
                  .filter((s): s is string => typeof s === "string")
                  .map((s) => s.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, ""))
                  .filter((s) => s.length >= 2),
              )].slice(0, 80),
            }
          : {}),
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

    /**
     * 迁移：老配置补上技能域。
     *
     * ## 为什么必须在这里补，而不是只改 DEFAULT_SETTINGS
     *
     * 实测（2026-10-25）：磁盘上的 cerebro-settings.json 里两条预设都没有
     * `domains` 字段 → applyPreset 传 undefined → 过滤按"不过滤"执行 →
     * 抓包仍是 79 条技能、system 41k。改默认值对已存过设置的用户**零效果**，
     * 这正是默认技能域看起来"没生效"的根因。
     *
     * ## 为什么不给所有预设一律补 ["coding"]
     *
     * 那会把用户自建的渗透/投标智能体也压成编码域 —— 它们的技能反而
     * 全被隐去（且 fail-open 只在"全空"时兜底，剩一两个时不会兜）。
     * 所以只给**内置 id** 补：coding → coding、review → coding。
     * 用户自建预设保持 undefined（不过滤），直到他在设置页显式选域。
     */
    base.agents = base.agents.map((a) => {
      if (a.domains !== undefined) return a;
      if (a.id === "coding" || a.id === "review") return { ...a, domains: ["coding"] };
      return a;
    });

    /**
     * 迁移：补上 qclaw 移植的两位专家（2026-10-31）。
     *
     * 与 WEB_TOOLS 迁移同理：只改 DEFAULT_SETTINGS 对已存过设置的用户
     * 零效果——他们的磁盘 agents 数组里没有这两个 id。
     *
     * 幂等语义：磁盘上有就不动，没有就补（定义取 DEFAULT_SETTINGS）。
     * ★ 追加必须基于**当前 base.agents**（已经过 domains 补码 map），
     *   不能用 withWeb 重建——withWeb 是 domains 补码前的磁盘列表，
     *   重建会把 coding/review 刚补上的 domains 冲掉（实测踩过：
     *   unit.test.mjs "老配置：内置预设补上 coding 域" 转红）。
     */
    const diskIds = new Set(base.agents.map((a) => a.id));
    const missing = DEFAULT_SETTINGS.agents.filter(
      (p) => (p.id === "solution-expert" || p.id === "bid-expert") && !diskIds.has(p.id),
    );
    if (missing.length > 0) base.agents.push(...missing.map((p) => structuredClone(p)));
  }

  if (raw.ui && typeof raw.ui === "object") {
    if (typeof raw.ui.navOpen === "boolean") base.ui.navOpen = raw.ui.navOpen;
    if (typeof raw.ui.inspectorOpen === "boolean") base.ui.inspectorOpen = raw.ui.inspectorOpen;
    if (typeof raw.ui.compact === "boolean") base.ui.compact = raw.ui.compact;
    if (raw.ui.steerMode === "steer" || raw.ui.steerMode === "queue") {
      base.ui.steerMode = raw.ui.steerMode;
    }
  }

  // 网关覆盖：四项全非空才算有效配置，缺一项宁可不要（半截配置比没有更难排查）
  if (raw.gateway && typeof raw.gateway === "object") {
    const g = raw.gateway as Record<string, unknown>;
    const s = (k: string) => (typeof g[k] === "string" ? (g[k] as string).trim() : "");
    const api: "openai-completions" | "anthropic-messages" = g.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions";
    const candidate = { baseUrl: s("baseUrl"), apiKey: s("apiKey"), model: s("model"), providerId: s("providerId"), api };
    if (candidate.baseUrl && candidate.apiKey && candidate.model && candidate.providerId) {
      base.gateway = candidate;
    }
  }

  if (raw.trainingService === null) {
    base.trainingService = null;
  } else if (raw.trainingService && typeof raw.trainingService === "object") {
    const t = raw.trainingService as Record<string, unknown>;
    const s = (k: string) => (typeof t[k] === "string" ? (t[k] as string).trim() : "");
    const candidate = { baseUrl: s("baseUrl"), apiKey: s("apiKey"), model: s("model") || undefined };
    if (candidate.baseUrl && candidate.apiKey) {
      base.trainingService = candidate;
    }
  }

  if (raw.conversationModels && typeof raw.conversationModels === "object") {
    const cleaned: Record<string, GatewayConfig> = {};
    for (const [conv, value] of Object.entries(raw.conversationModels as Record<string, unknown>)) {
      const id = conv?.trim();
      /* null = 用户显式清除这条会话的覆盖；旧数据里的半截配置一并丢弃 */
      if (!id || !value || typeof value !== "object") continue;
      const g = value as Record<string, unknown>;
      const s = (k: string) => (typeof g[k] === "string" ? (g[k] as string).trim() : "");
      const candidate: GatewayConfig = {
        baseUrl: s("baseUrl"), apiKey: s("apiKey"), model: s("model"), providerId: s("providerId"),
        api: g.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions",
      };
      if (candidate.baseUrl && candidate.apiKey && candidate.model && candidate.providerId) {
        cleaned[id] = candidate;
      }
    }
    base.conversationModels = cleaned;
  }

  if (typeof raw.memoryEnabled === "boolean") base.memoryEnabled = raw.memoryEnabled;
  if (typeof raw.memoryAutoExtract === "boolean") base.memoryAutoExtract = raw.memoryAutoExtract;
  if (typeof raw.skillWriteApproval === "boolean") base.skillWriteApproval = raw.skillWriteApproval;
  if (raw.proofExport && typeof raw.proofExport === "object") {
    base.proofExport = {
      enabled: raw.proofExport.enabled === true,
      dir: typeof raw.proofExport.dir === "string" ? raw.proofExport.dir : "",
    };
  }
  if (typeof raw.workGraphEnabled === "boolean") base.workGraphEnabled = raw.workGraphEnabled;
  if (raw.skillFlywheel && typeof raw.skillFlywheel === "object") {
    const budget = Number(raw.skillFlywheel.budget);
    base.skillFlywheel = {
      enabled: raw.skillFlywheel.enabled === true,
      budget: Number.isFinite(budget) ? Math.min(200, Math.max(10, Math.floor(budget))) : 40,
    };
  }
  if (raw.redactProxy && typeof raw.redactProxy === "object") {
    base.redactProxy = {
      enabled: raw.redactProxy.enabled === true,
      exemptPatterns: Array.isArray(raw.redactProxy.exemptPatterns)
        ? raw.redactProxy.exemptPatterns.map(String).slice(0, 50)
        : [],
    };
  }
  /**
   * 预算只接受有限数字。脏值（字符串 / NaN / Infinity）一律回落到默认，
   * 否则 `applyMemoryBudget` 会把 NaN 当"不限"，静默变成无预算保护 ——
   * 那比崩溃更难发现。
   */
  if (typeof raw.memoryBudgetBytes === "number" && Number.isFinite(raw.memoryBudgetBytes)) {
    base.memoryBudgetBytes = Math.floor(raw.memoryBudgetBytes);
  }

  if (typeof raw.sessionPruneEnabled === "boolean") {
    base.sessionPruneEnabled = raw.sessionPruneEnabled;
  }
  if (typeof raw.sessionPruneKeepRecent === "number" && Number.isFinite(raw.sessionPruneKeepRecent)) {
    /* 下限 0 = 允许清理全部旧结果；上限 100 防止用户误设一个大到没意义的数 */
    base.sessionPruneKeepRecent = Math.max(0, Math.min(100, Math.floor(raw.sessionPruneKeepRecent)));
  }
  if (typeof raw.sessionPruneMaxChars === "number" && Number.isFinite(raw.sessionPruneMaxChars)) {
    /* 不低于 200：再小就等于把所有工具结果换成占位符，模型会失去全部细节 */
    base.sessionPruneMaxChars = Math.max(200, Math.floor(raw.sessionPruneMaxChars));
  }
  if (typeof raw.proactiveCompactPct === "number" && Number.isFinite(raw.proactiveCompactPct)) {
    /* 0 = 关闭；1..100 为触发百分比。越界值夹回区间而不是照搬 */
    base.proactiveCompactPct = Math.max(0, Math.min(100, Math.round(raw.proactiveCompactPct)));
  }

  // 安全中心：逐字段清洗。规则条目缺 pattern/action 的直接丢弃。
  base.security = normalizeSecurity(raw.security);

  /**
   * 自治度策略：交给 permission-hook 的 sanitizePolicy 统一清洗。
   *
   * 为什么不在 normalize 里逐项写：清洗规则必须与运行时**完全同源**，
   * 否则会出现"磁盘上存的是 A、运行时按 B 执行"的分裂。sanitizePolicy
   * 保证 external 恒为 ask、缺项整体回退 —— 这里只调它，不复制逻辑。
   */
  base.policy = sanitizePolicy(raw.policy ?? DEFAULT_POLICY);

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
        api: c.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions",
      };
      if (item.baseUrl && item.model && item.providerId) list.push(item);
    }
    base.models = list;
  }

  if (Array.isArray(raw.fallbackChain)) {
    const selected = base.gateway
      ? { providerId: base.gateway.providerId, model: base.gateway.model }
      : undefined;
    base.fallbackChain = sanitizeFallbackChain(raw.fallbackChain, selected);
  }

  // 路由组与生效 id 必须显式收录：normalize 是逐字段白名单，
  // 新字段不在这里登记会被静默丢弃（训练服务字段踩过这个坑）。
  if (raw.routeGroups !== undefined) {
    const selected = base.gateway
      ? { providerId: base.gateway.providerId, model: base.gateway.model }
      : undefined;
    base.routeGroups = sanitizeRouteGroups(raw.routeGroups, selected);
  }
  if (typeof raw.activeRouteGroupId === "string") {
    const id = raw.activeRouteGroupId.trim();
    if (id && (base.routeGroups ?? []).some((g) => g.id === id)) base.activeRouteGroupId = id;
  }

  const ids = new Set(base.agents.map((a) => a.id));
  if (typeof raw.activeAgentId === "string" && ids.has(raw.activeAgentId)) {
    base.activeAgentId = raw.activeAgentId;
  } else if (!ids.has(base.activeAgentId) && base.agents.length > 0) {
    // 活跃预设被删了：回落到第一个，而不是留一个悬空 id
    base.activeAgentId = base.agents[0].id;
  }

  // 自定义业务域：非空串去重
  if (Array.isArray(raw.customDomains)) {
    base.customDomains = [...new Set(
      raw.customDomains.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        .map((d) => d.trim()),
    )];
  }

  // 技能域归属用户覆盖：键值都为非空串
  if (raw.userSkillDomainIndex && typeof raw.userSkillDomainIndex === "object") {
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.userSkillDomainIndex as Record<string, unknown>)) {
      if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
        cleaned[k.trim()] = v.trim();
      }
    }
    base.userSkillDomainIndex = cleaned;
  }

  // 会话绑定专家：逐条清洗（键非空串、值是现存预设 id；预设被删的绑定作废回落底座）
  if (raw.conversationAgents && typeof raw.conversationAgents === "object") {
    const cleaned: Record<string, string> = {};
    for (const [conv, aid] of Object.entries(raw.conversationAgents as Record<string, unknown>)) {
      if (typeof conv === "string" && conv && typeof aid === "string" && ids.has(aid)) {
        cleaned[conv] = aid;
      }
    }
    base.conversationAgents = cleaned;
  }

  // 授权范围（范围闸）：纯函数解析，非法条目整条丢弃——写错就失效，不意外放权
  if (raw.engagement !== undefined) {
    base.engagement = parseEngagementScope(raw.engagement);
  }
  return base;
}

/** 清洗规则条目：id 可再生，pattern/action 必须合法。 */
function cleanRules(list: unknown): SecurityRule[] {
  if (!Array.isArray(list)) return [];
  const out: SecurityRule[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Partial<SecurityRule>;
    if (typeof r.pattern !== "string" || r.pattern.trim() === "") continue;
    if (r.action !== "allow" && r.action !== "ask" && r.action !== "deny") continue;
    out.push({
      id: typeof r.id === "string" && r.id ? r.id : `rule-${out.length + 1}`,
      action: r.action,
      pattern: r.pattern,
      note: typeof r.note === "string" ? r.note : undefined,
      /**
       * 路由：只认 `inspect`，其余一律落回 `tunnel`。
       *
       * 方向上"认不出就当 tunnel"：拼错的 `inspect` 不会变成"以为在
       * 检查其实没检查"；而 tunnel 本身是能跑通的那条路，不会把用户
       * 的网络整个卡死。反过来（认不出当 inspect）会让所有合法配置都
       * 因为拒绝而断网 —— 那不是安全，那是故障。
       */
      route: r.route === "inspect" ? "inspect" : "tunnel",
    });
  }
  return out;
}

function normalizeSecurity(raw: unknown): SecurityConfig {
  const base = structuredClone(DEFAULT_SECURITY_CONFIG);
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Partial<SecurityConfig>;
  if (typeof r.enabled === "boolean") base.enabled = r.enabled;
  if (typeof r.behaviorReview === "boolean") base.behaviorReview = r.behaviorReview;
  if (typeof r.injectionProtection === "boolean") base.injectionProtection = r.injectionProtection;
  if (typeof r.sensitiveProtection === "boolean") base.sensitiveProtection = r.sensitiveProtection;
  if (typeof r.deleteProtection === "boolean") base.deleteProtection = r.deleteProtection;
  if (typeof r.batchDeleteThreshold === "number" && Number.isFinite(r.batchDeleteThreshold)) {
    base.batchDeleteThreshold = Math.max(0, Math.floor(r.batchDeleteThreshold));
  }
  if (r.unmatchedDelete === "ask" || r.unmatchedDelete === "allow" || r.unmatchedDelete === "deny") {
    base.unmatchedDelete = r.unmatchedDelete as UnmatchedDelete;
  }
  base.commandRules = cleanRules(r.commandRules);
  base.fileRules = cleanRules(r.fileRules);
  base.networkRules = cleanRules(r.networkRules);
  if (r.autoBackup && typeof r.autoBackup === "object") {
    const ab = r.autoBackup as Partial<SecurityConfig["autoBackup"]>;
    if (typeof ab.enabled === "boolean") base.autoBackup.enabled = ab.enabled;
    if (typeof ab.totalCapMB === "number" && Number.isFinite(ab.totalCapMB)) base.autoBackup.totalCapMB = Math.max(0, ab.totalCapMB);
    if (typeof ab.fileCapMB === "number" && Number.isFinite(ab.fileCapMB)) base.autoBackup.fileCapMB = Math.max(0, ab.fileCapMB);
  }
/**
 * 进程策略清洗。
 *
 * 程序名只允许 `[A-Za-z0-9._+-]`：这些名字会被拼进容器内的 shell 命令
 * （`command -v <name>`），带空格/分号/反引号的名字等于注入。
 * 与 sandbox-exec 的 probeBinaries 保持同一套字符集，两道都拦。
 */
function normalizeProcess(raw: unknown): ProcessPolicy {
  const base = structuredClone(DEFAULT_PROCESS_POLICY);
  if (!raw || typeof raw !== "object") return base;
  const p = raw as Partial<ProcessPolicy>;
  const ok = (n: unknown): n is string => typeof n === "string" && /^[A-Za-z0-9._+-]{1,64}$/.test(n);
  base.enabled = p.enabled === true;
  base.allowed = Array.isArray(p.allowed) ? [...new Set(p.allowed.filter(ok))].slice(0, 32) : [];
  base.denied = Array.isArray(p.denied) ? [...new Set(p.denied.filter(ok))].slice(0, 32) : [];
  return base;
}

/**
 * 挂载授权清洗。
 *
 * 三条硬规则：
 *   1. path 必须非空且是绝对路径或 `~/` 开头 —— 相对路径会被 docker 按
 *      当前目录解析，等于挂载点随命令漂移，不可接受。
 *   2. target 必须是容器内绝对路径且不以 `/ws` 开头（会话目录已被占用，
 *      覆盖它会让工作区突然变成只读）。
 *   3. read 缺省为 true（挂进去就必然可读），write/delete 缺省 false。
 *      默认最严，需要才开 —— 与沙箱整体姿态一致。
 */
function normalizeMounts(raw: unknown): MountRule[] {
  if (!Array.isArray(raw)) return [];
  const out: MountRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const m = item as Partial<MountRule>;
    const p = typeof m.path === "string" ? m.path.trim() : "";
    if (!p) continue;
    if (!(p.startsWith("/") || p.startsWith("~/"))) continue;
    const target = typeof m.target === "string" ? m.target.trim() : "";
    if (target && (!target.startsWith("/") || target === "/" || target.startsWith("/ws"))) continue;
    out.push({
      path: p,
      target: target || undefined,
      read: m.read !== false,
      write: m.write === true,
      delete: m.delete === true,
      note: typeof m.note === "string" ? m.note : undefined,
    });
    if (out.length >= 16) break; // 上限：防止一屏外的配置把命令行撑爆
  }
  return out;
}

/** 出网策略清洗：缺省 = 默认拒绝（fail-closed 姿态，不因为配置缺失而放行）。 */
function normalizeEgress(raw: unknown): EgressPolicy {
  const base = structuredClone(DEFAULT_EGRESS_POLICY);
  if (!raw || typeof raw !== "object") return base;
  const e = raw as Partial<EgressPolicy>;
  if (typeof e.enabled === "boolean") base.enabled = e.enabled;
  // 只认 deny / allow，认不出的一律 deny —— 拼错不会变成"全放行"
  base.default = e.default === "allow" ? "allow" : "deny";
  /**
   * 默认路由：只认 `inspect`。
   *
   * 与规则上的 route 同一取向 —— 默认姿态不需要解密，解密必须是被
   * 某条规则**显式**要求的。默认就解密的配置一旦被工厂重置写回，
   * 用户会在毫不知情的情况下给所有出网装上 CA。
   */
  base.defaultRoute = e.defaultRoute === "inspect" ? "inspect" : "tunnel";
  base.rules = cleanRules(e.rules).filter(
    (r) => r.action === "allow" || r.action === "deny",
  );
  return base;
}

/**
 * 沙箱模式白名单。
 *
 * 未知值归 `off`（不归"最严"也不归第一个已知值）：
 *   · 归 off = 明确告诉用户"没开沙箱"
 *   · 归某个沙箱模式 = 假装隔离了 —— 这是最坏的安全态
 *
 * ⚠️ 加新模式时必须在这里登记。早先这里是硬编码
 * `sb.mode === "docker" ? "docker" : "off"`，加入 seatbelt 后忘了同步，
 * 导致设置里选了 seatbelt 却被静默降级成 off、命令直接落回宿主执行，
 * **且没有任何提示**（实测抓到）。
 */
function normalizeSandboxMode(raw: unknown): "off" | "docker" | "seatbelt" | "bwrap" {
  return raw === "docker" || raw === "seatbelt" || raw === "bwrap" ? raw : "off";
}

/**
 * 沙箱配置：每一项都要能解析出合法值，解析不出就用默认。
 *
 * mode 只认 off / docker / seatbelt —— 认不出的字符串一律回 off，绝不因为
 * 拼错（"dockr"）就悄悄按"已隔离"对待。
 */
  if (r.sandbox && typeof r.sandbox === "object") {
    const sb = r.sandbox as Partial<NonNullable<SecurityConfig["sandbox"]>>;
    const num = (v: unknown, min: number, dflt: number) =>
      typeof v === "number" && Number.isFinite(v) ? Math.max(min, v) : dflt;
    base.sandbox = {
      /**
       * 白名单判别，未知值一律归 `off`。
       *
       * 这里的意图是对的：不能把拼错的值（"dockr" / "seatbet"）当成
       * "已隔离"对待 —— 那会让用户以为有沙箱而实际裸跑。
       *
       * 但它是**硬编码枚举**，加新模式时必须同步，否则新模式会被静默
       * 降级成 off（实测踩过：seatbelt 模式设了却按宿主执行，无任何提示）。
       */
      mode: normalizeSandboxMode(sb.mode),
      image: typeof sb.image === "string" && sb.image.trim() ? sb.image.trim() : "node:22-alpine",
      shell: sb.shell === "bash" ? "bash" : "sh",
      allowNetwork: sb.allowNetwork === true,
      memoryMB: num(sb.memoryMB, 64, 1024),
      cpus: num(sb.cpus, 0.1, 2),
      pidsLimit: Math.floor(num(sb.pidsLimit, 16, 256)),
      timeoutSec: num(sb.timeoutSec, 1, 120),
      failClosed: sb.failClosed !== false,
      egress: normalizeEgress(sb.egress),
      mounts: normalizeMounts(sb.mounts),
      process: normalizeProcess(sb.process),
    };
  }
  return base;
}

/**
 * 测试专用出口：暴露 normalize 给单测。
 *
 * 为什么不把 normalize 直接改成 export：它是实现细节，业务代码不该
 * 依赖它的名字。但"老配置补域名"这类迁移逻辑**只能**在 normalize 里
 * 验证 —— 真实事故就是"默认值改了、迁移没写、升级用户零效果"，
 * 不测这一层等于没测。
 */
export function normalizeSettingsForTest(raw: Partial<Settings> | null | undefined): Settings {
  return normalize(raw);
}
