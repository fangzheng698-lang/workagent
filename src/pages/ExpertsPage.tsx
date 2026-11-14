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
import { useEffect, useMemo, useState } from "react";
import {
  Check, ChevronRight, FolderInput, FolderOpen, Pencil, Play, Plus, RefreshCw, Save, Search, ShieldAlert,
  Sparkles, Trash2, Wrench, X, Bot, Plug, Users, Zap, MessageSquarePlus,
} from "lucide-react";
import type { AgentPreset, McpServerInfo, SkillInfo } from "../bridge";
import { TOOLS } from "../data";
import { EmptyState, ToolIcon } from "../components";
import InstallPanel from "./InstallPanel";
import type { Runtime } from "../usePiRuntime";

type Tab = "专家" | "工具" | "技能";

export default function ExpertsPage({ rt, notify, onOpenExpertChat }: {
  rt: Runtime;
  notify: (m: string) => void;
  /** 召唤专家：开一条干净的新会话（可选带第一句示例问题）。由 App 负责切回对话页。 */
  onOpenExpertChat: (preset: AgentPreset, firstMessage?: string) => void;
}) {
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

      {tab === "专家" && <ExpertsTab rt={rt} notify={notify} onOpenExpertChat={onOpenExpertChat} />}
      {tab === "工具" && <ToolsTab rt={rt} notify={notify} />}
      {tab === "技能" && <SkillsTab rt={rt} notify={notify} />}
    </section>
  );
}

/* ════════════════════ 专家 tab ════════════════════ */

/*
 * 专家 tab —— 布局对齐 WorkBuddy 专家市场：
 *   顶行「专家 / 专家团」页签 + 右侧排序；分类筛选行；双列卡片。
 *   点卡片开详情弹层（描述、技能标签、统计、示例问题）。
 *
 * 数据真实性：卡片与详情全部来自 settings.agents（真实生效的预设）；
 * 技能标签 = 预设 domains 的展示名；使用量 = conversationAgents 里
 * 绑定过该专家的会话数（本机真实统计），不编造下载量。
 */
const DOMAIN_LABEL: Record<string, string> = {
  general: "通用",
  coding: "编码工程",
  pentest: "渗透测试",
  ctf: "CTF 竞赛",
  bid: "投标方案",
  office: "文档办公",
  content: "内容创作",
  growth: "增长营销",
  data: "数据分析",
  im: "IM 协作",
};

/** 分类顺序与 WorkBuddy 对齐：全部在最前，其余按枚举序。 */
const CATEGORY_ORDER = ["coding", "bid", "office", "content", "data", "pentest", "ctf", "growth", "im", "general"];

type View = "experts" | "team";

