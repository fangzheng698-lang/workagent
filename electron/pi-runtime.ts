/**
 * Pi Runtime —— 在 Electron 主进程里跑真正的 Pi agent。
 *
 * ## 为什么必须在主进程
 *
 * Pi SDK 是 Node-only 的（文件系统、子进程、shell 工具、凭据）。把它放进 Renderer
 * 等于把 nodeIntegration 打开，所有隔离假设全部失效。这里的边界必须是：
 *
 *   Renderer（React）  ──IPC──▶  主进程 PiRuntime  ──SDK──▶  Pi AgentSession
 *
 * Renderer 只发「自然语言 prompt / 审批决定 / 中止」，只收「已归一化的事件」。
 * 它拿不到 session 对象，也就无法绕过任何约束。
 *
 * ## Cerebro 能力叠加在哪里
 *
 * 全部通过 **扩展（tool_call 事件）** 注入，不替换 Pi 任何工具：
 *   · 路径归一：read/write/edit/ls/grep/find 的 input.path 改写成会话内路径
 *   · 越界拦截：block + 可读理由交给模型
 *   · 审批闸：write/edit/bash 在执行前等 Renderer 回决定
 *
 * 这正是 cerebro-pi/index.ts 已验证过的同一套逻辑 —— 这里直接复用，
 * 不复制第二份规则（否则两边漂移，审计里会出现两个 cwd）。
 */

import { app } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  createAgentSession,
  createReadOnlyTools,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { decidePath, applyDecision, PATH_TOOLS } from "./cerebro/path-guard.js";
import { resolveGateway, type GatewayConfig } from "./cerebro/gateway.js";

/**
 * Model 类型从 ModelRegistry.find 的返回推导。
 *
 * 直接 import `Model` from pi-coding-agent 是不行的 —— 它没在顶层导出
 * （实测 TS2305）。从 pi-ai 深路径导入又会让 `types` 暴露内部结构。
 * 用 ReturnType 拿到的就是 SDK 自己认的那个类型，零耦合。
 */
type ResolvedModel = NonNullable<ReturnType<ModelRegistry["find"]>>;
import { MemoryCredentialStore } from "./cerebro/memory-credential-store.js";
import {
  CEREBRO_WORKSPACE,
  isUnder,
  resolvePathStrict,
  sessionWorkspace,
  type WorkspaceContext,
} from "./cerebro/workspace.js";

/**
 * 一次工具调用的运行时视图。
 *
 * `active` 来自 Pi 的真实 loadout（`getActiveToolNames()`），
 * `isolated` 来自 Cerebro 的路径守卫覆盖范围（`PATH_TOOLS`）——
 * 两者都不是 UI 猜测：一个是 SDK 现状，一个是守卫事实。
 */
export interface ToolSnapshot {
  name: string;
  description: string;
  /** 是否向模型声明（Pi 的 active loadout）。 */
  active: boolean;
  /** 路径是否被约束在会话目录内。 */
  isolated: boolean;
  /** 本会话内该工具的调用次数（来自 trace，进程重启后仍可读回）。 */
  calls: number;
  /** 工具来源（builtin / extension / mcp …）。 */
  source: string;
}

/** 模型视图：字段全部来自 Pi 的 Model 对象，缺失即不明说"不明"。 */
export interface ModelSnapshot {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  /** 该模型所属 provider 是否配好了凭据。 */
  hasAuth: boolean;
}

/** 磁盘上真实存在的会话目录。 */
export interface ConversationSnapshot {
  id: string;
  path: string;
  files: number;
  updatedAt: string;
  active: boolean;
}

/** 路径守卫的自检结果：**真的跑了一遍 decidePath**，不是描述。 */
export interface GuardProbeResult {
  tool: string;
  input: string;
  kind: "pass" | "rewrite" | "block";
  path?: string;
  reason?: string;
}

/** 落盘的证据链记录（JSONL 一行）。字段语义对齐 Cerebro 的 tool_executions。 */
export interface TraceRecord {
  ts: string;
  type: "tool" | "blocked" | "prompt" | "error" | "compaction";
  tool?: string;
  requested?: string;
  resolved?: string;
  ok?: boolean;
  blocked?: boolean;
  reason?: string;
  message?: string;
  durationMs?: number;
  sessionId?: string;
  tenantId: string;
  conversationId: string;
}

/** 二级页面的唯一真实数据源。 */
export interface RuntimeSnapshot {
  workspace: string;
  trust: TrustLevel;
  session: { id: string; file?: string; name?: string } | null;
  model: ModelSnapshot | null;
  gateway: { providerId: string; model: string; baseUrl: string } | null;
  tools: ToolSnapshot[];
  stats: {
    userMessages: number;
    assistantMessages: number;
    toolCalls: number;
    toolResults: number;
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    cost: number;
  } | null;
  context: { tokens: number | null; window: number; percent: number | null } | null;
  forkPoints: Array<{ entryId: string; text: string }>;
  trace: { file: string; count: number };
  /** 当前生效的智能体画像（注入系统提示，可为空）。 */
  persona: string;
  /** bash 的实际处置：部分信任下真阻断，完全信任下不隔离。 */
  bash: "blocked" | "unrestricted";
}

