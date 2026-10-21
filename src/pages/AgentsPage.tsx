import { useMemo, useState } from "react";
import { Bot, Check, ChevronRight, Plus, Save, Trash2, X } from "lucide-react";
import type { AgentPreset } from "../bridge";
import { TOOLS } from "../data";
import { EmptyState } from "../components";
import type { Runtime } from "../usePiRuntime";

/**
 * 智能体中心。
 *
 * Pi 只有一套引擎，所以「智能体」不是切换模型，而是三项**都能验证**的配置：
 *
 *   · 工具集 —— `session.setActiveToolsByName()`，应用后回读 SDK 的真实名单
 *   · 信任级别 —— 决定 bash 是否被真阻断（partial 阻断 / full 放行）
 *   · 系统提示画像 —— 扩展 `before_agent_start` 追加
 *
 * 预设里**没有 model 字段**：Pi 的引擎换不了，写了就是骗人。
 */
export default function AgentsPage({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const presets = rt.settings?.agents ?? [];
  const [editing, setEditing] = useState<AgentPreset | null>(null);
  const [draft, setDraft] = useState<AgentPreset | null>(null);

  const activeTools = useMemo(
    () => (rt.snapshot?.tools ?? []).filter((t) => t.active).map((t) => t.name),
    [rt.snapshot],
  );
  const currentTrust = rt.snapshot?.trust ?? rt.trust;
  const currentPersona = rt.snapshot?.persona ?? "";

  const startEdit = (p: AgentPreset) => {
    setEditing(p);
    setDraft({ ...p, tools: [...p.tools] });
  };

  const startCreate = () => {
    const p: AgentPreset = {
      id: `custom-${Date.now()}`,
      name: "新建配置",
      desc: "",
      tools: ["read", "write", "edit", "ls", "grep", "find"],
      trust: "partial",
      persona: "",
      builtIn: false,
      tone: "amber",
    };
    setEditing(p);
    setDraft(p);
  };

  const saveDraft = async () => {
    if (!draft || !rt.settings) return;
    const exists = rt.settings.agents.some((a) => a.id === draft.id);
    const next = exists
      ? rt.settings.agents.map((a) => (a.id === draft.id ? draft : a))
      : [...rt.settings.agents, draft];
    await rt.saveSettings({ agents: next });
    notify(exists ? `已保存：${draft.name}` : `已新建：${draft.name}`);
    setEditing(null);
    setDraft(null);
  };

  const removePreset = async (p: AgentPreset) => {
    if (!rt.settings || p.builtIn) return;
    const next = rt.settings.agents.filter((a) => a.id !== p.id);
    await rt.saveSettings({ agents: next });
    notify(`已删除：${p.name}`);
  };

  const apply = async (p: AgentPreset) => {
    const r = await rt.applyPreset(p);
    if (r.ok) {
      notify(`已应用「${p.name}」：工具 ${r.activeTools.length} 个 · ${r.trust === "full" ? "完全信任" : "部分信任"}`);
    } else {
      notify(`应用失败：${r.error}`);
    }
  };

  return (
    <section className="content-page" data-page="agents">
      <div className="content-title">
        <div>
          <h2>智能体中心</h2>
          <p>Cortex 只有一套引擎。所谓配置 = 工具集 + 信任级别 + 系统提示画像，三项都在运行时真实生效。</p>
        </div>
        <button className="primary-button" onClick={startCreate} disabled={!rt.settings}>
          <Plus size={16} /> 新建配置
        </button>
      </div>

      {/* 当前真实生效状态 */}
      <div className="live-stats">
        <div className="live-cell">
          <span>当前预设</span>
          <b>{presets.find((p) => p.id === rt.activePresetId)?.name ?? "未应用"}</b>
        </div>
        <div className="live-cell"><span>生效工具</span><b>{activeTools.length ? activeTools.join(" / ") : "—"}</b></div>
        <div className="live-cell"><span>信任级别</span><b>{currentTrust === "full" ? "完全信任" : "部分信任"}</b></div>
        <div className="live-cell"><span>画像</span><b>{currentPersona ? "已注入" : "未注入"}</b></div>
      </div>

      {!rt.settings ? (
        <EmptyState title="设置未加载" hint="当前不在 Electron 窗口中，智能体配置需要主进程持久化。" />
      ) : (
        <div className="agent-grid">
          {presets.map((p) => {
            const isActive = rt.activePresetId === p.id;
            return (
              <article className={`agent-card ${isActive ? "selected" : ""}`} key={p.id}>
                <div className={`agent-icon ${p.tone}`}><Bot size={20} /></div>
                <span className={`tag ${isActive ? "" : "muted"}`}>{isActive ? "已应用" : p.builtIn ? "内置" : "自定义"}</span>
                <h3>{p.name}</h3>
                <p>{p.desc || "（无说明）"}</p>
                <div className="preset-meta">
                  <span>工具 {p.tools.length}</span>
                  <span>{p.trust === "full" ? "完全信任" : "部分信任"}</span>
                  <span>{p.persona ? "有画像" : "无画像"}</span>
                </div>
                <div className="preset-tools">
                  {p.tools.map((t) => <code key={t}>{t}</code>)}
                </div>
                <div className="card-bottom">
                  <button onClick={() => void apply(p)}>
                    {isActive ? "重新应用" : "应用"} <ChevronRight size={14} />
                  </button>
                  <div className="preset-actions">
                    <button className="icon-button" title="编辑" onClick={() => startEdit(p)}><Save size={14} /></button>
                    {!p.builtIn && (
                      <button className="icon-button" title="删除" onClick={() => void removePreset(p)}><Trash2 size={14} /></button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* 编辑器 */}
      {draft && (
        <div className="preset-editor">
          <div className="phead">
            编辑配置
            <button className="icon-button" onClick={() => { setEditing(null); setDraft(null); }}><X size={15} /></button>
          </div>
          <div className="field-row">
            <label>名称</label>
            <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </div>
          <div className="field-row">
            <label>说明</label>
            <input value={draft.desc} onChange={(e) => setDraft({ ...draft, desc: e.target.value })} />
          </div>
          <div className="field-row">
            <label>信任级别</label>
            <div className="seg">
              <button className={draft.trust === "partial" ? "selected" : ""} onClick={() => setDraft({ ...draft, trust: "partial" })}>部分信任</button>
              <button className={draft.trust === "full" ? "selected" : ""} onClick={() => setDraft({ ...draft, trust: "full" })}>完全信任</button>
            </div>
          </div>
          <div className="field-row">
            <label>工具集</label>
            <div className="tool-picker">
              {TOOLS.map((t) => {
                const on = draft.tools.includes(t.id);
                return (
                  <button key={t.id} className={`tool-pick ${on ? "on" : ""}`}
                    onClick={() => setDraft({
                      ...draft,
                      tools: on ? draft.tools.filter((x) => x !== t.id) : [...draft.tools, t.id],
                    })}>
                    {on ? <Check size={12} /> : null}{t.id}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="field-row">
            <label>系统提示画像</label>
            <textarea rows={3} placeholder="追加到 Cortex 系统提示之后；留空 = 不注入"
              value={draft.persona} onChange={(e) => setDraft({ ...draft, persona: e.target.value })} />
          </div>
          <div className="editor-actions">
            <button className="primary-button" onClick={() => void saveDraft()}><Save size={15} /> 保存</button>
            <button className="secondary-button" onClick={async () => { await saveDraft(); if (draft) void apply(draft); }}>
              保存并应用
            </button>
            <span className="muted-text">
              {editing && !editing.builtIn ? "自定义配置可删除；内置配置只能改名改内容。" : "内置配置：可改名、改工具集与画像，不可删除。"}
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
