/**
 * 右侧执行面板的两个 tab，对齐 qclaw 的「对话信息 / 专家信息」布局。
 *
 * 数据全部来自真实链路，不做装饰性展示：
 *   对话信息 —— 主题/统计（blocks 聚合）+ 时间线（消息与工具调用按序）+ 证据链
 *   专家信息 —— 简介（activePreset）/ 记忆（租户 MEMORY.md，可编辑）/ 目录
 *              （filetree）/ 日记（trace 活动记录）/ 技能 / 工具
 */
import { useEffect, useState } from "react";
import { Brain, FolderTree, Save, Sparkles, Wrench, FileText, HardDrive, RefreshCw } from "lucide-react";
import { CortexAvatar } from "./CortexAvatar";
import type { Runtime } from "./usePiRuntime";
import type { WorkspaceStats, TraceRecord, MemoryInfo } from "./bridge";

/* ══════════════ 对话信息 ══════════════ */

export function ConvInfoPanel({ rt }: { rt: Runtime }) {
  const userMsgs = rt.blocks.filter((b) => b.kind === "user");
  const toolCalls = rt.blocks.filter((b) => b.kind === "tool" && b.call);
  const toolOk = toolCalls.filter((b) => b.call!.phase === "ok" && !b.call!.blocked).length;
  const firstUser = userMsgs[0]?.text ?? "";
  const topic = firstUser ? (firstUser.length > 42 ? `${firstUser.slice(0, 42)}…` : firstUser) : "";

  return (
    <>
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

      <div className="inspector-section">
        <div className="section-title">时间线</div>
        {rt.blocks.length === 0 ? (
          <p className="muted-text">暂无记录。</p>
        ) : (
          <div className="conv-timeline">
            {rt.blocks.slice(-12).map((b) => {
              if (b.kind === "user") {
                return (
                  <div className="tl-row tl-user" key={b.id}>
                    <span className="tl-dot user" />
                    <span className="tl-text">{(b.text ?? "").length > 60 ? `${(b.text ?? "").slice(0, 60)}…` : (b.text ?? "")}</span>
                  </div>
                );
              }
              if (b.kind === "assistant" && b.text) {
                /**
                 * 时间线只显示"说了什么"，不显示 markdown 源码。
                 * 直接塞 b.text 会把 ``` fence 当纯文本暴露在界面上
                 * （e2e 的"三反引号没有裸露"断言抓到的就是这个）。
                 * 剥掉围栏行，代码块位置显示占位说明。
                 */
                const plain = (b.text ?? "")
                  .split("\n")
                  .filter((line) => !line.trim().startsWith("```"))
                  .join(" ")
                  .replace(/\s+/g, " ")
                  .trim();
                if (!plain) return null;
                return (
                  <div className="tl-row" key={b.id}>
                    <span className="tl-dot assistant" />
                    <span className="tl-text">{plain.length > 60 ? `${plain.slice(0, 60)}…` : plain}</span>
                  </div>
                );
              }
              if (b.kind === "tool" && b.call) {
                return (
                  <div className="tl-row tl-tool" key={b.id}>
                    <span className={`tl-dot tool ${b.call.phase}`} />
                    <span className="tl-text"><code>{b.call.tool}</code> {b.call.arg}</span>
                  </div>
                );
              }
              return null;
            })}
          </div>
        )}
      </div>

      <div className="inspector-section">
        <div className="section-title">
          <span>证据链</span>
          <b className="sec-count">{rt.snapshot ? `${rt.snapshot.trace.count} 条` : "—"}</b>
        </div>
        {rt.trace.length === 0 ? (
          <p className="muted-text">还没有工具调用记录。</p>
        ) : (
          <div className="conv-evidence">
            {rt.trace.slice().reverse().map((r, i) => {
              const info = evidenceLine(r);
              return (
                <div className={`ev-row ev-${info.tone}`} key={`${r.ts}-${i}`}>
                  <span className={`ev-dot ${info.tone}`} />
                  <span className="ev-time">{fmtTime(r.ts)}</span>
                  <span className="ev-text" title={info.summary}>{info.summary}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

    </>
  );
}

/** 把一条 trace 记录压缩成面板里的一行可读摘要。 */
function evidenceLine(r: TraceRecord): { summary: string; tone: "ok" | "bad" | "warn" | "info" } {
  const short = (s: string) => (s.length > 46 ? `${s.slice(0, 46)}…` : s);
  switch (r.type) {
    case "tool":
      return {
        summary: `${r.tool ?? "?"} · ${r.ok ? "成功" : "失败"}${r.resolved ? ` → ${short(r.resolved)}` : ""}`,
        tone: r.ok ? "ok" : "bad",
      };
    case "blocked":
      return { summary: `${r.tool ?? "?"} 被拦截 · ${short(r.reason ?? "")}`, tone: "warn" };
    case "error":
      return { summary: `错误 · ${short(r.message ?? "")}`, tone: "bad" };
    case "compaction":
      return { summary: `上下文压缩 · ${short(r.message ?? "")}`, tone: "info" };
    case "prompt":
      return { summary: short(r.message ?? r.requested ?? "提示"), tone: "info" };
    default:
      return { summary: short(r.message ?? r.type), tone: "info" };
  }
}

function fmtTime(ts: string): string {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return "";
  const p = (n: number) => `${n}`.padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/* ══════════════ 空间管理（真实递归统计 + 白名单清理） ══════════════ */

export function SpaceSection({ rt }: { rt: Runtime }) {
  const [stats, setStats] = useState<WorkspaceStats | null>(null);
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState<string | null>(null);

  const load = async () => setStats(await rt.workspaceStats());

  /**
   * 必须在 workspace 就绪后重新拉一次。
   *
   * 本组件比 Runtime 更早挂载（右栏随 App 一起渲染，Runtime 由 Renderer
   * 异步 start），首次调用时 runtime.workspace 还是空串，后端返回
   * root:"" → 界面永远停在"工作区未就绪"，且 useEffect([]) 只跑一次
   * 不会自愈。实测就是这个表现。
   */
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rt.workspace]);

  const cleanableBytes = (stats?.buckets ?? [])
    .filter((b) => b.cleanable)
    .reduce((s, b) => s + b.bytes, 0);

  return (
    <div className="inspector-section">
      <div className="section-title">
        <span className="sec-ic"><HardDrive size={12} /></span> 空间管理
        <button onClick={() => void load()}>
          <RefreshCw size={11} className={busy ? "spin" : ""} />
        </button>
      </div>
      {stats === null ? (
        <p className="muted-text">统计中…</p>
      ) : !stats.root ? (
        <p className="muted-text">工作区未就绪。</p>
      ) : (
        <>
          <div className="space-total">
            <b>{fmtBytes(stats.totalBytes)}</b>
            <span>{stats.totalFiles} 个文件</span>
          </div>
          <div className="space-bar">
            {(stats.buckets ?? []).map((b) => (
              <span key={b.key}
                className={`space-seg ${b.cleanable ? "cleanable" : ""}`}
                style={{ width: `${stats.totalBytes > 0 ? (b.bytes / stats.totalBytes) * 100 : 0}%` }}
                title={`${b.label} ${fmtBytes(b.bytes)}`} />
            ))}
          </div>
          <div className="space-rows">
            {(stats.buckets ?? []).map((b) => (
              <div className="space-row" key={b.key}>
                <span className={`space-dot ${b.cleanable ? "cleanable" : ""}`} />
                <span className="space-label" title={b.hint}>{b.label}</span>
                <small>{b.files}</small>
                <b>{b.bytes > 0 ? fmtBytes(b.bytes) : "空"}</b>
                {b.cleanable && b.bytes > 0 && (
                  <button className={`space-clean ${armed === b.key ? "arm" : ""}`}
                    title={armed === b.key ? "再点一次确认删除" : b.hint}
                    onClick={() => void (async () => {
                      if (armed !== b.key) { setArmed(b.key); window.setTimeout(() => setArmed(null), 3000); return; }
                      setBusy(true);
                      const r = await rt.workspaceClean(b.key);
                      setBusy(false);
                      setArmed(null);
                      if (r.ok) await load();
                    })()}>
                    {armed === b.key ? "确认删除？" : "清理"}
                  </button>
                )}
              </div>
            ))}
          </div>
          <p className="space-note">
            可清理 {fmtBytes(cleanableBytes)}（会话快照与证据链）。产出文件不提供清理入口 —— 那是你的真实工作成果。
          </p>
        </>
      )}
    </div>
  );
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}


/* ══════════════ 专家信息 ══════════════ */

export function ExpertInfoPanel({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const preset = rt.settings?.agents.find((a) => a.id === rt.activePresetId);
  const activeTools = (rt.snapshot?.tools ?? []).filter((t) => t.active).map((t) => t.name);

  const [mem, setMem] = useState<MemoryInfo | null>(null);
  const [memDraft, setMemDraft] = useState<string | null>(null);
  const [memOpen, setMemOpen] = useState(false);
  const [dirs, setDirs] = useState<Array<{ name: string; kind: string }>>([]);
  const [skills, setSkills] = useState<SkillInfoLite[]>([]);
  const [diary, setDiary] = useState<{ path: string; exists: boolean; content: string } | null>(null);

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
   * 日记随轮次刷新：blocks 变化（= 有新回复/工具结果落地）就重读日记文件。
   * agent_end 落盘在主进程侧，轮次结束后这里拉到的就是最新一条。
   */
  useEffect(() => {
    void (async () => {
      const d = await rt.diary();
      setDiary(d);
    })();
  }, [rt, rt.blocks]);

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

      {/* 记忆（真实读写租户 MEMORY.md） */}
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
        {mem?.autoExtract && (
          <p className="muted-text">
            自动萃取已开启{mem.lastExtractAt ? `，上次新增 ${mem.lastExtractOps} 条` : "，尚未执行"}
          </p>
        )}
        {mem === null ? (
          <p className="muted-text">读取中…</p>
        ) : !mem.path ? (
          <p className="muted-text">租户未配置，记忆无处安放。</p>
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
          <p className="muted-text">租户未配置，日记无处安放。</p>
        ) : !diary.content ? (
          <p className="muted-text">今天还没有记录——每轮对话结束会自动写一条。</p>
        ) : (
          <div className="diary-body">{diary.content}</div>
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
    </>
  );
}

interface SkillInfoLite { name: string; description: string }