function ExpertsTab({ rt, notify, onOpenExpertChat }: {
  rt: Runtime;
  notify: (m: string) => void;
  onOpenExpertChat: (preset: AgentPreset, firstMessage?: string) => void;
}) {
  const presets = rt.settings?.agents ?? [];
  const [view, setView] = useState<View>("experts");
  const [category, setCategory] = useState<string>("all");
  const [detail, setDetail] = useState<AgentPreset | null>(null);
  const [creating, setCreating] = useState(false);
  /* 专家巡检：扫本机 ~/.qclaw/agents 下未导入的专家 */
  const [scanOpen, setScanOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<import("../bridge").CerebroBridge["expertsScan"] extends (...a: never[]) => Promise<infer R> ? R | null : null>(null);
  const [importing, setImporting] = useState("");

  const runScan = async () => {
    setScanOpen(true);
    setScanning(true);
    try {
      const r = await window.cerebro?.expertsScan?.();
      setScanResult(r ?? null);
    } finally {
      setScanning(false);
    }
  };

  const importExpert = async (dir: string, name: string) => {
    setImporting(dir);
    try {
      const r = await window.cerebro?.expertsImport?.(dir);
      if (r?.ok) {
        notify(`已导入「${name}」——在专家列表里可召唤或编入专家团`);
        /* 重拉设置让新预设立刻出现在市场 */
        await rt.saveSettings({} as never);
        await runScan();
      } else {
        notify(`导入失败：${r?.error ?? "未知"}`);
      }
    } finally {
      setImporting("");
    }
  };
  /* 编辑态沿用旧的表单（专家团与单个专家共用同一份编辑器） */
  const [draft, setDraft] = useState<AgentPreset | null>(null);

  /** 每个专家被多少会话绑定过（本机真实使用量）。 */
  const usage = useMemo(() => {
    const bind = rt.settings?.conversationAgents ?? {};
    const n: Record<string, number> = {};
    for (const id of Object.values(bind)) n[id] = (n[id] ?? 0) + 1;
    return n;
  }, [rt.settings]);

  /**
   * 分类 = 出厂域（出现过的）+ 用户自建域（customDomains 全量）。
   * 自建域即使还没专家引用也显示——空分类提示"点新建专家"比消失更友好。
   */
  const categories = useMemo(() => {
    const seen = new Set<string>();
    for (const p of presets) for (const d of p.domains ?? []) seen.add(d);
    for (const d of rt.settings?.customDomains ?? []) seen.add(d);
    const customFirst = rt.settings?.customDomains ?? [];
    return [...seen].sort((a, b) => {
      const ia = CATEGORY_ORDER.indexOf(a), ib = CATEGORY_ORDER.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      // 都不在出厂序里（自定义域）：按 customDomains 声明序
      return customFirst.indexOf(a) - customFirst.indexOf(b);
    });
  }, [presets, rt.settings]);

  /** 新建自定义业务域（settings.customDomains 落盘）。 */
  const addCustomDomain = async (name: string) => {
    const d = name.trim();
    if (!d || !rt.settings) return;
    if ((rt.settings.customDomains ?? []).includes(d) || d in DOMAIN_LABEL) { notify(`域「${d}」已存在`); return; }
    await rt.saveSettings({ customDomains: [...(rt.settings.customDomains ?? []), d] });
    notify(`已新增业务域「${d}」`);
  };
  /**
   * 删除自定义业务域。
   *
   * 专家**跟着回落**而不是跟着消失：domain 只是被裁掉的分类标签，
   * 专家本体（工具/画像/信任）不动。一个专家若因此一个域都不剩，
   * 回落到默认域 coding —— 任何专家都必须挂在某个分类下可被找到，
   * "悬空专家"在筛选里会凭空蒸发。
   */
  const removeCustomDomain = async (d: string) => {
    if (!rt.settings) return;
    await rt.saveSettings({
      customDomains: (rt.settings.customDomains ?? []).filter((x) => x !== d),
      agents: rt.settings.agents.map((a) => {
        const rest = (a.domains ?? []).filter((x) => x !== d);
        return { ...a, domains: rest.length > 0 ? rest : ["coding"] };
      }),
    } as never);
    if (category === d) setCategory("all");
    notify(`已删除业务域「${d}」，其中专家已回落到「编码工程」`);
  };
  /** [新建域] 输入态。 */
  const [domainAdding, setDomainAdding] = useState(false);
  const [domainDraft, setDomainDraft] = useState("");

  const shown = useMemo(() => {
    let list = presets;
    if (category !== "all") list = list.filter((p) => (p.domains ?? []).includes(category));
    return list;
  }, [presets, category]);

  const startEdit = (p: AgentPreset) => {
    setDraft({ ...p, tools: [...p.tools] } as AgentPreset & { domains?: string[] });
  };

  const startCreate = () => {
    const p = {
      id: `custom-${Date.now()}`,
      name: "新专家",
      desc: "",
      tools: ["read", "write", "edit", "ls", "grep", "find"],
      trust: "partial" as const,
      persona: "",
      builtIn: false,
      tone: "blue" as const,
      domains: ["coding"],
    };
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
    setDraft(null);
  };

  /**
   * 删除专家。唯一的例外是 Cortex 编码（id=coding）：它是所有专家的
   * 底座（applyPreset 的 BASE_IDENTITY、启动缺省、绑定回落都指向它），
   * 删掉它整条专家链路失去锚点 —— 永不可删，UI 上也不给入口。
   */
  const removePreset = async (p: AgentPreset) => {
    if (!rt.settings) return;
    if (p.id === "coding") { notify("Cortex 编码是底座专家，不可删除"); return; }
    const next = rt.settings.agents.filter((a) => a.id !== p.id);
    await rt.saveSettings({ agents: next });
    notify(`已删除：${p.name}`);
  };

  /**
   * 召唤 = 用这位专家开一条**全新的干净会话**。
   *
   * 以前这里走 applyPreset，只把专家挂到当前会话上，历史消息原封不动
   * 留在画面里 —— 人以为进了新会话，其实是旧会话换了个身份，于是
   * 「召唤了专家会话，却把历史会话带了进来」。
   * 示例问题作为新会话的第一句一起发，不再追加到旧会话末尾。
   */
  const startExpertChat = (p: AgentPreset, firstMessage?: string) => {
    void onOpenExpertChat(p, firstMessage);
    setDetail(null);
  };

  /* 示例问题：从 persona 提炼「做什么」。没有就给通用引导。 */
  const examplesOf = (p: AgentPreset): string[] => {
    const first = (p.persona || p.desc || "").split(/[。；;\n]/).map((s) => s.trim()).filter(Boolean);
    const picks = first
      .filter((s) => s.length >= 6 && !/^(你是|你处于|三条铁律|铁律|风格|专长)/.test(s))
      .slice(0, 3)
      .map((s) => `帮我${s.slice(0, 40)}`);
    if (picks.length) return picks;
    return [
      `介绍一下你能帮我做什么（你是：${p.name}）`,
      p.desc ? `围绕「${p.desc.slice(0, 24)}」给我一个可执行的方案` : "列出你擅长处理的三类任务并给示例",
    ];
  };


  return (
    <>
      {/* ── 顶行：专家 / 专家团 + 排序 ── */}
      <div className="mkt-head">
        <div className="mkt-tabs">
          <button className={view === "experts" ? "active" : ""} onClick={() => setView("experts")}>专家</button>
          <button className={view === "team" ? "active" : ""} onClick={() => setView("team")}>专家团</button>
        </div>
        <div className="mkt-actions">
          {view === "experts" ? (
            <>
              <button className="secondary-button" onClick={() => void runScan()} title="扫描本机目录，发现还没导入的专家">
                <Search size={13} /> 巡检
              </button>
              <button className="secondary-button" onClick={startCreate} disabled={!rt.settings}>
                <Plus size={13} /> 新建专家
              </button>
            </>
          ) : (
            <button className="secondary-button" onClick={() => setCreating(!creating)}>
              <Plus size={13} /> {creating ? "收起表单" : "组建专家团"}
            </button>
          )}
        </div>
      </div>

      {view === "experts" ? (
        <>
          {/* ── 分类筛选 ── */}
          <div className="mkt-cats">
            <button className={`mkt-cat ${category === "all" ? "active" : ""}`} onClick={() => setCategory("all")}>全部</button>
            {categories.map((d) => {
              const custom = (rt.settings?.customDomains ?? []).includes(d);
              return (
                <span key={d} className="mkt-cat-wrap">
                  <button className={`mkt-cat ${category === d ? "active" : ""}`} onClick={() => setCategory(d)}>
                    {DOMAIN_LABEL[d] ?? d}
                  </button>
                  {custom && (
                    <button className="mkt-cat-del" title={`删除业务域「${d}」`} onClick={() => void removeCustomDomain(d)}>×</button>
                  )}
                </span>
              );
            })}
            {domainAdding ? (
              /*
               * 内联新建业务域：整条做成与分类标签同规格的胶囊，
               * 输入框无边框只有浅底，确定用主色小胶囊，取消是纯文字 ——
               * 不再出现原生黑边框控件（用户反馈：跟页面不搭）。
               */
              <span className="mkt-cat-add">
                <input
                  autoFocus
                  className="mkt-cat-input"
                  value={domainDraft}
                  placeholder="业务域名称"
                  maxLength={12}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { void addCustomDomain(domainDraft); setDomainAdding(false); setDomainDraft(""); }
                    if (e.key === "Escape") { setDomainAdding(false); setDomainDraft(""); }
                  }}
                  onChange={(e) => setDomainDraft(e.target.value)}
                />
                <button className="mkt-cat-ok" onClick={() => { void addCustomDomain(domainDraft); setDomainAdding(false); setDomainDraft(""); }}>确定</button>
                <button className="mkt-cat-cancel" onClick={() => { setDomainAdding(false); setDomainDraft(""); }}>取消</button>
              </span>
            ) : (
              <button className="mkt-cat mkt-cat-new" title="新建自定义业务域（专家与技能都可归入）" onClick={() => setDomainAdding(true)}>
                <Plus size={11} /> 业务域
              </button>
            )}
          </div>

          {!rt.settings ? (
            <EmptyState title="设置未加载" hint="专家配置需要主进程持久化，当前不在 Electron 窗口中。" />
          ) : shown.length === 0 ? (
            <EmptyState title="这个分类还没有专家" hint="点右上「新建专家」，或换一个分类看看。" />
          ) : (
            <div className="mkt-grid">
              {shown.map((p) => {
                const isActive = rt.activePresetId === p.id;
                const tags = (p.domains ?? []).map((d) => DOMAIN_LABEL[d] ?? d).slice(0, 3);
                const used = usage[p.id] ?? 0;
                return (
                  <article className={`mkt-card ${isActive ? "selected" : ""}`} key={p.id} onClick={() => setDetail(p)}>
                    <div className="mkt-card-head">
                      <div className={`agent-icon ${p.tone}`}><Bot size={19} /></div>
                      <div className="mkt-card-id">
                        <h3>
                          {p.name}
                          {isActive && <span className="mkt-inuse">使用中</span>}
                        </h3>
                        <p>{p.desc || "（还没有简介）"}</p>
                      </div>
                    </div>
                    <div className="mkt-card-tags">
                      {tags.length ? tags.map((t) => <span key={t}>{t}</span>) : <span className="muted">未标技能域</span>}
                      {(p.ownedSkills ?? []).slice(0, 3).map((name) => <span key={name}>{name}</span>)}
                      {(p.ownedSkills ?? []).length > 3 && <span className="muted">+{p.ownedSkills!.length - 3}</span>}
                    </div>
                    <div className="mkt-card-foot">
                      <span title="本机绑定过该专家的会话数">
                        <Zap size={11} /> {used > 0 ? `${used} 次使用` : "暂未使用"}
                      </span>
                      <span className="mkt-card-ops">
                        <button className="icon-button" title="编辑" onClick={(e) => { e.stopPropagation(); startEdit(p); }}><Pencil size={13} /></button>
                        {p.id !== "coding" && (
                          <button className="icon-button danger" title="删除" onClick={(e) => { e.stopPropagation(); void removePreset(p); }}><Trash2 size={13} /></button>
                        )}
                      </span>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <ExpertTeams rt={rt} notify={notify} onPickExpert={setDetail} creating={creating} setCreating={setCreating} />
      )}

      {/* ── 专家巡检弹层 ── */}
      {scanOpen && (
        <>
          <div className="menu-backdrop conv-menu-backdrop" onClick={() => setScanOpen(false)} />
          <div className="mkt-detail" role="dialog" aria-label="专家巡检">
            <button className="icon-button mkt-detail-close" onClick={() => setScanOpen(false)}><X size={16} /></button>
            <div className="mkt-detail-head">
              <div className="agent-icon big violet"><Users size={24} /></div>
              <div>
                <h3>本机专家巡检</h3>
                <small className="muted-text">
                  {scanResult ? `扫描 ${scanResult.root} · ${new Date(scanResult.scannedAt).toLocaleTimeString()}` : "正在扫描…"}
                </small>
              </div>
            </div>
            {scanning ? (
              <p className="muted-text">扫描中…</p>
            ) : !scanResult || scanResult.experts.length === 0 ? (
              <p className="muted-text">本机目录里没有发现带画像的专家（~/.qclaw/agents/*/IDENTITY.md）。</p>
            ) : (
              <div className="mkt-detail-section">
                <b><Sparkles size={13} /> 发现 {scanResult.experts.length} 个专家画像</b>
                {scanResult.experts.map((e) => (
                  <div key={e.dir} className="scan-row">
                    <span className="scan-emoji">{e.emoji || "🤖"}</span>
                    <div className="scan-main">
                      <b>{e.name}{e.imported && <span className="scan-in">已导入</span>}</b>
                      <small>{e.desc || e.dir}{e.matchedPresetId ? ` · 对应「${e.matchedPresetId}」` : ""}</small>
                      <small className="scan-path">{e.absPath}</small>
                    </div>
                    {!e.imported && (
                      <button className="mkt-summon" disabled={importing === e.dir} onClick={() => void importExpert(e.dir, e.name)}>
                        {importing === e.dir ? "导入中…" : "导入"}
                      </button>
                    )}
                  </div>
                ))}
                <small className="muted-text">导入 = 把画像复制成 Cortex 预设（源目录只读不动）。导入后可在专家团里编入接力。</small>
              </div>
            )}
          </div>
        </>
      )}

      {/* ── 详情弹层（WorkBuddy 同款结构） ── */}
      {detail && (
        <>
          <div className="menu-backdrop conv-menu-backdrop" onClick={() => setDetail(null)} />
          <div className="mkt-detail" role="dialog" aria-label={`${detail.name} 详情`}>
            <button className="icon-button mkt-detail-close" onClick={() => setDetail(null)}><X size={16} /></button>
            <div className="mkt-detail-head">
              <div className={`agent-icon big ${detail.tone}`}><Bot size={26} /></div>
              <div>
                <h3>{detail.name}<span className="mkt-detail-sub">{detail.builtIn ? "内置" : "自定义"}</span></h3>
                <button className="mkt-summon" title="用这位专家开一条全新的会话，不带任何历史"
                  onClick={() => startExpertChat(detail)}>
                  <Zap size={13} /> 召唤到新会话
                </button>
              </div>
            </div>
            <p className="mkt-detail-desc">{detail.desc || detail.persona.slice(0, 80) || "（还没有描述）"}</p>
            <div className="mkt-card-tags">
              {(detail.domains ?? []).map((d) => <span key={d}>{DOMAIN_LABEL[d] ?? d}</span>)}
              <span>{detail.trust === "full" ? "完全信任" : "部分信任"}</span>
              <span>{detail.tools.length} 个工具</span>
              {(detail.ownedSkills ?? []).length > 0 && <span>{detail.ownedSkills!.length} 个自有技能</span>}
            </div>
            <div className="mkt-detail-stats">
              <div><b>{usage[detail.id] ?? 0}</b><small>本机使用</small></div>
              <div><b>{detail.tools.length}</b><small>工具</small></div>
              <div><b>{(detail.ownedSkills ?? []).length}</b><small>自有技能</small></div>
            </div>
            {(detail.ownedSkills ?? []).length > 0 && (
              <div className="mkt-detail-section">
                <b><Sparkles size={13} /> 跟着这个专家的技能</b>
                <div className="mkt-card-tags">
                  {(detail.ownedSkills ?? []).map((name) => <span key={name}>{name}</span>)}
                </div>
                <small className="muted-text">任务里新沉淀的技能会挂在这里，并立刻出现，不用重新扫描。</small>
              </div>
            )}
            <div className="mkt-detail-section">
              <b><Sparkles size={13} /> 专家帮你做</b>
              {examplesOf(detail).map((ex) => (
                <button key={ex} className="mkt-example" onClick={() => startExpertChat(detail, ex)}>
                  <span>“{ex}”</span>
                  <MessageSquarePlus size={14} />
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      {/* 编辑表单（沿用原字段：名称/简介/信任/工具/画像/技能域） */}
      {draft && (
        <div className="preset-editor">
          <div className="phead">
            编辑专家
            <button className="icon-button" onClick={() => setDraft(null)}><X size={15} /></button>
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
            <label>技能域（卡片标签与技能过滤都来自这里；可多选，第一个是记忆主域）</label>
            <div className="tool-picker">
              {[
                ...CATEGORY_ORDER,
                ...(rt.settings?.customDomains ?? []).filter((d) => !CATEGORY_ORDER.includes(d as never)),
              ].map((d) => {
                const on = (draft.domains ?? []).includes(d);
                return (
                  <button key={d} className={`tool-pick ${on ? "on" : ""}`}
                    onClick={() => setDraft({
                      ...draft,
                      domains: on ? (draft.domains ?? []).filter((x) => x !== d) : [...(draft.domains ?? []), d],
                    })}>
                    {on ? <Check size={12} /> : null}{DOMAIN_LABEL[d] ?? d}
                  </button>
                );
              })}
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
            <button className="secondary-button" onClick={async () => { await saveDraft(); if (draft) startExpertChat(draft); }}>
              保存并召唤
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/* ════════════════════ 专家团 ════════════════════ */
/*
 * 专家团 = 多个专家按顺序接力。触发时依次给团内每个专家
 * applyPreset + 把任务 prompt 发进去，上一棒的输出留在会话里，
 * 下一棒看得见 —— 真实的多专家接力，不是并行的假象。
 *
 * 数据存 settings.expertTeams（渲染层经 saveSettings 持久化）。
 * 成员引用 preset.id；预设被删时成员显示「已移除」。
 */
interface ExpertTeamDef {
  id: string;
  name: string;
  desc: string;
  members: string[];
  createdAt: string;
}

function ExpertTeams({ rt, notify, onPickExpert, creating, setCreating }: {
  rt: Runtime;
  notify: (m: string) => void;
  onPickExpert: (p: AgentPreset) => void;
  creating: boolean;
  setCreating: (v: boolean) => void;
}) {
  const presets = rt.settings?.agents ?? [];
  const byId = useMemo(() => new Map(presets.map((p) => [p.id, p])), [presets]);
  const teams = useMemo<ExpertTeamDef[]>(
    () => (Array.isArray(rt.settings?.expertTeams) ? rt.settings!.expertTeams : []),
    [rt.settings],
  );
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [taskOpen, setTaskOpen] = useState<ExpertTeamDef | null>(null);
  const [task, setTask] = useState("");
  const [running, setRunning] = useState<string | null>(null);

  const saveTeams = async (next: ExpertTeamDef[]) => {
    await rt.saveSettings({ expertTeams: next } as never);
  };

  const create = async () => {
    if (!name.trim()) { notify("先给专家团起个名字"); return; }
    if (members.length < 2) { notify("专家团至少要 2 名成员"); return; }
    const team: ExpertTeamDef = {
      id: `team-${Date.now()}`,
      name: name.trim(),
      desc: desc.trim(),
      members: [...members],
      createdAt: new Date().toISOString(),
    };
    await saveTeams([...teams, team]);
    notify(`专家团已创建：${team.name}（${team.members.length} 名成员）`);
    setCreating(false);
    setName("");
    setDesc("");
    setMembers([]);
  };

  const removeTeam = async (t: ExpertTeamDef) => {
    await saveTeams(teams.filter((x) => x.id !== t.id));
    notify(`已解散：${t.name}`);
  };

  /**
   * 跑一个团：依次召唤每个成员并发同一份任务。
   * 上一棒回答已经在会话里，下一棒天然看得到 —— 接力而不是各说各话。
   * 每棒之间等本轮对话结束（send 的 Promise 在 blocks 收敛后返回），
   * 避免两棒并发抢同一个会话。
   */
  const runTeam = async (t: ExpertTeamDef) => {
    if (!task.trim()) { notify("先写要交给专家团的任务"); return; }
    setRunning(t.id);
    try {
      for (let i = 0; i < t.members.length; i += 1) {
        const p = byId.get(t.members[i]);
        if (!p) continue;
        const r = await rt.applyPreset(p);
        if (!r.ok) { notify(`第 ${i + 1} 棒「${p.name}」召唤失败：${r.error}`); return; }
        const text = i === 0
          ? `【专家团任务 · 你是第 1 棒（共 ${t.members.length} 棒）】${task.trim()}`
          : `【专家团接力 · 你是第 ${i + 1} 棒（共 ${t.members.length} 棒），请在前一位的基础上继续完善】（原任务：${task.trim()}）`;
        await rt.send(text);
      }
      notify(`专家团「${t.name}」已跑完 ${t.members.length} 棒`);
      setTaskOpen(null);
      setTask("");
    } finally {
      setRunning(null);
    }
  };

  return (
    <>
      {creating && (
        <div className="mkt-team-form">
          <div className="field-row">
            <label>团名</label>
            <input value={name} placeholder="如：标书梦之队（方案 + 投标 + 文档）" onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field-row">
            <label>一句话介绍</label>
            <input value={desc} placeholder="这个团适合干什么" onChange={(e) => setDesc(e.target.value)} />
          </div>
          <div className="field-row">
            <label>成员（按接力顺序点击，≥2 名）</label>
            <div className="tool-picker">
              {presets.map((p) => {
                const on = members.includes(p.id);
                return (
                  <button key={p.id} className={`tool-pick ${on ? "on" : ""}`}
                    onClick={() => setMembers((prev) => on ? prev.filter((x) => x !== p.id) : [...prev, p.id])}>
                    {on ? <Check size={12} /> : null}{p.name}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="editor-actions">
            <button className="primary-button" onClick={() => void create()}>创建专家团</button>
          </div>
        </div>
      )}

      {teams.length === 0 && !creating ? (
        <EmptyState title="还没有专家团" hint="把两三个专家按接力顺序组成一团，一个任务多人协作完成。" />
      ) : (
        <div className="mkt-grid">
          {teams.map((t) => (
            <article className="mkt-card" key={t.id}>
              <div className="mkt-card-head">
                <div className="agent-icon violet"><Users size={19} /></div>
                <div className="mkt-card-id">
                  <h3>{t.name}</h3>
                  <p>{t.desc || `${t.members.length} 名专家接力`}</p>
                </div>
              </div>
              <div className="mkt-card-tags">
                {t.members.map((m, i) => {
                  const p = byId.get(m);
                  return (
                    <span key={`${m}-${i}`} title={p?.desc}>
                      {i + 1}. {p ? p.name : "已移除"}
                    </span>
                  );
                })}
              </div>
              <div className="mkt-card-foot">
                <span>{t.members.length} 名成员</span>
                <span className="mkt-card-ops">
                  <button className="mkt-run" disabled={running === t.id || t.members.length === 0}
                    onClick={() => setTaskOpen(t)}>
                    <Play size={11} /> {running === t.id ? "执行中…" : "交给专家团"}
                  </button>
                  <button className="icon-button danger" title="解散" onClick={() => void removeTeam(t)}>
                    <Trash2 size={13} />
                  </button>
                </span>
              </div>
            </article>
          ))}
        </div>
      )}

      {/* 任务弹层 */}
      {taskOpen && (
        <>
          <div className="menu-backdrop conv-menu-backdrop" onClick={() => setTaskOpen(null)} />
          <div className="mkt-detail" role="dialog" aria-label="交给专家团">
            <button className="icon-button mkt-detail-close" onClick={() => setTaskOpen(null)}><X size={16} /></button>
            <div className="mkt-detail-head">
              <div className="agent-icon big violet"><Users size={24} /></div>
              <div><h3>{taskOpen.name}</h3></div>
            </div>
            <div className="mkt-card-tags">
              {taskOpen.members.map((m, i) => {
                const p = byId.get(m);
                return (
                  <button key={`${m}-t-${i}`} className="mkt-member-chip"
                    onClick={() => { const hit = p; if (hit) { setTaskOpen(null); onPickExpert(hit); } }}>
                    {i + 1}. {p ? p.name : "已移除"}
                  </button>
                );
              })}
            </div>
            <div className="mkt-detail-section">
              <b><Sparkles size={13} /> 任务（每个成员都会接力处理）</b>
              <textarea
                rows={4}
                value={task}
                placeholder="描述任务：目标、约束、验收。写清楚一点，接力效果更好。"
                onChange={(e) => setTask(e.target.value)}
              />
            </div>
            <div className="mkt-detail-section" style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <button className="secondary-button" onClick={() => setTaskOpen(null)}>取消</button>
              <button className="mkt-summon" disabled={running === taskOpen.id} onClick={() => void runTeam(taskOpen)}>
                <Play size={13} /> {running === taskOpen.id ? "执行中…" : "开始接力"}
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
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
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [skillAdding, setSkillAdding] = useState(false);
  const [skillDraft, setSkillDraft] = useState({ name: "", description: "" });
  /** 正在"移到域"的技能名（卡片上展开域选择器）。 */
  const [moving, setMoving] = useState<string | null>(null);

  const reload = async () => {
    setBusy(true);
    setSkills(await rt.skills());
    setBusy(false);
  };

  /**
   * 技能移到业务域：写 settings.userSkillDomainIndex（用户覆盖层）。
   * 优先级：frontmatter domain: > 本索引 > 出厂索引 > general——
   * frontmatter 已声明域的技能，用户覆盖仍能赢（merge 顺序里用户在后）。
   * 域名按显示名原样存（与 preset.domains / customDomains 同一命名空间）。
   */
  const moveSkillToDomain = async (skill: SkillInfo, domain: string) => {
    if (!rt.settings) return;
    await rt.saveSettings({
      userSkillDomainIndex: { ...(rt.settings.userSkillDomainIndex ?? {}), [skill.name]: domain },
    });
    notify(`「${skill.name}」已移入「${domain}」域`);
    setMoving(null);
  };

  // 初次加载。之后专家成长事件会改 settings，这里跟着刷新，不用等用户点重新扫描。
  const ownedKey = (rt.settings?.agents ?? []).map((a) => (a.ownedSkills ?? []).join(",")).join("|");
  useEffect(() => { void reload(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [ownedKey]);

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
                    <button className="icon-button" title="移到业务域" onClick={() => setMoving(moving === s.name ? null : s.name)}>
                      <FolderInput size={13} />
                    </button>
                    <button className="icon-button" title={`打开 ${s.file}`} onClick={() => void rt.openPath(s.file)}>
                      <FolderOpen size={13} />
                    </button>
                    {s.removable && (
                      <button className="icon-button danger" title="删除技能" onClick={() => void removeSkill(s)}>
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                  {moving === s.name && (
                    <div className="skill-card-move">
                      <small>移到业务域：</small>
                      <div className="tool-picker">
                        {[...(rt.settings?.customDomains ?? []), ...Object.values(DOMAIN_LABEL)].map((d) => (
                          <button key={d} className="tool-pick" onClick={() => void moveSkillToDomain(s, d)}>
                            {d}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

    </>
  );
}

function AlertDot() {
  return <span style={{ width: 6, height: 6, borderRadius: 999, background: "currentColor", display: "inline-block" }} />;
}