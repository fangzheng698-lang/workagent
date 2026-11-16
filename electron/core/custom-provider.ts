/**
 * 把用户填的 OpenAI 兼容端点写成 Pi 能加载的 provider。
 *
 * models.json 里的百智只是默认端点，不是唯一端点。
 * 用户换地址、模型和 Key 后，启动不能再要求这个模型预先写进仓库文件。
 */

/** 用户能选的协议。只放 Pi 真能打出去的两种兼容接口。 */
export type ProviderApi = "openai-completions" | "anthropic-messages";

export interface CustomModelInput {
  baseUrl: string;
  apiKey: string;
  model: string;
  providerId: string;
  /** 缺省是 OpenAI 兼容。旧配置没有这个字段，不能因此变成 Anthropic。 */
  api?: ProviderApi;
}

export interface CustomProviderFile {
  providers: Record<string, {
    name: string;
    baseUrl: string;
    api: ProviderApi;
    apiKey: string;
    compat: { supportsDeveloperRole: false };
    models: Array<{
      id: string;
      name: string;
      /**
       * 推理能力。**不能是字面量 false**：这里曾经固定为 `false`，
       * 于是任何自定义 providerId 下的推理模型都被降级
       * （SDK 读 `!model.reasoning` 直接只给 thinkingLevel "off"）。
       * 由 supportsReasoning(model) 按模型名判定。
       */
      reasoning: boolean;
      input: ["text"];
      cost: { input: 0; output: 0; cacheRead: 0; cacheWrite: 0 };
      contextWindow: number;
      maxTokens: number;
    }>;
  }>;
}

/** 端点没报窗口时的保守值。不拿它冒充模型上限。 */
export const UNKNOWN_CONTEXT_WINDOW = 128_000;
export const UNKNOWN_MAX_TOKENS = 8_192;

export interface ContextWindowSpec {
  window: number;
  maxTokens: number;
  /** endpoint = 网关自己报的；catalog = 官方规格表；unknown = 没对上，用保守值。 */
  source: "endpoint" | "catalog" | "unknown";
}

/**
 * 官方规格表。只登记官方文档写明的窗口，不从聚合站抄。
 *
 * 匹配按「前缀最长优先」。`qwen-plus` 不能被更短的 `qwen` 抢走。
 * 名字对不上就返回 unknown，不按厂商猜一个大窗口。
 *
 * 数字出处（复核日 2026-11-16）：
 * - DeepSeek：deepseek-flash（V4.1 Flash）与 deepseek-v4-pro 均为 1M / 最大输出 384K。
 *   旧名 deepseek-v4-flash 仍被接受，由 V4.1 Flash 承接。
 *   https://api-docs.deepseek.com/quick_start/pricing
 * - 千问：qwen4-max、qwen3.8-max、qwen3.8-flash、qwen3.7-plus/max/flash、
 *   qwen3.6-plus/flash、qwen3.5-plus/flash、qwen-plus、qwen-flash 均为 1M。
 *   qwen3-coder-plus / qwen3-coder-flash 1M；qwen3-max / qwen3-vl-plus 256K。
 *   开源尺寸档（qwen3.6-35b、qwen3.5-27b 等）是 256K，不能被 1M 前缀盖住。
 *   最大输出同页写明的用同页数字；没写的沿用同系列已写明值，不另猜。
 *   https://help.aliyun.com/zh/model-studio/qwen4-max
 *   https://www.alibabacloud.com/help/zh/model-studio/text-generation-model
 * - GLM：5.3 / 5.3-Flash / 5.2 为 1M / 128K。5.1 / 5 / 5-Turbo / 4.7 / 4.6 为 200K / 128K。
 *   4.5-Air 为 128K / 96K。点号版本必须各写一条，`glm-5.2` 匹配不到 `glm-5.3`。
 *   https://docs.bigmodel.cn/cn/guide/start/model-overview
 *   https://docs.bigmodel.cn/cn/guide/models/text/glm-5.3
 * - Kimi：K3 / K3.1 Pro 上下文 1,048,576，max_completion_tokens 上限同为 1,048,576。
 *   K2.6 / K2.7 Code 上下文 262,144；最大输出该页未写，不另猜。
 *   https://platform.kimi.ai/docs/pricing/chat
 *   https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart
 * - Claude：Fable / Mythos 5 与 5.1 / 5.2、Opus 5.5 / 5 / 4.8 / 4.7 / 4.6、
 *   Sonnet 5.5 / 5 / 4.6、Haiku 5.5 为 1M，单次输出 128K。
 *   其余 Claude（含 Sonnet 4.5、Haiku 4.5）为 200K。带 [1m] 后缀的按 1M。
 *   https://platform.claude.com/docs/en/build-with-claude/context-windows
 * - Grok：4.7 / 4.6 / 4.5 为 500K。4.3 与 4.20 系列为 1M（2026-11-16 官方模型页，
 *   不再沿用旧的 2M）。grok-build-0.1 / grok-code-fast 为 256K。
 *   这些页都没写最大输出，不另猜，沿用同系列已写明的 32,768。
 *   https://docs.x.ai/developers/models
 *   https://docs.x.ai/developers/models/grok-4.20
 * - Gemini 2.5 / 3：输入 1,048,576，输出 65,536。Gemini 4 文本模型页本次被登录墙挡住，
 *   不把「1M」从二手页抄进表。
 *   https://ai.google.dev/gemini-api/docs/models/gemini-2.5-pro
 */
