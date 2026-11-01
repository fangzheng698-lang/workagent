/**
 * 专家·工具·技能 —— 对齐 WorkBuddy 的「专家 / 技能 / 连接器」信息架构。
 *
 * 为什么合并成一个入口：智能体、工具箱、扩展三个侧栏项描述的是同一件事的
 * 三个侧面 —— "这个专家是谁（画像+工具集+信任）"、"他手里有什么工具"、
 * "他沉淀了哪些技能、连了哪些连接器"。分开三个页面会让用户在三个地方
 * 改同一份配置。合并后侧栏只留一个「专家」入口。
 *
 * 三个 tab 里的每一项都真实生效：
 *   · 专家   —— applyPreset 真实改工具视野 + 信任级别 + 系统提示
 *   · 工具   —— setActiveToolsByName 真实增删模型视野
 *   · 技能   —— 真实 SKILL.md 文件 + MCP 真实配置（Pi 会连的那份）
 */
import { useEffect, useState } from "react";
import {
  Check, ChevronRight, FolderOpen, Pencil, Plus, RefreshCw, Save, ShieldAlert,
  Sparkles, Trash2, Wrench, X, Bot, Plug,
} from "lucide-react";
import type { AgentPreset, McpServerInfo, SkillInfo } from "../bridge";
import { TOOLS } from "../data";
import { EmptyState, ToolIcon } from "../components";
import InstallPanel from "./InstallPanel";
import type { Runtime } from "../usePiRuntime";

type Tab = "专家" | "工具" | "技能";