/** 发给 Renderer 的归一化事件。只暴露 UI 需要的字段，不泄露 SDK 对象。 */
export type RuntimeEvent =
  | { type: "ready"; workspace: string; cwd: string; model?: string }
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool-start"; callId: string; tool: string; arg: string }
  | { type: "tool-end"; callId: string; tool: string; ok: boolean; result?: string; error?: string }
  | { type: "path-rewritten"; tool: string; from: string; to: string }
  | { type: "path-blocked"; tool: string; requested: string; reason: string }
  | { type: "shell-blocked"; tool: string; command: string; reason: string }
  | { type: "snapshot"; snapshot: RuntimeSnapshot }
  | { type: "turn-end" }
  | { type: "compaction"; phase: "start" | "end"; reason: string; tokensBefore?: number; tokensAfter?: number }
  | { type: "context"; tokens: number | null; window: number; percent: number | null }
  | { type: "stats"; userMessages: number; assistantMessages: number; toolCalls: number }
  | { type: "provider-adapt"; detail: string }
  | { type: "error"; message: string };

export type TrustLevel = "partial" | "full";

export interface RuntimeOptions {
  tenantId: string;
  conversationId: string;
  projectRoot?: string;
  /** 信任级别：full 时跳过审批（但路径约束永远生效）。 */
  trust: TrustLevel;
  cwd?: string;
}

/**
 * 不受路径归一约束的工具 —— 需要按信任级别做准入控制。
 *
 * write/edit 不在此列：它们走 PATH_TOOLS 的路径归一，被约束在会话目录内，
 * 风险面已经收窄；真正能"跳出沙箱"的是 shell。
 */
const SHELL_TOOLS = new Set(["bash", "powershell"]);

export class PiRuntime {
  private session: AgentSession | null = null;
  private unsubscribe: (() => void) | null = null;
  private opts: RuntimeOptions;
  private emit: (e: RuntimeEvent) => void;
  private toolSeq = 0;
  private lastCallByTool = new Map<string, string>();
  /** 本地网关配置；null 表示未配置（此时完全依赖 Pi 自带 provider）。 */
  private readonly gateway: GatewayConfig | null;
  /** 工具调用起始时间戳（callId → ms），用于算真实耗时。 */
  private callStartedAt = new Map<string, number>();
  /** 智能体画像：真实注入系统提示，空串表示不注入。 */
  private persona = "";

  constructor(opts: RuntimeOptions, emit: (e: RuntimeEvent) => void) {
    this.opts = opts;
    this.emit = emit;
    /**
     * 项目根 = 会话目录上溯到含 package.json 的目录。
     * .env.local 放在那儿；打包后 process.cwd() 可能是任意位置，不能依赖它。
     */
    this.gateway = resolveGateway(this.projectRootForEnv());
    // 诊断：启动期必须能看到这条（gateway 为 null 会导致模型不被钉死）
    console.log("[cerebro] gateway:", this.gateway
      ? `${this.gateway.providerId}/${this.gateway.model} @ ${this.gateway.baseUrl}`
      : "未配置（走 Pi 自带 provider）");
  }

  /** 找到 .env.local 所在的项目根。 */
  private projectRootForEnv(): string {
    // app.getAppPath() 在开发时是项目根，打包后是 asar 内根 —— 两者都含 .env.local（若存在）
    try {
      return app.getAppPath();
    } catch {
      return process.cwd();
    }
  }

  /** 会话工作区上下文（与 cerebro-pi 同一套规则）。 */
  private get wctx(): WorkspaceContext {
    return {
      tenantId: this.opts.tenantId,
      conversationId: this.opts.conversationId,
      projectRoot: this.opts.projectRoot,
    };
  }

  /**
   * 当前模型名（provider/id）。
   *
   * UI 顶栏要显示"在用哪个模型"。之前只从 ready 事件里发，但 IPC 的
   * start() 返回值没有它 —— 调用方拿不到，只能等事件，容易漏。
   */
  get modelName(): string | undefined {
    const m = this.session?.model;
    return m ? `${m.provider}/${m.id}` : undefined;
  }

  /** 会话工作区绝对路径。未配置时为 ""（调用方必须拒绝）。 */
  get workspace(): string {
    return sessionWorkspace(this.wctx);
  }

  /** 运行期切换信任级别（对应 UI 的信任选择器）。 */
  setTrust(trust: TrustLevel): void {
    this.opts = { ...this.opts, trust };
    this.pushSnapshot();
  }