const CONTEXT_CATALOG: Array<{ prefix: string; window: number; maxTokens: number }> = [
  { prefix: "deepseek-v4", window: 1_000_000, maxTokens: 384_000 },
  { prefix: "deepseek-flash", window: 1_000_000, maxTokens: 384_000 },
  { prefix: "deepseek-chat", window: 1_000_000, maxTokens: 384_000 },
  { prefix: "deepseek-reasoner", window: 1_000_000, maxTokens: 384_000 },
  /* 开源尺寸档必须比同系列 1M 前缀更长，否则 qwen3.5-27b 会被 qwen3.5 抢走。 */
  { prefix: "qwen3.6-35b-a3b", window: 256_000, maxTokens: 65_536 },
  { prefix: "qwen3.5-397b-a17b", window: 256_000, maxTokens: 65_536 },
  { prefix: "qwen3.5-122b-a10b", window: 256_000, maxTokens: 65_536 },
  { prefix: "qwen3.5-35b-a3b", window: 256_000, maxTokens: 65_536 },
  { prefix: "qwen3.5-27b", window: 256_000, maxTokens: 65_536 },
  { prefix: "qwen4-max", window: 1_000_000, maxTokens: 262_144 },
  { prefix: "qwen3.8-max", window: 1_000_000, maxTokens: 131_072 },
  { prefix: "qwen3.8-flash", window: 1_000_000, maxTokens: 131_072 },
  { prefix: "qwen3.7-max", window: 1_000_000, maxTokens: 131_072 },
  { prefix: "qwen3.7-plus", window: 1_000_000, maxTokens: 131_072 },
  { prefix: "qwen3.7-flash", window: 1_000_000, maxTokens: 65_536 },
  { prefix: "qwen3.6-plus", window: 1_000_000, maxTokens: 65_536 },
  { prefix: "qwen3.6-flash", window: 1_000_000, maxTokens: 65_536 },
  { prefix: "qwen3.5-plus", window: 1_000_000, maxTokens: 65_536 },
  { prefix: "qwen3.5-flash", window: 1_000_000, maxTokens: 65_536 },
  { prefix: "qwen3-coder-plus", window: 1_000_000, maxTokens: 32_768 },
  { prefix: "qwen3-coder-flash", window: 1_000_000, maxTokens: 32_768 },
  { prefix: "qwen3-vl-plus", window: 256_000, maxTokens: 32_768 },
  { prefix: "qwen3-max", window: 256_000, maxTokens: 32_768 },
  { prefix: "qwen-plus", window: 1_000_000, maxTokens: 32_768 },
  { prefix: "qwen-flash", window: 1_000_000, maxTokens: 32_768 },
  { prefix: "qwen-long", window: 10_000_000, maxTokens: 32_768 },
  { prefix: "glm-5.3", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "glm-5.2", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "glm-5.1", window: 200_000, maxTokens: 128_000 },
  { prefix: "glm-5-turbo", window: 200_000, maxTokens: 128_000 },
  { prefix: "glm-5v-turbo", window: 200_000, maxTokens: 128_000 },
  { prefix: "glm-5", window: 200_000, maxTokens: 128_000 },
  { prefix: "glm-4.7-flashx", window: 200_000, maxTokens: 128_000 },
  { prefix: "glm-4.7-flash", window: 200_000, maxTokens: 128_000 },
  { prefix: "glm-4.7", window: 200_000, maxTokens: 128_000 },
  { prefix: "glm-4.6", window: 200_000, maxTokens: 128_000 },
  { prefix: "glm-4.5-air", window: 128_000, maxTokens: 96_000 },
  { prefix: "kimi-k3", window: 1_048_576, maxTokens: 1_048_576 },
  { prefix: "kimi-k2.7-code", window: 262_144, maxTokens: 32_768 },
  { prefix: "kimi-k2.6", window: 262_144, maxTokens: 32_768 },
  { prefix: "claude-fable", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "claude-mythos", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "claude-opus-5", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "claude-opus-4-8", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "claude-opus-4-7", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "claude-opus-4-6", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "claude-sonnet-5", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "claude-sonnet-4-6", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "claude-haiku-5", window: 1_000_000, maxTokens: 128_000 },
  { prefix: "claude-", window: 200_000, maxTokens: 64_000 },
  { prefix: "grok-4.7", window: 500_000, maxTokens: 32_768 },
  { prefix: "grok-4.6", window: 500_000, maxTokens: 32_768 },
  { prefix: "grok-4.5", window: 500_000, maxTokens: 32_768 },
  { prefix: "grok-4.3", window: 1_000_000, maxTokens: 32_768 },
  { prefix: "grok-4.20", window: 1_000_000, maxTokens: 32_768 },
  { prefix: "grok-4-20", window: 1_000_000, maxTokens: 32_768 },
  { prefix: "grok-4-1-fast", window: 2_000_000, maxTokens: 32_768 },
  { prefix: "grok-4-fast", window: 2_000_000, maxTokens: 32_768 },
  { prefix: "grok-build-0.1", window: 256_000, maxTokens: 32_768 },
  { prefix: "grok-code-fast", window: 256_000, maxTokens: 32_768 },
  { prefix: "gemini-2.5", window: 1_048_576, maxTokens: 65_536 },
  { prefix: "gemini-3", window: 1_048_576, maxTokens: 65_536 },
];

