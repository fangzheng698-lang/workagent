/**
 * 工具分类与审批策略 —— 纯函数，无 IO、无依赖。
 *
 * ## 为什么单独一个模块
 *
 * 「这个工具归哪一类」「这次调用要不要审批」是两条**行为契约**。
 * 内联在事件回调里就无法守卫（本项目 2026-10-08 踩过：判定内联后
 * 把缺陷改回去测试仍全绿）。抽出来才能用单测 + 变异锁死。
 *
 * ## 三个正交维度
 *
 * 分类不做成树，因为一个工具**同时**有三重属性：
 *
 *   1. 来源（source）    —— 谁负责它的生命周期：内置 / 连接器 / MCP / 自定义
 *   2. 能力（capability）—— 决定要不要审批：只读 / 追加 / 破坏性 / 外网
 *   3. 暴露（exposure）  —— 决定占不占上下文：常驻 / 按需 / 隐藏
 *
 * 三者独立：同一个 MCP 工具可以是「MCP 来源 + 破坏性能力 + 按需暴露」。
 */

/** 工具来源。决定 UI 分组与生命周期归属。 */
export type ToolSource = "builtin" | "connector" | "mcp" | "custom";

/**
 * 能力等级。**这是审批的依据**，不是装饰性标签。
 *
 * 顺序即严重程度（readonly < additive < destructive），
 * 比较用 level() 取序号，不要用字符串比较。
 */
export type Capability = "readonly" | "additive" | "destructive";

/** 暴露方式。决定是否进入系统提示。 */
export type Exposure = "direct" | "deferred" | "codemode" | "hidden";

/**
 * 工具注解 —— 语义对齐 MCP 官方 ToolAnnotations。
 *
 * 为什么不自己发明标签：MCP 生态已经有事实标准，第三方服务器的
 * `readOnlyHint` 等字段能直接映射过来；自创一套等于每次接新 server
 * 都要人工重新标注，迟早漂移。
 */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** 分类后的工具视图（供 UI 分组与策略判定共用）。 */
export interface ClassifiedTool {
  name: string;
  source: ToolSource;
  /** MCP 服务器名（source === "mcp" 时才有）。 */
  server?: string;
  capability: Capability;
  exposure: Exposure;
  /** 是否访问外部世界（需出网声明）。 */
  openWorld: boolean;
  /** 内部 idempotent 语义，UI 展示用。 */
  idempotent: boolean;
  /** 路径是否被会话目录约束（内置文件工具为 true）。 */
  isolated: boolean;
}

export const MCP_PREFIX = "mcp__";

/**
 * 从工具名解析 MCP 命名空间。
 *
 * 命名规则：`mcp__<server>__<tool>`，server 里的 `-` 会被替换成 `_`。
 * 解析不出来返回 null（宁可归到自定义也不瞎猜服务器名）。
 */
export function parseMcpName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith(MCP_PREFIX)) return null;
  const rest = name.slice(MCP_PREFIX.length);
  const sep = rest.indexOf("__");
  if (sep <= 0) return null;
  const server = rest.slice(0, sep);
  const tool = rest.slice(sep + 2);
  if (!server || !tool) return null;
  return { server, tool };
}

/** MCP 资源类工具（list/read resource），不属于任何单个 server。 */
export const MCP_RESOURCE_TOOLS = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

/**
 * 判定工具来源。
 *
 * 内置文件的六个工具与 shell 归 builtin；联网工具归 connector
 * （它们是 Cortex 自己实现的连接器，不是 Pi 内置）；其余按前缀。
 */
export function classifySource(
  name: string,
  opts: { builtinNames?: ReadonlySet<string>; connectorNames?: ReadonlySet<string> } = {},
): { source: ToolSource; server?: string } {
  const builtin = opts.builtinNames ?? DEFAULT_BUILTIN;
  const connector = opts.connectorNames ?? DEFAULT_CONNECTORS;

  if (MCP_RESOURCE_TOOLS.has(name)) return { source: "mcp" };
  const mcp = parseMcpName(name);
  if (mcp) return { source: "mcp", server: mcp.server };

  if (connector.has(name)) return { source: "connector" };
  if (builtin.has(name)) return { source: "builtin" };
  // 认不出来的一律当自定义 —— 自定义恰恰是最需要审查的那一类，
  // 归错到 builtin 会让它看起来「可信」，是危险方向的错。
  return { source: "custom" };
}