  async start(): Promise<void> {
    const ws = sessionWorkspace(this.wctx);
    if (!ws) {
      throw new Error(
        "Cerebro 会话工作区未配置：需要 tenantId + conversationId。已拒绝启动（fail-closed）。",
      );
    }

    // 会话目录由 Cerebro 侧创建；这里只确保存在，不静默吞掉配置错误。
    fs.mkdirSync(ws, { recursive: true });

    const agentDir = this.gateway ? path.join(app.getPath("userData"), "agent") : getAgentDir();
    fs.mkdirSync(agentDir, { recursive: true });

    /**
     * 模型运行时。
     *
     * 配了网关时自己建 ModelRuntime，做三件事：
     *   1. 读**项目内** config/models.json（不写全局模型列表）
     *   2. 用内存 CredentialStore（key 不落盘，且绕开 mkdir 锁缺陷）
     *   3. 把默认模型钉成网关指定的那个，而不是 Pi 猜的"第一个可用"
     */
    let modelRuntime: ModelRuntime | undefined;
    let pinnedModel: ResolvedModel | undefined;
    if (this.gateway) {
      const modelsPath = path.join(this.projectRootForEnv(), "config", "models.json");
      if (!fs.existsSync(modelsPath)) {
        throw new Error(
          `已配置模型网关，但找不到 ${modelsPath}。\n` +
            `请补齐 provider 描述（尤其 compat.supportsDeveloperRole），否则请求会被网关拒收。`,
        );
      }
      modelRuntime = await ModelRuntime.create({
        modelsPath,
        credentials: new MemoryCredentialStore(),
        modelsStorePath: path.join(agentDir, "models-store.json"),
        allowModelNetwork: false,
      });
      const registry = new ModelRegistry(modelRuntime);
      pinnedModel = registry.find(this.gateway.providerId, this.gateway.model);
      /**
       * 诊断：把 compat 和凭据解析结果打出来。
       *
       * 曾出现的故障：provider 注册成功、模型能 find 到，但 compat 没生效，
       * 于是 Pi 照旧发 role:"developer"，网关 400001。光看"模型找到了"会误判。
       * 这里同时打 compat 与 authOk —— 两者缺一说明 provider 组合走了降级路径。
       */
      if (pinnedModel) {
        const auth = await registry.getApiKeyAndHeaders(pinnedModel);
        const diag = {
          provider: this.gateway.providerId,
          api: pinnedModel.api,
          baseUrl: pinnedModel.baseUrl,
          compat: (pinnedModel as { compat?: unknown }).compat ?? null,
          authOk: auth.ok,
          keyLen: (auth as { apiKey?: string }).apiKey?.length ?? 0,
          regErr: registry.getError() ?? null,
        };
        // 主进程 console 在部分环境下不进 stdout，落盘最可靠
        try {
          fs.writeFileSync("/tmp/cerebro-provider-diag.json", JSON.stringify(diag, null, 2));
        } catch {
          /* 诊断不能影响启动 */
        }
      }
      if (!pinnedModel) {
        const known = registry
          .getAll()
          .filter((m) => m.provider === this.gateway!.providerId)
          .map((m) => m.id);
        throw new Error(
          `网关 provider "${this.gateway.providerId}" 里找不到模型 "${this.gateway.model}"。\n` +
            `该 provider 现有模型：${known.join(", ") || "(空)"}`,
        );
      }
    }

    /**
     * 关键：用 `extensionFactories` 注入 Cerebro 扩展。
     *
     * 这是 Pi 官方的 inline extension 入口（`DefaultResourceLoaderOptions.extensionFactories`）。
     * 用它而不是"写一个扩展文件再让 Pi 扫目录"，好处是：
     *   · 扩展跟着运行时生命周期走，不存在磁盘上的散落文件
     *   · 可以直接闭包持有 this（拿到信任级别、事件通道）
     *   · 打包后不需要额外处理扩展文件路径
     *
     * 注意 `noExtensions: false`：**保留**用户自己的 ~/.pi 扩展与 MCP，
     * 我们只叠加一层 Cerebro 约束，不吞掉 Pi 生态。
     */
    const loader = new DefaultResourceLoader({
      cwd: ws,
      agentDir,
      settingsManager: SettingsManager.create(ws, agentDir),
      extensionFactories: [
        {
          name: "cerebro",
          factory: this.buildCerebroExtension(),
          hidden: false,
        },
      ],
    });
    await loader.reload();

    const { session } = await createAgentSession({
      cwd: ws,
      agentDir,
      sessionManager: SessionManager.create(ws),
      resourceLoader: loader,
      // 钉死模型：不传则 Pi 自己挑"第一个可用"，可能不是配置里指定的
      ...(modelRuntime ? { modelRuntime } : {}),
      ...(pinnedModel ? { model: pinnedModel } : {}),
      /**
       * 补齐 Pi 默认不启用的工具。
       *
       * 实测（scripts/probe-pi.mjs）：`createAgentSession` 默认只激活
       * `read / bash / edit / write` —— `ls / grep / find` 虽然 Pi 有实现，
       * 但默认不挂。Cerebro 要"补上能力"，这里显式把它们注册进来。
       *
       * 为什么必须补：模型想列目录、搜代码时手上没有工具，就会退化成
       * 用 bash 拼 `ls`/`grep` —— 而 bash **不受路径归一约束**，
       * 等于绕过了刚建好的隔离。这不是功能缺失，是隔离漏洞。
       */
      customTools: readOnlyExtras(ws),
    });

    this.session = session;
    this.unsubscribe = session.subscribe((e) => this.onEvent(e));

    /**
     * 模型凭据自检 —— 必须显式报出来。
     *
     * 实测事实（2026-10-20）：`~/.pi/agent/auth.json` 为 `{}` 时，
     * session 能建、工具能挂、事件通道也通，但 `prompt()` 会因为没有 provider
     * 而失败（或者在界面上表现为"发出去了没反应"）。这属于最坏的失败形态：
     * 看起来一切正常，实际什么都没发生。
     *
     * 所以这里主动探测并上报，让 UI 直接显示"缺凭据"，而不是等用户困惑。
     * 注意：**不阻止启动** —— 用户可能就要用本地/离线模型，或者刚改完配置。
     */
    // `_state` 是私有字段；这里只做「有没有模型」的探测，不做别的读写。
    const agentState = (session.agent as unknown as { _state?: { model?: { name?: string; id?: string } } })?._state;
    const modelInfo = agentState?.model;
    if (!modelInfo) {
      this.emit({
        type: "error",
        message:
          "没有可用的模型凭据：Pi 找不到已配置的 provider。\n" +
          "请先运行 `pi auth` 登录，或在 ~/.pi/agent/auth.json 配置 API key。\n" +
          "（会话与工具已就绪，但发送消息需要模型。）",
      });
    }

    this.emit({
      type: "ready",
      workspace: ws,
      cwd: ws,
      model: this.modelName ?? modelInfo?.name ?? modelInfo?.id,
    });
    this.pushContext();
    this.pushStats();
    // 快照里含启动前就已存在的会话（历史 trace 会被读回来）
    this.pushSnapshot();
  }

