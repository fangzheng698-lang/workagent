/**
 * Renderer 侧对 preload 暴露接口的类型声明。
 *
 * ⚠️ 这里的 RuntimeEvent / RuntimeSnapshot 等类型与 `electron/pi-runtime.ts`
 * 是**镜像关系**（Renderer 不能 import 主进程文件，否则会把 SDK 拖进浏览器包）。
 * 改主进程事件结构时，必须同步改这里 —— 两边不一致的唯一症状是
 * "页面某块永远没数据"，不会有类型报错，所以要在注释里写死这条约束。
 */

export type TrustLevel = "partial" | "full";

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
  | { type: "error"; message: string };

export interface ToolSnapshot {
  name: string;
  description: string;
  /** 是否向模型声明（Pi 的真实 active loadout）。 */
  active: boolean;
  /** 路径是否被约束在会话目录内。 */
  isolated: boolean;
  calls: number;
  source: string;
}

export interface ModelSnapshot {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  hasAuth: boolean;
}

export interface ConversationSnapshot {
  id: string;
  path: string;
  files: number;
  updatedAt: string;
  active: boolean;
}

export interface GuardProbeResult {
  tool: string;
  input: string;
  kind: "pass" | "rewrite" | "block";
  path?: string;
  reason?: string;
}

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
  persona: string;
  bash: "blocked" | "unrestricted";
}

/** 智能体配置 = 工具集 + 信任级别 + 画像。三项都真实生效（没有 model 字段）。 */
export interface AgentPreset {
  id: string;
  name: string;
  desc: string;
  tools: string[];
  trust: TrustLevel;
  persona: string;
  builtIn: boolean;
  tone: "blue" | "violet" | "green" | "amber";
}

export interface Settings {
  tenantId: string;
  conversationId: string;
  trust: TrustLevel;
  activeAgentId: string;
  agents: AgentPreset[];
  ui: { navOpen: boolean; inspectorOpen: boolean; compact: boolean };
}

export interface AppEnv {
  appVersion: string;
  electron: string;
  node: string;
  chrome: string;
  platform: string;
  userData: string;
}

export interface FileNodeDTO {
  name: string;
  kind: "dir" | "file";
  size?: number;
  children?: FileNodeDTO[];
}

export type ReadFileResult =
  | { ok: true; path: string; content: string; size: number; truncated: boolean }
  | { ok: false; error: string };

export interface CerebroBridge {
  getAppVersion(): Promise<string>;
  env(): Promise<AppEnv>;
  chooseDirectory(): Promise<string | null>;
  openPath(p: string): Promise<void>;
  identity(): Promise<{ tenantId: string; conversationId: string; projectRoot?: string }>;

  settings(): Promise<Settings>;
  saveSettings(patch: Partial<Settings>): Promise<Settings>;

  start(opts: { tenantId?: string; conversationId?: string; trust?: TrustLevel; cwd?: string }): Promise<
    | { ok: true; workspace: string; tenantId: string; conversationId: string; model?: string }
    | { ok: false; error: string }
  >;
  prompt(text: string): Promise<{ ok: true } | { ok: false; error: string }>;
  abort(): Promise<{ ok: true }>;
  compact(instructions?: string): Promise<{ ok: true } | { ok: false; error: string }>;
  setTrust(trust: TrustLevel): Promise<{ ok: true }>;

  forkPoints(): Promise<Array<{ entryId: string; text: string }>>;
  navigate(entryId: string): Promise<{ ok: true } | { ok: false; error: string }>;

  snapshot(): Promise<RuntimeSnapshot | null>;
  models(): Promise<ModelSnapshot[]>;
  conversations(): Promise<ConversationSnapshot[]>;
  setTools(names: string[]): Promise<{ ok: true; active: string[] } | { ok: false; error: string }>;
  applyPreset(preset: AgentPreset): Promise<
    { ok: true; activeTools: string[]; trust: TrustLevel; persona: string } | { ok: false; error: string }
  >;
  setPersona(persona: string): Promise<{ ok: true }>;
  setSessionName(name: string): Promise<{ ok: true }>;
  readFile(relPath: string): Promise<ReadFileResult>;
  guardProbe(): Promise<GuardProbeResult[]>;
  trace(limit?: number): Promise<TraceRecord[]>;
  exportSession(): Promise<{ ok: true; path: string } | { ok: false; error: string }>;
  filetree(): Promise<{ ok: true; tree: FileNodeDTO[] } | { ok: false; error: string }>;
  onEvent(cb: (e: RuntimeEvent) => void): () => void;
}

declare global {
  interface Window {
    cerebro?: CerebroBridge;
  }
}