const DEFAULT_BUILTIN = new Set([
  "read", "write", "edit", "ls", "grep", "find", "bash", "powershell",
]);
const DEFAULT_CONNECTORS = new Set(["fetch", "web_search"]);

/**
 * 由注解推导能力等级。
 *
 * 判定顺序很重要：
 *   1. destructiveHint 优先 —— 声明了破坏性就是破坏性，哪怕同时说只读
 *      （矛盾声明按**更危险**处理，这是安全侧唯一正确的默认）
 *   2. readOnlyHint → readonly
 *   3. 其余 → additive
 */
export function capabilityOf(annotations?: ToolAnnotations | null): Capability {
  if (annotations?.destructiveHint === true) return "destructive";
  if (annotations?.readOnlyHint === true) return "readonly";
  return "additive";
}

/** 能力严重程度序号，供比较使用。 */
export function capabilityLevel(c: Capability): number {
  return c === "readonly" ? 0 : c === "additive" ? 1 : 2;
}

/** 暴露方式的宽松解析：认不出来就按最保守的 hidden。 */
export function parseExposure(raw: unknown): Exposure {
  const v = String(raw ?? "").toLowerCase();
  if (v === "direct" || v === "model-only") return "direct";
  if (v === "deferred" || v === "codemode" || v === "codemode-deferred") return "deferred";
  if (v === "hidden") return "hidden";
  return "hidden";
}

/** 内置工具的固定注解。**与 MCP 注解语义一致**，不另造标签。 */
export const BUILTIN_ANNOTATIONS: Record<string, ToolAnnotations> = {
  read: { readOnlyHint: true, idempotentHint: true },
  ls: { readOnlyHint: true, idempotentHint: true },
  grep: { readOnlyHint: true, idempotentHint: true },
  find: { readOnlyHint: true, idempotentHint: true },
  write: { destructiveHint: true, idempotentHint: true },
  edit: { destructiveHint: true, idempotentHint: true },
  // shell 能删能改能上网：三个危险位全占
  bash: { destructiveHint: true, openWorldHint: true },
  powershell: { destructiveHint: true, openWorldHint: true },
  fetch: { readOnlyHint: true, openWorldHint: true },
  read_office: { readOnlyHint: true, idempotentHint: true },
  docx_pages: { readOnlyHint: true, idempotentHint: true },
  pdf_page: { readOnlyHint: true, idempotentHint: true },
  ocr_office: { readOnlyHint: true, idempotentHint: true },
  office_edit: { destructiveHint: true, idempotentHint: true },
  office_recalc: { destructiveHint: true, idempotentHint: true },
  web_search: { readOnlyHint: true, openWorldHint: true },
  capability_search: { readOnlyHint: true, idempotentHint: true },
  install_capability: { openWorldHint: true },
  tool_search: { readOnlyHint: true, idempotentHint: true },
  /**
   * codemode 本身不改文件。它的危险在脚本里的内层调用。
   * 那些调用必须另走 tool_call 闸；本注解不能被当成「脚本内 bash 免审批」。
   * 在探针证明内层调用进闸之前，这个工具不进常驻名单。
   */
  codemode: { readOnlyHint: true, idempotentHint: false },
};

/** 取内置注解；未知工具返回 undefined（由调用方走 fail-closed）。 */
export function builtinAnnotations(name: string): ToolAnnotations | undefined {
  return BUILTIN_ANNOTATIONS[name];
}

/** 组装分类结果。 */
export function classifyTool(input: {
  name: string;
  annotations?: ToolAnnotations | null;
  exposure?: unknown;
  isolated?: boolean;
  builtinNames?: ReadonlySet<string>;
  connectorNames?: ReadonlySet<string>;
}): ClassifiedTool {
  const { source, server } = classifySource(input.name, {
    builtinNames: input.builtinNames,
    connectorNames: input.connectorNames,
  });
  // 内置工具以本地注解为准：不能信任 model 侧传来的注解（那是模型可写的）
  const ann = source === "builtin" || source === "connector"
    ? (builtinAnnotations(input.name) ?? input.annotations ?? null)
    : (input.annotations ?? null);

  return {
    name: input.name,
    source,
    server,
    capability: capabilityOf(ann),
    exposure: parseExposure(input.exposure ?? "direct"),
    openWorld: ann?.openWorldHint === true,
    idempotent: ann?.idempotentHint === true,
    /**
     * isolated 只能对**内置文件工具**成立。
     *
     * MCP / 自定义工具即使参数里也叫 `path`，也无法保证
     * path-guard 真的覆盖到了（它可能把路径拼进 URL、传给子进程，
     * 或者写成 `file` / `filepath` 等别的键名）。
     * 声明"已隔离"必须由我们知道确切语义，不能靠猜参数名。
     */
    isolated: source === "builtin" && input.isolated === true,
  };
}