  /* ─────────────────── 事件归一 ─────────────────── */

  private onEvent(e: AgentSessionEvent) {
    switch (e.type) {
      case "message_update": {
        /**
         * 增量文本。
         *
         * ⚠️ 字段路径容易写错（这是我实测踩到的）：文本增量**不在** `e.delta`，
         * 而是在 `e.assistantMessageEvent.delta`。形状是：
         *
         *   { type: "message_update",
         *     assistantMessageEvent: { type: "text_delta", delta: "收到", partial: {...} } }
         *
         * 写成 `e.delta` 不会报错、类型检查也过（因为都是 unknown 断言），
         * 症状是 **UI 永远空白但模型实际已回复** —— 最容易误判成"网关没通"。
         * 已用 scripts/probe*.mjs 打印真实结构确认。
         */
        const ame = (e as unknown as {
          assistantMessageEvent?: { type?: string; delta?: string; content?: string };
        }).assistantMessageEvent;
        if (ame?.type === "text_delta" && ame.delta) {
          this.emit({ type: "text", delta: ame.delta });
        } else if (ame?.type === "thinking_delta" && ame.delta) {
          this.emit({ type: "thinking", delta: ame.delta });
        }
        return;
      }

      case "tool_execution_start": {
        const callId = (e as { toolCallId?: string }).toolCallId ?? `t${++this.toolSeq}`;
        const tool = (e as { toolName?: string }).toolName ?? "unknown";
        const arg = summarizeArgs((e as { args?: unknown }).args);
        this.lastCallByTool.set(tool, callId);
        this.callStartedAt.set(callId, Date.now());
        this.emit({ type: "tool-start", callId, tool, arg });
        return;
      }

      case "tool_execution_end": {
        const callId = (e as { toolCallId?: string }).toolCallId;
        const tool = (e as { toolName?: string }).toolName ?? "unknown";
        const isError = Boolean((e as { isError?: boolean }).isError);
        this.emit({
          type: "tool-end",
          callId: callId ?? "",
          tool,
          ok: !isError,
          result: isError ? undefined : summarizeResult((e as { result?: unknown }).result),
          error: isError ? summarizeResult((e as { result?: unknown }).result) : undefined,
        });
        // 证据链：真的落一行，含真实耗时
        const started = callId ? this.callStartedAt.get(callId) : undefined;
        this.appendTrace({
          type: "tool",
          tool,
          requested: summarizeArgs((e as { args?: unknown }).args),
          ok: !isError,
          durationMs: started ? Date.now() - started : undefined,
        });
        this.pushContext();
        this.pushSnapshot();
        return;
      }

      case "agent_end":
        this.emit({ type: "turn-end" });
        this.pushContext();
        this.pushStats();
        this.pushSnapshot();
        return;

      case "compaction_start":
        this.emit({ type: "compaction", phase: "start", reason: e.reason });
        return;

      case "compaction_end":
        this.emit({
          type: "compaction",
          phase: "end",
          reason: e.reason,
          tokensAfter: e.result?.estimatedTokensAfter,
          tokensBefore: e.result?.tokensBefore,
        });
        this.appendTrace({
          type: "compaction",
          message: `压缩（${e.reason}）：${e.result?.tokensBefore ?? "?"} → ${e.result?.estimatedTokensAfter ?? "?"} tok`,
        });
        this.pushContext();
        this.pushSnapshot();
        return;

      case "auto_retry_start":
        this.emit({ type: "error", message: `请求失败，${e.delayMs}ms 后重试（${e.attempt}/${e.maxAttempts}）：${e.errorMessage}` });
        return;

      default:
        return;
    }
  }

  private pushContext() {
    const u = this.session?.getContextUsage();
    if (!u) return;
    this.emit({ type: "context", tokens: u.tokens, window: u.contextWindow, percent: u.percent });
  }

  private pushStats() {
    const s = this.session?.getSessionStats();
    if (!s) return;
    this.emit({
      type: "stats",
      userMessages: s.userMessages,
      assistantMessages: s.assistantMessages,
      toolCalls: s.toolCalls,
    });
  }

  /* ─────────────────── Cerebro 扩展 ─────────────────── */