/** 网关 /models 里常见的窗口字段。有一个合法数字就用，不要求字段名统一。 */
const ENDPOINT_WINDOW_KEYS = [
  "context_window",
  "context_length",
  "contextWindow",
  "max_model_len",
  "max_context_length",
] as const;

const ENDPOINT_OUTPUT_KEYS = [
  "max_output_tokens",
  "max_completion_tokens",
  "max_tokens",
  "maxTokens",
] as const;

function positiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1_024) return Math.floor(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    if (n >= 1_024) return n;
  }
  return null;
}

function firstPositive(source: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const n = positiveInt(source[key]);
    if (n != null) return n;
  }
  const top = source.top_provider;
  if (top && typeof top === "object") {
    for (const key of keys) {
      const n = positiveInt((top as Record<string, unknown>)[key]);
      if (n != null) return n;
    }
  }
  return null;
}

function modelStem(model: string): string {
  return model.trim().toLowerCase().replace(/\[.*?\]/g, "");
}

/** 名字里显式标了 1M 变体。只抬窗口，不发明输出上限。 */
function markedOneMillion(model: string): boolean {
  return /\[1m\]/i.test(model);
}

function matchesPrefix(id: string, prefix: string): boolean {
  if (id === prefix || id.endsWith(`/${prefix}`)) return true;
  if (prefix.endsWith("-")) return id.startsWith(prefix) || id.includes(`/${prefix}`);
  /*
   * 点号也是版本分隔符。`glm-5` 必须能接住 `glm-5-turbo`，
   * 但不能接住 `glm-5.3`——后者有自己的窗口，漏配会静默用错。
   */
  const boundary = (subject: string, at: number) => {
    const next = subject[at];
    return next === "-" || next === "." || next === ":";
  };
  if (id.startsWith(prefix) && boundary(id, prefix.length)) return true;
  const nested = `/${prefix}`;
  const nestedAt = id.indexOf(nested);
  return nestedAt >= 0 && boundary(id, nestedAt + nested.length);
}