/* ─────────────────────────── 审批策略 ─────────────────────────── */

export type GateDecision =
  /** 直接放行：只读、无副作用 */
  | { action: "allow"; reason: string }
  /** 必须走审批：破坏性 / 未知 / 出网且部分信任 */
  | { action: "approve"; reason: string }
  /** 直接拦截：明知危险且当前信任级别不允许 */
  | { action: "block"; reason: string };

export interface GateInput {
  tool: ClassifiedTool;
  /** 当前信任级别。full 表示用户已显式放开。 */
  trust: "partial" | "full";
  /** 该工具是否已被用户在本会话内「总是允许」。 */
  sessionAllowed?: boolean;
}

/**
 * 决定一次工具调用是否需要审批。
 *
 * ## 这条函数就是「堵住未知工具默认放行」的地方
 *
 * 旧行为（两处都是 fail-open）：
 *   path-guard.ts:48   `if (!PATH_TOOLS.has(toolName)) return { kind: "pass" }`
 *   pi-runtime.ts:1221 `if (!SHELL_TOOLS.has(tool)) return undefined`
 *
 * 后果：任何新工具（MCP、自定义）既不受路径约束、也不需要审批，
 * 等于给所有第三方工具开了一个无声后门。
 *
 * 新行为（fail-closed）：**只有能证明其只读的工具才免审批**，
 * 其余一律走审批。证明不了就按危险处理 —— 这是安全侧正确的默认。
 */
export function decideGate(input: GateInput): GateDecision {
  const { tool, trust, sessionAllowed } = input;

  /**
   * ## full 信任不是"跳过守卫"，只是"不打扰"
   *
   * 早先这里直接 `if (trust === "full") return allow` —— 一个能掀掉
   * 全部审批的短路。它带来两个真实问题：
   *
   *   1. **策略被绕过**。用户明明把 write 设成 deny（仅规划档），
   *      只要 trust=full 就变成放行。两个开关互相矛盾时，用户看到的
   *      是"我设了拒绝却照跑"。
   *   2. **和产品承诺不符**。对外四档里"少问"的语义是"会话内不弹卡"，
   *      不是"任何事都不问"—— 会话外路径、策略 deny 依然要拦。
   *
   * 现在 full 的语义收窄成：**在策略已经允许的前提下，不再逐次确认**。
   * 也就是说它影响的是"ask 要不要真去等人"，不影响"deny 必须拒"。
   *
   * 真正的 deny 由三处产生，都不看 trust：
   *   · 本函数下方的能力判据（证明不了只读就 ask）
   *   · `runPolicyHook` 的策略 deny
   *   · `command-semantics` 的内建 deny（提权/关机/灾难删除）
   */
  const fullTrust = trust === "full";

  // 会话内已授权过同一工具
  if (sessionAllowed) {
    return { action: "allow", reason: "本会话已授权该工具" };
  }

  /**
   * ★ fail-closed 核心：只有明确的只读工具免审批。
   * 注意这里不看「名字认不认识」，只看**能力证明**。
   * 未知工具 capability 默认是 additive（capabilityOf 对空注解返回 additive），
   * 所以自然落到下面的 approve 分支。
   */
  if (tool.capability === "readonly" && !tool.openWorld) {
    return { action: "allow", reason: "只读且不访问外部世界" };
  }

  // 破坏性工具：即使部分信任也必须审批，不给「跳过」的理由
  if (tool.capability === "destructive") {
    /**
     * 例外：**路径已被会话目录约束**的破坏性工具免审批。
     *
     * 为什么这不是放水：write/edit 的破坏面被 path-guard 限死在会话工作区内，
     * 越界会直接 block（不是审批，是拦死）。它们能造成的最大损害是
     * "改坏自己项目里的文件"，而这正是用户让 agent 干的活。
     *
     * 反例（必须审批）：bash / powershell / MCP 写工具 / 自定义写工具 ——
     * 它们的破坏面**不在**会话目录内，path-guard 管不住，
     * 所以只能靠审批兜底。
     */
    if (tool.isolated) {
      return { action: "allow", reason: "破坏性但路径已约束在会话目录内" };
    }
    /**
     * full 信任在这里体现为"不弹卡"（allow），而不是"跳过判定"。
     *
     * 注意顺序：这条分支本身已经排除了只读工具，也就是说**非只读才会走到这里**。
     * full 只是把"要人确认"降成"不问"，判定逻辑一条都没少。
     */
    if (fullTrust) {
      return {
        action: "allow",
        reason: `完全信任：不打扰（破坏性且不受路径约束 ${tool.source}${tool.server ? `:${tool.server}` : ""}）`,
      };
    }
    return {
      action: "approve",
      reason: `破坏性工具且不受路径约束（${tool.source}${tool.server ? `:${tool.server}` : ""}）需确认`,
    };
  }

  // 访问外部世界的只读工具：会出网，需要确认
  if (tool.openWorld) {
    if (fullTrust) {
      return { action: "allow", reason: "完全信任：不打扰（会访问外部世界）" };
    }
    return { action: "approve", reason: "会访问外部世界，需确认目标" };
  }

  // 其余（additive 或无法证明只读的）：一律审批
  if (fullTrust) {
    return {
      action: "allow",
      reason: `完全信任：不打扰（未证明只读，${tool.capability}）`,
    };
  }
  return {
    action: "approve",
    reason: tool.source === "custom"
      ? "自定义工具，无法证明只读，需确认"
      : `未声明只读（${tool.capability}），需确认`,
  };
}