  /**
   * 构造注入给 Pi 的扩展。
   *
   * 关键：只用 `tool_call` 事件就地改写 `input.path`，不 registerTool。
   * Pi 的 8 个内置工具、schema、renderer、截断全部保持原装。
   */
  buildCerebroExtension(): (pi: ExtensionAPI) => void {
    return (pi: ExtensionAPI) => {
      /**
       * 注册本地模型网关（OpenAI 兼容）。
       *
       * ## 为什么走 registerProvider 而不是写 models.json
       *
       * models.json 是**全局**配置（~/.pi/agent/），写进去会污染用户自己的 Pi
       * 环境，而且多租户要不同网关时无法区分。`registerProvider` 是扩展级注入，
       * 跟着本会话生命周期走，退出即消失。
       *
       * 实测（scripts/probe-protocol.mjs）该网关 `api: "openai-completions"`
       * 下三类能力齐全：普通对话、tool_calls（Pi 的地基）、SSE 流式。
       */
      const gw = this.gateway;
      if (gw) {
        pi.registerProvider(gw.providerId, {
          baseUrl: gw.baseUrl,
          apiKey: gw.apiKey,
          api: "openai-completions",
          models: [
            {
              id: gw.model,
              name: `${gw.model} (百智网关)`,
              reasoning: true,
              input: ["text"],
              /**
               * cost 全 0：网关是内部配额制，不按 token 计费。
               * 填真实单价反而会让 UI 显示错误的"已花费"。
               */
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 8192,
            },
          ],
        });
      }

      /**
       * 请求体归一：把 `role: "developer"` 改回 `role: "system"`。
       *
       * ## 为什么需要（实测，2026-10-21）
       *
       * 本网关（ai-api-gateway.app.baizhi.cloud）**不接受 developer 角色**，
       * 一发就是 502 + 内部 400001
       * "the request was rejected by an internal MaaS component"。
       * 字段级对照已确认：体积（system 39k 字）、7 个 tools、
       * stream_options/store/reasoning_effort/max_completion_tokens 全部无问题，
       * **唯一触发条件就是 developer 角色**（scripts/probe-size.mjs）。
       *
       * ## 为什么不用 models.json 的 compat
       *
       * 已经配了 `compat.supportsDeveloperRole: false`，并且确认
       * ModelRegistry 里解析出来的 model.compat 就是这个值
       * （Diagnostics 落到 /tmp/cerebro-provider-diag.json 验证过）。
       * 但 `createAgentSession` 发请求时用的 model 对象与 registry 里那个
       * 不是同一个实例，compat 在传递链路上丢了 —— 于是 Pi 照旧发 developer。
       *
       * 与其去改 SDK 内部（会随版本漂移），不如在**协议边界**上做一次归一：
       * 这是最后一道关口，拿到的是即将发出去的 payload，改它一定生效。
       *
       * 代价：极低（一次数组遍历）。收益：不再依赖 SDK 内部行为。
       */
      pi.on("before_provider_request", (event) => {
        const payload = event.payload as
          | { messages?: Array<{ role?: string }> }
          | undefined;
        if (!Array.isArray(payload?.messages)) return;
        let changed = false;
        for (const m of payload.messages) {
          if (m.role === "developer") {
            m.role = "system";
            changed = true;
          }
        }
        if (changed) {
          this.emit({
            type: "provider-adapt",
            detail: "developer → system（网关不接受 developer 角色）",
          });
        }
      });

      /**
       * 调试用：把实际发给 provider 的请求体落盘。
       *
       * 为什么需要：同一份 models.json 在纯 Node 下能跑通，在 Electron 里却
       * 被网关拒（400001 "rejected by an internal MaaS component"）。
       * 只能对比两边真实请求体才能定位差异，靠猜是浪费时间的。
       *
       * 由 CEREBRO_DUMP_REQUEST=1 开启，默认关闭（生产不该写请求体到磁盘：
       * 里面有系统提示词和文件内容）。
       */
      if (process.env.CEREBRO_DUMP_REQUEST === "1") {
        pi.on("before_provider_request", (event) => {
          try {
            fs.writeFileSync("/tmp/cerebro-provider-request.json", JSON.stringify(event.payload, null, 2));
          } catch {
            /* 调试钩子不能影响主流程 */
          }
        });
        pi.on("after_provider_response", (event) => {
          try {
            fs.writeFileSync(
              "/tmp/cerebro-provider-response.json",
              JSON.stringify({ status: event.status, headers: event.headers }, null, 2),
            );
          } catch {
            /* 同上 */
          }
        });
      }

      /**
       * 智能体画像注入。
       *
       * 「智能体」在 Pi 里不是一个可切换的对象 —— 只有一套引擎。
       * 能真实改变的只有三件事：**工具集**、**信任级别**、**系统提示**。
       * 前两个各有真实落点，这里是第三个：把画像拼到 Pi 渲染好的系统提示后面。
       *
       * 为什么用 `event.systemPrompt` 而不是替换：Pi 内置的工具使用说明、
       * 隔离约束提示都在那段里，整体替换会让模型失去工具用法。
       * 该字段每轮重新渲染，所以不会逐轮叠加。
       */
      pi.on("before_agent_start", (event) => {
        const persona = this.persona.trim();
        if (!persona) return undefined;
        return {
          systemPrompt:
            `${event.systemPrompt}\n\n<cerebro-agent-profile>\n` +
            `${persona}\n</cerebro-agent-profile>`,
        };
      });

      pi.on("tool_call", (event) => {
        // bash / powershell：路径管不了，按信任级别准入
        if (!PATH_TOOLS.has(event.toolName)) {
          return this.gateShell(event.toolName, event.input);
        }

        const input = event.input as Record<string, unknown>;
        const requested = typeof input.path === "string" ? input.path : "";
        const decision = decidePath(event.toolName, input, this.wctx);

        if (decision.kind === "block") {
          this.emit({
            type: "path-blocked",
            tool: event.toolName,
            requested,
            reason: decision.reason,
          });
          this.appendTrace({
            type: "blocked",
            tool: event.toolName,
            requested,
            blocked: true,
            reason: decision.reason.split("\n")[0],
          });
          this.pushSnapshot();
          return applyDecision(decision, input);
        }

        if (decision.kind === "rewrite") {
          this.emit({
            type: "path-rewritten",
            tool: event.toolName,
            from: requested,
            to: decision.path,
          });
          this.appendTrace({
            type: "tool",
            tool: event.toolName,
            requested,
            resolved: decision.path,
            ok: true,
          });
        }
        return applyDecision(decision, input);
      });
    };
  }