export default function ExpertsPage({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const [tab, setTab] = useState<Tab>("专家");

  return (
    <section className="content-page" data-page="experts">
      <div className="content-title">
        <div>
          <h2>专家 · 工具 · 技能</h2>
          <p>专家 = 工具集 + 信任级别 + 系统提示画像；三项都在运行时真实生效</p>
        </div>
      </div>

      <div className="experts-tabs">
        {(["专家", "工具", "技能"] as Tab[]).map((t) => (
          <button key={t} className={`experts-tab ${tab === t ? "active" : ""}`} onClick={() => setTab(t)}>
            {t === "专家" ? <Bot size={15} /> : t === "工具" ? <Wrench size={15} /> : <Sparkles size={15} />}
            {t}
          </button>
        ))}
      </div>

      {tab === "专家" && <ExpertsTab rt={rt} notify={notify} />}
      {tab === "工具" && <ToolsTab rt={rt} notify={notify} />}
      {tab === "技能" && <SkillsTab rt={rt} notify={notify} />}
    </section>
  );
}

/* ════════════════════ 专家 tab ════════════════════ */

function ExpertsTab({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const presets = rt.settings?.agents ?? [];
  const [editing, setEditing] = useState<AgentPreset | null>(null);
  const [draft, setDraft] = useState<AgentPreset | null>(null);

  const startEdit = (p: AgentPreset) => {
    setEditing(p);
    setDraft({ ...p, tools: [...p.tools] });
  };

  const startCreate = () => {
    const p: AgentPreset = {
      id: `custom-${Date.now()}`,
      name: "新专家",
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
    if (!rt.settings) return;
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
    <>
      <div className="editor-actions" style={{ justifyContent: "flex-end" }}>
        <button className="primary-button" onClick={startCreate} disabled={!rt.settings}>
          <Plus size={15} /> 新建专家
        </button>
      </div>

      {!rt.settings ? (
        <EmptyState title="设置未加载" hint="专家配置需要主进程持久化，当前不在 Electron 窗口中。" />
      ) : (
        <div className="agent-grid">
          {presets.map((p) => {
            const isActive = rt.activePresetId === p.id;
            return (
              <article className={`agent-card ${isActive ? "selected" : ""}`} key={p.id}>
                <div className={`agent-icon ${p.tone}`}><Bot size={20} /></div>
                <span className={`tag ${isActive ? "" : "muted"}`}>{isActive ? "使用中" : p.builtIn ? "内置" : "自定义"}</span>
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
                    <button className="icon-button" title="编辑" onClick={() => startEdit(p)}><Pencil size={14} /></button>
                    <button className="icon-button danger" title="删除" onClick={() => void removePreset(p)}><Trash2 size={14} /></button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {draft && (
        <div className="preset-editor">
          <div className="phead">
            编辑专家
            <button className="icon-button" onClick={() => { setEditing(null); setDraft(null); }}><X size={15} /></button>
          </div>
          <div className="field-row">
            <label>名称</label>
            <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </div>
          <div className="field-row">
            <label>简介</label>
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
            <label>自定义工具</label>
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
            <label>系统提示画像（专家的人设与做事方式）</label>
            <textarea rows={3} placeholder="追加到cortex系统提示之后；留空 = 不注入"
              value={draft.persona} onChange={(e) => setDraft({ ...draft, persona: e.target.value })} />
          </div>
          <div className="editor-actions">
            <button className="primary-button" onClick={() => void saveDraft()}><Save size={15} /> 保存</button>
            <button className="secondary-button" onClick={async () => { await saveDraft(); if (draft) void apply(draft); }}>
              保存并应用
            </button>
            <span className="muted-text">
              {editing && !editing.builtIn ? "自定义专家可删除；内置专家只能改名改内容。" : "内置专家：可改名、改工具集与画像，不可删除。"}
            </span>
          </div>
        </div>
      )}
    </>
  );
}

/* ════════════════════ 工具 tab ════════════════════ */

/** 能力标签的展示文案与语气。破坏性用警示色，只读用中性色。 */
const CAP_LABEL: Record<string, { text: string; tone: string }> = {
  readonly: { text: "只读", tone: "" },
  additive: { text: "可写", tone: "" },
  destructive: { text: "破坏性", tone: "danger" },
};

/** 来源封面文案。 */
const SOURCE_HINT: Record<string, string> = {
  builtin: "Pi 自带与cortex补全的文件/命令工具",
  connector: "cortex实现的联网连接器",
  mcp: "来自 MCP 服务器的工具，按服务器分组",
  custom: "用户自行添加的工具，需重点审查",
};

function ToolsTab({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const live = rt.snapshot?.tools ?? [];
  const connected = rt.conn === "ready" && live.length > 0;
  /** 折叠状态：MCP 服务器默认收起，其余展开。 */
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  /** 安装面板开关。 */
  const [installing, setInstalling] = useState(false);

  /**
   * 连接器（MCP）状态 —— 从技能 tab 搬来：MCP 是"工具的来源"，
   * 应该住在工具 tab（用户反馈：连接器在技能里位置不对）。
   */
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [mcpPath, setMcpPath] = useState("");
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ name: "", kind: "stdio" as "stdio" | "http", command: "", args: "", url: "" });

  const reloadMcp = async () => {
    const [s, p] = await Promise.all([rt.mcpServers(), rt.mcpConfigPath()]);
    setServers(s);
    setMcpPath(p);
  };
  // 初次加载；连接器是低频配置，不需要轮询
  useEffect(() => { void reloadMcp(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);

  const save = async (name: string, cfg: unknown | null) => {
    const r = await rt.saveMcpServer(name, cfg);
    if (r.ok) {
      notify(cfg === null ? `已删除 ${name}` : `已保存 ${name}`);
      await reloadMcp();
    } else {
      notify(`保存失败：${r.error}`);
    }
  };

  const submitDraft = async () => {
    const name = draft.name.trim();
    if (!name) { notify("先填个名字"); return; }
    const cfg = draft.kind === "http"
      ? { url: draft.url.trim() }
      : { command: draft.command.trim(), args: draft.args.trim() ? draft.args.trim().split(/\s+/) : [] };
    await save(name, cfg);
    setAdding(false);
    setDraft({ name: "", kind: "stdio", command: "", args: "", url: "" });
  };

  const toggle = async (name: string, on: boolean) => {
    const next = live.filter((t) => t.name !== name).map((t) => t.name);
    const wanted = on ? [...next, name] : next;
    const r = await rt.setTools(wanted);
    if (r.ok) notify(`已生效：${r.active.length} 个工具`);
    else notify(`切换失败：${r.error}`);
  };

  /**
   * 分组：未连接时用内置清单兜底（不能因为没连上就什么都不显示）。
   * 连接后按 toolSource 分组，MCP 再按 server 分子组。
   */
  const groups = (() => {
    if (!connected) {
      return [{
        key: "builtin",
        label: "内置",
        hint: SOURCE_HINT.builtin,
        tools: TOOLS.map((t) => ({
          name: t.id,
          desc: t.desc,
          active: false,
          capability: t.danger ? "destructive" : t.isolated ? "readonly" : "additive",
          isolated: t.isolated,
          openWorld: false,
          calls: 0,
          exposure: "direct",
          server: undefined as string | undefined,
        })),
        servers: undefined as Array<{ server: string; tools: any[] }> | undefined,
      }];
    }

    const bySource = new Map<string, typeof live>();
    for (const t of live) {
      const key = t.toolSource ?? "builtin";
      const arr = bySource.get(key) ?? [];
      arr.push(t);
      bySource.set(key, arr);
    }

    const order = ["builtin", "connector", "mcp", "custom"];
    const LABEL: Record<string, string> = {
      builtin: "内置", connector: "连接器", mcp: "MCP 服务器", custom: "自定义",
    };

    return order.filter((k) => bySource.has(k)).map((k) => {
      const list = (bySource.get(k) ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
      const g: {
        key: string; label: string; hint: string;
        tools: typeof live; servers?: Array<{ server: string; tools: typeof live }>;
      } = { key: k, label: LABEL[k], hint: SOURCE_HINT[k], tools: list };
      if (k === "mcp") {
        const byServer = new Map<string, typeof live>();
        for (const t of list) {
          const s = t.server ?? "(资源工具)";
          const arr = byServer.get(s) ?? [];
          arr.push(t);
          byServer.set(s, arr);
        }
        g.servers = [...byServer.entries()].sort(([a], [b]) => a.localeCompare(b))
          .map(([server, items]) => ({ server, tools: items }));
      }
      return g;
    });
  })();

  const renderTool = (t: {
    name: string; description?: string; desc?: string; active: boolean;
    capability: string; isolated: boolean; openWorld: boolean; calls: number;
    exposure: string;
  }) => {
    const cap = CAP_LABEL[t.capability] ?? CAP_LABEL.additive;
    const desc = t.description ?? t.desc ?? "";
    return (
      <article className={`tool-card ${t.active ? "on" : ""}`} key={t.name}>
        <div className={`tool-symbol ${t.capability === "destructive" ? "danger" : ""}`}>
          <ToolIcon id={t.name} size={18} />
        </div>
        <div>
          <h3>{t.name}</h3>
          <p>{desc}</p>
          <div className="tool-meta">
            <code>{t.name}</code>
            <span className={`tag ${cap.tone}`}>{cap.text}</span>
            {t.openWorld && <span className="tag">出网</span>}
            {t.isolated && <span className="tag">已隔离</span>}
            {t.exposure === "deferred" && <span className="tag">按需加载</span>}
            {connected && <span>调用 {t.calls} 次</span>}
          </div>
        </div>
        <div className="tool-card-side">
          {connected && (
            <button className={`switch ${t.active ? "on" : ""}`} onClick={() => void toggle(t.name, !t.active)}>
              {t.active ? <><Check size={12} /> 已启用</> : "已停用"}
            </button>
          )}
        </div>
      </article>
    );
  };

  return (
    <>
      <div className="notice">
        <ShieldAlert size={18} />
        <span>
          文件类工具与带 <code>path</code> 参数的第三方工具，路径都会被约束在会话目录内。
          <b>「破坏性」与「出网」工具在部分信任下需要逐次确认</b>；
          未声明只读的工具同样要确认（不再按名字白名单放行）。
        </span>
      </div>

      {!connected && (
        <EmptyState title="运行时未连接" hint="下面列出的是cortex的内置工具；连上后可看到 MCP 服务器分组的真实工具并实时开关。" />
      )}

      {/* 安装入口：npx 包 / 本地脚本 / 技能，都要过审查与探活 */}
      <div className="install-bar">
        <button className="btn primary" onClick={() => setInstalling((v) => !v)}>
          <Plus size={14} /> {installing ? "收起安装面板" : "安装工具 / 技能"}
        </button>
        <span className="muted-text">
          支持 npm 包（npx）、本地脚本、技能仓库；装前必审，装后必探活
        </span>
      </div>

      {installing && (
        <InstallPanel rt={rt} notify={notify} onClose={() => setInstalling(false)} />
      )}

      {groups.map((g) => (
        <section className="tool-group" key={g.key} data-tool-source={g.key}>
          <header className="tool-group-head">
            <div>
              <b>{g.label}</b>
              <span className="muted-text"> · {g.tools.length} 个</span>
              <small className="muted-text">{g.hint}</small>
            </div>
          </header>

          {g.servers
            ? g.servers.map((s) => {
                const isOpen = !collapsed[`${g.key}:${s.server}`];
                return (
                  <div className="tool-subgroup" key={s.server} data-mcp-server={s.server}>
                    <button
                      className="tool-subgroup-head"
                      onClick={() => setCollapsed((c) => ({
                        ...c, [`${g.key}:${s.server}`]: !c[`${g.key}:${s.server}`],
                      }))}
                    >
                      <ChevronRight size={14} className={isOpen ? "rot90" : ""} />
                      <Plug size={13} />
                      <b>{s.server}</b>
                      <span className="muted-text">{s.tools.length} 个工具</span>
                    </button>
                    {isOpen && <div className="tool-grid">{s.tools.map(renderTool)}</div>}
                  </div>
                );
              })
            : <div className="tool-grid">{g.tools.map(renderTool)}</div>}
        </section>
      ))}

      {/* ── 连接器（MCP） ── */}
      <div className="panel">
        <div className="panel-head">
          <div><b><Plug size={14} /> 连接器（MCP）</b><span>{mcpPath || "agentDir/mcp.json"}</span></div>
          <div className="panel-actions">
            <button className="secondary-button" onClick={() => setAdding(!adding)}>
              <Plus size={13} /> 添加服务器
            </button>
          </div>
        </div>

        {adding && (
          <div className="mcp-form">
            <div className="mcp-row">
              <label>名称</label>
              <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </div>
            <div className="mcp-row">
              <label>类型</label>
              <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as "stdio" | "http" })}>
                <option value="stdio">stdio（本地进程）</option>
                <option value="http">http（远程）</option>
              </select>
            </div>
            {draft.kind === "stdio" ? (
              <>
                <div className="mcp-row">
                  <label>命令</label>
                  <input value={draft.command} placeholder="npx" onChange={(e) => setDraft({ ...draft, command: e.target.value })} />
                </div>
                <div className="mcp-row">
                  <label>参数</label>
                  <input value={draft.args} placeholder="@modelcontextprotocol/server-filesystem ~/docs"
                    onChange={(e) => setDraft({ ...draft, args: e.target.value })} />
                </div>
              </>
            ) : (
              <div className="mcp-row">
                <label>URL</label>
                <input value={draft.url} placeholder="https://mcp.example.com/sse"
                  onChange={(e) => setDraft({ ...draft, url: e.target.value })} />
              </div>
            )}
            <div className="mcp-form-actions">
              <button className="secondary-button" onClick={() => setAdding(false)}>取消</button>
              <button className="primary-button" onClick={() => void submitDraft()}>保存</button>
            </div>
          </div>
        )}

        {servers.length === 0 ? (
          <EmptyState title="没有 MCP 服务器" hint="添加后cortex会在下次会话启动时真实连接它。" />
        ) : (
          <div className="mcp-list">
            {servers.map((s) => (
              <div className={`mcp-item ${s.error ? "bad" : ""}`} key={s.name}>
                <div className="mcp-main">
                  <b>{s.name}</b>
                  <code>{s.target}</code>
                  {s.error && <code className="bad-text">{s.error}</code>}
                </div>
                <div className="mcp-meta">
                  <span className="tag">{s.kind}</span>
                  {s.error
                    ? <span className="tag danger"><AlertDot /> 配置有误</span>
                    : <span className="tag ok"><Check size={11} /> 已配置</span>}
                </div>
                <button className="icon-button danger" title="删除" onClick={() => void save(s.name, null)}>
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

/* ════════════════════ 技能 tab ════════════════════ */

/**
 * 技能卡片图标：按技能名 hash 从色板取色（同名恒定，不闪烁），
 * 图标字取名字首字符。对齐 WorkBuddy 技能卡的"彩色圆角块 + 白字"风格。
 */
const SKILL_ICON_COLORS = [
  { bg: "#e8f0fe", fg: "#1a56b8" }, // 蓝
  { bg: "#e6f4ea", fg: "#1c7d55" }, // 绿
  { bg: "#fdeee4", fg: "#b45309" }, // 橙
  { bg: "#f3e8fd", fg: "#7c3aed" }, // 紫
  { bg: "#fde8e8", fg: "#b03a3a" }, // 红
  { bg: "#e0f2f1", fg: "#00695c" }, // 青
  { bg: "#fce4ec", fg: "#ad1457" }, // 玫红
  { bg: "#e8eaf6", fg: "#3949ab" }, // 靛蓝
];
function skillIconOf(name: string): { bg: string; fg: string; char: string } {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  const c = SKILL_ICON_COLORS[h % SKILL_ICON_COLORS.length];
  const m = /^[a-z]/i.exec(name);
  return { ...c, char: (m?.[0] ?? name[0] ?? "?").toUpperCase() };
}

function SkillsTab({ rt, notify }: { rt: Runtime; notify: (m: string) => void }) {
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [mcpPath, setMcpPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ name: "", kind: "stdio" as "stdio" | "http", command: "", args: "", url: "" });
  const [skillAdding, setSkillAdding] = useState(false);
  const [skillDraft, setSkillDraft] = useState({ name: "", description: "" });

  const reload = async () => {
    setBusy(true);
    const [s, sk, p] = await Promise.all([rt.mcpServers(), rt.skills(), rt.mcpConfigPath()]);
    setServers(s);
    setSkills(sk);
    setMcpPath(p);
    setBusy(false);
  };

  // 初次加载；技能/连接器都是低频配置，不需要轮询
  useEffect(() => { void reload(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);

  const save = async (name: string, cfg: unknown | null) => {
    const r = await rt.saveMcpServer(name, cfg);
    if (r.ok) {
      notify(cfg === null ? `已删除 ${name}` : `已保存 ${name}`);
      await reload();
    } else {
      notify(`保存失败：${r.error}`);
    }
  };

  const submitDraft = async () => {
    const name = draft.name.trim();
    if (!name) { notify("先填个名字"); return; }
    const cfg = draft.kind === "http"
      ? { url: draft.url.trim() }
      : { command: draft.command.trim(), args: draft.args.trim() ? draft.args.trim().split(/\s+/) : [] };
    await save(name, cfg);
    setAdding(false);
    setDraft({ name: "", kind: "stdio", command: "", args: "", url: "" });
  };

  const removeSkill = async (skill: SkillInfo) => {
    if (!skill.removable) return;
    if (!window.confirm(`删除技能「${skill.name}」？此操作不可恢复。`)) return;
    const r = await rt.uninstallSkill(skill.name, skill.file);
    if (r?.ok) {
      notify(`已删除 ${skill.name}`);
      await reload();
    } else {
      notify(`删除失败：${r?.error || "未知错误"}`);
    }
  };

  const submitSkill = async () => {
    if (!skillDraft.name.trim()) { notify("先填技能名（小写字母/数字/连字符）"); return; }
    const r = await rt.skillCreate({ name: skillDraft.name, description: skillDraft.description });
    if (r.ok) {
      notify(`技能已创建：${r.file}。写好内容后输入框敲 / 就能调用。`);
      setSkillAdding(false);
      setSkillDraft({ name: "", description: "" });
      await reload();
    } else {
      notify(`创建失败：${r.error}`);
    }
  };

  return (
    <>
      {/* ── 技能 ── */}
      <div className="panel">
        <div className="panel-head">
          <div><b><Sparkles size={14} /> 技能</b><span>放在 .pi/skills 或 agentDir/skills 下的 SKILL.md，输入框 / 调用</span></div>
          <div className="panel-actions">
            <button className="secondary-button" disabled={busy} onClick={() => void reload()}>
              <RefreshCw size={13} className={busy ? "spin" : ""} /> 重新扫描
            </button>
            <button className="secondary-button" onClick={() => setSkillAdding(!skillAdding)}>
              <Plus size={13} /> 沉淀新技能
            </button>
          </div>
        </div>

        {skillAdding && (
          <div className="mcp-form">
            <div className="mcp-row">
              <label>名称</label>
              <input value={skillDraft.name} placeholder="weekly-report（小写字母/数字/连字符）"
                onChange={(e) => setSkillDraft({ ...skillDraft, name: e.target.value })} />
            </div>
            <div className="mcp-row">
              <label>用途</label>
              <input value={skillDraft.description} placeholder="一句话描述这个技能做什么"
                onChange={(e) => setSkillDraft({ ...skillDraft, description: e.target.value })} />
            </div>
            <div className="mcp-form-actions">
              <button className="secondary-button" onClick={() => setSkillAdding(false)}>取消</button>
              <button className="primary-button" onClick={() => void submitSkill()}>
                <Plus size={13} /> 创建
              </button>
            </div>
          </div>
        )}

        {skills.length === 0 ? (
          <EmptyState
            title="还没有技能"
            hint="技能是一份带 frontmatter 的 SKILL.md，写明用途和步骤。放进去后输入框敲 / 就能调用。"
          />
        ) : (
          <div className="skill-grid">
            {skills.map((s) => {
              const ic = skillIconOf(s.name);
              return (
                <div className="skill-card" key={s.name} title={s.file}>
                  <div className="skill-card-icon" style={{ background: ic.bg, color: ic.fg }}>{ic.char}</div>
                  <div className="skill-card-main">
                    <b>{s.name}</b>
                    <span>{s.description || "（无描述）"}</span>
                    <small className="skill-card-meta">
                      {!s.modelMayInvoke && <em className="skill-card-flag">仅手动调用</em>}
                      <em>输入框 / 调用</em>
                    </small>
                  </div>
                  <div className="skill-card-actions">
                    <button className="icon-button" title={`打开 ${s.file}`} onClick={() => void rt.openPath(s.file)}>
                      <FolderOpen size={13} />
                    </button>
                    {s.removable && (
                      <button className="icon-button danger" title="删除技能" onClick={() => void removeSkill(s)}>
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ── 连接器（MCP） ── */}
      <div className="panel">
        <div className="panel-head">
          <div><b><Plug size={14} /> 连接器（MCP）</b><span>{mcpPath || "agentDir/mcp.json"}</span></div>
          <div className="panel-actions">
            <button className="secondary-button" onClick={() => setAdding(!adding)}>
              <Plus size={13} /> 添加服务器
            </button>
          </div>
        </div>

        {adding && (
          <div className="mcp-form">
            <div className="mcp-row">
              <label>名称</label>
              <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </div>
            <div className="mcp-row">
              <label>类型</label>
              <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as "stdio" | "http" })}>
                <option value="stdio">stdio（本地进程）</option>
                <option value="http">http（远程）</option>
              </select>
            </div>
            {draft.kind === "stdio" ? (
              <>
                <div className="mcp-row">
                  <label>命令</label>
                  <input value={draft.command} placeholder="npx" onChange={(e) => setDraft({ ...draft, command: e.target.value })} />
                </div>
                <div className="mcp-row">
                  <label>参数</label>
                  <input value={draft.args} placeholder="@modelcontextprotocol/server-filesystem ~/docs"
                    onChange={(e) => setDraft({ ...draft, args: e.target.value })} />
                </div>
              </>
            ) : (
              <div className="mcp-row">
                <label>URL</label>
                <input value={draft.url} placeholder="https://mcp.example.com/sse"
                  onChange={(e) => setDraft({ ...draft, url: e.target.value })} />
              </div>
            )}
            <div className="mcp-form-actions">
              <button className="secondary-button" onClick={() => setAdding(false)}>取消</button>
              <button className="primary-button" onClick={() => void submitDraft()}>保存</button>
            </div>
          </div>
        )}

        {servers.length === 0 ? (
          <EmptyState title="没有 MCP 服务器" hint="添加后cortex会在下次会话启动时真实连接它。" />
        ) : (
          <div className="mcp-list">
            {servers.map((s) => (
              <div className={`mcp-item ${s.error ? "bad" : ""}`} key={s.name}>
                <div className="mcp-main">
                  <b>{s.name}</b>
                  <code>{s.target}</code>
                  {s.error && <code className="bad-text">{s.error}</code>}
                </div>
                <div className="mcp-meta">
                  <span className="tag">{s.kind}</span>
                  {s.error
                    ? <span className="tag danger"><AlertDot /> 配置有误</span>
                    : <span className="tag ok"><Check size={11} /> 已配置</span>}
                </div>
                <button className="icon-button danger" title="删除" onClick={() => void save(s.name, null)}>
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function AlertDot() {
  return <span style={{ width: 6, height: 6, borderRadius: 999, background: "currentColor", display: "inline-block" }} />;
}
