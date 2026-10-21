/**
 * Pi Runtime 的 Renderer 侧状态。
 *
 * 设计原则：**不做乐观更新**。界面只反映主进程发来的真实事件。
 * 没有事件就是没发生 —— 不允许自己"编"一条成功状态出来。
 *
 * 二级页面（智能体 / 会话树 / 任务中心 / 工具箱 / 设置）的数据全部来自
 * `snapshot()` 或主进程代查的 IPC。这里不持有任何"演示数据兜底"，
 * 运行时没给就是空 —— 空态会明说原因。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentPreset, AppEnv, CerebroBridge, ConversationSnapshot, GuardProbeResult,
  ModelSnapshot, RuntimeEvent, RuntimeSnapshot, Settings, TraceRecord, TrustLevel,
} from "./bridge";

export type ConnState = "idle" | "starting" | "ready" | "error" | "unavailable";

export interface ToolInvocation {
  callId: string;
  tool: string;
  arg: string;
  phase: "running" | "ok" | "error";
  result?: string;
  error?: string;
  rewrite?: { from: string; to: string };
  blocked?: { requested: string; reason: string };
  durationMs?: number;
}

export interface ChatBlock {
  id: string;
  kind: "user" | "assistant" | "tool" | "notice" | "error" | "compaction";
  text?: string;
  call?: ToolInvocation;
  /** 落块时间（ms）—— 任务中心算真实耗时用。 */
  at: number;
}

export interface ContextState {
  tokens: number | null;
  window: number;
  percent: number | null;
}

export interface StatsState {
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
}

/** 从对话块派生出的真实任务（一次用户提问 = 一个任务单元）。 */
export interface DerivedTask {
  id: string;
  title: string;
  status: "运行中" | "已完成" | "失败";
  tools: number;
  blocked: number;
  startedAt: number;
  endedAt: number | null;
}

const bridge = (): CerebroBridge | undefined =>
  typeof window !== "undefined" ? window.cerebro : undefined;

/** 页面组件统一用这个类型接收运行时状态，避免各页各自定义一遍。 */
export type Runtime = ReturnType<typeof usePiRuntime>;