/**
 * 推理模型判定：能力跟着**模型名**走，不跟着 providerId 走。
 *
 * ## 为什么（2026-11-10 实测缺陷）
 *
 * 生成 provider 目录时原本按 `providerId === "baizhi"` 分流：
 * 命中走 `writeBaizhiProvider`（`reasoning: true`），否则走
 * `writeCustomProvider`（`reasoning: false`）。于是同一个 deepseek-flash，
 * 只要用户把「Provider 标识」从 baizhi 改成中文「百智」（或任何自定义名），
 * 落盘目录里的推理标记就静默变成 false —— SDK 的
 * `getSupportedThinkingLevels()` 读到 `!model.reasoning` 会直接返回
 * `["off"]`，`/thinking` 全部档位失效。用户完全看不出为什么。
 *
 * providerId 是**本地注册名**，与模型有没有推理能力毫无关系；
 * 用它决定能力是把命名当能力。这里改回按模型名判断。
 *
 * 只认已知的推理模型前缀。名字认不出时返回 false（保守）：
 * 错误地宣称支持推理会让 SDK 发 thinkingLevel，不支持的端点可能报错。
 */
const REASONING_MODEL_PREFIXES = [
  "deepseek-reasoner",
  "deepseek-v4",
  "deepseek-flash",
  "deepseek-chat",
  "glm-5",
  "glm-4.7",
  "glm-4.6",
  "kimi-k3",
  "kimi-k2",
  "qwen4",
  "qwen3",
  "claude-fable",
  "claude-mythos",
  "claude-opus-5",
  "claude-opus-4",
  "claude-sonnet-5",
  "claude-sonnet-4",
  "claude-haiku-5",
  "grok-4",
  "gemini-3",
  "gemini-2.5",
  "o1",
  "o3",
  "o4",
] as const;

/**
 * 推理模型名匹配。
 *
 * 不复用上面的 `matchesPrefix`：那个函数是给规格表用的，语义是
 * 「前缀后必须跟连字符」，`glm-5` 因此匹配不到 `glm-5.2`（点是合法版本分隔符）。
 * 推理判定要按「名字等于前缀，或在前缀后紧跟 / - . : @ 或结尾」来认。
 */
function reasoningNameMatches(id: string, prefix: string): boolean {
  /*
   * 允许厂商前缀（`vendor/deepseek-flash`）。与规格表的 `matchesPrefix`
   * 行为对齐：网关常把模型 id 写成 `厂商/模型`，不能因为多一段前缀就
   * 把推理能力判丢。
   */
  const candidates = [id];
  const slash = id.lastIndexOf("/");
  if (slash >= 0) candidates.push(id.slice(slash + 1));
  return candidates.some((subject) => {
    if (subject === prefix) return true;
    if (!subject.startsWith(prefix)) return false;
    /* 下一字符必须是版本/变体分隔符，避免 deepseek-chatx 这类误命中 */
    const next = subject[prefix.length];
    return next === "-" || next === "." || next === ":" || next === "@" || next === "_";
  });
}

export function supportsReasoning(model: string): boolean {
  const id = modelStem(model);
  if (!id) return false;
  return REASONING_MODEL_PREFIXES.some((prefix) => reasoningNameMatches(id, prefix));
}


/** 按官方规格表匹配。前缀最长的先中。对不上返回 null。 */
export function catalogWindowForModel(model: string): { window: number; maxTokens: number } | null {
  const id = modelStem(model);
  if (!id) return null;
  const hit = [...CONTEXT_CATALOG]
    .sort((a, b) => b.prefix.length - a.prefix.length)
    .find((row) => matchesPrefix(id, row.prefix));
  if (!hit) return null;
  return {
    window: markedOneMillion(model) ? Math.max(hit.window, 1_000_000) : hit.window,
    maxTokens: hit.maxTokens,
  };
}

/**
 * 决定这个模型用多大窗口。
 *
 * 顺序：网关自己报的 > 官方规格表 > 128k 保守值。
 * 端点数字优先，因为同一模型在不同网关上的实际上限可以比原厂小。
 */
export function resolveContextWindow(
  model: string,
  endpoint?: Record<string, unknown> | null,
): ContextWindowSpec {
  const reported = endpoint ? firstPositive(endpoint, ENDPOINT_WINDOW_KEYS) : null;
  if (reported != null) {
    const output = firstPositive(endpoint!, ENDPOINT_OUTPUT_KEYS);
    const cap = Math.max(1_024, Math.floor(reported / 4));
    return {
      window: reported,
      maxTokens: output != null ? Math.min(output, reported) : Math.min(UNKNOWN_MAX_TOKENS, cap),
      source: "endpoint",
    };
  }
  const catalog = catalogWindowForModel(model);
  if (catalog) return { ...catalog, source: "catalog" };
  return { window: UNKNOWN_CONTEXT_WINDOW, maxTokens: UNKNOWN_MAX_TOKENS, source: "unknown" };
}

