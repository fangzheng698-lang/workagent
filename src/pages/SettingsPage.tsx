import { useEffect, useState } from "react";
import { Check, Plus, RefreshCw, ShieldCheck, Brain, Trash2, FolderOpen, Save, Sparkles } from "lucide-react";
import { EmptyState } from "../components";
import type { Runtime } from "../usePiRuntime";

/**
 * 设置页分区 —— 对齐 WorkBuddy 的分组结构：
 *
 *   个人主页   —— 租户身份（租户/会话 ID）、会话工作区、数据目录
 *   通用       —— Runtime 状态、运行统计、证据链入口
 *   外观       —— 侧栏/面板/紧凑模式
 *   快捷键     —— 真实存在的键位（不多写一个假的）
 *   记忆与进化 —— 租户级记忆编辑与注入开关
 *   模型       —— 网关配置、我的模型、可用模型列表
 *   数据管理   —— 证据链、会话、工作区占用（真实统计）
 *   安全中心   —— 信任级别 + 路径守卫真实裁决
 *   应用管理   —— 进程版本信息
 *
 * 分区可以被左下角头像菜单深链（App.tsx 传 initialTab）。
 */
type Tab = "个人主页" | "通用" | "外观" | "快捷键" | "记忆与进化" | "模型" | "数据管理" | "安全中心" | "应用管理";
const TABS: Tab[] = ["个人主页", "通用", "外观", "快捷键", "记忆与进化", "模型", "数据管理", "安全中心", "应用管理"];

/** 快捷键页的数据：只列真实实现的键位，没有的不写。 */
const SHORTCUTS: { keys: string; desc: string }[] = [
  { keys: "Enter", desc: "发送消息" },
  { keys: "Shift + Enter", desc: "输入框内换行" },
  { keys: "Esc", desc: "执行中中止本轮 / 关闭输入框弹层" },
  { keys: "@", desc: "引用工作区文件（输入框前缀）" },
  { keys: "/", desc: "使用技能（输入框前缀）" },
  { keys: "!", desc: "执行 shell（输入框前缀）" },
];