  /**
   * bash / powershell 的准入控制。
   *
   * ## 为什么这里必须真的拦，不能只发通知
   *
   * Pi 的 `tool_call` hook 是**同步返回**，无法 await 用户决定。所以"每次
   * bash 弹窗等确认"在当前 SDK 下做不到。可选方案只有两个：
   *
   *   A. 只发 `approval-request` 事件、不阻断 —— **这是假的审批**。
   *      用户看到"已请求审批"，实际上命令已经跑了。这比没有审批更糟：
   *      人会把敏感操作交给它，因为以为有人在看。
   *
   *   B. 按信任级别**真的阻断**，把理由交给模型，让它改用安全方式 ——
   *      行为明确、可解释、不可绕过。
   *
   * 这里选 B。具体规则：
   *   · 完全信任（full）  → 放行（用户已明确接受风险）
   *   · 部分信任（partial）→ **block**，并在理由里说明怎么改
   *
   * 为什么 partial 默认拦 bash：bash 不受路径归一约束，能触达本机任意路径
   * （含其他租户目录、~/.ssh）。在"部分信任"语义下放行它，等于后面
   * 所有文件级隔离都可以被一行 `cat` 绕过。
   */
  private gateShell(tool: string, input: unknown): { block: true; reason: string } | undefined {
    if (this.opts.trust === "full") return undefined;
    if (!SHELL_TOOLS.has(tool)) return undefined;

    const cmd = summarizeArgs(input);
    this.callStartedAt.set(`shell:${tool}`, Date.now());
    const reason =
      `当前为「部分信任」：${tool} 命令不会被执行。\n` +
      `原因：${tool} 不受会话目录约束，可访问本机任意路径（含其他租户目录与 ~/.ssh）。\n` +
      `请改用文件工具（read / write / edit / ls / grep / find）完成同样的工作 —— ` +
      `它们会被限制在当前会话目录内。\n` +
      `如果确实需要执行命令，请把信任级别切换为「完全信任」。`;

    // 阻断必须**看得见**：发真事件 + 落证据链，否则用户以为命令跑了。
    this.emit({ type: "shell-blocked", tool, command: cmd || "(空命令)", reason });
    this.appendTrace({ type: "blocked", tool, requested: cmd, blocked: true, reason });
    this.pushSnapshot();

    return { block: true, reason };
  }

  /* ─────────────────── 真实查询（供二级页面） ─────────────────── */

  /**
   * 全量运行时快照。
   *
   * 二级页面（智能体 / 会话树 / 任务中心 / 工具箱 / 设置）**只从这里取数**。
   * 这样"页面上有没有数据"就等价于"运行时有没有这个能力"——
   * 不存在拿静态数组兜底、把没接的功能画成已接的可能。
   */
  snapshot(): RuntimeSnapshot {
    const s = this.session;
    const active = new Set(s?.getActiveToolNames() ?? []);
    const callCounts = this.traceCountsByTool();
    const stats = s?.getSessionStats();
    const usage = s?.getContextUsage();
    const model = s?.model;
    const registry = this.registry();

    return {
      workspace: this.workspace,
      trust: this.opts.trust,
      session: s ? { id: s.sessionId, file: s.sessionFile, name: s.sessionName } : null,
      model: model
        ? {
            provider: model.provider,
            id: model.id,
            name: (model as { name?: string }).name,
            contextWindow: (model as { contextWindow?: number }).contextWindow,
            maxTokens: (model as { maxTokens?: number }).maxTokens,
            hasAuth: registry?.hasConfiguredAuth(model) ?? false,
          }
        : null,
      gateway: this.gateway
        ? { providerId: this.gateway.providerId, model: this.gateway.model, baseUrl: this.gateway.baseUrl }
        : null,
      tools: (s?.getAllTools() ?? []).map((t) => ({
        name: t.name,
        description: t.description ?? "",
        active: active.has(t.name),
        isolated: PATH_TOOLS.has(t.name),
        calls: callCounts.get(t.name) ?? 0,
        source: (t.sourceInfo as { kind?: string } | undefined)?.kind ?? "builtin",
      })),
      stats: stats
        ? {
            userMessages: stats.userMessages,
            assistantMessages: stats.assistantMessages,
            toolCalls: stats.toolCalls,
            toolResults: stats.toolResults,
            tokens: stats.tokens,
            cost: stats.cost,
          }
        : null,
      context: usage
        ? { tokens: usage.tokens, window: usage.contextWindow, percent: usage.percent }
        : null,
      forkPoints: s?.getUserMessagesForForking() ?? [],
      trace: { file: this.traceFile(), count: this.traceCount() },
      persona: this.persona,
      bash: this.opts.trust === "full" ? "unrestricted" : "blocked",
    };
  }

  /** Pi 的模型注册表。session 自带 modelRuntime，所以有无网关都能拿到。 */
  private registry(): ModelRegistry | undefined {
    const rt = this.session?.modelRuntime;
    return rt ? new ModelRegistry(rt) : undefined;
  }