function modelEntries(body: unknown): Array<Record<string, unknown>> {
  if (!body || typeof body !== "object") return [];
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  return data.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
}

function entryId(entry: Record<string, unknown>): string {
  return typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
}

/** 从 /models 响应里找出当前模型那一条。id 对不上就返回 null，不拿别的模型凑。 */
export function endpointEntryForModel(body: unknown, model: string): Record<string, unknown> | null {
  const want = model.trim().toLowerCase();
  if (!want) return null;
  const rows = modelEntries(body);
  return rows.find((row) => entryId(row) === want)
    ?? rows.find((row) => entryId(row).endsWith(`/${want}`))
    ?? null;
}

/**
 * 问网关要模型窗口。失败、超时、字段缺失都返回 null。
 * 调用方回落到规格表，不能因为探测失败就停启动。
 */
export async function fetchModelWindow(
  baseUrl: string,
  apiKey: string,
  model: string,
  timeoutMs = 4_000,
): Promise<ContextWindowSpec | null> {
  const root = baseUrl.trim().replace(/\/+$/, "");
  if (!root || !apiKey.trim() || !model.trim()) return null;
  const url = root.endsWith("/models") ? root : `${root}/models`;
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json", authorization: `Bearer ${apiKey.trim()}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const entry = endpointEntryForModel(body, model);
    if (!entry) return null;
    const spec = resolveContextWindow(model, entry);
    return spec.source === "endpoint" ? spec : null;
  } catch {
    return null;
  }
}

/** 没有端点数据时的窗口。兼容旧调用。 */
export function contextWindowForModel(model: string): { window: number; maxTokens: number; known: boolean } {
  const spec = resolveContextWindow(model);
  return { window: spec.window, maxTokens: spec.maxTokens, known: spec.source !== "unknown" };
}

/**
 * 一条可写进目录的端点。limits 缺省时按模型名查规格表，对不上用 128k。
 * apiKey 留在条目里：Pi 一个 provider 只有一把 key，不同地址不能共用。
 */
export interface CatalogEndpoint extends CustomModelInput {
  limits?: { window: number; maxTokens: number } | null;
}

export interface FallbackCatalog {
  file: CustomProviderFile;
  /** 决策链上的 provider/model → 目录里真正可 find 的那条。同地址会合并，不同地址会拆开。 */
  routes: Array<{ requested: { providerId: string; model: string }; registered: { providerId: string; model: string } }>;
}

function endpointKey(baseUrl: string, apiKey: string, api: ProviderApi): string {
  return `${api}\n${baseUrl}\n${apiKey}`;
}

/** 认不出来就当 OpenAI 兼容。不能把旧配置猜成 Anthropic。 */
export function normalizeProviderApi(raw: unknown): ProviderApi {
  return raw === "anthropic-messages" ? "anthropic-messages" : "openai-completions";
}

function modelRow(model: string, limits?: { window: number; maxTokens: number } | null) {
  const resolved = limits ?? contextWindowForModel(model);
  return {
    id: model,
    name: model,
    /* 同上：备用链上的模型也要按模型名判推理能力，不能用字面量 false 降级 */
    reasoning: supportsReasoning(model),
    input: ["text"] as ["text"],
    cost: { input: 0 as const, output: 0 as const, cacheRead: 0 as const, cacheWrite: 0 as const },
    contextWindow: resolved.window,
    maxTokens: resolved.maxTokens,
  };
}

/**
 * 把选中端点和备用端点合成一份 Pi 目录。
 *
 * 同一 provider、同一地址、同一把 key：模型并进一条，换的是模型名，地址不变。
 * 地址或 key 不同：不能并。Pi 一个 provider 只有一个 baseUrl 和一把 key，
 * 并进去会把备用请求发到选中端点上，还用错 key。这种情况拆成独立 provider，
 * 并在 routes 里记下「用户写的名字 → 目录里的名字」，路由器按这个找。
 *
 * 选中端点无效就返回 null，调用方继续走原来的单模型写法，不发明目录。
 * 备用端点无效就丢掉这一条，不让一条坏配置挡住启动。
 */
