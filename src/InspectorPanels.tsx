/**
 * 右侧执行面板的两个 tab，对齐 qclaw 的「对话信息 / 专家信息」布局。
 *
 * 数据全部来自真实链路，不做装饰性展示：
 *   对话信息 —— 主题/统计（blocks 聚合）+ 时间线（消息与工具调用按序）+ 证据链
 *   专家信息 —— 简介（activePreset）/ 记忆（用户 MEMORY.md，可编辑）/ 目录
 *              （filetree）/ 日记（trace 活动记录）/ 技能 / 工具
 */
import { useEffect, useMemo, useState } from "react";
import { Brain, FolderTree, Save, Sparkles, Wrench, FileText, Search, ChevronDown, ChevronRight, Clock, Coins, FolderOpen, Eye, RefreshCw } from "lucide-react";
import { CortexAvatar } from "./CortexAvatar";
import { fmtDuration } from "./components";
import type { Runtime } from "./usePiRuntime";
import { absoluteOutputPath, commandCwd, externalTouchedPaths, touchedPaths } from "./session-files";
import type { MemoryInfo, CurationItem, TrajectoryDeepView } from "./bridge";
import { aggregateUsage, metricsOf, pct, type UsageItem } from "./usage-metrics";
import { SessionFiles } from "./SessionFiles";

/** token 数紧凑格式化（1.2k / 34.5k / 1.2M）。 */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/* ══════════════ 对话信息 ══════════════ */