function formatBytes(n: number): string {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export default function SettingsPage({
  rt,
  notify,
  initialTab,
}: {
  rt: Runtime;
  notify: (m: string) => void;
  initialTab?: string;
}) {
  const [tab, setTab] = useState<Tab>(
    (TABS as string[]).includes(initialTab ?? "") ? (initialTab as Tab) : "个人主页",
  );
  /* 头像菜单每次深链都会带来新的 initialTab —— 必须跟着切，否则只有第一次生效 */
  useEffect(() => {
    if ((TABS as string[]).includes(initialTab ?? "")) setTab(initialTab as Tab);
  }, [initialTab]);

  /* ── 模型 ── */
  const [gwBase, setGwBase] = useState(rt.settings?.gateway?.baseUrl ?? "");
  const [gwModel, setGwModel] = useState(rt.settings?.gateway?.model ?? "");
  const [gwProvider, setGwProvider] = useState(rt.settings?.gateway?.providerId ?? "");
  const [gwKey, setGwKey] = useState(rt.settings?.gateway?.apiKey ?? "");
  const [gwBusy, setGwBusy] = useState(false);
  const models = rt.settings?.models ?? [];

  /* ── 记忆与进化 ── */
  const [memContent, setMemContent] = useState<string | null>(null);
  const [memPath, setMemPath] = useState("");
  const [memEnabled, setMemEnabled] = useState(true);
  const [memBusy, setMemBusy] = useState(false);
  /** user 层（USER.md）：关于"人"的稳定偏好，注入优先级高于项目记忆。 */
  const [memUser, setMemUser] = useState<string | null>(null);
  const [memUserPath, setMemUserPath] = useState("");
  /** 自动萃取开关（默认关）。 */
  const [memAuto, setMemAuto] = useState(false);
  const [memExtracting, setMemExtracting] = useState(false);

  /* ── 数据管理：工作区真实统计 ── */
  const [wsStats, setWsStats] = useState<{ root: string; totalBytes: number; totalFiles: number; buckets: { label: string; bytes: number; files: number; cleanable?: boolean }[] } | null>(null);
  useEffect(() => {
    if (tab !== "数据管理") return;
    void (async () => setWsStats(await rt.workspaceStats()))();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  useEffect(() => {
    void (async () => {
      const m = await rt.memory();
      setMemContent(m.content);
      setMemPath(m.path);
      setMemEnabled(m.enabled);
      setMemUser(m.userContent);
      setMemUserPath(m.userPath);
      setMemAuto(m.autoExtract);
    })();
    // 只在进入设置页时拉一次；保存后由本地状态接管
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connText = rt.conn === "ready" ? "已连接" : rt.conn === "error" ? "启动失败" : rt.conn === "unavailable" ? "非 Electron 环境" : "启动中";

  return (
    <section className="content-page" data-page="settings">
      <div className="content-title"><div><h2>设置</h2><p>运行时状态与真实能力边界</p></div></div>

      <div className="settings-layout">
        <div className="settings-menu">
          {TABS.map((x) => (
            <button key={x} className={tab === x ? "active" : ""} onClick={() => setTab(x)}>{x}</button>
          ))}
        </div>

        <div className="settings-panel">
          {tab === "个人主页" && (
            <>
              <h3>个人主页</h3>
              <p className="muted-text">
                这里只读展示当前身份与数据位置。租户身份由启动参数 / 设置文件决定，
                不在此处提供编辑（避免做出改了却不起作用的假开关）。
              </p>
              <div className="setting-row">
                <div><b>当前租户</b><small>同一租户的所有会话共享记忆与隔离边界</small></div>
                <span className={`tag ${rt.settings?.tenantId ? "" : "muted"}`}>{rt.settings?.tenantId || "未设置"}</span>
              </div>
              <div className="setting-row">
                <div><b>会话工作区</b><small>{rt.workspace || "未就绪"}</small></div>
                <span className={`tag ${rt.workspace ? "" : "muted"}`}>{rt.workspace ? "已解析" : "未配置"}</span>
              </div>
              {rt.env && (
                <div className="setting-row">
                  <div><b>数据目录</b><small>设置、记忆等本机数据都在这里</small></div>
                  <button className="secondary-button small" onClick={() => void rt.openPath(rt.env!.userData)}>
                    <FolderOpen size={13} /> 打开
                  </button>
                </div>
              )}
            </>
          )}

          {tab === "通用" && (
            <>
              <h3>通用</h3>
              <div className="setting-row">
                <div><b>Cortex Runtime</b><small>主进程内 createAgentSession + 真实 AgentSession</small></div>
                <span className={`task-status ${rt.conn === "ready" ? "已完成" : rt.conn === "error" ? "失败" : "待审批"}`}>{connText}</span>
              </div>
              <div className="setting-row">
                <div><b>运行统计</b><small>本会话工具调用与上下文占用</small></div>
                <span className="tag">{rt.snapshot?.stats?.toolCalls ?? 0} 次工具调用</span>
              </div>
              {rt.snapshot?.model && (
                <div className="setting-row">
                  <div><b>当前模型</b><small>{rt.snapshot.model.provider}/{rt.snapshot.model.id}</small></div>
                  <span className={`tag ${rt.snapshot.model.hasAuth ? "" : "danger"}`}>
                    {rt.snapshot.model.hasAuth ? "凭据可用" : "无凭据"}
                  </span>
                </div>
              )}
            </>
          )}

          {tab === "外观" && (
            <>
              <h3>外观</h3>
              {!rt.settings ? (
                <EmptyState title="设置不可写" hint="外观偏好要落盘到 userData，浏览器预览下不可用。" />
              ) : (
                <>
                  <div className="setting-row">
                    <div><b>侧边栏默认展开</b><small>写入设置文件，下次启动保持</small></div>
                    <button className={`switch ${rt.settings.ui.navOpen ? "on" : ""}`}
                      onClick={() => void rt.saveSettings({ ui: { ...rt.settings!.ui, navOpen: !rt.settings!.ui.navOpen } })}>
                      {rt.settings.ui.navOpen ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="setting-row">
                    <div><b>执行面板默认展开</b><small>右侧 runtime 面板</small></div>
                    <button className={`switch ${rt.settings.ui.inspectorOpen ? "on" : ""}`}
                      onClick={() => void rt.saveSettings({ ui: { ...rt.settings!.ui, inspectorOpen: !rt.settings!.ui.inspectorOpen } })}>
                      {rt.settings.ui.inspectorOpen ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="setting-row">
                    <div><b>紧凑模式</b><small>工具结果默认折叠，聊天区更窄</small></div>
                    <button className={`switch ${rt.settings.ui.compact ? "on" : ""}`}
                      onClick={() => void rt.saveSettings({ ui: { ...rt.settings!.ui, compact: !rt.settings!.ui.compact } })}>
                      {rt.settings.ui.compact ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                </>
              )}
              <p className="muted-text"><ShieldCheck size={12} /> 主题色沿用 pi-agent-desktop 设计系统，不提供自定义（避免做出改不动的开关）。</p>
            </>
          )}

          {tab === "快捷键" && (
            <>
              <h3>快捷键</h3>
              {SHORTCUTS.map((s) => (
                <div className="setting-row" key={s.keys}>
                  <div><code className="kbd">{s.keys}</code></div>
                  <small style={{ color: "#96a3b8", fontSize: 11 }}>{s.desc}</small>
                </div>
              ))}
              <p className="muted-text">
                以上是当前真实实现的全部键位。自定义键位尚未开放 —— 与其放一个改不动的开关，不如先不做。
              </p>
            </>
          )}

          {tab === "记忆与进化" && (
            <>
              <h3>记忆与进化</h3>
              <p className="muted-text">
                记忆是<strong>租户级</strong>的：同一租户的所有会话共享，每轮对话前自动注入系统提示。
                适合放你的偏好、项目约定、常用路径这类"说一次就该一直记住"的东西。
                文件在 <code>{memPath || "(租户未配置)"}</code>，也可以直接手改。
              </p>
              <div className="setting-row">
                <div><b>自动注入记忆</b><small>关闭后模型看不到记忆内容（文件保留）</small></div>
                <button className={`switch ${memEnabled ? "on" : ""}`}
                  onClick={() => { setMemEnabled(!memEnabled); }}>
                  {memEnabled ? <><Check size={12} /> 开</> : "关"}
                </button>
              </div>
              <div className="field-row">
                <label>记忆内容（Markdown，≤ 16KB，超出部分会被截断）</label>
                <textarea rows={12} value={memContent ?? ""}
                  placeholder={"## 约定\n- 提交信息用中文\n- 测试跑 vitest，不要 jest"}
                  onChange={(e) => setMemContent(e.target.value)} />
              </div>
              <div className="editor-actions">
                <button className="primary-button" disabled={memBusy || memContent === null}
                  onClick={() => void (async () => {
                    setMemBusy(true);
                    const r = await rt.memorySave({ content: memContent ?? "", enabled: memEnabled });
                    setMemBusy(false);
                    notify(r.ok ? "记忆已保存，下一轮对话即生效" : `保存失败：${r.error}`);
                  })()}>
                  <Brain size={14} /> {memBusy ? "保存中…" : "保存记忆"}
                </button>
                <span className="muted-text">改完不用重启：下一轮对话就会带上新记忆。</span>
              </div>

              {/* ── 自动萃取开关 ── */}
              <div className="setting-row">
                <div>
                  <b>自动记忆萃取</b>
                  <small>每轮结束后自动把新事实沉淀进记忆；未配网关时静默跳过（fail-open）</small>
                </div>
                <button className={`switch ${memAuto ? "on" : ""}`}
                  onClick={() => void (async () => {
                    const next = !memAuto;
                    setMemAuto(next);
                    await rt.memoryAuto({ enabled: next });
                    notify(next ? "已开启自动记忆萃取" : "已关闭自动记忆萃取");
                  })()}>
                  {memAuto ? <><Check size={12} /> 开</> : "关"}
                </button>
              </div>

              {/* ── 用户画像层（USER.md） ── */}
              <div className="field-row">
                <label>用户画像（USER.md）—— 关于"你"的稳定偏好，注入优先级高于项目记忆</label>
                <textarea rows={8} value={memUser ?? ""}
                  placeholder={"## 用户画像\n- 用中文回复\n- 提交前必须跑测试"}
                  onChange={(e) => setMemUser(e.target.value)} />
                <span className="muted-text">文件在 <code>{memUserPath || "(租户未配置)"}</code></span>
              </div>
              <div className="editor-actions">
                <button className="primary-button" disabled={memBusy || memUser === null}
                  onClick={() => void (async () => {
                    setMemBusy(true);
                    const r = await rt.memorySaveProfile({ content: memUser ?? "" });
                    setMemBusy(false);
                    notify(r.ok ? "用户画像已保存" : `保存失败：${r.error}`);
                  })()}>
                  <Save size={14} /> {memBusy ? "保存中…" : "保存画像"}
                </button>
                <button className="ghost-button" disabled={memExtracting}
                  onClick={() => void (async () => {
                    setMemExtracting(true);
                    const r = await rt.memoryExtract();
                    // 重新拉取：让编辑器反映真实落盘内容，而不是本地草稿
                    const m = await rt.memory();
                    setMemContent(m.content);
                    setMemUser(m.userContent);
                    setMemExtracting(false);
                    notify(r.applied > 0 ? `萃取完成，新增 ${r.applied} 条` : "这次没有新的可沉淀内容");
                  })()}>
                  <Sparkles size={14} /> {memExtracting ? "萃取中…" : "立即萃取"}
                </button>
              </div>
            </>
          )}

          {tab === "模型" && (
            <>
              <h3>模型</h3>
              <div className="setting-row">
                <div>
                  <b>当前模型</b>
                  <small>{rt.snapshot?.model ? `${rt.snapshot.model.provider}/${rt.snapshot.model.id}` : "未选定"}</small>
                </div>
                <span className={`tag ${rt.snapshot?.model?.hasAuth ? "" : "danger"}`}>
                  {rt.snapshot?.model?.hasAuth ? "凭据可用" : "无凭据"}
                </span>
              </div>

              {/*
                网关自定义表单：之前这一页只有只读状态，模型/网关改不了 ——
                配置的唯一入口是手改 .env.local 再重启整个应用，那不是配置，
                是黑客操作。现在表单写进设置文件（userData，不进 git），
                保存后重启 Runtime 即生效。
              */}
              <div className="gateway-form">
                <b>自定义模型网关（OpenAI 兼容）</b>
                <div className="field-row">
                  <label>Base URL</label>
                  <input value={gwBase} placeholder="https://your-gateway.example.com/api/openai"
                    onChange={(e) => setGwBase(e.target.value)} />
                </div>
                <div className="field-row">
                  <label>API Key</label>
                  <input type="password" value={gwKey} placeholder="sk-…"
                    onChange={(e) => setGwKey(e.target.value)} />
                </div>
                <div className="gateway-grid">
                  <div className="field-row">
                    <label>模型 ID</label>
                    <input value={gwModel} placeholder="deepseek-v4-flash"
                      onChange={(e) => setGwModel(e.target.value)} />
                  </div>
                  <div className="field-row">
                    <label>Provider 标识</label>
                    <input value={gwProvider} placeholder="baizhi"
                      onChange={(e) => setGwProvider(e.target.value)} />
                  </div>
                </div>
                <div className="editor-actions">
                  <button className="primary-button" disabled={gwBusy}
                    onClick={() => void (async () => {
                      if (!gwBase.trim() || !gwKey.trim() || !gwModel.trim() || !gwProvider.trim()) {
                        notify("四项都要填：半截网关配置会让启动走「未配置」分支，更难排查");
                        return;
                      }
                      setGwBusy(true);
                      await rt.saveSettings({
                        gateway: { baseUrl: gwBase.trim(), apiKey: gwKey.trim(), model: gwModel.trim(), providerId: gwProvider.trim() },
                      });
                      const ok = await rt.start();
                      setGwBusy(false);
                      notify(ok ? "网关已生效，Runtime 已用新配置重启" : `重启失败：${rt.error}`);
                    })()}>
                    <RefreshCw size={14} /> {gwBusy ? "重启中…" : "保存并重启 Runtime"}
                  </button>
                  <button className="secondary-button" disabled={gwBusy}
                    onClick={() => void (async () => {
                      if (!gwBase.trim() || !gwKey.trim() || !gwModel.trim() || !gwProvider.trim()) {
                        notify("四项都要填才能保存为可复用模型");
                        return;
                      }
                      const entry = {
                        id: `model-${Date.now()}`,
                        name: gwModel.trim(),
                        baseUrl: gwBase.trim(),
                        apiKey: gwKey.trim(),
                        model: gwModel.trim(),
                        providerId: gwProvider.trim(),
                      };
                      await rt.saveSettings({ models: [...(rt.settings?.models ?? []), entry] });
                      notify(`已保存到「我的模型」：${entry.name}`);
                    })()}>
                    <Plus size={14} /> 保存为我的模型
                  </button>
                </div>
                <p className="muted-text">
                  凭据保存在本机 userData 的设置文件里，不进 git、不随包分发。
                  清空表单保存则回退到 .env.local / 环境变量。模型 ID 必须存在于该
                  Provider 的模型列表（下表），否则启动会显式报错而不是静默回落。
                </p>
              </div>

              <div className="setting-row">
                <div>
                  <b>模型网关</b>
                  <small>{rt.snapshot?.gateway ? `${rt.snapshot.gateway.providerId} @ ${rt.snapshot.gateway.baseUrl}` : "未配置（走 Cortex 自带 provider）"}</small>
                </div>
                <span className={`tag ${rt.snapshot?.gateway ? "" : "muted"}`}>{rt.snapshot?.gateway ? "已钉模型" : "Cortex 自选"}</span>
              </div>

              {/*
                自定义模型库：可存多个端点，一键切换（切换 = 写成 gateway
                并重启 Runtime）。与上面的表单互补 —— 表单是"现在用哪个"，
                这里是"我配过哪些"。
              */}
              <div className="model-lib">
                <div className="model-lib-head">
                  <b>我的模型</b>
                  <span>{models.length} 个</span>
                </div>
                {models.length === 0 ? (
                  <p className="muted-text">
                    还没有保存的模型。填好上面四项后点「保存为我的模型」，以后可一键切换。
                  </p>
                ) : (
                  <div className="model-lib-list">
                    {models.map((m) => {
                      const isCurrent = rt.snapshot?.gateway?.providerId === m.providerId
                        && rt.snapshot?.gateway?.baseUrl === m.baseUrl;
                      return (
                        <div className={`model-lib-row ${isCurrent ? "current" : ""}`} key={m.id}>
                          <div className="model-lib-main">
                            <b>{m.name || m.model}</b>
                            <small>{m.providerId} · {m.model}</small>
                          </div>
                          {isCurrent ? (
                            <span className="tag ok">当前</span>
                          ) : (
                            <button className="secondary-button small"
                              onClick={() => void (async () => {
                                await rt.saveSettings({ gateway: { baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model, providerId: m.providerId } });
                                const ok = await rt.start();
                                notify(ok ? `已切换到 ${m.name || m.model}` : `切换失败：${rt.error}`);
                              })}>
                              切换
                            </button>
                          )}
                          <button className="icon-button danger" title="删除"
                            onClick={() => void (async () => {
                              await rt.saveSettings({ models: models.filter((x) => x.id !== m.id) });
                              notify(`已删除模型：${m.name || m.model}`);
                            })}>
                            <Trash2 size={13} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {rt.models.length === 0 ? (
                <EmptyState title="读不到模型列表" hint="需要 Cortex 就绪；模型的凭据状态由 ModelRegistry 真实探测。" />
              ) : (
                <div className="table-card">
                  <table>
                    <thead><tr><th>Provider</th><th>模型</th><th>上下文</th><th>凭据</th></tr></thead>
                    <tbody>
                      {rt.models.slice(0, 40).map((m) => (
                        <tr key={`${m.provider}/${m.id}`}>
                          <td>{m.provider}</td>
                          <td><b>{m.id}</b></td>
                          <td>{m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : "—"}</td>
                          <td>
                            <span className={m.hasAuth ? "good" : "bad-text"}>{m.hasAuth ? "已配置" : "未配置"}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}

          {tab === "数据管理" && (
            <>
              <h3>数据管理</h3>
              <div className="setting-row">
                <div><b>证据链</b><small>{rt.snapshot?.trace.file || "未落盘"}</small></div>
                <span className={`tag ${rt.snapshot && rt.snapshot.trace.count > 0 ? "" : "muted"}`}>
                  {rt.snapshot ? `${rt.snapshot.trace.count} 条` : "—"}
                </span>
              </div>
              <div className="setting-row">
                <div><b>会话</b><small>当前租户目录下的会话</small></div>
                <span className="tag">{rt.conversations.length} 个</span>
              </div>

              {!wsStats || !wsStats.root ? (
                <EmptyState title="工作区统计不可用" hint="需要 Cortex 就绪后才能统计会话目录占用。" />
              ) : (
                <>
                  <div className="setting-row">
                    <div><b>工作区占用</b><small>{wsStats.root}</small></div>
                    <span className="tag">{formatBytes(wsStats.totalBytes)} · {wsStats.totalFiles} 文件</span>
                  </div>
                  <div className="space-rows" style={{ margin: "4px 0 12px" }}>
                    {wsStats.buckets.map((b) => (
                      <div className="space-row" key={b.label}>
                        <span className={`space-dot ${b.cleanable ? "cleanable" : ""}`} />
                        <span className="space-label">{b.label}</span>
                        <small>{b.files}</small>
                        <b>{formatBytes(b.bytes)}</b>
                      </div>
                    ))}
                  </div>
                  <div className="editor-actions">
                    <button className="secondary-button" onClick={() => void rt.openPath(wsStats.root)}>
                      <FolderOpen size={13} /> 打开工作区目录
                    </button>
                  </div>
                </>
              )}
            </>
          )}

          {tab === "安全中心" && (
            <>
              <h3>安全中心</h3>
              <div className="setting-row">
                <div>
                  <b>信任级别</b>
                  <small>partial = bash / powershell 真阻断；full = 放行</small>
                </div>
                <div className="seg">
                  <button className={rt.trust === "partial" ? "selected" : ""} onClick={() => void rt.setTrust("partial")}>部分信任</button>
                  <button className={rt.trust === "full" ? "selected" : ""} onClick={() => void rt.setTrust("full")}>完全信任</button>
                </div>
              </div>
              <div className="setting-row">
                <div><b>bash 当前行为</b>
                  <small>{rt.snapshot?.bash === "blocked" ? "命令不会执行，理由回给模型" : "命令可执行，可触达本机任意路径"}</small>
                </div>
                <span className={`tag ${rt.snapshot?.bash === "blocked" ? "" : "danger"}`}>
                  {rt.snapshot?.bash === "blocked" ? "已阻断" : "未隔离"}
                </span>
              </div>
              <p className="muted-text">
                为什么不做"每次命令弹窗确认"：Cortex 的 <code>tool_call</code> hook 是同步返回，
                无法 await 用户决定。发通知但照常执行 = 假审批，比没有审批更危险。
                所以按信任级别真的阻断，并把理由交给模型让它改用文件工具。
              </p>
              <div className="setting-row">
                <div><b>文件写入</b><small>任何信任级别下都受会话目录约束</small></div>
                <span className="task-status 已完成">始终隔离</span>
              </div>

              <h3 style={{ marginTop: 22 }}>路径守卫自检</h3>
              <p className="muted-text">
                下面是本次运行对这几条路径真实调用 <code>decidePath()</code> 的结果 —— 换会话或换工作区，结果会跟着变。
              </p>
              {rt.guard.length === 0 ? (
                <EmptyState title="未取到守卫结果" hint="需要 Cortex 就绪。" />
              ) : (
                <div className="guard-list">
                  {rt.guard.map((g, i) => (
                    <div className={`guard-row ${g.kind}`} key={`${g.tool}-${i}`}>
                      <span className="guard-tool">{g.tool}</span>
                      <code className="guard-input">{g.input}</code>
                      <span className={`guard-kind ${g.kind}`}>
                        {g.kind === "block" ? "拦截" : g.kind === "rewrite" ? "改写" : "放行"}
                      </span>
                      <span className="guard-note">{g.kind === "block" ? g.reason : (g.path ?? "")}</span>
                    </div>
                  ))}
                </div>
              )}
              <div className="setting-row" style={{ marginTop: 12 }}>
                <div><b>bash 沙箱 gRPC</b><small>sandbox 链路可用，但宿主与容器卷不是同一块盘</small></div>
                <span className="task-status 失败">未接入</span>
              </div>
              <p className="muted-text">
                未接入就是未接入：在统一挂载之前，bash 只能靠"部分信任下阻断"这一条硬规则兜底。
              </p>
            </>
          )}

          {tab === "应用管理" && (
            <>
              <h3>应用管理</h3>
              {!rt.env ? (
                <EmptyState title="读不到进程信息" hint="需要 Electron 主进程提供。" />
              ) : (
                <>
                  <div className="setting-row"><div><b>应用版本</b><small>Cerebro Desktop</small></div><span>{rt.env.appVersion}</span></div>
                  <div className="setting-row"><div><b>Electron</b><small>需 ≥ 37（内置 Node ≥ 22.19，Pi SDK 硬要求）</small></div><span>{rt.env.electron}</span></div>
                  <div className="setting-row"><div><b>Node</b><small>进程真实版本</small></div><span>{rt.env.node}</span></div>
                  <div className="setting-row"><div><b>Chromium</b><small>渲染进程</small></div><span>{rt.env.chrome}</span></div>
                  <div className="setting-row"><div><b>平台</b><small>platform/arch</small></div><span>{rt.env.platform}</span></div>
                  <div className="setting-row"><div><b>userData</b><small>设置文件位置</small></div><code>{rt.env.userData}</code></div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