export function fallbackCatalog(
  selected: CatalogEndpoint,
  extras: readonly CatalogEndpoint[] = [],
): FallbackCatalog | null {
  const primary = customProviderFile(selected, selected.limits);
  if (!primary) return null;
  const selectedId = selected.providerId.trim();
  const selectedModel = selected.model.trim();
  const selectedUrl = selected.baseUrl.trim().replace(/\/+$/, "");
  const selectedKey = selected.apiKey.trim();
  const file: CustomProviderFile = {
    providers: JSON.parse(JSON.stringify(primary.providers)) as CustomProviderFile["providers"],
  };
  /**
   * 选中端点的 key 写成环境变量引用，不写明文。
   *
   * Pi SDK 每次请求都会重新解析 `$CEREBRO_LLM_API_KEY`（见
   * resolve-config-value.js 的 resolveEnvConfigValue → process.env），
   * 所以设置页保存新 key 后，只要同步更新 process.env，**正在跑的会话**
   * 下一轮请求就带新 key，不必等 runtime 重建。写死字面量的后果是：
   * 目录在启动时被 load 进内存，之后改 env / 改文件都影响不到它，
   * 用户换了 key 仍一直收到旧 key 的 402。
   *
   * 备用端点仍保留各自的字面量 key：它们与选中端点可能不是同一把凭据，
   * 共用同一个环境变量会串号。endpointKey 的去重仍用字面量 selectedKey，
   * 不受这里影响。
   */
  file.providers[selectedId].apiKey = "$CEREBRO_LLM_API_KEY";
  const routes: FallbackCatalog["routes"] = [{
    requested: { providerId: selectedId, model: selectedModel },
    registered: { providerId: selectedId, model: selectedModel },
  }];
  const seenModels = new Set<string>([`${selectedId}\n${selectedModel}`]);
  let split = 0;

  for (const extra of extras) {
    const built = customProviderFile(extra, extra.limits);
    if (!built) continue;
    const providerId = extra.providerId.trim();
    const model = extra.model.trim();
    const baseUrl = extra.baseUrl.trim().replace(/\/+$/, "");
    const apiKey = extra.apiKey.trim();
    const sameEndpoint = providerId === selectedId
      && endpointKey(baseUrl, apiKey, normalizeProviderApi(extra.api))
        === endpointKey(selectedUrl, selectedKey, normalizeProviderApi(selected.api));
    if (sameEndpoint) {
      const mark = `${providerId}\n${model}`;
      if (seenModels.has(mark)) continue;
      seenModels.add(mark);
      file.providers[providerId].models.push(modelRow(model, extra.limits));
      routes.push({
        requested: { providerId, model },
        registered: { providerId, model },
      });
      continue;
    }
    split += 1;
    const registeredId = `${providerId}--fb${split}`;
    if (file.providers[registeredId]) continue;
    const entry = built.providers[providerId];
    file.providers[registeredId] = { ...entry, name: registeredId };
    routes.push({
      requested: { providerId, model },
      registered: { providerId: registeredId, model },
    });
  }
  return { file, routes };
}

export function customProviderFile(
  input: CustomModelInput,
  limits?: { window: number; maxTokens: number } | null,
): CustomProviderFile | null {
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, "");
  const apiKey = input.apiKey.trim();
  const model = input.model.trim();
  const providerId = input.providerId.trim();
  if (!baseUrl || !apiKey || !model || !providerId) return null;
  let parsed: URL;
  try { parsed = new URL(baseUrl); }
  catch { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return {
    providers: {
      [providerId]: {
        name: providerId,
        baseUrl,
        api: normalizeProviderApi(input.api),
        apiKey,
        compat: { supportsDeveloperRole: false },
        models: [{
          id: model,
          name: model,
          /**
           * 能力跟着模型走，不跟着 providerId 走（见 supportsReasoning 注释）。
           * 写死 false 会让自定义 providerId 下的推理模型静默失去 /thinking。
           */
          reasoning: supportsReasoning(model),
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: limits?.window ?? contextWindowForModel(model).window,
          maxTokens: limits?.maxTokens ?? contextWindowForModel(model).maxTokens,
        }],
      },
    },
  };
}