export function usePiRuntime() {
  const [conn, setConn] = useState<ConnState>("idle");
  const [error, setError] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [blocks, setBlocks] = useState<ChatBlock[]>([]);
  const [ctx, setCtx] = useState<ContextState | null>(null);
  const [stats, setStats] = useState<StatsState | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [trust, setTrustState] = useState<TrustLevel>("partial");

  /* ── 二级页面的真实数据源 ── */
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot | null>(null);
  const [models, setModels] = useState<ModelSnapshot[]>([]);
  const [conversations, setConversations] = useState<ConversationSnapshot[]>([]);
  const [trace, setTrace] = useState<TraceRecord[]>([]);
  const [guard, setGuard] = useState<GuardProbeResult[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [env, setEnv] = useState<AppEnv | null>(null);
  const [activePresetId, setActivePresetId] = useState<string>("");

  const [turnEndedAt, setTurnEndedAt] = useState<number | null>(null);

  const seq = useRef(0);
  const nextId = () => `b${++seq.current}`;

  /** 事件里没有 callId 时按 tool 名回填（Pi 的 end 事件可能不带）。 */
  const lastCall = useRef(new Map<string, string>());

  const refresh = useCallback(async () => {
    const b = bridge();
    if (!b) return;
    const [snap, conv, tr, gp] = await Promise.all([
      b.snapshot(),
      b.conversations(),
      b.trace(120),
      b.guardProbe(),
    ]);
    setSnapshot(snap);
    setConversations(conv);
    setTrace(tr);
    setGuard(gp);
  }, []);

  useEffect(() => {
    const b = bridge();
    if (!b) {
      setConn("unavailable");
      return;
    }

    // 静态真实信息：环境、设置、模型列表
    void b.env().then(setEnv).catch(() => setEnv(null));
    void b.settings().then((s) => {
      setSettings(s);
      setActivePresetId(s.activeAgentId);
      setTrustState(s.trust);
    }).catch(() => setSettings(null));

    const off = b.onEvent((e: RuntimeEvent) => {
      switch (e.type) {
        case "ready":
          setWorkspace(e.workspace);
          setConn("ready");
          setError("");
          void b.models().then(setModels).catch(() => setModels([]));
          void refresh();
          return;

        case "text":
          setStreaming(true);
          setBlocks((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.kind === "assistant") {
              return [...prev.slice(0, -1), { ...last, text: (last.text ?? "") + e.delta }];
            }
            return [...prev, { id: nextId(), kind: "assistant", text: e.delta, at: Date.now() }];
          });
          return;

        case "thinking":
          // 思考流不进正文，避免污染对话；需要时另有面板。
          return;

        case "snapshot":
          setSnapshot(e.snapshot);
          if (e.snapshot.workspace) setWorkspace(e.snapshot.workspace);
          setTrustState(e.snapshot.trust);
          return;

        case "tool-start": {
          if (e.callId) lastCall.current.set(e.tool, e.callId);
          setBlocks((prev) => [
            ...prev,
            {
              id: nextId(),
              kind: "tool",
              at: Date.now(),
              call: { callId: e.callId, tool: e.tool, arg: e.arg, phase: "running" },
            },
          ]);
          return;
        }

        case "tool-end": {
          const callId = e.callId || lastCall.current.get(e.tool) || "";
          setBlocks((prev) =>
            prev.map((b2) =>
              b2.kind === "tool" && b2.call && b2.call.callId === callId
                ? {
                    ...b2,
                    call: {
                      ...b2.call,
                      phase: e.ok ? "ok" : "error",
                      result: e.result,
                      error: e.error,
                      durationMs: Date.now() - b2.at,
                    },
                  }
                : b2,
            ),
          );
          void refresh();
          return;
        }

        /** bash 被真阻断 —— 必须看得见，否则用户以为命令跑了。 */
        case "shell-blocked":
          setBlocks((prev) => [
            ...prev,
            {
              id: nextId(),
              kind: "tool",
              at: Date.now(),
              call: {
                callId: `shell-${Date.now()}`,
                tool: e.tool,
                arg: e.command,
                phase: "error",
                blocked: { requested: e.command, reason: e.reason },
              },
            },
          ]);
          void refresh();
          return;

        case "path-rewritten":
          // 挂到最近一次同工具的调用上，让"改写"可见
          setBlocks((prev) => {
            const idx = findLastTool(prev, e.tool);
            if (idx < 0) return prev;
            const target = prev[idx];
            if (target.kind !== "tool" || !target.call) return prev;
            const copy = [...prev];
            copy[idx] = { ...target, call: { ...target.call, rewrite: { from: e.from, to: e.to } } };
            return copy;
          });
          return;

        case "path-blocked":
          setBlocks((prev) => {
            const idx = findLastTool(prev, e.tool);
            const mark = (b2: ChatBlock): ChatBlock =>
              b2.kind === "tool" && b2.call
                ? {
                    ...b2,
                    call: {
                      ...b2.call,
                      phase: "error",
                      blocked: { requested: e.requested, reason: e.reason },
                    },
                  }
                : b2;
            if (idx < 0) {
              // 没有对应的 tool-start（工具被拦在启动前）也要显示出来
              return [
                ...prev,
                {
                  id: nextId(),
                  kind: "tool",
                  at: Date.now(),
                  call: {
                    callId: `blocked-${Date.now()}`,
                    tool: e.tool,
                    arg: e.requested,
                    phase: "error",
                    blocked: { requested: e.requested, reason: e.reason },
                  },
                },
              ];
            }
            const copy = [...prev];
            copy[idx] = mark(prev[idx]);
            return copy;
          });
          void refresh();
          return;

        case "turn-end":
          setStreaming(false);
          setTurnEndedAt(Date.now());
          void refresh();
          return;

        case "context":
          setCtx({ tokens: e.tokens, window: e.window, percent: e.percent });
          return;

        case "stats":
          setStats({ userMessages: e.userMessages, assistantMessages: e.assistantMessages, toolCalls: e.toolCalls });
          return;

        case "compaction":
          if (e.phase === "start") {
            setBlocks((prev) => [
              ...prev,
              { id: nextId(), kind: "compaction", at: Date.now(), text: `上下文压缩中（${reasonLabel(e.reason)}）…` },
            ]);
          } else {
            setBlocks((prev) => [
              ...prev,
              {
                id: nextId(),
                kind: "compaction",
                at: Date.now(),
                text: `上下文已压缩（${reasonLabel(e.reason)}）${e.tokensBefore != null && e.tokensAfter != null ? `：${e.tokensBefore} → ${e.tokensAfter} tok` : ""}`,
              },
            ]);
          }
          return;

        case "error":
          setBlocks((prev) => [...prev, { id: nextId(), kind: "error", at: Date.now(), text: e.message }]);
          setStreaming(false);
          return;

        default:
          return;
      }
    });

    return off;
    // refresh 是稳定引用；这里只在挂载时订阅一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 启动运行时。失败时把原始错误显示出来，不降级。 */
  const start = useCallback(async (opts?: { tenantId?: string; conversationId?: string }) => {
    const b = bridge();
    if (!b) {
      setConn("unavailable");
      setError("未在 Electron 窗口中运行：请在 npm run electron:dev 下使用");
      return false;
    }
    setConn("starting");
    setError("");
    const r = await b.start({ ...opts, trust });
    if (r.ok) {
      setWorkspace(r.workspace);
      setConn("ready");
      await refresh();
      return true;
    }
    setConn("error");
    setError(r.error);
    return false;
  }, [trust, refresh]);

  const send = useCallback(async (text: string) => {
    const b = bridge();
    if (!b || !text.trim()) return;
    const clean = text.trim();
    setBlocks((prev) => [...prev, { id: nextId(), kind: "user", text: clean, at: Date.now() }]);
    const r = await b.prompt(clean);
    if (!r.ok) {
      setBlocks((prev) => [...prev, { id: nextId(), kind: "error", at: Date.now(), text: r.error }]);
    }
  }, []);

  const abort = useCallback(async () => {
    await bridge()?.abort();
    setStreaming(false);
  }, []);

  const compact = useCallback(async () => {
    const r = await bridge()?.compact();
    if (r && !r.ok) {
      setBlocks((prev) => [...prev, { id: nextId(), kind: "error", at: Date.now(), text: r.error }]);
    }
  }, []);

  const setTrust = useCallback(async (t: TrustLevel) => {
    setTrustState(t);
    await bridge()?.setTrust(t);
    await refresh();
  }, [refresh]);

  /** 切换工具集：以主进程回传的 SDK 真实名单为准。 */
  const setTools = useCallback(async (names: string[]) => {
    const r = await bridge()?.setTools(names);
    await refresh();
    return r ?? { ok: false as const, error: "无桥接" };
  }, [refresh]);

  /** 应用智能体预设。返回主进程的真实应用结果。 */
  const applyPreset = useCallback(async (preset: AgentPreset) => {
    const r = await bridge()?.applyPreset(preset);
    if (r?.ok) {
      setActivePresetId(preset.id);
      setTrustState(r.trust);
    }
    await refresh();
    return r ?? { ok: false as const, error: "无桥接" };
  }, [refresh]);

  /** 切换会话 = 用新的 conversationId 重启运行时（真实换目录）。 */
  const switchConversation = useCallback(async (conversationId: string) => {
    setBlocks([]);
    setTurnEndedAt(null);
    const b = bridge();
    if (b) await b.saveSettings({ conversationId });
    const ok = await start({ conversationId });
    if (ok) await refresh();
    return ok;
  }, [start, refresh]);

  const newConversation = useCallback(async () => {
    return switchConversation(`task-${Date.now()}`);
  }, [switchConversation]);

  const readFile = useCallback(async (relPath: string) => {
    const b = bridge();
    if (!b) return { ok: false as const, error: "无桥接：仅在 Electron 窗口内可用" };
    return b.readFile(relPath);
  }, []);

  /** 持久化设置（落 userData/cerebro-settings.json），返回写回后的真实对象。 */
  const saveSettings = useCallback(async (patch: Partial<Settings>) => {
    const b = bridge();
    if (!b) return null;
    const next = await b.saveSettings(patch);
    setSettings(next);
    return next;
  }, []);

  /** 任务中心：全部由真实对话块派生，没有演示数据。 */
  const tasks = useMemo<DerivedTask[]>(() => deriveTasks(blocks, streaming, turnEndedAt), [blocks, streaming, turnEndedAt]);

  return {
    conn, error, workspace, blocks, ctx, stats, streaming, trust,
    snapshot, models, conversations, trace, guard, settings, env, activePresetId, tasks,
    start, send, abort, compact, setTrust, setTools, applyPreset, saveSettings,
    switchConversation, newConversation, readFile, refresh,
    bridgeAvailable: Boolean(bridge()),
  };
}

/**
 * 对话块 → 任务列表。
 *
 * 一次用户提问 = 一个任务。工具调用数、拦截数、失败与否都从块里数出来，
 * 起止时间取块本身的落块时间 —— 没有任何一项是估的。
 */
export function deriveTasks(blocks: ChatBlock[], streaming: boolean, turnEndedAt: number | null): DerivedTask[] {
  const out: DerivedTask[] = [];
  for (const b of blocks) {
    if (b.kind === "user") {
      out.push({
        id: `t${out.length + 1}`,
        title: b.text ?? "(空消息)",
        status: "运行中",
        tools: 0,
        blocked: 0,
        startedAt: b.at,
        endedAt: null,
      });
      continue;
    }
    const cur = out[out.length - 1];
    if (!cur) continue;
    if (b.kind === "tool" && b.call) {
      cur.tools += 1;
      if (b.call.blocked) cur.blocked += 1;
      if (b.call.phase === "error" && !b.call.blocked) cur.status = "失败";
    }
    if (b.kind === "error") cur.status = "失败";
  }
  // 收尾：最后一个任务的结束时间取真实 turn-end 时间
  const last = out[out.length - 1];
  if (last) {
    if (turnEndedAt && turnEndedAt >= last.startedAt) {
      last.endedAt = turnEndedAt;
      if (last.status === "运行中") last.status = "已完成";
    } else if (!streaming && last.status === "运行中") {
      last.status = "已完成";
      last.endedAt = last.startedAt;
    }
  }
  return out.reverse();
}

function findLastTool(blocks: ChatBlock[], tool: string): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "tool" && b.call?.tool === tool) return i;
  }
  return -1;
}

function reasonLabel(reason: string): string {
  return reason === "manual" ? "手动" : reason === "threshold" ? "超阈值" : "溢出恢复";
}