export function ConvInfoPanel({ rt, onOpenFile }: { rt: Runtime; onOpenFile?: (path: string) => void }) {
  const userMsgs = rt.blocks.filter((b) => b.kind === "user");
  const toolCalls = rt.blocks.filter((b) => b.kind === "tool" && b.call);
  const toolOk = toolCalls.filter((b) => b.call!.phase === "ok" && !b.call!.blocked).length;
  const [stepsOpen, setStepsOpen] = useState(true);
  const [filesOpen, setFilesOpen] = useState(true);
  const [chainOpen, setChainOpen] = useState(false);
  const firstUser = userMsgs[0]?.text ?? "";
  const topic = firstUser ? (firstUser.length > 42 ? `${firstUser.slice(0, 42)}…` : firstUser) : "";

  /**
   * 把「已落盘轨迹」与「本轮实时 blocks」合并成一条连续的链。
   *
   * ## 合并策略
   *
   * 落盘部分（rt.trajectory）是权威历史，先占 1..N 的 seq。
   * 内存部分（blocks）追加在后面，但**只取落盘里还没有的**：
   * 判据是时间 —— blocks 的 `at` 晚于落盘最后一个事件的时间戳。
   *
   * 为什么用时间而不是内容去重：同一轮结束时，trace 刚写完而 blocks
   * 尚未被下一轮替换，两个数据源会短暂同时包含这一轮。按内容比对既
   * 容易误伤（两条 tool 参数相同）、又昂贵；按时间切干净且语义正确 ——
   * "落盘覆盖到哪一刻，之后就由内存接手"。
   *
   * ## 为什么这一步值得做
   *
   * 只画落盘链：正在跑的这轮完全不可见（trace 在 agent_end 才写），
   * 用户盯着一动不动的列表，不知道现在到哪一步了。
   * 只画内存：刷新/切页就只剩几条，历史丢了。
   * 两者接起来才是"整个事件链条"。
   */
  const liveChain = useMemo(() => {
    const stored = rt.trajectory.events;
    const lastStoredAt = stored.length > 0
      ? new Date(stored[stored.length - 1].at).getTime()
      : 0;

    const out: Array<{
      key: string; seq: number; type: string; status?: string;
      tool?: string; summary?: string; detail?: string;
      durationMs?: number; live?: boolean;
    }> = stored.map((e) => ({
      key: `s${e.seq}-${e.at}`,
      seq: e.seq,
      type: e.type,
      status: e.status,
      tool: e.tool,
      summary: e.summary,
      detail: e.detail,
      durationMs: e.durationMs,
    }));

    let seq = out.length;
    for (const b of rt.blocks) {
      // 已经被落盘覆盖的部分跳过（留 1s 容差：写盘时间与块时间不会完全相等）
      if (b.at <= lastStoredAt + 1000) continue;

      if (b.kind === "user") {
        out.push({
          key: `b${b.id}`, seq: ++seq, type: "user_message",
          summary: (b.text ?? "").slice(0, 80), detail: b.text,
        });
      } else if (b.kind === "assistant" && b.text) {
        /**
         * 答复只在**本轮仍在流式输出**时才算进行中。
         * 无脑标 live 会让已经说完的答复一直挂"进行中"徽标 ——
         * 实测初始状态就有 2 条这样的假进行中。
         */
        out.push({
          key: `b${b.id}`, seq: ++seq, type: "agent_decision",
          summary: (b.text ?? "").slice(0, 80), detail: b.text,
          live: rt.streaming && b === rt.blocks[rt.blocks.length - 1],
        });
      } else if (b.kind === "thinking") {
        /**
         * 实时思考只显示**元数据**，与落盘的口径完全一致 ——
         * 面板里出现原文就破了"不展示推理全文"的边界。
         *
         * 是否"进行中"看块的 done 标记：turn-end 时会被置 true。
         * 不能用 rt.streaming —— 那样整轮里所有历史思考都会被标成进行中。
         */
        const chars = (b.text ?? "").length;
        out.push({
          key: `b${b.id}`, seq: ++seq, type: "thinking",
          /**
           * 摘要里不写"思考" —— 类型标签已经是「思考」，
           * 再拼一次会显示成"思考 思考 17 段 / 69 字"。
           * 与 evidenceLine() 的口径保持一致。
           */
          summary: `${Math.max(1, Math.ceil(chars / 70))} 段 / ${chars} 字`,
          live: !b.done,
        });
      } else if (b.kind === "tool" && b.call) {
        const c = b.call;
        if (c.blocked) {
          out.push({
            key: `b${b.id}`, seq: ++seq, type: "blocked",
            tool: c.tool, status: "blocked",
            summary: c.blocked.requested || c.arg,
            detail: c.blocked.reason, live: c.phase === "running",
          });
        } else {
          out.push({
            key: `b${b.id}`, seq: ++seq, type: "tool_call",
            tool: c.tool,
            status: c.phase === "running" ? "pending" : c.phase === "error" ? "fail" : "ok",
            summary: c.arg,
            detail: c.result ?? c.error,
            durationMs: c.durationMs,
            live: c.phase === "running",
          });
        }
      } else if (b.kind === "error") {
        /** 错误已经发生 = 已结束，不是进行中 */
        out.push({
          key: `b${b.id}`, seq: ++seq, type: "error", status: "fail",
          summary: (b.text ?? "").slice(0, 80), detail: b.text,
        });
      } else if (b.kind === "compaction") {
        out.push({
          key: `b${b.id}`, seq: ++seq, type: "compaction",
          summary: (b.text ?? "").slice(0, 80),
        });
      }
    }
    return out;
  }, [rt.trajectory, rt.blocks, rt.streaming]);

  const durationMs = toolCalls.reduce((n, b) => n + (b.call!.durationMs ?? 0), 0);
  const tokens = rt.snapshot?.stats?.tokens.total;
  /**
   * 只收这一轮真正写出的文件。
   *
   * 工具参数里扫出来的 `.git`、`*`、`bin` 是命令碎片，不是产出。
   * 有明确 file 字段的优先；没有时只认写工具参数里的真实路径。
   */
  const outputs = useMemo(() => {
    const named = new Map<string, string>();
    const root = (rt.workspace || "").replace(/\/+$/, "");
    const add = (abs: string | null) => {
      if (!abs) return;
      const base = abs.split("/").pop() || "";
      if (!base || !/[.]/.test(base)) return;
      named.set(abs, base);
    };
    for (const b of toolCalls) {
      const c = b.call!;
      const cwd = commandCwd(c.arg);
      const source = { tool: c.tool, arg: c.arg, result: c.result };
      if (c.file) add(absoluteOutputPath(c.file, root, cwd));
      for (const rel of touchedPaths([source], root)) add(absoluteOutputPath(rel, root, cwd));
      for (const abs of externalTouchedPaths([source], root)) add(absoluteOutputPath(abs, root, cwd));
    }
    return [...named.entries()].map(([path, name]) => ({ path, name }));
  }, [toolCalls, rt.workspace]);

  return (
    <>
      <div className="exec-stack">
      <div className="exec-card">
        <button type="button" className="exec-card-head" onClick={() => setStepsOpen((v) => !v)}>
          <span>执行详情</span>
          <em>
            {toolCalls.length} 个
            {stepsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </em>
        </button>
        {stepsOpen && (
          toolCalls.length === 0 ? (
            <p className="muted-text">工具调用会出现在这里。没有规划、验证这类预设阶段。</p>
          ) : (
            <div className="exec-steps">
              {toolCalls.slice(-6).map((b) => {
                const c = b.call!;
                const tone = c.phase === "error" ? "bad" : c.phase === "running" ? "run" : c.blocked ? "wait" : "ok";
                return (
                  <div className="exec-step" key={b.id}>
                    <span className={`exec-dot ${tone}`} />
                    <div>
                      <b>{c.tool}</b>
                      {c.arg && <span>{c.arg.slice(0, 72)}</span>}
                    </div>
                    <em>{c.phase === "running" ? "进行中" : c.durationMs ? fmtDuration(c.durationMs) : c.phase === "error" ? "失败" : ""}</em>
                  </div>
                );
              })}
            </div>
          )
        )}
      </div>

      <div className="exec-card">
        <button type="button" className="exec-card-head" onClick={() => setChainOpen((v) => !v)}>
          <span>事件链</span>
          <em>
            {liveChain.length} 步
            {chainOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </em>
        </button>
        {chainOpen && (liveChain.length === 0 ? (
          <p className="muted-text">还没有对话内容。</p>
        ) : (
          <div className="conv-timeline">
            {liveChain.slice(-40).map((e) => {
              const tone = eventTone(e.type, e.status);
              return (
                <div className={`tl-row tl-${tone}`} key={e.key}>
                  <span className={`tl-dot ${tone}`} />
                  <span className="tl-seq">{e.seq}</span>
                  <span className="tl-text" title={e.detail ?? e.summary}>
                    <b className="tl-kind">{eventLabel(e.type)}</b>
                    {e.tool && <code>{e.tool}</code>}
                    <span className="tl-sum">{e.summary ?? ""}</span>
                    {typeof e.durationMs === "number" && e.durationMs > 0 && (
                      <em className="tl-dur">{fmtDuration(e.durationMs)}</em>
                    )}
                    {e.live && <em className="tl-live">进行中</em>}
                  </span>
                </div>
              );
            })}
          </div>
        ))}
      </div>

      <div className="exec-card">
        <button type="button" className="exec-card-head" onClick={() => setFilesOpen((v) => !v)}>
          <span>产出结果</span>
          <em>
            {outputs.length > 0 ? `${outputs.length} 个` : "无"}
            {filesOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </em>
        </button>
        {filesOpen && (
          <>
            {outputs.length === 0 ? (
              <p className="muted-text">这一轮还没有写出文件。</p>
            ) : (
              <div className="exec-files">
                {outputs.map((f) => (
                  <div className="exec-file" key={f.path} title={f.path}>
                    <FileText size={14} />
                    <button type="button" className="exec-file-name" onClick={() => onOpenFile?.(f.path)}>
                      {f.name}
                    </button>
                    <span className="exec-file-ops">
                      <button type="button" title="打开预览" onClick={() => onOpenFile?.(f.path)}>
                        <Eye size={13} />
                      </button>
                      <button
                        type="button"
                        title="在访达中显示"
                        onClick={() => void window.cerebro?.revealPath?.(f.path)}
                      >
                        <FolderOpen size={13} />
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            )}
            <SessionFiles rt={rt} owner="conversation" />
          </>
        )}
      </div>
      </div>

      <div className="exec-metrics">
        <div>
          <Wrench size={13} />
          <span>使用工具</span>
          <b>{toolCalls.length} 个</b>
        </div>
        <div>
          <Clock size={13} />
          <span>执行时长</span>
          <b>{durationMs > 0 ? fmtDuration(durationMs) : "—"}</b>
        </div>
        <div>
          <Coins size={13} />
          <span>消耗 Tokens</span>
          <b>{typeof tokens === "number" && tokens > 0 ? fmtTokens(tokens) : "—"}</b>
        </div>
      </div>

      <div className="inspector-section">
        <div className="section-title">会话概况</div>
        {rt.blocks.length === 0 ? (
          <p className="muted-text">还没有对话内容。</p>
        ) : (
          <>
            {topic && <div className="mini-row"><span>主题</span><b className="deposit-topic">{topic}</b></div>}
            <div className="mini-row"><span>消息</span><b>{userMsgs.length} 问 / {rt.blocks.filter((b) => b.kind === "assistant").length} 答</b></div>
            <div className="mini-row"><span>工具调用</span><b>{toolOk}/{toolCalls.length} 成功</b></div>
            <div className="mini-row"><span>证据链</span><b>{rt.snapshot?.trace.count ?? 0} 条</b></div>
          </>
        )}
      </div>

    </>
  );
}

/**
 * 事件类型 → 视觉色调。
 *
 * 分档依据是"用户该不该被这条打扰"：
 *   warn（琥珀）—— 被拦截，需要知情（红会让人以为任务失败，实际是被保护）
 *   bad（红）    —— 真的失败了
 *   ok（绿）     —— 成功
 *   think（紫）  —— 推理段，非成败，只是解释耗时
 *   info（灰）   —— 中性记录（用户消息、压缩、改写）
 */
/**
 * TraceFullscreen —— 轨迹全屏回放（dsh 的"对话/轨迹"切换语义）。
 *
 * 从会话"⋯"菜单的"查看轨迹"进入：主区替换成整条事件链（落盘轨迹 +
 * 实时 blocks 合并，与 ConvInfoPanel 的 conv-timeline 同一套合并逻辑），
 * 事件色带在顶部做总览，下面是逐条列表。右上角退出回对话视图。
 *
 * ## 深度详情（对齐 deepseek-harness Trajectory 检查器）
 *
 * 事件链只有 trace.jsonl 的元数据。打开本视图时另取一次
 * trajectoryDeep()（Pi session 直读，只读投影），补齐四类深度信息：
 *   · 系统提示词全文 + 工具清单（dsh 的 request-header cell）
 *   · 逐请求 token 用量 / 模型 / 耗时（dsh 的 usage/timing tab）
 *   · 思考原文（dsh 检查器的 thinking 紧凑 Markdown）
 *   · 工具结果全文（dsh 检查器的 output 树/原文）
 * 都是"用户点开才显示"的查看行为，不改变 trace 只记元数据的落盘边界。
 */
export function TraceFullscreen({
  rt, title, onExit,
}: {
  rt: Runtime;
  title: string;
  onExit: () => void;
}) {
  const liveChain = useConvChain(rt);
  const [openDetail, setOpenDetail] = useState<string | null>(null);
  /** 深度详情：打开视图时取一次（switchConversation 后重开视图会重新取）。 */
  const [deep, setDeep] = useState<TrajectoryDeepView | null>(null);
  /** 顶部「系统提示词 / 工具清单」区是否展开。 */
  const [showHeader, setShowHeader] = useState(false);

  useEffect(() => {
    let alive = true;
    const b = (typeof window !== "undefined" ? window.cerebro : undefined);
    if (!b?.trajectoryDeep) return;
    b.trajectoryDeep()
      .then((v) => { if (alive) setDeep(v); })
      .catch(() => { /* 取不到就让深度区缺席，事件链照常显示 */ });
    return () => { alive = false; };
  }, []);

  // 顶部色带：按 40 条一桶聚合 tone，形成 dsh 式的"轨迹条"
  const tones = liveChain.map((e) => eventTone(e.type, e.status));
  const buckets: string[][] = [];
  for (let i = 0; i < tones.length; i += Math.max(1, Math.ceil(tones.length / 40))) {
    buckets.push(tones.slice(i, i + Math.max(1, Math.ceil(tones.length / 40))));
  }

  /**
   * 会话级用量（对齐 DSH RequestUsagePanel 的「会话累计」）。
   * 拿不到就说拿不到：无 usage 时整块不渲染（agent-cost.ts 的硬规则）。
   */
  const sessionUsage = useMemo(
    () => (deep && deep.assistantRequests.length > 0
      ? aggregateUsage(deep.assistantRequests)
      : null),
    [deep],
  );

  return (
    <div
      className="trace-fullscreen"
      style={{
        display: "flex", flexDirection: "column",
        /* 占满 .chat-page（flex column）的剩余高度：height:100% 在
           overflow:auto 的父级里拿不到视口高，flex:1 + minHeight:0 才对 */
        flex: 1, minHeight: 0, height: "auto",
      }}
    >
      {/* 头：标题 + 概况 + 退出 */}
      <div style={{ display: "flex", alignItems: "baseline", gap: 10, padding: "14px 18px 6px" }}>
        <h2 style={{ fontSize: 15, margin: 0, color: "#1f2937" }}>轨迹 · {title}</h2>
        <span style={{ fontSize: 11.5, color: "#8b98ac" }}>
          {liveChain.length} 步 · {rt.snapshot?.trace.count ?? 0} 条证据
        </span>
        {/* 会话累计用量（缓存命中率是文章里"96% 命中"那个数的 Cortex 版） */}
        {sessionUsage && sessionUsage.inputTotal > 0 ? (
          <span
            style={{
              fontSize: 11.5, color: "#534AB7", background: "#EEEDFE",
              padding: "2px 10px", borderRadius: 10,
            }}
            title={`输入 ${sessionUsage.inputTotal.toLocaleString()} · 输出 ${sessionUsage.outputTotal.toLocaleString()}（推理 ${sessionUsage.reasoningTotal.toLocaleString()}）· 缓存读占比 ${pct(sessionUsage.cacheHitRate)}`}
          >
            累计 {fmtTokens(sessionUsage.inputTotal + sessionUsage.outputTotal)} tok
            {sessionUsage.cacheHitRate !== null && ` · 缓存 ${pct(sessionUsage.cacheHitRate)}`}
          </span>
        ) : null}
        <span style={{ flex: 1 }} />
        <button
          type="button"
          onClick={onExit}
          style={{ fontSize: 12, padding: "4px 12px", borderRadius: 8, border: "1px solid rgba(15,23,42,0.1)", background: "#fff", cursor: "pointer" }}
        >
          返回对话
        </button>
      </div>

      {/* 内容车道（dsh 880px lane 语义）：所有区块对齐同一条中轴 */}
      <div className="tj-lane">
        {/* ── 请求头：系统提示词 + 工具清单（dsh request-header 对齐） ── */}
        {(deep?.systemPrompt || deep?.toolsAdded?.length) ? (
          <div className={`tj-header-card ${showHeader ? "tj-open" : ""}`}>
            <button type="button" className="tj-header-toggle" onClick={() => setShowHeader(!showHeader)}>
              {showHeader ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span className="tj-tag tj-tag-system">系统</span>
              <span className="tj-header-title">系统提示词与工具清单</span>
              <span className="tj-header-meta">
                {deep?.systemPrompt ? `${deep.systemPrompt.length} 字` : "无"}
                {deep?.systemSections ? ` · ${Object.keys(deep.systemSections).length} 段注入` : ""}
                {deep?.toolsAdded?.length ? ` · ${deep.toolsAdded.length} 工具` : ""}
              </span>
            </button>
            {showHeader ? (
              <div className="tj-header-body">
                {deep?.systemPrompt ? <pre className="tj-pre">{deep.systemPrompt}</pre> : null}
                {deep?.systemSections ? Object.entries(deep.systemSections).map(([name, content]) => (
                  <div key={name} className="tj-section">
                    <div className="tj-section-title">注入段 · {name}<em>{content.length} 字</em></div>
                    <pre className="tj-pre">{content}</pre>
                  </div>
                )) : null}
                {deep?.toolsAdded?.length ? (
                  <div className="tj-section">
                    <div className="tj-section-title">工具清单<em>{deep.toolsAdded.length} 个</em></div>
                    <div className="tj-tools">
                      {deep.toolsAdded.map((t) => (
                        <span key={t.name} className="tj-tool-chip" title={t.description ?? ""}>{t.name}</span>
                      ))}
                    </div>
                  </div>
                ) : null}
                {deep?.sessionFile ? (
                  <div className="tj-src">数据源：{deep.sessionFile}</div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {liveChain.length === 0 ? (
          <p className="tj-empty">这个会话还没有轨迹。</p>
        ) : (
          /* ── 按轮分组渲染（dsh turn 语义：sticky 轮次头 + 38px 行） ── */
          (() => {
            /** 轮次边界：user_message 开新轮；首条若不是 user 也归入"序章"组。 */
            const turns: Array<{ turn: number | null; events: typeof liveChain }> = [];
            for (const e of liveChain) {
              if (e.type === "user_message" || turns.length === 0) {
                turns.push({ turn: e.type === "user_message" ? e.turn ?? null : null, events: [] });
              } else if (turns[turns.length - 1].turn !== e.turn && e.turn !== undefined) {
                turns.push({ turn: e.turn, events: [] });
              }
              turns[turns.length - 1].events.push(e);
            }
            return turns.map((t, ti) => {
              const toolCount = t.events.filter((e) => e.type === "tool_call").length;
              const failCount = t.events.filter((e) => e.status === "fail").length;
              const blockedCount = t.events.filter((e) => e.status === "blocked").length;
              const turnReqsAll = t.turn && deep
                ? deep.assistantRequests.filter((r) => r.turn === t.turn)
                : [];
              const turnUsage = turnReqsAll.some((r) => r.usage) ? aggregateUsage(turnReqsAll) : null;
              const headTitle = t.turn === null ? "上下文" : `第 ${t.turn} 轮`;
              return (
                <section key={ti} className="tj-turn">
                  <div className="tj-turn-head">
                    <span className="tj-turn-title">{headTitle}</span>
                    <span className="tj-turn-meta">
                      {t.events.length} 步
                      {toolCount > 0 && ` · ${toolCount} 工具`}
                      {failCount > 0 && <em className="tj-turn-bad"> · {failCount} 失败</em>}
                      {blockedCount > 0 && <em className="tj-turn-warn"> · {blockedCount} 拦截</em>}
                    </span>
                    {turnUsage && turnUsage.inputTotal + turnUsage.outputTotal > 0 ? (
                      <span className="tj-turn-usage">
                        {fmtTokens(turnUsage.inputTotal + turnUsage.outputTotal)} tok
                        {turnUsage.cacheHitRate !== null && ` · 缓存 ${pct(turnUsage.cacheHitRate)}`}
                      </span>
                    ) : null}
                  </div>
                  <div className="tj-rows">
                    {t.events.map((e) => {
                      const tone = eventTone(e.type, e.status);
                      const key = `t-${e.key}`;
                      const isOpen = openDetail === key;
                      const turnReqs = e.turn && deep
                        ? deep.assistantRequests.filter((r) => r.turn === e.turn)
                        : [];
                      const turnThinks = e.type === "thinking" && e.turn && deep
                        ? deep.thinkingBlocks.filter((x) => x.turn === e.turn)
                        : [];
                      const turnToolResults = e.type === "tool_call" && e.turn && deep
                        ? deep.toolResults.filter((x) => x.turn === e.turn)
                        : [];
                      const hasDeep =
                        (e.type === "agent_decision" && turnReqs.some((r) => r.usage || r.durationMs))
                        || turnThinks.length > 0
                        || turnToolResults.length > 0;
                      const usageBadge = e.type === "agent_decision" && turnReqs.length > 0
                        ? turnReqs[turnReqs.length - 1].usage
                        : undefined;
                      const badgeMetrics = usageBadge ? metricsOf(usageBadge as UsageItem) : null;
                      const kindClass = e.type === "user_message" ? "tj-tag-user"
                        : e.type === "agent_decision" ? "tj-tag-msg"
                        : e.type === "thinking" ? "tj-tag-think"
                        : e.type === "compaction" ? "tj-tag-sys"
                        : tone === "bad" ? "tj-tag-bad"
                        : tone === "warn" ? "tj-tag-warn"
                        : "tj-tag-tool";
                      const timeLabel = (() => {
                        const d = new Date(e.at);
                        if (Number.isNaN(d.getTime())) return "";
                        return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
                      })();
                      return (
                        <div key={key}>
                          <button
                            type="button"
                            className={`tj-row ${isOpen ? "tj-row-open" : ""} ${tone === "bad" ? "tj-row-bad" : ""}`}
                            onClick={() => (e.detail || hasDeep) && setOpenDetail(isOpen ? null : key)}
                            style={{ cursor: e.detail || hasDeep ? "pointer" : "default" }}
                          >
                            <span className="tj-row-seq">{e.seq}</span>
                            <span className={`tj-tag ${kindClass}`}>{eventLabel(e.type)}</span>
                            <span className="tj-row-text">
                              {e.tool && <code>{e.tool}</code>}
                              <span className="tj-row-sum">{e.summary ?? ""}</span>
                              {e.live && <em className="tj-live">进行中</em>}
                            </span>
                            <span className="tj-row-trailing">
                              {usageBadge?.totalTokens !== undefined && (
                                <em className="tj-row-metric" title={`入 ${usageBadge.input ?? 0} · 缓存 ${usageBadge.cacheRead ?? 0}${badgeMetrics?.cacheHitRate !== null && badgeMetrics?.cacheHitRate !== undefined ? `（命中率 ${pct(badgeMetrics.cacheHitRate)}）` : ""} · 出 ${usageBadge.output ?? 0}`}>
                                  {fmtTokens(usageBadge.totalTokens)} tok
                                  {badgeMetrics?.cacheHitRate !== null && badgeMetrics?.cacheHitRate !== undefined
                                    && ` ${pct(badgeMetrics.cacheHitRate)}`}
                                </em>
                              )}
                              {typeof e.durationMs === "number" && e.durationMs > 0 && (
                                <em className="tj-row-time">{fmtDuration(e.durationMs)}</em>
                              )}
                              <em className="tj-row-time tj-row-clock">{timeLabel}</em>
                            </span>
                          </button>
                          {isOpen ? (
                            <div className="tj-detail">
                              {e.detail ? <pre className="tj-pre">{e.detail}</pre> : null}
                              {turnThinks.map((x, i) => (
                                <div key={i} className="tj-section">
                                  <div className="tj-section-title tj-think-title">思考原文 · 第 {x.turn} 轮{x.truncated ? "（已截断）" : ""}</div>
                                  <pre className="tj-pre tj-pre-think">{x.text}</pre>
                                </div>
                              ))}
                              {turnToolResults.length > 0 ? (
                                <div className="tj-section">
                                  <div className="tj-section-title">工具输出全文 · {turnToolResults.length} 条</div>
                                  {turnToolResults.map((x, i) => (
                                    <pre key={i} className={`tj-pre ${x.isError ? "tj-pre-bad" : "tj-pre-ok"}`}>
                                      {x.isError ? "[错误] " : ""}{x.text}{x.truncated ? "\n…（已截断）" : ""}
                                    </pre>
                                  ))}
                                </div>
                              ) : null}
                              {e.type === "agent_decision" && turnReqs.length > 0 ? (
                                <div className="tj-section">
                                  {turnReqs.map((r, i) => {
                                    const m = r.usage ? metricsOf(r.usage as UsageItem) : null;
                                    const cacheWriteKnown = r.usage?.cacheWrite !== undefined;
                                    return (
                                      <div key={i} className="tj-req">
                                        <span className="tj-req-model">{r.provider || "?"} / {r.model || "?"}</span>
                                        {r.usage?.totalTokens !== undefined && <span>共 {fmtTokens(r.usage.totalTokens)}</span>}
                                        {m && m.inputTotal > 0 && (
                                          <span title={`未命中 ${(r.usage?.input ?? 0).toLocaleString()} + 缓存读 ${(r.usage?.cacheRead ?? 0).toLocaleString()}${cacheWriteKnown ? ` + 缓存写 ${(r.usage?.cacheWrite ?? 0).toLocaleString()}` : ""}`}>
                                            入 {fmtTokens(m.inputTotal)}{m.cacheHitRate !== null && ` · 缓存 ${pct(m.cacheHitRate)}`}
                                          </span>
                                        )}
                                        {r.usage?.output !== undefined && <span>出 {fmtTokens(r.usage.output)}</span>}
                                        {r.usage?.reasoning ? <span>推理 {fmtTokens(r.usage.reasoning)}</span> : null}
                                        {typeof r.durationMs === "number" && <span>耗时 {fmtDuration(r.durationMs)}</span>}
                                        {r.stopReason && <span>停止：{r.stopReason}</span>}
                                        {r.errorMessage && <span className="tj-bad-text">{r.errorMessage}</span>}
                                      </div>
                                    );
                                  })}
                                  {deep && deep.assistantRequests.length > 0 && turnReqs.some((r) => r.usage) ? (() => {
                                    const tu = aggregateUsage(turnReqs);
                                    const all = aggregateUsage(deep.assistantRequests);
                                    if (all.inputTotal + all.outputTotal === 0) return null;
                                    const cell = (label: string, m: ReturnType<typeof aggregateUsage>) => (
                                      <span>
                                        {label} {fmtTokens(m.inputTotal + m.outputTotal)} tok
                                        {m.cacheHitRate !== null && `（缓存 ${pct(m.cacheHitRate)}）`}
                                      </span>
                                    );
                                    return (
                                      <div className="tj-cumrow">
                                        {cell("本轮", tu)}
                                        <span className="tj-dim">·</span>
                                        {cell("会话累计", all)}
                                      </div>
                                    );
                                  })() : null}
                                </div>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            });
          })()
        )}
      </div>
    </div>
  );
}

/** liveChain 合并逻辑抽出（ConvInfoPanel 与 TraceFullscreen 共用）。 */
function useConvChain(rt: Runtime) {
  const stored = rt.trajectory.events;
  const lastStoredAt = stored.length > 0 ? new Date(stored[stored.length - 1].at).getTime() : 0;
  const out: Array<{
    key: string; seq: number; type: string; status?: string;
    tool?: string; summary?: string; detail?: string; durationMs?: number; live?: boolean;
    /** 第几轮用户输入（从 1 起）。trajectoryDeep 的按轮数据靠它关联。 */
    turn?: number;
    /** ISO 时间戳（行右侧时钟列）。 */
    at: string;
  }> = [];
  /**
   * 轮次归属：每条 user_message 开新轮，其后事件继承。
   *
   * 落盘事件（trace）不带 turn，只能按 user_message 边界**数出来**——
   * 这与 trajectoryDeep 里数 session user message 的口径一致（同一份
   * 历史的两个视图），展开详情时按 turn 关联即可对上。
   */
  let turn = 0;
  for (const e of stored) {
    if (e.type === "user_message") turn++;
    out.push({
      key: `s${e.seq}-${e.at}`, seq: e.seq, type: e.type, status: e.status,
      tool: e.tool, summary: e.summary, detail: e.detail, durationMs: e.durationMs,
      turn: turn > 0 ? turn : undefined, at: e.at,
    });
  }
  let seq = out.length;
  for (const b of rt.blocks) {
    if (b.at <= lastStoredAt + 1000) continue;
    if (b.kind === "user") {
      turn++;
      out.push({ key: `b${b.id}`, seq: ++seq, type: "user_message", summary: (b.text ?? "").slice(0, 80), detail: b.text, turn, at: new Date(b.at).toISOString() });
    } else if (b.kind === "assistant" && b.text) {
      out.push({ key: `b${b.id}`, seq: ++seq, type: "agent_decision", summary: (b.text ?? "").slice(0, 80), detail: b.text, live: rt.streaming && b === rt.blocks[rt.blocks.length - 1], turn: turn > 0 ? turn : undefined, at: new Date(b.at).toISOString() });
    } else if (b.kind === "thinking") {
      const chars = (b.text ?? "").length;
      out.push({ key: `b${b.id}`, seq: ++seq, type: "thinking", summary: `${Math.max(1, Math.ceil(chars / 70))} 段 / ${chars} 字`, live: !b.done, turn: turn > 0 ? turn : undefined, at: new Date(b.at).toISOString() });
    } else if (b.kind === "tool" && b.call) {
      const c = b.call;
      if (c.blocked) {
        out.push({ key: `b${b.id}`, seq: ++seq, type: "blocked", tool: c.tool, status: "blocked", summary: c.blocked.requested || c.arg, detail: c.blocked.reason, live: c.phase === "running", turn: turn > 0 ? turn : undefined, at: new Date(b.at).toISOString() });
      } else {
        out.push({ key: `b${b.id}`, seq: ++seq, type: "tool_call", tool: c.tool, status: c.phase === "running" ? "pending" : c.phase === "error" ? "fail" : "ok", summary: c.arg, detail: c.result ?? c.error, durationMs: c.durationMs, live: c.phase === "running", turn: turn > 0 ? turn : undefined, at: new Date(b.at).toISOString() });
      }
    } else if (b.kind === "error") {
      out.push({ key: `b${b.id}`, seq: ++seq, type: "error", status: "fail", summary: (b.text ?? "").slice(0, 80), detail: b.text, turn: turn > 0 ? turn : undefined, at: new Date(b.at).toISOString() });
    } else if (b.kind === "compaction") {
      out.push({ key: `b${b.id}`, seq: ++seq, type: "compaction", summary: (b.text ?? "").slice(0, 80), turn: turn > 0 ? turn : undefined, at: new Date(b.at).toISOString() });
    }
  }
  return out;
}

function eventTone(type: string, status?: string): "ok" | "bad" | "warn" | "info" | "think" | "user" | "run" {
  if (type === "blocked") return "warn";
  if (type === "error") return "bad";
  if (type === "thinking") return "think";
  if (type === "user_message") return "user";
  /** 正在执行：单独一档，让用户一眼看出"还没结束"而不是"已经成功" */
  if (status === "pending") return "run";
  if (type === "tool_call" || type === "tool_result") return status === "fail" ? "bad" : "ok";
  if (type === "self_review" || type === "completion_gate" || type === "bypass_audit") {
    return status === "fail" ? "bad" : status === "pending" ? "warn" : "ok";
  }
  if (status === "fail") return "bad";
  if (status === "blocked") return "warn";
  return "info";
}

/** 事件类型 → 中文短标签（面板里做前缀，比纯色块更好认）。 */
function eventLabel(type: string): string {
  switch (type) {
    case "user_message": return "你说";
    case "agent_decision": return "答复";
    case "tool_call": return "工具";
    case "tool_result": return "返回";
    case "path_rewritten": return "路径";
    case "approval_requested": return "待批";
    case "approval_resolved": return "审批";
    case "blocked": return "拦截";
    case "error": return "错误";
    case "compaction": return "压缩";
    case "thinking": return "思考";
    case "self_review": return "自评";
    case "completion_gate": return "门禁";
    case "bypass_audit": return "审计";
    default: return type;
  }
}

/* ══════════════ 专家信息 ══════════════ */

export function ExpertInfoPanel({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const preset = rt.settings?.agents.find((a) => a.id === rt.activePresetId);
  const activeTools = (rt.snapshot?.tools ?? []).filter((t) => t.active).map((t) => t.name);

  const [mem, setMem] = useState<MemoryInfo | null>(null);
  const [memDraft, setMemDraft] = useState<string | null>(null);
  const [memOpen, setMemOpen] = useState(false);
  /**
   * 逐条清理面板。
   *
   * ## 为什么是"一次只处理一条"的列表，而不是批量操作栏
   *
   * 过期只说明「很久没被确认过」，**不等于错**。一条三个月前的
   * 「pandoc 默认 reference.docx 是 Letter 纸张」，只要没换 pandoc
   * 版本就仍然成立 —— 删掉它模型会重新踩坑。
   *
   * 批量入口的害处不是"可能误删"，而是**它会改变人的行为**：
   * 看到"7 条可能过期 + 一键清理"，几乎没人会逐条读完再点。
   * 而清理后的丢失是静默的 —— 记忆只是变少了，事后无从判断少了什么。
   *
   * 所以这里刻意没有全选、没有批量删除、没有"按域清空"。
   */
  const [curation, setCuration] = useState<CurationItem[] | null>(null);
  const [curationOpen, setCurationOpen] = useState(false);
  /** 正在处理的事实原文（做单条 loading，避免连点）。 */
  const [curationBusy, setCurationBusy] = useState<string | null>(null);
  const [dirs, setDirs] = useState<Array<{ name: string; kind: string }>>([]);
  const [skills, setSkills] = useState<SkillInfoLite[]>([]);
  const [diary, setDiary] = useState<{ path: string; exists: boolean; content: string } | null>(null);
  /**
   * 跨会话检索状态。
   *
   * ## 为什么要有这个入口（2026-11-12）
   *
   * 召回管道此前只有一半：模型手里有 `memory_search` 工具，能主动查；
   * 但**人**没有任何入口。`cerebro:history:search` 这个 IPC 一直在，
   * `bridge.searchHistory` 也一直在，只是没有任何组件调用它 —— 一条
   * 通到主进程的路，前端那头空着。
   *
   * 结果很反讽：日记每轮都在写，检索索引也建好了，但用户想问
   * "上次那个 xxx 怎么改的" 只能自己翻文件。
   *
   * ## 为什么结果里要显示文件名和行号
   *
   * 命中是**证据**，不是答案。只给一段文本，用户无法判断它属于哪天的
   * 上下文、是否还成立。带上来源文件（`2026-11-12.md`）和行号，
   * 才能自己回去核对 —— 这与内存列表"不给批量删除"是同一条原则：
   * 系统负责找，判断权留给人。
   */
  const [pastQ, setPastQ] = useState("");
  const [pastHits, setPastHits] = useState<Array<{ file: string; line: number; text: string }> | null>(null);
  const [pastBusy, setPastBusy] = useState(false);
  const [pastError, setPastError] = useState("");

  useEffect(() => {
    void (async () => {
      const m = await rt.memory();
      setMem(m);
      setMemDraft(m.content);
      const ft = await rt.filetree();
      if (ft.ok) {
        setDirs(((ft.tree as Array<{ name: string; kind: string }>) ?? []).slice(0, 8));
      }
      setSkills((await rt.skills()).slice(0, 12));
    })();
    // 专家面板打开时拉一次；记忆保存后由本地状态接管
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 拉取"需要过目"的清单。
   *
   * 每次操作后都重新拉，而不是本地删除该行：服务端的判定包含
   * 「归一化后是否撞车」「路径是否可取」等界面算不出来的东西。
   * 本地乐观删除会让界面与真实可删性脱节 —— 用户看到一条"已删"，
   * 而服务端其实拒绝了。
   */
  const loadCuration = async () => {
    const r = await rt.memoryCuration();
    setCuration(r.items ?? []);
  };

  /** 确认一条仍然成立（重置它的新鲜度时钟）。 */
  const confirmOne = async (item: CurationItem) => {
    setCurationBusy(item.text);
    try {
      const r = await rt.memoryConfirm({ text: item.text });
      if (r.ok) {
        notify("已确认仍成立，30 天内不再提示");
        await loadCuration();
        /* 顺带刷新计数徽标，避免"已处理但还显示 7 条" */
        setMem(await rt.memory());
      } else {
        notify(`确认失败：${r.error}`);
        await loadCuration();
      }
    } finally {
      setCurationBusy(null);
    }
  };

  /**
   * 删除一条。
   *
   * ## 为什么要二次确认
   *
   * 删除是这台机器上**唯一不可撤销的记忆操作**（有 .trash 备份，
   * 但恢复要人工找文件）。一次误点就少一条事实，而少了什么不会
   * 有任何后续提示。所以必须让人再读一遍那条原文再点确定。
   *
   * 文案里刻意把事实原文放进去：用户点"确定"时看到的是**这一条**，
   * 而不是抽象的"确定删除吗"。
   */
  const deleteOne = async (item: CurationItem) => {
    const ok = window.confirm(
      `确认删除这条记忆？\n\n${item.text}\n\n（原文件会先备份到 memory/.trash/，需要时可手工恢复）`,
    );
    if (!ok) return;
    setCurationBusy(item.text);
    try {
      const r = await rt.memoryDelete({ text: item.text });
      if (r.ok) {
        notify("已删除 1 条，原文件已备份");
        await loadCuration();
        setMem(await rt.memory());
        setMemDraft((await rt.memory()).content);
      } else {
        notify(`删除失败：${r.error}`);
        /* 失败也刷新：多半是"文件里已经没有这条了"，界面数据过期 */
        await loadCuration();
      }
    } finally {
      setCurationBusy(null);
    }
  };

  /**
   * 日记随轮次刷新：blocks 变化（= 有新回复/工具结果落地）就重读日记文件。
   * agent_end 落盘在主进程侧，轮次结束后这里拉到的就是最新一条。
   */
  useEffect(() => {
    void (async () => {
      const d = await rt.diary();
      setDiary(d);
    })();
  }, [rt, rt.blocks]);

  /**
   * 翻过去的会话。
   *
   * 不做实时搜索（每敲一个字打一次主进程）：索引是 FTS5 + 整库按 mtime
   * 重建，虽然快，但输入法组字阶段会发出大量无意义的半截查询。
   * 按回车或点按钮触发，行为可预期。
   *
   * 空查询不发请求，直接把结果清空 —— 让"清空输入框"也是复位手段。
   */
  const runPastSearch = async () => {
    const q = pastQ.trim();
    if (!q) {
      setPastHits(null);
      setPastError("");
      return;
    }
    setPastBusy(true);
    setPastError("");
    try {
      const r = await rt.searchHistory(q);
      setPastHits(r.hits ?? []);
      if (!r.ok) setPastError(r.error || "检索失败");
    } catch (e) {
      setPastError((e as Error).message);
      setPastHits([]);
    } finally {
      setPastBusy(false);
    }
  };
  /** 文件名 → 日期，方便用户判断"是哪天的上下文"。 */
  const dayOf = (file: string) => (file.split("/").pop() ?? file).replace(/\.md$/, "");

  return (
    <>
      {/* 简介 */}
      <div className="inspector-section">
        <div className="section-title">简介</div>
        {preset ? (
          <div className="expert-card">
            <div className="expert-head">
              <CortexAvatar size={20} />
              <b>{preset.name}</b>
              <span className={`tag ${preset.trust === "full" ? "ok" : ""}`}>
                {preset.trust === "full" ? "完全信任" : "部分信任"}
              </span>
            </div>
            <small>{preset.desc || "（无简介）"}</small>
            {preset.persona && (
              <p className="expert-persona">
                {preset.persona.length > 120 ? `${preset.persona.slice(0, 120)}…` : preset.persona}
              </p>
            )}
          </div>
        ) : (
          <p className="muted-text">还没有应用专家配置（在「专家」页选择并应用）。</p>
        )}
      </div>

      {/* 记忆（真实读写用户 MEMORY.md） */}
      <div className="inspector-section">
        <div className="section-title">
          <span className="sec-ic"><Brain size={12} /></span> 记忆
          <button onClick={() => setMemOpen(!memOpen)}>{memOpen ? "收起" : "编辑"}</button>
        </div>
        {/* 两层真实计数：语义（项目事实，MEMORY.md）与画像（关于人，USER.md） */}
        {mem && mem.path && (
          <div className="mini-row">
            <span>语义 / 画像</span>
            <b>{mem.semanticCount} / {mem.userCount} 条</b>
          </div>
        )}
        {/*
          过期条目必须显式提示。
          过期事实与新鲜事实在文本上一模一样，只有时间能区分 ——
          不给这个数，用户永远不会去清理，过期断言就会一直生效。
          只在真的有过期项时显示，避免日常一排 "0 条" 的噪音。
        */}
        {/*
          逐条过目入口。

          ## 为什么计数只到 stale，但列出来还包括 aging

          计数沿用 `freshness.stale`（≥30 天，界面上一直如此）；
          点开来能看到 7~30 天的 aging —— 那些"该看一眼但还没到危险线"
          的条目提前露出几条，用户才可能持续地逐条处理，而不是攒成
          一堆过一次批量清掉（而批量清掉正是我们要避免的）。
        */}
        {mem?.freshness && mem.freshness.stale > 0 && (
          <button
            className="mini-row curation-entry"
            onClick={() => {
              const next = !curationOpen;
              setCurationOpen(next);
              /* 首次展开时才拉：不展开就不打扰服务端 */
              if (next) void loadCuration();
            }}
          >
            <span>可能过期</span>
            <b>
              {mem.freshness.stale} 条{curationOpen ? " ▴" : " ▾"}
            </b>
          </button>
        )}
        {curationOpen && (
          <div className="curation-list">
            <p className="muted-text">
              过期只说明「很久没被确认」，不等于错。逐条判断：仍成立就确认，确实不对才删。
              {/* 明确写出"没有批量"—— 否则用户会一直找那个按钮 */}
              这里没有批量操作，是刻意的。
            </p>
            {curation === null ? (
              <p className="muted-text">读取中…</p>
            ) : curation.length === 0 ? (
              <p className="muted-text">没有需要过目的条目。</p>
            ) : (
              curation.map((it) => (
                <div key={it.text} className="curation-item">
                  <div className="curation-text">{it.text}</div>
                  <div className="curation-meta">
                    <span>
                      {it.domain} · {it.days ?? "?"} 天前
                      {it.confirmed ? "（曾确认）" : ""}
                    </span>
                    <span className={it.level === "stale" ? "curation-stale" : "curation-aging"}>
                      {it.level === "stale" ? "可能已过时" : "待留意"}
                    </span>
                  </div>
                  <div className="editor-actions">
                    <button
                      disabled={!it.canAct || curationBusy === it.text}
                      onClick={() => void confirmOne(it)}
                      title={it.canAct ? "确认这条今天仍然成立" : "无法唯一定位这条事实，已禁用"}
                    >
                      仍成立
                    </button>
                    <button
                      className="danger-button"
                      disabled={!it.canAct || curationBusy === it.text}
                      onClick={() => void deleteOne(it)}
                      title={it.canAct ? "删除这一条（会先备份整份文件）" : "无法唯一定位这条事实，已禁用"}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
        {mem?.autoExtract && (
          <p className="muted-text">
            自动萃取已开启{mem.lastExtractAt ? `，上次新增 ${mem.lastExtractOps} 条` : "，尚未执行"}
          </p>
        )}
        {mem === null ? (
          <p className="muted-text">读取中…</p>
        ) : !mem.path ? (
          <p className="muted-text">记忆目录未就绪，暂不能编辑记忆。</p>
        ) : memOpen ? (
          <>
            <textarea className="mem-edit" rows={6} value={memDraft ?? ""} onChange={(e) => setMemDraft(e.target.value)} />
            <div className="editor-actions">
              <button className="primary-button" onClick={() => void (async () => {
                const r = await rt.memorySave({ content: memDraft ?? "", enabled: true });
                if (r.ok) { setMem({ ...mem, content: memDraft ?? "" }); notify("记忆已保存，下一轮对话生效"); }
                else notify(`保存失败：${r.error}`);
              })()}>
                <Save size={13} /> 保存
              </button>
            </div>
          </>
        ) : (
          <p className="expert-persona mem-preview">
            {mem.content ? (mem.content.length > 140 ? `${mem.content.slice(0, 140)}…` : mem.content) : "（记忆为空，点「编辑」写入）"}
          </p>
        )}
      </div>

      {/* 目录（会话工作区真实文件树顶层） */}
      <div className="inspector-section">
        <div className="section-title">
          <span className="sec-ic"><FolderTree size={12} /></span> 目录
          <span className="muted-text">{rt.workspace ? "会话工作区" : "未就绪"}</span>
        </div>
        {dirs.length === 0 ? (
          <p className="muted-text">目录还是空的。</p>
        ) : (
          <div className="expert-dirlist">
            {dirs.map((d) => (
              <div className="dir-row" key={d.name}>
                <FileText size={12} />
                <span>{d.name}</span>
                <small>{d.kind === "dir" ? "目录" : ""}</small>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 日记（agent_end 自动落盘的轮次记录，读最近 2 天） */}
      <div className="inspector-section">
        <div className="section-title">
          <span className="sec-ic"><FileText size={12} /></span> 日记
          <span className="muted-text">每轮自动记录</span>
        </div>
        {diary === null ? (
          <p className="muted-text">读取中…</p>
        ) : !diary.path ? (
          <p className="muted-text">记忆目录未就绪，暂不能写日记。</p>
        ) : !diary.content ? (
          <p className="muted-text">今天还没有记录——每轮对话结束会自动写一条。</p>
        ) : (
          <div className="diary-body">{diary.content}</div>
        )}
      </div>

      {/* 翻过去说过的话（跨会话检索：FTS5 trigram 查日记 + 本会话轨迹） */}
      <div className="inspector-section">
        <div className="section-title">
          <span className="sec-ic"><Search size={12} /></span> 翻过去的会话
          <span className="muted-text">改述也能搜到</span>
        </div>
        {/*
          为什么要说明"改述也能搜到"：
          旧的子串匹配必须逐字一致（搜"上周那个 auth bug" 找不到
          "认证中间件 401"），用户会以为记忆里没有这条。写在这里是为了
          让人敢用不同的措辞去试，而不是照着原话一个字一个字敲。
        */}
        <div className="past-search">
          <input
            value={pastQ}
            placeholder="例如：上次那个构建报错怎么修的"
            onChange={(e) => setPastQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void runPastSearch();
              if (e.key === "Escape") { setPastQ(""); setPastHits(null); setPastError(""); }
            }}
          />
          <button onClick={() => void runPastSearch()} disabled={pastBusy}>
            {pastBusy ? <RefreshCw size={12} className="spin" /> : "搜索"}
          </button>
        </div>
        {pastError && <p className="muted-text">检索失败：{pastError}</p>}
        {pastHits === null ? (
          <p className="muted-text">输入关键词后回车。检索的是日记（每轮结论与工具）与当前会话轨迹。</p>
        ) : pastHits.length === 0 ? (
          <p className="muted-text">没有命中。换个说法试试——检索按语义片段匹配，不必和当初的原话一致。</p>
        ) : (
          <div className="past-hits">
            {pastHits.map((h, i) => (
              <div className="past-hit" key={`${h.file}:${h.line}:${i}`}>
                <div className="past-hit-meta">
                  <span>{dayOf(h.file)}</span>
                  <span>第 {h.line} 行</span>
                </div>
                <div className="past-hit-text">{h.text}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 技能 */}
      <div className="inspector-section">
        <div className="section-title">
          <span className="sec-ic"><Sparkles size={12} /></span> 技能
          <b>{skills.length}</b>
        </div>
        {skills.length === 0 ? (
          <p className="muted-text">还没有技能（在「专家·技能」页沉淀）。</p>
        ) : (
          <div className="chip-wrap">
            {skills.map((s) => <code key={s.name}>{s.name}</code>)}
          </div>
        )}
      </div>

      {/* 工具 */}
      <div className="inspector-section">
        <div className="section-title">
          <span className="sec-ic"><Wrench size={12} /></span> 工具
          <b>{activeTools.length}</b>
        </div>
        <div className="chip-wrap">
          {activeTools.length === 0 ? <span className="muted-text">无启用工具</span>
            : activeTools.map((t) => <code key={t}>{t}</code>)}
        </div>
      </div>

      <div className="inspector-section">
        <div className="section-title">智能体产出</div>
        <SessionFiles rt={rt} owner="agent" />
      </div>
    </>
  );
}

interface SkillInfoLite { name: string; description: string }