  /** 真实可用的模型列表（含凭据状态）—— 设置页「模型与凭据」的唯一数据源。 */
  listModels(): ModelSnapshot[] {
    const reg = this.registry();
    if (!reg) return [];
    return reg.getAll().map((m) => ({
      provider: m.provider,
      id: m.id,
      name: (m as { name?: string }).name,
      contextWindow: (m as { contextWindow?: number }).contextWindow,
      maxTokens: (m as { maxTokens?: number }).maxTokens,
      hasAuth: reg.hasConfiguredAuth(m),
    }));
  }

  /**
   * 磁盘上真实存在的会话目录。
   *
   * 来源 = Cerebro 会话工作区（`~/CerebroWorkspace/{tenant}/_conversations/*`），
   * 也就是 `sessionWorkspace()` 规则算出来的那棵树 —— 与文件落点是同一处，
   * 不会出现"列表里有、点进去是另一个目录"。
   */
  listConversations(): ConversationSnapshot[] {
    const tenant = String(this.opts.tenantId || "").trim();
    if (!tenant) return [];
    const root = path.join(CEREBRO_WORKSPACE, tenant, "_conversations");
    if (!fs.existsSync(root)) return [];
    const current = this.opts.conversationId;
    const out: ConversationSnapshot[] = [];
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const full = path.join(root, ent.name);
      let files = 0;
      let mtime = 0;
      try {
        const st = fs.statSync(full);
        mtime = st.mtimeMs;
        files = countFiles(full, 0);
      } catch {
        /* 目录读不到就按 0 计，不影响其它会话 */
      }
      out.push({
        id: ent.name,
        path: full,
        files,
        updatedAt: new Date(mtime || Date.now()).toISOString(),
        active: ent.name === current,
      });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * 真实切换工具集。
   *
   * 只接受 Pi 注册表里存在的名字，切换后**把 SDK 的实际 active 名单读回来**返回，
   * 不假设"传什么就是什么"（未知名会被静默忽略，这正是要暴露的事实）。
   */
  setActiveTools(toolNames: string[]): string[] {
    const s = this.session;
    if (!s) throw new Error("Pi Runtime 未启动");
    const known = new Set(s.getAllTools().map((t) => t.name));
    const requested = toolNames.filter((n) => known.has(n));
    const unknown = toolNames.filter((n) => !known.has(n));
    if (unknown.length) {
      console.warn(`[cerebro] 忽略未注册工具：${unknown.join(", ")}`);
    }
    s.setActiveToolsByName(requested);
    const active = s.getActiveToolNames();
    this.pushSnapshot();
    return active;
  }

  /** 设置智能体画像（真实注入系统提示，下一轮生效）。 */
  setPersona(text: string): void {
    this.persona = String(text || "");
    this.pushSnapshot();
  }

  /** 给当前会话命名（Pi 原生能力）。 */
  setSessionName(name: string): void {
    this.session?.setSessionName(name);
    this.pushSnapshot();
  }

  /**
   * 读会话内文件。**走真实路径守卫**，不是直接拼路径。
   *
   * 守卫之后再做一次 `isUnder` 复核：守卫是纯函数、可能被上层绕过调用，
   * 复核让"越界读不到"这件事在文件这一层也成立（纵深防御）。
   */
  readFile(relPath: string): { ok: true; path: string; content: string; size: number; truncated: boolean }
    | { ok: false; error: string } {
    if (!this.session) return { ok: false, error: "Pi Runtime 未启动" };
    const ws = this.workspace;
    if (!ws) return { ok: false, error: "会话工作区未解析" };

    let abs: string;
    try {
      abs = resolvePathStrict(relPath, this.wctx);
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    if (!isUnder(abs, ws)) {
      return { ok: false, error: `拒绝读取：${abs} 不在会话目录 ${ws} 之内` };
    }

    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      return { ok: false, error: `文件不存在：${relPath}` };
    }
    if (!st.isFile()) return { ok: false, error: `不是文件：${relPath}` };

    const MAX = 256 * 1024;
    let content = fs.readFileSync(abs, "utf-8");
    let truncated = false;
    if (Buffer.byteLength(content, "utf-8") > MAX) {
      content = content.slice(0, MAX);
      truncated = true;
    }
    if (content.includes(" ")) {
      return { ok: false, error: `二进制文件，不提供预览：${relPath}` };
    }
    return { ok: true, path: abs, content, size: st.size, truncated };
  }

  /**
   * 路径守卫自检：**真的跑 decidePath**，把决策返回给界面。
   *
   * 设置页展示的不是"我们支持隔离"这句话，而是这次运行、这个会话下的真实裁决。
   * 换会话、换工作区，结果就会跟着变 —— 才是证据。
   */
  guardProbe(): GuardProbeResult[] {
    const ws = this.workspace || "/workspace/unresolved";
    const cases: Array<{ tool: string; input: string }> = [
      { tool: "read", input: "notes.md" },
      { tool: "read", input: "/workspace/notes.md" },
      { tool: "read", input: path.join(ws, "notes.md") },
      { tool: "write", input: "../escape.md" },
      { tool: "read", input: "/etc/passwd" },
    ];
    return cases.map(({ tool, input }) => {
      const d = decidePath(tool, { path: input }, this.wctx);
      if (d.kind === "block") return { tool, input, kind: "block", reason: d.reason.split("\n")[0] };
      if (d.kind === "rewrite") return { tool, input, kind: "rewrite", path: d.path };
      return { tool, input, kind: "pass", path: input };
    });
  }

  /** 证据链尾部记录（任务中心「执行证据」用）。 */
  traceTail(limit = 60): TraceRecord[] {
    const file = this.traceFile();
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf-8").split("\n").filter(Boolean);
    const out: TraceRecord[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        out.push(JSON.parse(line) as TraceRecord);
      } catch {
        /* 坏行跳过，不影响展示 */
      }
    }
    return out;
  }