/* ─────────────────────────── 分组 ─────────────────────────── */

export interface ToolGroup {
  source: ToolSource;
  label: string;
  tools: ClassifiedTool[];
  /** MCP 才有的子分组：server → 该服务器的工具。 */
  servers?: Array<{ server: string; tools: ClassifiedTool[] }>;
}

export const SOURCE_LABEL: Record<ToolSource, string> = {
  builtin: "内置",
  connector: "连接器",
  mcp: "MCP 服务器",
  custom: "自定义",
};

/** 固定顺序：内置 → 连接器 → MCP → 自定义（越靠后越需要审查）。 */
const SOURCE_ORDER: ToolSource[] = ["builtin", "connector", "mcp", "custom"];

/**
 * 把扁平工具列表分成 UI 分组。
 *
 * MCP 额外按 server 再分一层 —— 因为 MCP 服务器是「工具的分组容器」，
 * 一个 server 往往带来十几个工具，平铺会让列表不可用。
 */
export function groupTools(tools: ClassifiedTool[]): ToolGroup[] {
  const bySource = new Map<ToolSource, ClassifiedTool[]>();
  for (const t of tools) {
    const list = bySource.get(t.source) ?? [];
    list.push(t);
    bySource.set(t.source, list);
  }

  const groups: ToolGroup[] = [];
  for (const source of SOURCE_ORDER) {
    const list = bySource.get(source);
    if (!list?.length) continue;
    const group: ToolGroup = {
      source,
      label: SOURCE_LABEL[source],
      tools: list.slice().sort((a, b) => a.name.localeCompare(b.name)),
    };
    if (source === "mcp") {
      const byServer = new Map<string, ClassifiedTool[]>();
      for (const t of list) {
        const key = t.server ?? "(资源工具)";
        const arr = byServer.get(key) ?? [];
        arr.push(t);
        byServer.set(key, arr);
      }
      group.servers = [...byServer.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([server, items]) => ({
          server,
          tools: items.slice().sort((a, b) => a.name.localeCompare(b.name)),
        }));
    }
    groups.push(group);
  }
  return groups;
}

/** 该工具是否允许被「自动匹配」挑中（专家扩权时的准入条件）。 */
export function canAutoMatch(tool: ClassifiedTool): boolean {
  // 破坏性与出网工具必须人工确认，绝不自动塞给任何专家
  if (tool.capability === "destructive") return false;
  if (tool.openWorld) return false;
  if (tool.exposure === "hidden") return false;
  return true;
}
