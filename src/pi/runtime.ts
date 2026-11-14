/**
 * Pi Runtime adapter boundary.
 *
 * Verified SDK entry points from @mariozechner/pi-coding-agent:
 * - createAgentSession()
 * - AuthStorage.create()
 * - ModelRegistry.create(authStorage)
 * - SessionManager.inMemory()
 * - session.subscribe(listener)
 * - session.prompt(text)
 * - session.abort()
 *
 * This module intentionally does not initialize the SDK yet. The desktop UI
 * should not import Node-only SDK modules into the renderer process. Implement
 * the adapter in Electron main process (or a dedicated utility process), then
 * expose a narrow, validated IPC contract via preload.
 */
export type RuntimeStatus = "not-connected" | "initializing" | "ready" | "error";

export type RuntimeEvent =
  | { type: "text-delta"; delta: string }
  | { type: "tool-start"; toolName: string; callId?: string }
  | { type: "tool-end"; toolName: string; isError?: boolean }
  | { type: "turn-end" }
  /** 与 electron/pi-runtime.ts、src/bridge.ts 的 queue-update 镜像保持一致。 */
  | {
      type: "queue-update";
      steering: string[];
      followUp: string[];
      resolved: Array<{ text: string; outcome: "delivered" | "handled" }>;
    }
  | { type: "error"; message: string };

export interface PiRuntimeAdapter {
  initialize(options: { cwd?: string }): Promise<void>;
  prompt(text: string): Promise<void>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
  onEvent(listener: (event: RuntimeEvent) => void): () => void;
}

// TODO: Implement against the installed SDK version and map actual AgentSession
// events to RuntimeEvent. Do not assume tool events or model names without
// checking the installed package's exported types and SDK docs.