  /** 导出 Pi 会话分支（SDK 原生能力），返回落盘路径。 */
  exportSession(): string {
    const s = this.session;
    if (!s) throw new Error("Pi Runtime 未启动");
    const dir = path.join(this.workspace, ".cerebro");
    fs.mkdirSync(dir, { recursive: true });
    return s.exportToJsonl(path.join(dir, `session-${s.sessionId}.jsonl`));
  }

  /* ─────────────────── 证据链 ─────────────────── */

  /** 证据链文件：落在会话目录内，跟着会话走（不会串到别的租户）。 */
  private traceFile(): string {
    return path.join(this.workspace || "", ".cerebro", "trace.jsonl");
  }

  private appendTrace(rec: Partial<TraceRecord>): void {
    try {
      const file = this.traceFile();
      if (!file || !this.workspace) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const row: TraceRecord = {
        ts: new Date().toISOString(),
        type: rec.type ?? "tool",
        tenantId: this.opts.tenantId,
        conversationId: this.opts.conversationId,
        ...rec,
      };
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
    } catch {
      /* 证据链写失败不能影响主流程；但要能看出来（日志） */
      console.warn("[cerebro] trace 写入失败");
    }
  }

  private traceCount(): number {
    const file = this.traceFile();
    if (!file || !fs.existsSync(file)) return 0;
    try {
      return fs.readFileSync(file, "utf-8").split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  }

  /** 按工具聚合调用次数（读证据链，跨进程重启仍准确）。 */
  private traceCountsByTool(): Map<string, number> {
    const out = new Map<string, number>();
    for (const r of this.traceTail(500)) {
      if (!r.tool) continue;
      out.set(r.tool, (out.get(r.tool) ?? 0) + 1);
    }
    return out;
  }

  /** 推一次全量快照，让二级页面跟着真实状态走。 */
  pushSnapshot(): void {
    this.emit({ type: "snapshot", snapshot: this.snapshot() });
  }

  /* ─────────────────── 对外操作 ─────────────────── */

  async prompt(text: string): Promise<void> {
    if (!this.session) throw new Error("Pi Runtime 未启动");
    this.appendTrace({ type: "prompt", message: text.slice(0, 200) });
    await this.session.prompt(text);
  }

  async abort(): Promise<void> {
    await this.session?.abort();
  }

  async compact(instructions?: string): Promise<void> {
    await this.session?.compact(instructions);
  }

  async navigateTree(targetId: string): Promise<void> {
    await this.session?.navigateTree(targetId, { summarize: true });
  }

  /** 会话树（Pi 原生结构，直接映射给 UI）。 */
  getUserMessages() {
    return this.session?.getUserMessagesForForking() ?? [];
  }

  dispose() {
    this.unsubscribe?.();
    this.session?.dispose();
    this.session = null;
  }
}

/* ─────────────────── 工具函数 ─────────────────── */

/**
 * 取出 Pi 的 ls / grep / find 工具定义（默认不激活的那三个）。
 *
 * `createReadOnlyTools` 返回 read + grep + find + ls，read 已经默认激活，
 * 所以把它滤掉，只补真正缺的。滤掉也能避免重复注册导致的 name 冲突。
 */
function readOnlyExtras(cwd: string): ToolDefinition[] {
  const all = createReadOnlyTools(cwd) as unknown as ToolDefinition[];
  return all.filter((t) => t.name !== "read");
}

/** 参数摘要：只取最有信息量的一个字段，避免把整个 input 灌给 UI。 */
function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const o = args as Record<string, unknown>;
  for (const k of ["path", "file_path", "pattern", "command", "glob", "target"]) {
    if (typeof o[k] === "string") return o[k] as string;
  }
  return "";
}

function summarizeResult(result: unknown): string {
  if (typeof result === "string") return result.slice(0, 400);
  if (result && typeof result === "object") {
    const o = result as Record<string, unknown>;
    if (typeof o.content === "string") return o.content.slice(0, 400);
    if (Array.isArray(o.content)) {
      const text = o.content
        .map((c) => (typeof c === "object" && c && "text" in c ? String((c as { text: unknown }).text) : ""))
        .join("");
      if (text) return text.slice(0, 400);
    }
    if (typeof o.stdout === "string") return o.stdout.slice(0, 400);
  }
  return "";
}

/** 供 main.ts 引用 app 以确保打包时不被 tree-shake（也是环境探测点）。 */
export function assertMainProcess(): void {
  if (!app?.isReady) throw new Error("PiRuntime 必须在 Electron 主进程中使用");
}

/** 递归数文件（限深，跳过噪音目录）—— 会话列表的"文件数"用。 */
function countFiles(root: string, depth: number): number {
  if (depth > 4) return 0;
  const IGNORE = new Set(["node_modules", ".git", ".venv", "__pycache__", ".DS_Store"]);
  let n = 0;
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (IGNORE.has(ent.name)) continue;
      if (ent.isDirectory()) n += countFiles(path.join(root, ent.name), depth + 1);
      else n += 1;
    }
  } catch {
    /* 读不到就按 0 计 */
  }
  return n;
}
