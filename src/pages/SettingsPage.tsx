import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Plus, RefreshCw, ShieldCheck, Brain, Trash2, FolderOpen, Save, Sparkles, Download, Eraser, Link2, Pencil, Loader2, Eye, EyeOff, Square } from "lucide-react";
import { EmptyState } from "../components";
import type { Runtime } from "../usePiRuntime";
import { DENSITY_META } from "../density";
import {
  applyFontSize, FONT_SIZE_LEVELS, readFontSizeLevel, type FontSizeLevel,
} from "../font-size";
import {
  DARK_QUERY, readThemeMode, resolveTheme, setThemeMode, THEME_LABEL, THEME_MODES,
  type ThemeMode,
} from "../theme";
import type {
  AccountSummary, EgressRouteView, PanelView, PluginStatusItem, ProactiveCompactInfo, SecurityRuleView,
} from "../bridge";

/**
 * 设置页分区 —— 对齐 WorkBuddy 的分组结构：
 *
 *   个人主页   —— 本机账户：改名 / 改密码 / 锁定切换 / 移除（ADR-0016）
 *   通用       —— Runtime 状态、运行统计、证据链入口
 *   外观       —— 侧栏/面板/紧凑模式
 *   快捷键     —— 真实存在的键位（不多写一个假的）
 *   记忆与进化 —— 用户级记忆编辑与注入开关
 *   模型       —— 网关配置、我的模型、可用模型列表
 *   数据管理   —— 证据链、会话、工作区占用（真实统计）
 *   安全中心   —— 信任级别 + 路径守卫真实裁决
 *   应用管理   —— 进程版本信息
 *
 * 分区可以被左下角头像菜单深链（App.tsx 传 initialTab）。
 */
type Tab = "个人主页" | "通用" | "外观" | "快捷键" | "记忆与进化" | "模型" | "数据管理" | "安全中心" | "插件" | "应用管理";
const TABS: Tab[] = ["个人主页", "通用", "外观", "快捷键", "记忆与进化", "模型", "数据管理", "安全中心", "插件", "应用管理"];

/** 快捷键页的数据：只列真实实现的键位，没有的不写。 */
const SHORTCUTS: { keys: string; desc: string }[] = [
  { keys: "Enter", desc: "发送消息" },
  { keys: "Shift + Enter", desc: "输入框内换行" },
  { keys: "Esc", desc: "执行中中止本轮 / 关闭输入框弹层" },
  { keys: "@", desc: "引用工作区文件（输入框前缀）" },
  { keys: "/", desc: "使用技能，或执行 /compact、/undo、/thinking" },
  { keys: "!", desc: "执行 shell（输入框前缀）" },
  { keys: "⌘/Ctrl +", desc: "聊天字号加大一档（共 6 档）" },
  { keys: "⌘/Ctrl -", desc: "聊天字号减小一档" },
  { keys: "⌘/Ctrl 0", desc: "聊天字号回到默认（第 2 档，正文 16px）" },
];

function PluginPanel({ notify }: { notify: (msg: string) => void }) {
  const [items, setItems] = useState<PluginStatusItem[] | null>(null);
  const [panels, setPanels] = useState<PanelView[]>([]);
  const [note, setNote] = useState("");

  const load = useCallback(async () => {
    const api = window.cerebro?.pluginsList;
    if (!api) {
      setItems([]);
      setNote("需要 Electron 主进程提供。");
      return;
    }
    const list = await api().catch(() => null);
    if (!list) {
      setItems([]);
      setNote("读不到插件状态。");
      return;
    }
    setItems(list);
    setNote(list.length === 0 ? "还没有安装插件。装上之后，这里能看出是没装、被域滤掉，还是钩子没开。" : "");
    const papi = window.cerebro?.panelsList;
    if (papi) setPanels(await papi().catch(() => []));
  }, []);

  useEffect(() => { void load(); }, [load]);

  const toggle = async (item: PluginStatusItem) => {
    const api = window.cerebro?.setPluginHooks;
    if (!api) return;
    const r = await api(item.id, !item.hooksEnabled).catch(() => ({ ok: false as const, error: "设置没写上" }));
    if (!r.ok) {
      notify(r.error);
      return;
    }
    notify(r.enabled ? "钩子已打开，下次启动生效" : "钩子已关闭，下次启动生效");
    await load();
  };

  /**
   * 面板审批。装 ≠ 批：批准记录的是 entry 内容指纹，插件一更新就
   * 失效重来；撤销随时可做，撤完面板立即从侧栏消失。
   */
  const panelAction = async (pluginId: string, panelId: string, action: "approve" | "revoke") => {
    const api = action === "approve" ? window.cerebro?.panelsApprove : window.cerebro?.panelsRevoke;
    if (!api) return;
    const r = await api(pluginId, panelId).catch(() => ({ ok: false as const, error: "操作没写上" }));
    if (!r.ok) {
      notify(r.error);
      return;
    }
    notify(action === "approve" ? "面板已启用，右侧栏「插件面板」里打开" : "面板已停用");
    await load();
  };

  const panelsOf = (pluginId: string) => panels.filter((p) => p.pluginId === pluginId);
  const PANEL_STATE_LABEL: Record<PanelView["state"], string> = {
    unapproved: "未审批 · 不出现在侧栏",
    approved: "已启用",
    stale: "插件已更新 · 需重新审批",
  };

  return (
    <>
      <h3>插件</h3>
      <p className="muted-text">
        只显示已经装进本机的插件。技能按声明的域过滤，MCP 登记后要调用才连接，钩子开关写在这里，安装时不再改掉。插件面板要单独启用：批准的是当前版本，插件更新后要重新批。
      </p>
      {note && <EmptyState title={items?.length === 0 ? "没有插件" : "读不到插件"} hint={note} />}
      {(items ?? []).map((item) => (
        <div className="setting-row setting-row-col" key={item.id}>
          <div>
            <b>{item.name}</b>
            <small>
              {item.loaded ? "已装载" : "未装载"}
              {item.issues.length > 0 ? ` · ${item.issues.join("；")}` : ""}
            </small>
            {item.skills.map((s) => (
              <small key={s.dir}>{s.dir} · {s.domain} · {s.loaded ? "技能在" : "技能缺文件"}</small>
            ))}
            {item.mcp.map((m) => (
              <small key={m.name}>{m.name} · 已登记，调用时才连接</small>
            ))}
            {panelsOf(item.id).map((p) => (
              <div className="panel-approval-row" key={p.panelId} style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6 }}>
                <small style={{ flex: 1 }}>{p.title} · {PANEL_STATE_LABEL[p.state]}</small>
                {p.state === "approved" ? (
                  <button className="setting-inline-btn" onClick={() => void panelAction(p.pluginId, p.panelId, "revoke")}>
                    停用面板
                  </button>
                ) : (
                  <button className="setting-inline-btn" onClick={() => void panelAction(p.pluginId, p.panelId, "approve")}>
                    启用面板
                  </button>
                )}
              </div>
            ))}
          </div>
          {item.hooksDeclared > 0 ? (
            <button className={`switch ${item.hooksEnabled ? "on" : ""}`} onClick={() => void toggle(item)}>
              {item.hooksEnabled ? <><Check size={12} /> 钩子开</> : "钩子关"}
            </button>
          ) : (
            <span>未声明钩子</span>
          )}
        </div>
      ))}
    </>
  );
}

function formatBytes(n: number): string {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

const FONT_LABEL: Record<FontSizeLevel, string> = {
  1: "小", 2: "默认", 3: "中", 4: "大", 5: "较大", 6: "最大",
};

/** 聊天字号只活在渲染层 localStorage，不进主进程设置。 */
function FontSizeRow() {
  const [level, setLevel] = useState<FontSizeLevel>(() => readFontSizeLevel(
    typeof localStorage === "undefined" ? null : localStorage,
  ));
  useEffect(() => {
    const onChange = (ev: Event) => {
      const next = (ev as CustomEvent<{ level?: FontSizeLevel }>).detail?.level;
      if (next) setLevel(next);
    };
    window.addEventListener("cortex:font-size", onChange);
    return () => window.removeEventListener("cortex:font-size", onChange);
  }, []);
  return (
    <div className="setting-row">
      <div>
        <b>聊天字号</b>
        <small>只改对话正文和输入框。默认第 2 档，正文 16px，行高 1.75。⌘/Ctrl 加 +/-/0 同样生效。</small>
      </div>
      <div className="segmented">
        {FONT_SIZE_LEVELS.map((n) => (
          <button
            key={n}
            className={level === n ? "active" : ""}
            onClick={() => {
              applyFontSize(n, document.documentElement.style, localStorage);
              setLevel(n);
              document.documentElement.dispatchEvent(new CustomEvent("cortex:font-size", { detail: { level: n } }));
              window.cerebro?.broadcastAppearance?.({ kind: "font", level: n });
            }}
          >
            {FONT_LABEL[n]}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * 主题三档。
 *
 * ## 为什么要显示"当前实际是深色"
 *
 * 选了"跟随系统"时，用户看到的分段控件高亮在 auto 上，但界面此刻是深是浅
 * 取决于系统。不把这层说出来，用户会以为开关没生效（尤其系统偏好和
 * 界面观感相反时）。所以档位下面补一行"当前：深色（跟随系统）"。
 */
function ThemeRow() {
  const storage = typeof localStorage === "undefined" ? null : localStorage;
  const mq = typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia(DARK_QUERY)
    : null;
  const [mode, setMode] = useState<ThemeMode>(() => readThemeMode(storage));
  const [systemDark, setSystemDark] = useState<boolean>(() => mq?.matches ?? false);

  useEffect(() => {
    if (!mq) return;
    const onChange = (ev: MediaQueryListEvent) => setSystemDark(ev.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const resolved = resolveTheme(mode, systemDark);

  return (
    <div className="setting-row">
      <div>
        <b>主题</b>
        <small>
          当前：{resolved === "dark" ? "深色" : "浅色"}
          {mode === "auto" ? `（跟随系统，系统现在是${systemDark ? "深色" : "浅色"}）` : ""}
        </small>
      </div>
      <div className="segmented">
        {THEME_MODES.map((m) => (
          <button
            key={m}
            className={mode === m ? "active" : ""}
            title={
              m === "auto"
                ? "跟着系统偏好走，系统转深色时自动跟随"
                : m === "light"
                  ? "固定浅色，不受系统偏好影响"
                  : "固定深色，不受系统偏好影响"
            }
            onClick={() => {
              const next = setThemeMode(m, { storage });
              setMode(next);
              window.cerebro?.broadcastAppearance?.({ kind: "theme", mode: next });
            }}
          >
            {THEME_LABEL[m]}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * 压缩触发阈值（对齐 WorkBuddy 的 `preMessageCompactPct`）。
 *
 * ## 为什么给用户这个开关
 *
 * 阈值此前是代码里的派生常量（窗口的 87.2%），用户改不了。但真实诉求分化：
 * 用便宜模型想严格控制花费的人希望**更早压**（70%）；做长任务、上下文本身
 * 是资产的人希望**更晚压**（90%，摘要是有损的）。
 *
 * ## 为什么分四档而不是滑杆
 *
 * 滑杆看着自由，实际每个百分比都没有可解释的差别（75% 和 78% 对用户意味着
 * 什么？）。四档各自对应一个明确的取舍，并且**关掉**是一个独立档 ——
 * 它是产品语义（"我不希望它自动动我的上下文"），不该藏在滑杆最左端。
 *
 * ## 两层的顺序要在界面上说清
 *
 * 未设定时：L2 在 80% 主动摘要，SDK 兜底在 87.2%（L2 失败时不至于撞溢出）。
 * 设定之后两层统一按这个数走。不说清的话，用户调到 90% 却发现 87% 就压了，
 * 会以为是 bug。
 */
const COMPACT_PRESETS: Array<{ pct: number; label: string; hint: string }> = [
  { pct: 0, label: "关闭", hint: "不做自动压缩；上下文满了会直接报错" },
  { pct: 70, label: "70%", hint: "更早压：省 token，但细节丢得快" },
  { pct: 80, label: "80%", hint: "默认：对齐 WorkBuddy 的 preMessageCompactPct" },
  { pct: 90, label: "90%", hint: "更晚压：保住更多原文，代价是接近窗口上限" },
];

function CompactPctRow() {
  const b = window.cerebro;
  const [pct, setPct] = useState<number | null>(null);
  const [info, setInfo] = useState<ProactiveCompactInfo | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const i = await b?.proactiveCompactInfo?.().catch(() => null);
      if (!alive || !i) return;
      setInfo(i);
      /* 只认四档里的值；其它值（旧配置 / 手改）回落到默认档 80 显示 */
      const t = i.thresholdPct;
      setPct(COMPACT_PRESETS.some((p) => p.pct === t) ? t : 80);
    })();
    return () => { alive = false; };
  }, [b]);

  const apply = async (next: number) => {
    setBusy(true);
    setPct(next);
    const r = await b?.setProactiveCompact?.({ pct: next }).catch(() => null);
    setBusy(false);
    /* 以主进程返回的值为准 —— 前端乐观更新后显示的值必须能被真实状态覆盖 */
    if (r && typeof (r as { pct?: number }).pct === "number") {
      setPct((r as { pct: number }).pct);
    }
    const i = await b?.proactiveCompactInfo?.().catch(() => null);
    if (i) setInfo(i);
  };

  const active = COMPACT_PRESETS.find((p) => p.pct === pct);

  return (
    <div className="setting-row setting-row-col">
      <div>
        <b>上下文压缩阈值</b>
        <small>
          {pct === 0
            ? "已关闭自动压缩：上下文会在超出窗口时直接失败"
            : active
              ? `到 ${pct}% 时把历史换成摘要。${active.hint}`
              : "未设定，按窗口等比缩放（约 87%）"}
          {(() => {
            /* 触发点来自最近一次判定的真实数值（window × pct），不是猜的 */
            const t = info?.last?.triggerAt;
            return typeof t === "number" && Number.isFinite(t) && t > 0
              ? ` · 最近一次判定：约 ${Math.round(t / 1000)}k tokens 触发`
              : "";
          })()}
        </small>
      </div>
      <div className="segmented">
        {COMPACT_PRESETS.map((p) => (
          <button
            key={p.pct}
            className={pct === p.pct ? "active" : ""}
            title={p.hint}
            disabled={busy}
            onClick={() => void apply(p.pct)}
          >
            {p.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** 规则操作的可读名。 */
const ACTION_LABEL: Record<SecurityRuleView["action"], string> = { allow: "允许", ask: "确认", deny: "拒绝" };
/** 沙箱配置的兜底默认（与主进程 DEFAULT_SANDBOX_CONFIG 一致）。 */
const DEFAULT_SBX_VIEW = {
  mode: "off" as const,
  image: "node:22-alpine",
  shell: "sh" as const,
  allowNetwork: false,
  egress: { enabled: false, default: "deny" as const, rules: [] },
  mounts: [] as Array<{ path: string; target?: string; read: boolean; write: boolean; delete: boolean; note?: string }>,
  process: { enabled: false, allowed: [] as string[], denied: [] as string[] },
  memoryMB: 1024,
  cpus: 2,
  pidsLimit: 256,
  timeoutSec: 120,
  failClosed: true,
};

/**
 * 安全规则编辑器 —— 规则按数组顺序即优先级，第一条命中生效。
 *
 * 空规则表 = 该维度没有用户规则（回落到运行时默认管控），
 * 而不是"不管"：路径守卫与审批闸永远在。
 */
/**
 * 安全规则编辑器 —— 规则按数组顺序即优先级，第一条命中生效。
 *
 * 空规则表 = 该维度没有用户规则（回落到运行时默认管控），
 * 而不是"不管"：路径守卫与审批闸永远在。
 *
 * ## 为什么要本地草稿（extra）
 *
 * 主进程 normalize 会**丢弃 pattern 为空的规则**（半截配置比没有更难查）。
 * 若点"添加规则"就直接提交，用户看到的是"点了没反应"——新行被
 * normalize 吃掉、回传后 UI 回到旧状态（实测 2026-10-25）。
 * 所以新行先进本地草稿：pattern 一填（非空）才提交落盘，
 * 未填完的草稿只在当前页面存活。
 */
function RuleEditor({
  title, desc, rules, onChange,
}: {
  title: string;
  desc: string;
  rules: SecurityRuleView[];
  onChange: (next: SecurityRuleView[]) => void;
}) {
  /** 未填完 pattern 的新行（只在本组件存活，不提交）。 */
  const [extra, setExtra] = useState<SecurityRuleView[]>([]);
  const rows = [...rules, ...extra];
  /**
   * 是否显示"出网路由"列。
   *
   * 只有网络规则有路由可言：命令/文件规则不出网，给它们显示一个
   * 永远不起作用的下拉框，会让人以为那个选项有效。
   */
  const showRoute = title === "网络安全";

  /** pattern 非空才提交；空行留在本地草稿。 */
  const commit = (next: SecurityRuleView[]) => {
    onChange(next.filter((r) => r.pattern.trim() !== ""));
    setExtra(next.filter((r) => r.pattern.trim() === ""));
  };

  return (
    <div className="field-row">
      <label>{title} —— {desc}（自上而下，第一条命中的生效）</label>
      {rows.map((r, i) => (
        <div className="sec-rule-row" key={r.id}>
          <input
            value={r.pattern}
            placeholder={title === "网络安全" ? "example.com" : title === "文件安全" ? "~/敏感目录" : "sudo "}
            style={{ flex: 1, minWidth: 0 }}
            onChange={(e) => commit(rows.map((x, j) => (j === i ? { ...x, pattern: e.target.value } : x)))}
          />
          <select
            className="form-select"
            value={r.action}
            style={{ width: 76 }}
            onChange={(e) => commit(rows.map((x, j) => (j === i ? { ...x, action: e.target.value as SecurityRuleView["action"] } : x)))}
          >
            <option value="deny">{ACTION_LABEL.deny}</option>
            <option value="ask">{ACTION_LABEL.ask}</option>
            <option value="allow">{ACTION_LABEL.allow}</option>
          </select>
          {showRoute && (
            /**
             * 出网路由。只在放行时才有意义，所以 deny 行仍然可编辑但
             * 不会生效 —— 不在此处联动隐藏：联动会让用户改 action 时
             * 丢掉已选的路由，白改一遍。
             */
            <select
              className="form-select"
              value={r.route ?? "tunnel"}
              title={r.route === "inspect"
                ? "解密检查：需要 TLS 终结能力，当前版本未实现 —— 该域名的请求会被明确拒绝"
                : "隧道直穿：只看主机名，不解密"}
              style={{ width: 104 }}
              onChange={(e) => commit(rows.map((x, j) => (j === i ? { ...x, route: e.target.value as EgressRouteView } : x)))}
            >
              <option value="tunnel">隧道直穿</option>
              <option value="inspect">解密检查（未实现）</option>
            </select>
          )}
          <button className="icon-button" title="删除规则" style={{ flex: "none" }}
            onClick={() => commit(rows.filter((_, j) => j !== i))}>
            <Trash2 size={13} />
          </button>
        </div>
      ))}
      <button className="secondary-button small"
        onClick={() => setExtra((e) => [...e, {
          id: `rule-${Date.now()}`,
          action: "ask",
          pattern: "",
          /* 新行默认隧道：解密必须是显式选择，不能靠默认落到"未实现即拒绝" */
          ...(showRoute ? { route: "tunnel" as EgressRouteView } : {}),
        }])}>
        <Plus size={12} /> 添加规则
      </button>
    </div>
  );
}

/**
 * 授权范围只读展示（HIT 修订版，设计方案 §8）。
 *
 * 授权不再在这里预配置——模型会在敏感任务时调用 request_engagement 提交
 * 授权草案，用户在对话内的 HIT 卡上「允许一次 / 本次会话始终允许 / 拒绝」
 * （对标 WorkBuddy：授权动作全在运行时审批卡，设置页只放通用策略）。
 * 这里只展示当前生效的授权清单与本会话绑定，供审计回看。
 */
function ScopePanel({ rt }: { rt: Runtime }) {
  const engagement = rt.settings?.engagement ?? { bindings: {}, scopes: {} };
  const scopes = engagement.scopes ?? {};
  const bindings = engagement.bindings ?? {};
  const convId = rt.settings?.conversationId ?? "";
  const boundId = bindings[convId] ?? "";
  const boundScope = boundId ? scopes[boundId] : undefined;
  const scopeList = Object.values(scopes);

  return (
    <div className="scope-panel" data-anchor="engagement-scope">
      <div className="setting-row">
        <div>
          <b>授权范围（范围闸）</b>
          <small>
            敏感任务的授权在对话内完成：模型提交授权草案，你在审批卡上选择
            「允许一次 / 本次会话始终允许 / 拒绝」。会话级授权随会话结束自动失效；
            高危命令（sudo 等）仍会被安全中心拦截。这里只展示当前生效的授权。
          </small>
        </div>
      </div>

      <div className="setting-row">
        <div>
          <b>本会话绑定</b>
          <small>{boundScope
            ? `「${boundScope.name}」 · ${boundScope.targets.length} 个目标 · ${boundScope.methods.join("/") || "无方法"}`
            : "未绑定——模型会在需要时请求授权"}</small>
        </div>
      </div>

      {scopeList.length > 0 ? (
        <div className="scope-list">
          {scopeList.map((s) => (
            <div className="scope-item" key={s.id}>
              <span>
                <b>{s.name}</b>
                <small>
                  {s.id} · {s.targets.length} 个目标 · {s.methods.join("/") || "无方法"}
                  {boundId === s.id ? " · 当前会话生效中" : ""}
                </small>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div className="setting-row">
          <div><small>暂无授权记录。绑定过的授权会留在这里供回看。</small></div>
        </div>
      )}
    </div>
  );
}

export default function SettingsPage({
  rt,
  notify,
  initialTab,
  focusAnchor,
}: {
  rt: Runtime;
  notify: (m: string) => void;
  initialTab?: string;
  /** 规则来源窗点回来时，滚到这一行并短暂高亮。 */
  focusAnchor?: string;
}) {
  const [tab, setTab] = useState<Tab>(
    (TABS as string[]).includes(initialTab ?? "") ? (initialTab as Tab) : "个人主页",
  );
  const tabTouched = useRef(false);
  const setTabByUser = (next: Tab) => {
    tabTouched.current = true;
    setTab(next);
  };
  /**
   * 当前本机账户（ADR-0016）。显示名与 workspaceKey 都从这里拿 ——
   * 不再用 settings.tenantId：那是个兼容字段，个人账户下等于目录名，
   * 直接展示会让人看到 "local" 当自己的名字。
   */
  const [accountMe, setAccountMe] = useState<{ id: string; name: string; workspaceKey: string } | null>(null);
  /** 账户列表（判断"是否最后一个账户"要用）。 */
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [nameDraft, setNameDraft] = useState("");
  const [oldPw, setOldPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [acctBusy, setAcctBusy] = useState(false);
  const reloadAccount = useCallback(async () => {
    const s = await window.cerebro?.accountState?.().catch(() => null);
    if (!s) return;
    const me = s.users.find((u) => u.id === s.activeUserId) ?? null;
    setAccounts(s.users);
    setAccountMe(me ? { id: me.id, name: me.name, workspaceKey: me.workspaceKey } : null);
    /* 输入框只在**没被编辑过**时跟随真实名 —— 否则用户打字打到一半会被覆盖 */
    setNameDraft((prev) => prev || me?.name || "");
  }, []);
  useEffect(() => { void reloadAccount(); }, [reloadAccount]);
  /*
   * 安全设置要在焦点 effect 之前声明。
   * effect 依赖 sec：规则行是 sec 渲染出来的，sec 还没到就滚，锚点不在 DOM 里。
   */
  const sec = rt.settings?.security ?? null;
  /*
   * 深链要跟着切，但不能盖掉用户已经点过的分区。
   * 父组件晚一拍才把 tab 传进来时，会把已经选中的项打回默认。
   */
  useEffect(() => {
    if (tabTouched.current) return;
    if ((TABS as string[]).includes(initialTab ?? "")) setTab(initialTab as Tab);
  }, [initialTab]);
  useEffect(() => {
    if (!focusAnchor || tab !== "安全中心") return;
    const timer = window.setTimeout(() => {
      const el = document.querySelector(`[data-rule-anchor="${focusAnchor}"]`);
      const scroller = el?.closest(".content-page");
      if (!(el instanceof HTMLElement) || !(scroller instanceof HTMLElement)) return;
      const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      scroller.scrollTo({ top: Math.max(0, top - scroller.clientHeight / 3) });
      el.classList.add("rule-anchor-hit");
      window.setTimeout(() => el.classList.remove("rule-anchor-hit"), 2400);
    }, 40);
    return () => window.clearTimeout(timer);
  }, [focusAnchor, tab, sec]);

  /* ── 模型 ── */
  const [gwBase, setGwBase] = useState(rt.settings?.gateway?.baseUrl ?? "");
  const [gwModel, setGwModel] = useState(rt.settings?.gateway?.model ?? "");
  const [gwProvider, setGwProvider] = useState(rt.settings?.gateway?.providerId ?? "");
  const [gwKey, setGwKey] = useState(rt.settings?.gateway?.apiKey ?? "");
  /** Key 默认遮住。旁边的眼睛只在这一页、这一次点击内显示明文。 */
  const [gwKeyVisible, setGwKeyVisible] = useState(false);
  /**
   * 保存被「还有会话在执行」挡住之后置位。
   * 那条会话在侧栏里，设置页没有停止按钮，人只能关窗口。
   * 这里给一个就地停掉的入口，停完可以再点保存。
   */
  const [gwBlocked, setGwBlocked] = useState("");
  const [gwApi, setGwApi] = useState<"openai-completions" | "anthropic-messages">(rt.settings?.gateway?.api ?? "openai-completions");
  const [gwBusy, setGwBusy] = useState(false);
  /* ── 训练服务（训练数据导出面板的云端第三层；密钥只存主进程设置） ── */
  const [tsBase, setTsBase] = useState(rt.settings?.trainingService?.baseUrl ?? "");
  const [tsKey, setTsKey] = useState(rt.settings?.trainingService?.apiKey ?? "");
  const [tsModel, setTsModel] = useState(rt.settings?.trainingService?.model ?? "");
  const models = rt.settings?.models ?? [];
  /* 表单级测试结果；modelProbe 是「我的模型」里每一条各自的测试结论 */
  const [gwProbe, setGwProbe] = useState<{ state: "testing" | "ok" | "fail"; text: string; endpoint?: string } | null>(null);
  const [modelProbe, setModelProbe] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [modelTesting, setModelTesting] = useState<string | null>(null);

  /**
   * 测试连通：拿调用方给的那组值直连网关，不读 rt.settings。
   * 用户还没点保存也能测，避免「保存了才知道这把 key 根本没额度」。
   */
  const runProbe = async (cfg: {
    baseUrl: string; apiKey: string; model: string; providerId: string;
    api?: "openai-completions" | "anthropic-messages";
  }, modelId?: string) => {
    if (modelId) setModelTesting(modelId);
    else setGwProbe({ state: "testing", text: "正在测试连通与额度…" });
    try {
      const r = await rt.testGateway(cfg);
      const text = `${r.ok ? "✓" : "✗"} ${r.message}`;
      if (modelId) {
        setModelProbe((prev) => ({ ...prev, [modelId]: { ok: r.ok, text } }));
      } else {
        setGwProbe({ state: r.ok ? "ok" : "fail", text, endpoint: r.endpoint });
      }
      if (!r.ok) notify(`测试失败：${r.message}`);
    } catch (e) {
      const text = `✗ ${(e as Error).message}`;
      if (modelId) setModelProbe((prev) => ({ ...prev, [modelId]: { ok: false, text } }));
      else setGwProbe({ state: "fail", text });
    } finally {
      if (modelId) setModelTesting(null);
    }
  };

  /* ── 记忆与进化 ── */
  const [memContent, setMemContent] = useState<string | null>(null);
  const [memPath, setMemPath] = useState("");
  const [memEnabled, setMemEnabled] = useState(true);
  const [memBusy, setMemBusy] = useState(false);
  /** user 层（USER.md）：关于"人"的稳定偏好，注入优先级高于项目记忆。 */
  const [memUser, setMemUser] = useState<string | null>(null);
  const [memUserPath, setMemUserPath] = useState("");
  /** 自动萃取开关。读回设置前先按默认开显示，避免闪成关。 */
  const [memAuto, setMemAuto] = useState(true);
  /** 技能沉淀审批。缺省即开，读回后再按设置文件纠正。 */
  const [skillApproval, setSkillApproval] = useState(true);
  const [memExtracting, setMemExtracting] = useState(false);

  /* ── 上下文管理：L1 轻量清理（默认关） ── */
  /**
   * 开关初值取**持久化设置**，不取 runtime 状态。
   *
   * runtime 的 enabled 在未开会话时恒为 false，用它初始化会让用户
   * 每次打开设置都看到"关闭"，误以为上次的设置丢了。
   */
  const [l1On, setL1On] = useState(false);
  const [l1KeepRecent, setL1KeepRecent] = useState(5);
  const [l1MaxChars, setL1MaxChars] = useState(1_500);
  /** 上次清理的实际结果（含"为什么没清理"）—— 这个功能最需要看的就是它。 */
  const [l1Last, setL1Last] = useState<{
    at: string;
    cleared: number;
    softTrimmed: number;
    savedTokens: number;
    reason: string;
    messageCount: number;
  } | null>(null);
  const [l1Cache, setL1Cache] = useState<{
    lastCacheRead: number;
    msSinceLastResponse: number | null;
    ttlMs: number | null;
  } | null>(null);

  useEffect(() => {
    if (tab !== "记忆与进化") return;
    void (async () => {
      const s = await rt.contextPruneSettings();
      if (s) {
        setL1On(s.enabled);
        setL1KeepRecent(s.keepRecent);
        setL1MaxChars(s.maxCharsPerResult);
      }
      const info = await rt.contextPruneInfo();
      setL1Last(info?.last ?? null);
      setL1Cache(info?.cache ?? null);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  /* ── 数据管理：工作区真实统计。清理只放这里，不占右侧栏。 ── */
  const [wsStats, setWsStats] = useState<{ root: string; totalBytes: number; totalFiles: number; buckets: { key: string; label: string; bytes: number; files: number; cleanable: boolean; hint: string }[] } | null>(null);
  const [wsArmed, setWsArmed] = useState<string | null>(null);
  const [wsBusy, setWsBusy] = useState(false);
  const loadWsStats = useCallback(async () => {
    setWsStats(await rt.workspaceStats());
  }, [rt.workspaceStats]);
  useEffect(() => {
    if (tab !== "数据管理") return;
    void loadWsStats();
  }, [tab, loadWsStats]);

  /* ── 安全中心 ── */
  const [audit, setAudit] = useState<Awaited<ReturnType<Runtime["securityAuditList"]>>>([]);
  /** 沙箱真实探测结果（docker 是否可用 + 镜像是否在本地）。 */
  const [sbxProbe, setSbxProbe] = useState<Awaited<ReturnType<Runtime["sandboxProbe"]>>>(null);
  /**
   * 本平台的原生沙箱模式。
   *
   * 渲染层只看平台名，不看探测结果：探测在设置页打开后才跑，而按钮
   * 一开始就要能显示。不可用时点下去会有明确报错（fail-closed），
   * 不会静默回落 —— 这比"按钮忽隐忽现"更好理解。
   */
  const platformNativeMode =
    typeof navigator === "undefined"
      ? null
      : /Mac/i.test(navigator.platform || navigator.userAgent)
        ? ("seatbelt" as const)
        : /Linux/i.test(navigator.platform || navigator.userAgent)
          ? ("bwrap" as const)
          : null;

  /**
   * 可用性文案与状态，按**当前选中的模式**给。
   *
   * 早先这段硬编码只看 `sbxProbe.docker` —— 于是选了 seatbelt 或 bwrap 时，
   * 界面仍在讲 Docker 的事（可用/不可用都是 Docker 的）。用户看到
   * "不可用"会以为自己的选择无效，而真正的结论应该是"当前模式 bwrap
   * 未安装"。
   *
   * 三种状态分开表达：
   *   · ready=false            → 该模式不可用，附原因
   *   · ready=true, degraded   → 可用但有前提未满足（docker 缺镜像）
   *   · ready=true             → 可用
   */
  /**
   * 回退值必须与主进程 DEFAULT_SANDBOX_CONFIG.mode 同源（sandbox-policy.ts
   * 按 darwin→seatbelt）。旧代码硬编码 "off"，新默认启用后这里若不同步，
   * 设置页会在用户没选过任何模式时误报"未启用沙箱"。
   */
  const sbxMode = sec?.sandbox?.mode ?? platformNativeMode ?? "off";
  const probeView = (() => {
    if (!sbxProbe) return null;
    if (sbxMode === "off") {
      return { ready: true, degraded: false, text: "未启用沙箱：命令在宿主执行（规则与审批仍生效）" };
    }
    if (sbxMode === "docker") {
      return sbxProbe.docker.ok
        ? {
          ready: true,
          degraded: !sbxProbe.imagePresent,
          text: `Docker ${sbxProbe.docker.version ?? ""} · 镜像 ${sbxProbe.image}`
            + (sbxProbe.imagePresent ? "（已就绪）" : "（本地缺失，首次执行会拉取）"),
        }
        : { ready: false, degraded: false, text: `Docker 不可用：${sbxProbe.docker.error ?? "未知"}` };
    }
    if (sbxMode === "seatbelt") {
      return sbxProbe.seatbelt.ok
        ? { ready: true, degraded: false, text: "macOS 沙盒可用（进程内 seatbelt）" }
        : { ready: false, degraded: false, text: `macOS 沙盒不可用：${sbxProbe.seatbelt.error ?? "未知"}` };
    }
    /* bwrap */
    return sbxProbe.bwrap.ok
      ? { ready: true, degraded: false, text: "bubblewrap 可用（命名空间隔离）" }
      : { ready: false, degraded: false, text: `bubblewrap 不可用：${sbxProbe.bwrap.error ?? "未知"}` };
  })();
  const probeReady = probeView?.ready ?? false;
  const probeDegraded = probeView?.degraded ?? false;
  const probeText = probeView?.text ?? "探测中…";
  useEffect(() => {
    if (tab !== "安全中心") return;
    void (async () => setAudit(await rt.securityAuditList(100)))();
    void (async () => setSbxProbe(await rt.sandboxProbe()))();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);
  /** 保存安全配置（主进程落盘 + 热更运行时），失败必须让用户看到。 */
  const saveSec = async (next: NonNullable<typeof sec>) => {
    const saved = await rt.saveSettings({ security: next });
    if (saved?.security) {
      notify("安全中心配置已保存并即时生效");
    } else {
      notify("安全配置保存失败（设置不可写？）");
    }
  };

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

  useEffect(() => {
    if (!rt.settings) return;
    setSkillApproval(rt.settings.skillWriteApproval !== false);
  }, [rt.settings]);

  const connText = rt.conn === "ready" ? "已连接" : rt.conn === "error" ? "启动失败" : rt.conn === "unavailable" ? "非 Electron 环境" : "启动中";

  return (
    <section className="content-page" data-page="settings">
      <div className="content-title"><div><h2>设置</h2><p>运行时状态与真实能力边界</p></div></div>

      <div className="settings-layout">
        <div className="settings-menu">
          {TABS.map((x) => (
            <button key={x} className={tab === x ? "active" : ""} onClick={() => setTabByUser(x)}>{x}</button>
          ))}
        </div>

        <div className="settings-panel">
          {tab === "个人主页" && (
            <>
              <h3>个人主页</h3>
              <p className="muted-text">
                本机账户（ADR-0016）：会话与记忆按账户目录隔离，同一台电脑上的
                其他人看不到你的对话。要换人，回主窗口左下角头像菜单点「锁定 / 切换用户」。
              </p>
              <div className="setting-row">
                <div><b>当前用户</b><small>同一用户的所有会话共享记忆与隔离边界</small></div>
                <span className={`tag ${accountMe ? "" : "muted"}`}>{accountMe?.name || "本机账户"}</span>
              </div>
              <div className="setting-row">
                <div>
                  <b>数据目录</b>
                  <small>
                    {accountMe
                      ? `{工作区}/${accountMe.workspaceKey}/` +
                        (accountMe.workspaceKey === "local"
                          ? "（升级前已有数据，故沿用 local；改名不会搬走它）"
                          : "")
                      : "未登录"}
                  </small>
                </div>
                <span className="tag muted">{accountMe?.workspaceKey || "—"}</span>
              </div>
              <div className="setting-row">
                <div><b>会话工作区</b><small>{rt.workspace || "未就绪"}</small></div>
                <span className={`tag ${rt.workspace ? "" : "muted"}`}>{rt.workspace ? "已解析" : "未配置"}</span>
              </div>

              {/* ── 改名 ──
                  改名**不动数据目录**：workspaceKey 生成后就不再变。
                  否则升级改名＝搬家，用户会以为"我的会话没了"。 */}
              <div className="field-row">
                <label>显示名（只影响界面显示，不搬动数据目录）</label>
                <div className="inline-form">
                  <input value={nameDraft} onChange={(e) => setNameDraft(e.target.value)}
                    placeholder="例如：方政" maxLength={40} />
                  <button className="secondary-button small" disabled={acctBusy || !nameDraft.trim()}
                    onClick={() => void (async () => {
                      if (!accountMe?.id) return;
                      setAcctBusy(true);
                      const r = await window.cerebro!.renameAccount({ id: accountMe.id, name: nameDraft.trim() });
                      setAcctBusy(false);
                      if (r.ok) { await reloadAccount(); notify("已改名为「" + nameDraft.trim() + "」"); }
                      else notify("改名失败：" + (r.error ?? "未知错误"));
                    })()}>
                    保存
                  </button>
                </div>
              </div>

              {/* ── 改密码 ── */}
              <div className="field-row">
                <label>修改密码</label>
                <div className="inline-form">
                  <input type="password" value={oldPw} onChange={(e) => setOldPw(e.target.value)} placeholder="当前密码" />
                  <input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} placeholder="新密码（至少 8 位）" />
                  <button className="secondary-button small" disabled={acctBusy || !oldPw || !newPw}
                    onClick={() => void (async () => {
                      if (!accountMe?.id) return;
                      /* 规则问主进程，不在前端复制一份 —— 两处规则必然漂移 */
                      const chk = await window.cerebro!.checkAccountPassword(newPw);
                      if (chk.error) { notify(chk.error); return; }
                      setAcctBusy(true);
                      const r = await window.cerebro!.changeAccountPassword({ id: accountMe.id, oldPassword: oldPw, newPassword: newPw });
                      setAcctBusy(false);
                      if (r.ok) { setOldPw(""); setNewPw(""); notify("密码已更新"); }
                      else notify("改密码失败：" + (r.error ?? "未知错误"));
                    })()}>
                    更新
                  </button>
                </div>
                <small className="muted-text">
                  密码只在本机做加盐哈希，不上传。本地账户没有"找回密码"，忘了就打不开这个账户的数据 —— 请记牢或写下来。
                </small>
              </div>

              {/* ── 切换用户 ── */}
              <div className="setting-row">
                <div><b>切换用户</b><small>锁定当前账户，回到登录页；数据不动</small></div>
                <button className="secondary-button small"
                  onClick={() => void window.cerebro?.logoutAccount().then(() => window.location.reload())}>
                  锁定 / 切换
                </button>
              </div>

              {/* ── 删除账户 ──
                  只删 users.json 里的记录，**磁盘数据原地保留**：
                  删记录可逆（重新认领即可再看到），删目录不可逆。 */}
              <div className="setting-row">
                <div>
                  <b>移除此账户</b>
                  <small>只移除登录记录，数据目录与里面的会话原地保留</small>
                </div>
                <button className="secondary-button small danger"
                  disabled={acctBusy || accounts.length <= 1}
                  onClick={() => void (async () => {
                    if (!accountMe?.id) return;
                    if (!window.confirm(`确定从本机移除账户「${accountMe.name}」？\n\n数据目录 ${accountMe.workspaceKey}/ 与其中的会话不会被删除，之后可以重新认领。`)) return;
                    setAcctBusy(true);
                    const r = await window.cerebro!.deleteAccount(accountMe.id);
                    setAcctBusy(false);
                    if (r.ok) window.location.reload();
                    else notify("移除失败：" + (r.error ?? "未知错误"));
                  })()}>
                  移除
                </button>
              </div>
              {accounts.length <= 1 && (
                <p className="muted-text">这是本机最后一个账户，不能移除（否则下次启动没有账户可用，而数据还在）。</p>
              )}

              {rt.env && (
                <div className="setting-row">
                  <div><b>本机数据位置</b><small>设置、凭据、备份按账户存放</small></div>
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
                <div><b>cortex Runtime</b><small>主进程内 createAgentSession + 真实 AgentSession</small></div>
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
              <div className="setting-row">
                <div>
                  <b>复杂任务闭环</b>
                  <small>
                    开启后，在输入框的工作模式里选择「图」。对话、计划、目标、多 Agent 不会被替换。
                    同一会话中断后可接回未完成图，不会自动开工。同一条消息最多续 8 轮，超出后留给下一条消息继续。
                    写回后只留规划工具，派工后只留执行工具。关闭时办公和编码与原来一样，不建工作图。
                    {rt.settings?.workGraphEnabled ? " 当前开启。" : " 当前关闭。"}
                  </small>
                </div>
                <button
                  className={`switch ${rt.settings?.workGraphEnabled ? "on" : ""}`}
                  onClick={async () => {
                    const on = rt.settings?.workGraphEnabled !== true;
                    await rt.saveSettings({ workGraphEnabled: on });
                    notify(on ? "复杂任务闭环已开启。请在输入框工作模式中选择「图」。" : "复杂任务闭环已关闭");
                  }}
                >
                  {rt.settings?.workGraphEnabled ? <><Check size={12} /> 开</> : "关"}
                </button>
              </div>
            </>
          )}

          {tab === "外观" && (
            <>
              <h3>外观</h3>
              <ThemeRow />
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
                    <div><b>执行面板默认展开</b><small>关闭后启动不展开，可在顶栏按钮展开（会记住）</small></div>
                    <button className={`switch ${rt.settings.ui.inspectorOpen ? "on" : ""}`}
                      onClick={() => void rt.saveSettings({ ui: { ...rt.settings!.ui, inspectorOpen: !rt.settings!.ui.inspectorOpen } })}>
                      {rt.settings.ui.inspectorOpen ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <FontSizeRow />
                  <div className="setting-row">
                    <div><b>紧凑模式</b><small>工具结果默认折叠，聊天区更窄</small></div>
                    <button className={`switch ${rt.settings.ui.compact ? "on" : ""}`}
                      onClick={() => void rt.saveSettings({ ui: { ...rt.settings!.ui, compact: !rt.settings!.ui.compact } })}>
                      {rt.settings.ui.compact ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="setting-row">
                    <div>
                      <b>执行中追加消息</b>
                      <small>插话：当前任务继续跑，这一批工具结束后送达；若任务已收尾，会接着开一轮读完它。排队：整段任务结束后再自动发出</small>
                    </div>
                    <button
                      className={`switch ${(rt.settings.ui.steerMode ?? "steer") === "queue" ? "on" : ""}`}
                      onClick={() => void rt.saveSettings({
                        ui: {
                          ...rt.settings!.ui,
                          steerMode: (rt.settings!.ui.steerMode ?? "steer") === "steer" ? "queue" : "steer",
                        },
                      })}
                    >
                      {(rt.settings.ui.steerMode ?? "steer") === "queue" ? <><Check size={12} /> 排队</> : "插话"}
                    </button>
                  </div>

                  {/*
                    对话展示密度。
                    三档而不是一个开关：不同任务对"过程"的需求不一样 ——
                    改 bug 想知道跑了什么命令，只想看结果时过程该整体折起来，
                    排查疑难时又想连思考一起平铺。一个开关满足不了三种。
                  */}
                  <div className="setting-row setting-row-col">
                    <div>
                      <b>对话展示密度</b>
                      <small>{DENSITY_META.find((m) => m.id === rt.density)?.hint}</small>
                    </div>
                    <div className="segmented">
                      {DENSITY_META.map((m) => (
                        <button
                          key={m.id}
                          className={rt.density === m.id ? "active" : ""}
                          title={m.hint}
                          onClick={() => rt.setDensity(m.id)}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/*
                    「显示思考」与密度是两个正交的维度：
                    密度管"过程怎么组织"，这个管"推理行渲不渲染"。
                    想只看工具不看推理 → 全折叠 + 关思考；
                    想完整排查 → 平铺 + 开思考。混成一个开关反而表达不了。
                  */}
                  <div className="setting-row">
                    <div>
                      <b>显示思考过程</b>
                      <small>关闭后不渲染已完成的推理；流式中仍显示"正在思考"指示器</small>
                    </div>
                    <button className={`switch ${rt.showThinking ? "on" : ""}`}
                      onClick={() => rt.setShowThinking(!rt.showThinking)}>
                      {rt.showThinking ? <><Check size={12} /> 开</> : "关"}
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
              <CompactPctRow />
              <p className="muted-text">
                记忆是<strong>用户级</strong>的：同一账户的所有会话共享，每轮对话前自动注入系统提示。
                适合放你的偏好、项目约定、常用路径这类"说一次就该一直记住"的东西。
                文件在 <code>{memPath || "(记忆目录未就绪)"}</code>，也可以直接手改。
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

              <div className="setting-row">
                <div>
                  <b>技能沉淀需确认</b>
                  <small>默认开启。重复做法会先出确认卡，未确认不写入。关掉后直接安装，仍走审查</small>
                </div>
                <button className={`switch ${skillApproval ? "on" : ""}`}
                  onClick={() => void (async () => {
                    const next = !skillApproval;
                    setSkillApproval(next);
                    const r = await rt.setSkillWriteApproval({ enabled: next });
                    if (!r.ok) {
                      setSkillApproval(!next);
                      notify("切换失败");
                      return;
                    }
                    notify(next ? "新技能会先请你确认" : "已关闭确认，重复做法将直接安装");
                  })()}>
                  {skillApproval ? <><Check size={12} /> 开</> : "关"}
                </button>
              </div>

              {/* ── 上下文管理：L1 轻量清理 ── */}
              <h3 className="sub">上下文管理</h3>
              <p className="muted-text">
                对话变长后，旧的工具输出（read/grep 的结果）会一直占着上下文。
                轻量清理把这些旧结果换成占位符，<strong>不再调用模型</strong>，
                所以比"整段压缩"便宜得多，也随时可回看（磁盘历史不动）。
              </p>

              <div className="setting-row">
                <div>
                  <b>轻量清理旧工具输出</b>
                  <small>
                    默认关闭。开启后<strong>不等于一定会清理</strong> ——
                    只在缓存已过期、或省下的量足够抵消打破缓存的代价时才动手
                  </small>
                </div>
                <button
                  className={`switch ${l1On ? "on" : ""}`}
                  onClick={() => void (async () => {
                    const next = !l1On;
                    setL1On(next);
                    const r = await rt.setContextPrune({
                      enabled: next,
                      keepRecent: l1KeepRecent,
                      maxCharsPerResult: l1MaxChars,
                    });
                    if (!r.ok) {
                      setL1On(!next);
                      notify(`切换失败：${r.error ?? "未知错误"}`);
                      return;
                    }
                    setL1Last(r.info?.last ?? null);
                    setL1Cache(r.info?.cache ?? null);
                    notify(
                      next
                        ? "已开启轻量清理，下一轮请求前生效"
                        : "已关闭轻量清理",
                    );
                  })()}
                >
                  {l1On ? <><Check size={12} /> 开</> : "关"}
                </button>
              </div>

              {/* 上次决策：这一块是这个功能唯一有价值的观测面 */}
              {l1On && (
                <div
                  className="setting-row"
                  style={{ alignItems: "flex-start", flexDirection: "column", gap: 6 }}
                >
                  <b style={{ fontSize: 13 }}>上次决策</b>
                  {l1Last ? (
                    <small className="muted-text" style={{ lineHeight: 1.7 }}>
                      {l1Last.cleared === 0 && l1Last.softTrimmed === 0
                        ? "本轮未清理"
                        : `清理 ${l1Last.cleared} 条 / 软修剪 ${l1Last.softTrimmed} 条，约省 ${l1Last.savedTokens.toLocaleString()} tok`}
                      <br />
                      原因：{l1Last.reason}
                      {l1Cache && l1Cache.lastCacheRead > 0 && (
                        <>
                          <br />
                          上次缓存命中 {l1Cache.lastCacheRead.toLocaleString()} tok
                          {l1Cache.msSinceLastResponse !== null &&
                            `，距今 ${Math.round(l1Cache.msSinceLastResponse / 1000)} 秒`}
                          {l1Cache.ttlMs === null && "（TTL 未知，按「仍有效」保守处理）"}
                        </>
                      )}
                    </small>
                  ) : (
                    <small className="muted-text">
                      还没有决策记录。发一轮带工具调用的对话后再回来查看 ——
                      如果一直显示"未清理"，下面的原因会说明是缓存还热还是没东西可清。
                    </small>
                  )}
                </div>
              )}

              {/* ── 用户画像层（USER.md） ── */}
              <div className="field-row">
                <label>用户画像（USER.md）—— 关于"你"的稳定偏好，注入优先级高于项目记忆</label>
                <textarea rows={8} value={memUser ?? ""}
                  placeholder={"## 用户画像\n- 用中文回复\n- 提交前必须跑测试"}
                  onChange={(e) => setMemUser(e.target.value)} />
                <span className="muted-text">文件在 <code>{memUserPath || "(记忆目录未就绪)"}</code></span>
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
                <b>自定义模型</b>
                <small>可选 OpenAI 兼容或 Anthropic 兼容。换成别的地址、模型和 Key 后，重启即用该端点。</small>
                <div className="field-row">
                  <label>接口</label>
                  <div className="mf-api">
                    <button type="button" className={gwApi === "openai-completions" ? "on" : ""}
                      onClick={() => setGwApi("openai-completions")}>OpenAI 兼容</button>
                    <button type="button" className={gwApi === "anthropic-messages" ? "on" : ""}
                      onClick={() => setGwApi("anthropic-messages")}>Anthropic 兼容</button>
                  </div>
                </div>
                <div className="field-row">
                  <label>Base URL</label>
                  <input value={gwBase} placeholder="https://your-gateway.example.com/api/openai"
                    onChange={(e) => setGwBase(e.target.value)} />
                </div>
                <div className="field-row">
                  <label>API Key</label>
                  <div className="secret-field">
                    <input type={gwKeyVisible ? "text" : "password"} value={gwKey} placeholder="sk-…"
                      autoComplete="off" spellCheck={false}
                      onChange={(e) => setGwKey(e.target.value)} />
                    <button type="button" className="icon-button" title={gwKeyVisible ? "隐藏 Key" : "查看 Key"}
                      onClick={() => setGwKeyVisible((v) => !v)}>
                      {gwKeyVisible ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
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
                      const base = gwBase.trim(), key = gwKey.trim(), model = gwModel.trim(), provider = gwProvider.trim();
                      const empty = !base && !key && !model && !provider;
                      if (!empty && (!base || !key || !model || !provider)) {
                        notify("四项都要填：半截网关配置会让启动走「未配置」分支，更难排查");
                        return;
                      }
                      setGwBusy(true);
                      setGwBlocked("");
                      await rt.saveSettings(empty
                        ? { gateway: null }
                        : { gateway: { baseUrl: base, apiKey: key, model, providerId: provider, api: gwApi } });
                      const res = await rt.start();
                      setGwBusy(false);
                      /* "view" 是另一条会话在跑时的只读视图，不是重启成功 —— 以前当成 truthy 报了假绿 */
                      if (res === true) {
                        notify(empty ? "已清空自定义网关，Runtime 已按 .env.local / 环境变量重建" : "网关已生效，Runtime 已用新配置重启");
                      } else if (res === "view") {
                        notify("另一条会话还在执行：新 Key 已即时生效，模型 / 地址要等它结束后再重启");
                      } else {
                        const why = rt.error || "未知错误";
                        /* 被执行中的会话挡住时，错误留在表单里，旁边给出停止入口 */
                        if (/还有会话正在执行/.test(why)) setGwBlocked(why);
                        notify(`重启失败：${why}`);
                      }
                    })()}>
                    <RefreshCw size={14} /> {gwBusy ? "重启中…" : "保存并重启 Runtime"}
                  </button>
                  {gwBlocked && (
                    <button className="secondary-button" disabled={gwBusy}
                      title="停掉侧栏里还在执行的会话。欠费或网关不可用时那条会话自己停不下来"
                      onClick={() => void (async () => {
                        const api = window.cerebro?.abortBusy;
                        if (!api) { notify("当前窗口停不了会话"); return; }
                        setGwBusy(true);
                        const r = await api().catch(() => ({ ok: true as const, stopped: [] as string[] }));
                        setGwBusy(false);
                        if (r.stopped.length === 0) {
                          notify("没有还在执行的会话。再点一次「保存并重启」即可");
                        } else {
                          notify(`已停止 ${r.stopped.length} 条会话，正在用新配置重启`);
                          setGwBusy(true);
                          const again = await rt.start();
                          setGwBusy(false);
                          if (again === true) {
                            setGwBlocked("");
                            notify("已停止执行中的会话，Runtime 已用新配置重启");
                          } else {
                            notify(again === "view" ? "新 Key 已生效，模型稍后重建" : `仍未重启：${rt.error || "未知错误"}`);
                          }
                        }
                      })()}>
                      <Square size={12} /> 停止执行中的会话
                    </button>
                  )}
                  <button className="secondary-button" disabled={gwProbe?.state === "testing"}
                    title="用表单当前值真发一次最小请求，检查连通性与额度"
                    onClick={() => void runProbe({
                      baseUrl: gwBase.trim(), apiKey: gwKey.trim(), model: gwModel.trim(),
                      providerId: gwProvider.trim() || "custom", api: gwApi,
                    })}>
                    {gwProbe?.state === "testing" ? <Loader2 size={14} className="spin" /> : <Link2 size={14} />}
                    {gwProbe?.state === "testing" ? "测试中…" : "测试连通"}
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
                        api: gwApi,
                      };
                      await rt.saveSettings({ models: [...(rt.settings?.models ?? []), entry] });
                      notify(`已保存到「我的模型」：${entry.name}`);
                    })()}>
                    <Plus size={14} /> 保存为我的模型
                  </button>
                </div>
                {gwProbe && gwProbe.state !== "testing" && (
                  <div className={`gateway-probe ${gwProbe.state}`}>
                    <span>{gwProbe.text}</span>
                    {gwProbe.endpoint && <small>{gwProbe.endpoint}</small>}
                  </div>
                )}
                <p className="muted-text">
                  「测试连通」用表单当前值发一次最小请求，能查出 Key 无效、额度不足（402）、地址不对、超时；不会写入配置。
                  保存后新 Key 立即生效，模型 / 地址 / 协议变化时 Runtime 会强制重建。
                  凭据保存在本机 userData 的设置文件里，不进 git、不随包分发。
                  清空四项再保存则回退到 .env.local / 环境变量。
                </p>
              </div>

              <div className="setting-row">
                <div>
                  <b>模型网关</b>
                  <small>{rt.snapshot?.gateway ? `${rt.snapshot.gateway.providerId} @ ${rt.snapshot.gateway.baseUrl}` : "未配置（走cortex自带 provider）"}</small>
                </div>
                <span className={`tag ${rt.snapshot?.gateway ? "" : "muted"}`}>{rt.snapshot?.gateway ? "已钉模型" : "cortex自选"}</span>
              </div>

              {/*
                训练服务：训练数据导出面板的云端第三层。主进程代理发起
                （/v1/files + /v1/fine_tuning/jobs，OpenAI 兼容），密钥只进
                主进程设置，面板请求拿不到凭据。端点必须 https。
              */}
              <div className="setting-card">
                <h3>训练服务（OpenAI 兼容）</h3>
                <p className="muted-text">
                  供「训练数据导出」面板把样本提交到云端微调。数据离开本机前会在主进程脱敏；
                  端点必须是 https。密钥存本机设置，面板拿不到。
                </p>
                <div className="editor-fields">
                  <div className="field-row">
                    <label>端点</label>
                    <input value={tsBase} placeholder="https://api.openai.com"
                      onChange={(e) => setTsBase(e.target.value)} />
                  </div>
                  <div className="field-row">
                    <label>API Key</label>
                    <input type="password" value={tsKey} placeholder="sk-…"
                      onChange={(e) => setTsKey(e.target.value)} />
                  </div>
                  <div className="field-row">
                    <label>默认模型</label>
                    <input value={tsModel} placeholder="gpt-4o-mini-2024-07-18"
                      onChange={(e) => setTsModel(e.target.value)} />
                  </div>
                </div>
                <div className="editor-actions">
                  <button className="primary-button"
                    onClick={() => void (async () => {
                      const base = tsBase.trim(), key = tsKey.trim();
                      if (!base && !key) {
                        await rt.saveSettings({ trainingService: null });
                        notify("已清空训练服务配置");
                        return;
                      }
                      if (!/^(https:\/\/[a-z0-9.-]+(?::\d{1,5})?|http:\/\/(localhost|127\.0\.0\.1)(?::\d{1,5})?)$/i.test(base)) {
                        notify("端点必须是 https://host[:port]（外网强制加密）；本机自建服务可用 http://localhost[:port]");
                        return;
                      }
                      if (!key) { notify("API Key 不能为空"); return; }
                      await rt.saveSettings({ trainingService: { baseUrl: base, apiKey: key, model: tsModel.trim() || undefined } });
                      notify("训练服务已保存");
                    })()}>
                    保存训练服务
                  </button>
                </div>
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
                        <div className="model-lib-item" key={m.id}>
                          <div className={`model-lib-row ${isCurrent ? "current" : ""}`}>
                            <div className="model-lib-main">
                              <b>{m.name || m.model}</b>
                              <small>{m.providerId} · {m.model}</small>
                            </div>
                            {isCurrent ? (
                              <span className="tag ok">当前</span>
                            ) : (
                              <button className="secondary-button small"
                                onClick={() => void (async () => {
                                  await rt.saveSettings({ gateway: { baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model, providerId: m.providerId, api: m.api ?? "openai-completions" } });
                                  const res = await rt.start();
                                  notify(res === true ? `已切换到 ${m.name || m.model}`
                                    : res === "view" ? "另一条会话还在执行，新 Key 已生效，模型稍后重建" : `切换失败：${rt.error}`);
                                })}>
                                切换
                              </button>
                            )}
                            <button className="icon-button" title="编辑：把这条填进上方表单"
                              onClick={() => {
                                setGwBase(m.baseUrl); setGwKey(m.apiKey);
                                setGwModel(m.model); setGwProvider(m.providerId);
                                setGwApi(m.api ?? "openai-completions");
                                notify(`已把「${m.name || m.model}」填进表单`);
                              }}>
                              <Pencil size={13} />
                            </button>
                            <button className="icon-button" title="测试连通与额度" disabled={modelTesting === m.id}
                              onClick={() => void runProbe({
                                baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model,
                                providerId: m.providerId, api: m.api ?? "openai-completions",
                              }, m.id)}>
                              {modelTesting === m.id ? <Loader2 size={13} className="spin" /> : <Link2 size={13} />}
                            </button>
                            <button className="icon-button danger" title="删除"
                              onClick={() => void (async () => {
                                await rt.saveSettings({ models: models.filter((x) => x.id !== m.id) });
                                notify(`已删除模型：${m.name || m.model}`);
                              })}>
                              <Trash2 size={13} />
                            </button>
                          </div>
                          {modelProbe[m.id] && (
                            <div className={`model-probe ${modelProbe[m.id].ok ? "ok" : "fail"}`}>
                              {modelProbe[m.id].text}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {rt.models.length === 0 ? (
                <EmptyState title="读不到模型列表" hint="需要cortex就绪；模型的凭据状态由 ModelRegistry 真实探测。" />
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
                <div><b>会话</b><small>当前用户目录下的会话</small></div>
                <span className="tag">{rt.conversations.length} 个</span>
              </div>

              {!wsStats || !wsStats.root ? (
                <EmptyState title="工作区统计不可用" hint="需要cortex就绪后才能统计会话目录占用。" />
              ) : (
                <>
                  <div className="setting-row">
                    <div><b>工作区占用</b><small>{wsStats.root}</small></div>
                    <span className="tag">{formatBytes(wsStats.totalBytes)} · {wsStats.totalFiles} 文件</span>
                  </div>
                  <div className="space-rows" style={{ margin: "4px 0 12px" }}>
                    {wsStats.buckets.map((b) => (
                      <div className="space-row" key={b.key}>
                        <span className={`space-dot ${b.cleanable ? "cleanable" : ""}`} />
                        <span className="space-label" title={b.hint}>{b.label}</span>
                        <small>{b.files}</small>
                        <b>{formatBytes(b.bytes)}</b>
                        {b.cleanable && b.bytes > 0 && (
                          <button
                            className={`space-clean ${wsArmed === b.key ? "arm" : ""}`}
                            disabled={wsBusy}
                            title={wsArmed === b.key ? "再点一次确认删除" : b.hint}
                            onClick={() => void (async () => {
                              if (wsArmed !== b.key) {
                                setWsArmed(b.key);
                                window.setTimeout(() => setWsArmed((cur) => (cur === b.key ? null : cur)), 3000);
                                return;
                              }
                              setWsBusy(true);
                              const r = await rt.workspaceClean(b.key);
                              setWsBusy(false);
                              setWsArmed(null);
                              if (r.ok) await loadWsStats();
                              else notify(r.error || "清理失败");
                            })()}
                          >
                            {wsArmed === b.key ? "确认删除？" : "清理"}
                          </button>
                        )}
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
              <ScopePanel rt={rt} />
              <h3 data-rule-anchor="security-center">AI 安全防护</h3>
              <p className="muted-text">AI 智能分析、审批处理风险行为。</p>

              {/*
                ADR-0013 两个 P0：可交出的审计报告 + 本地脱敏代理。
                都默认关；审计报告开启时必须选一个本地输出目录才生效。
              */}
              <div className="setting-row">
                <div>
                  <b>审计报告（可交出）</b>
                  <small>
                    把本会话的 AI 行为编译成可独立验证的 HTML 报告（哈希链防篡改）。
                    输出到你指定的文件夹，接收方无需安装 Cortex。
                  </small>
                  {rt.settings?.proofExport?.enabled && (
                    <small style={{ display: "block", color: "#315fcb" }}>
                      输出目录：{rt.settings.proofExport.dir || "（未选择——请先选择）"}
                    </small>
                  )}
                </div>
                <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                  <button
                    type="button"
                    className="secondary-button small"
                    onClick={async () => {
                      const dir = await window.cerebro?.pickDirectory?.();
                      if (!dir) return;
                      await rt.saveSettings({ proofExport: { enabled: true, dir } });
                      notify(`审计报告输出目录：${dir}`);
                    }}
                  >
                    选择目录
                  </button>
                  <button
                    className={`switch ${rt.settings?.proofExport?.enabled ? "on" : ""}`}
                    onClick={async () => {
                      const cur = rt.settings?.proofExport;
                      if (!cur?.enabled && !cur?.dir) {
                        notify("先点「选择目录」指定报告存放位置，再开启");
                        return;
                      }
                      await rt.saveSettings({ proofExport: { enabled: !cur?.enabled, dir: cur?.dir ?? "" } });
                      notify(cur?.enabled ? "审计报告已关闭" : "审计报告已开启");
                    }}
                  >
                    {rt.settings?.proofExport?.enabled ? <><Check size={12} /> 开</> : "关"}
                  </button>
                </span>
              </div>
              <div className="setting-row">
                <div>
                  <b>技能飞轮（库容预算）</b>
                  <small>
                    技能库达到预算上限时，新建技能自动归档一条同域优先的低价值技能（腾笼换鸟，
                    归档可复活、永不删除）。候选只来自真实使用信号。关闭时只统计不干预。
                    {rt.settings?.skillFlywheel?.enabled
                      ? ` 当前开启，预算 ${rt.settings.skillFlywheel.budget ?? 40} 个。`
                      : " 当前关闭。"}
                  </small>
                  {rt.settings?.skillFlywheel?.enabled && (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
                      <span style={{ fontSize: 11.5, color: "#5c6b85" }}>预算</span>
                      <input
                        type="number"
                        min={10}
                        max={200}
                        defaultValue={rt.settings.skillFlywheel.budget ?? 40}
                        style={{ width: 72, padding: "3px 8px", borderRadius: 7, border: "1px solid #d7e1f0", fontSize: 12 }}
                        onBlur={async (e) => {
                          const n = Math.min(200, Math.max(10, Math.floor(Number(e.target.value) || 40)));
                          e.target.value = String(n);
                          await rt.saveSettings({ skillFlywheel: { enabled: true, budget: n } });
                          notify(`技能库预算已调整为 ${n} 个`);
                        }}
                      />
                      <span style={{ fontSize: 11, color: "#8b98ac" }}>个（10–200）</span>
                    </div>
                  )}
                </div>
                <button
                  className={`switch ${rt.settings?.skillFlywheel?.enabled ? "on" : ""}`}
                  onClick={async () => {
                    const on = !rt.settings?.skillFlywheel?.enabled;
                    await rt.saveSettings({ skillFlywheel: { enabled: on, budget: rt.settings?.skillFlywheel?.budget ?? 40 } });
                    notify(on ? `技能飞轮已开启（预算 ${rt.settings?.skillFlywheel?.budget ?? 40} 个，库满自动归档低价值技能）` : "技能飞轮已关闭（仅统计，不干预新建）");
                  }}
                >
                  {rt.settings?.skillFlywheel?.enabled ? <><Check size={12} /> 开</> : "关"}
                </button>
              </div>
              <div className="setting-row">
                <div>
                  <b>本地脱敏代理</b>
                  <small>
                    发送内容出网关前在本地替换敏感面（密钥 / 手机号 / 身份证 / 邮箱），
                    回答中的占位符本地还原；记录只落脱敏文本。
                    高置信规则、零弹窗：命中时对话区显示「已脱敏 N 处」徽标。
                  </small>
                </div>
                <button
                  className={`switch ${rt.settings?.redactProxy?.enabled ? "on" : ""}`}
                  onClick={async () => {
                    const on = !rt.settings?.redactProxy?.enabled;
                    await rt.saveSettings({ redactProxy: { enabled: on, exemptPatterns: rt.settings?.redactProxy?.exemptPatterns ?? [] } });
                    notify(on ? "脱敏代理已开启（密钥/手机号/身份证/邮箱自动替换）" : "脱敏代理已关闭");
                  }}
                >
                  {rt.settings?.redactProxy?.enabled ? <><Check size={12} /> 开</> : "关"}
                </button>
              </div>

              {!sec ? (
                <EmptyState title="安全配置不可用" hint="需要cortex就绪后才能读写安全中心配置。" />
              ) : (
                <>
                  <div className="setting-row" data-rule-anchor="behavior-review">
                    <div>
                      <b>模型行为智能审查</b>
                      <small>在工具执行前识别高风险操作并请求确认 —— 即使完全信任也生效。</small>
                    </div>
                    <button className={`switch ${sec.behaviorReview ? "on" : ""}`}
                      onClick={() => void saveSec({ ...sec, behaviorReview: !sec.behaviorReview })}>
                      {sec.behaviorReview ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="setting-row" data-rule-anchor="injection-protection">
                    <div>
                      <b>工具内容注入防护</b>
                      <small>识别工具返回中诱导危险操作的指令，命中时加注警告并留审计记录。</small>
                    </div>
                    <button className={`switch ${sec.injectionProtection ? "on" : ""}`}
                      onClick={() => void saveSec({ ...sec, injectionProtection: !sec.injectionProtection })}>
                      {sec.injectionProtection ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>

                  <h3 className="sub">沙箱安全</h3>
                  <div className="setting-row" data-rule-anchor="parallel-write-isolation">
                    <div>
                      <b>并行写仓库强制隔离</b>
                      <small>
                        多开多条会话写同一个 git 仓库时，把写类操作（写文件、改历史的命令）
                        的自动放行全部压掉、升级为人工确认——命中冲突的卡片带黄条说明。
                        默认关闭：只提示不拦截；开启后 deny 规则仍恒赢。
                      </small>
                    </div>
                    <button className={`switch ${sec.parallelWriteIsolation ? "on" : ""}`}
                      onClick={() => void saveSec({ ...sec, parallelWriteIsolation: !sec.parallelWriteIsolation })}>
                      {sec.parallelWriteIsolation ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="setting-row">
                    <div>
                      <b>沙箱安全</b>
                      <small>配置文件、命令、网络访问策略；规则优先于信任级别（拒绝规则在完全信任下同样拦截）。</small>
                    </div>
                    <button className={`switch ${sec.enabled ? "on" : ""}`}
                      onClick={() => void saveSec({ ...sec, enabled: !sec.enabled })}>
                      {sec.enabled ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div data-rule-anchor="command-rules">
                    <RuleEditor title="命令安全" desc="按优先级控制命令前缀的放行或询问"
                      rules={sec.commandRules}
                      onChange={(next) => void saveSec({ ...sec, commandRules: next })} />
                  </div>
                  <div data-rule-anchor="file-rules">
                    <RuleEditor title="文件安全" desc="按优先级控制文件路径的读取、写入和删除"
                      rules={sec.fileRules}
                      onChange={(next) => void saveSec({ ...sec, fileRules: next })} />
                  </div>
                  <div data-rule-anchor="network-rules">
                    <RuleEditor title="网络安全" desc="按优先级控制域名访问（写根域名可覆盖全部子域名）"
                      rules={sec.networkRules}
                      onChange={(next) => void saveSec({ ...sec, networkRules: next })} />
                  </div>

                  <div className="setting-row">
                    <div>
                      <b>自动备份</b>
                      <small>每轮对话修改文件之前自动备份原文件到本机备份目录。</small>
                    </div>
                    <button className={`switch ${sec.autoBackup.enabled ? "on" : ""}`}
                      onClick={() => void saveSec({ ...sec, autoBackup: { ...sec.autoBackup, enabled: !sec.autoBackup.enabled } })}>
                      {sec.autoBackup.enabled ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="gateway-grid">
                    <div className="field-row">
                      <label>备份总上限（MB）</label>
                      <input type="number" min={0} value={sec.autoBackup.totalCapMB}
                        onChange={(e) => void saveSec({ ...sec, autoBackup: { ...sec.autoBackup, totalCapMB: Number(e.target.value) || 0 } })} />
                    </div>
                    <div className="field-row">
                      <label>单文件大小上限（MB）</label>
                      <input type="number" min={0} value={sec.autoBackup.fileCapMB}
                        onChange={(e) => void saveSec({ ...sec, autoBackup: { ...sec.autoBackup, fileCapMB: Number(e.target.value) || 0 } })} />
                    </div>
                  </div>
                  <div className="editor-actions">
                    <button className="secondary-button" onClick={() => void rt.openBackupDir()}>
                      <FolderOpen size={13} /> 打开备份目录
                    </button>
                  </div>

                  <h3 className="sub">数据安全</h3>
                  <div className="setting-row" data-rule-anchor="sensitive-protection">
                    <div>
                      <b>敏感保护</b>
                      <small>检测并打码密钥、令牌等敏感信息的意外泄露（联网抓取结果）。</small>
                    </div>
                    <button className={`switch ${sec.sensitiveProtection ? "on" : ""}`}
                      onClick={() => void saveSec({ ...sec, sensitiveProtection: !sec.sensitiveProtection })}>
                      {sec.sensitiveProtection ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="setting-row" data-rule-anchor="delete-protection">
                    <div>
                      <b>删除保护</b>
                      <small>删除操作优先走确认而不是直接执行。</small>
                    </div>
                    <button className={`switch ${sec.deleteProtection ? "on" : ""}`}
                      onClick={() => void saveSec({ ...sec, deleteProtection: !sec.deleteProtection })}>
                      {sec.deleteProtection ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="setting-row" data-rule-anchor="batch-delete">
                    <div>
                      <b>批量删除审计</b>
                      <small>一次删除达到该数量时需审批。</small>
                    </div>
                    <input className="inline-input" type="number" min={0} value={sec.batchDeleteThreshold}
                      onChange={(e) => void saveSec({ ...sec, batchDeleteThreshold: Number(e.target.value) || 0 })} />
                  </div>
                  <div className="setting-row" data-rule-anchor="unmatched-delete">
                    <div>
                      <b>未匹配文件规则的删除</b>
                      <small>删除文件时优先匹配文件规则；未匹配规则时，按此设置处理。</small>
                    </div>
                    <select
                      className="form-select"
                      value={sec.unmatchedDelete}
                      style={{ width: 90 }}
                      onChange={(e) => void saveSec({ ...sec, unmatchedDelete: e.target.value as typeof sec.unmatchedDelete })}>
                      <option value="ask">询问</option>
                      <option value="allow">允许</option>
                      <option value="deny">拒绝</option>
                    </select>
                  </div>

                  <h3 className="sub">审计中心</h3>
                  <div className="editor-actions" style={{ justifyContent: "flex-start", gap: 8 }}>
                    <button className="secondary-button small" onClick={() => void (async () => {
                      await rt.securityAuditExport();
                      setAudit(await rt.securityAuditList(100));
                    })()}>
                      <Download size={12} /> 导出日志
                    </button>
                    <button className="secondary-button small" onClick={() => void (async () => {
                      await rt.securityAuditClear();
                      setAudit([]);
                      notify("已清空审计记录");
                    })()}>
                      <Eraser size={12} /> 清空记录
                    </button>
                    <button className="ghost-button small" onClick={() => void (async () => setAudit(await rt.securityAuditList(100)))}>
                      <RefreshCw size={12} /> 刷新
                    </button>
                  </div>
                  {audit.length === 0 ? (
                    <p className="muted-text">暂无拦截 / 放行记录。安全中心生效后，这里的每一条决策都可追溯。</p>
                  ) : (
                    <div className="audit-list">
                      {audit.map((a, i) => (
                        <div className="audit-item" key={`${a.ts}-${i}`}>
                          <span className={`tag ${a.action === "blocked" ? "danger" : a.action === "backup" || a.action === "masked" ? "" : "ok"}`}>
                            {a.kind}
                          </span>
                          <span className="audit-detail">{a.detail}</span>
                          <span className="audit-time">
                            {new Date(a.ts).toLocaleString("zh-CN", { hour12: false })}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  <h3 className="sub">沙箱执行</h3>
                  <p className="muted-text">
                    上面的规则是<strong>策略</strong>（命令在宿主上跑、事前判定）；沙箱是<strong>强制</strong> ——
                    命令在容器里跑，看不到会话目录之外的任何路径，规则绕不过也不需要绕。
                  </p>
                  <div className="setting-row" data-rule-anchor="sandbox-mode">
                    <div>
                      <b>执行模式</b>
                      <small>{sbxProbe ? sbxProbe.isolation : "探测中…"}</small>
                    </div>
                    <div className="seg">
                      <button className={(sec.sandbox?.mode ?? "off") === "off" ? "selected" : ""}
                        onClick={() => void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), mode: "off" } })}>
                        宿主
                      </button>
                      <button className={sec.sandbox?.mode === "docker" ? "selected" : ""}
                        onClick={() => void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), mode: "docker" } })}>
                        Docker 沙箱
                      </button>
                      {/**
                       * 平台原生沙箱：macOS 是 seatbelt，Linux 是 bwrap。
                       *
                       * 只显示**当前平台那一个**，不并列两个：
                       * 另一个在这个平台上永远不可用，显示出来只会让人点了
                       * 之后收到"仅 macOS 可用"，属于制造无效选择。
                       */}
                      {platformNativeMode && (
                        <button className={sec.sandbox?.mode === platformNativeMode ? "selected" : ""}
                          onClick={() => void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), mode: platformNativeMode } })}>
                          {platformNativeMode === "seatbelt" ? "macOS 沙盒" : "bubblewrap 沙盒"}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="setting-row">
                    <div>
                      <b>沙箱可用性</b>
                      <small>
                        {sbxProbe ? probeText : "探测中…"}
                      </small>
                    </div>
                    <span className={`tag ${!sbxProbe ? "" : probeReady ? "ok" : "danger"}`}>
                      {!sbxProbe ? "—" : probeReady ? (probeDegraded ? "缺镜像" : "可用") : "不可用"}
                    </span>
                  </div>
                  <div className="setting-row">
                    <div>
                      <b>沙箱不可用时拒绝执行</b>
                      <small>fail-closed：docker 挂了也不回落宿主，宁可命令不跑（关掉则回落并在输出里标明）</small>
                    </div>
                    <button className={`switch ${sec.sandbox?.failClosed !== false ? "on" : ""}`}
                      onClick={() => void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), failClosed: !(sec.sandbox?.failClosed !== false) } })}>
                      {sec.sandbox?.failClosed !== false ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="setting-row">
                    <div>
                      <b>允许容器出网</b>
                      <small>默认关闭（--network none）。开启后容器可联网，但受下面的域名裁决约束</small>
                    </div>
                    <button className={`switch ${sec.sandbox?.allowNetwork ? "on" : ""}`}
                      onClick={() => void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), allowNetwork: !sec.sandbox?.allowNetwork } })}>
                      {sec.sandbox?.allowNetwork ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="setting-row">
                    <div>
                      <b>域名级出网裁决</b>
                      <small>
                        出网走 CONNECT 代理按域名裁决（对齐 WorkBuddy 的 LocalProxy）。
                        不认 http_proxy 的裸 socket 程序会绕过它 —— 已知边界，不粉饰
                      </small>
                    </div>
                    <button className={`switch ${sec.sandbox?.egress?.enabled ? "on" : ""}`}
                      onClick={() => void saveSec({
                        ...sec,
                        sandbox: {
                          ...(sec.sandbox ?? DEFAULT_SBX_VIEW),
                          egress: { ...(sec.sandbox?.egress ?? DEFAULT_SBX_VIEW.egress), enabled: !sec.sandbox?.egress?.enabled },
                        },
                      })}>
                      {sec.sandbox?.egress?.enabled ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="setting-row">
                    <div>
                      <b>未命中域名规则时</b>
                      <small>deny = 只有名单里的域名能出网（默认，fail-closed）</small>
                    </div>
                    <div className="seg">
                      <button className={(sec.sandbox?.egress?.default ?? "deny") === "deny" ? "selected" : ""}
                        onClick={() => void saveSec({
                          ...sec,
                          sandbox: {
                            ...(sec.sandbox ?? DEFAULT_SBX_VIEW),
                            egress: { ...(sec.sandbox?.egress ?? DEFAULT_SBX_VIEW.egress), default: "deny" },
                          },
                        })}>
                        默认拒绝
                      </button>
                      <button className={sec.sandbox?.egress?.default === "allow" ? "selected" : ""}
                        onClick={() => void saveSec({
                          ...sec,
                          sandbox: {
                            ...(sec.sandbox ?? DEFAULT_SBX_VIEW),
                            egress: { ...(sec.sandbox?.egress ?? DEFAULT_SBX_VIEW.egress), default: "allow" },
                          },
                        })}>
                        默认允许
                      </button>
                    </div>
                  </div>
                  <RuleEditor title="出网域名" desc="按优先级控制容器能访问哪些域名（写根域名可覆盖全部子域名）"
                    rules={sec.sandbox?.egress?.rules ?? []}
                    onChange={(next) => void saveSec({
                      ...sec,
                      sandbox: {
                        ...(sec.sandbox ?? DEFAULT_SBX_VIEW),
                        egress: { ...(sec.sandbox?.egress ?? DEFAULT_SBX_VIEW.egress), rules: next },
                      },
                    })} />
                  <div className="gateway-grid">
                    <div className="field-row">
                      <label>内存上限（MB）</label>
                      <input type="number" min={64} value={sec.sandbox?.memoryMB ?? 1024}
                        onChange={(e) => void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), memoryMB: Number(e.target.value) || 1024 } })} />
                    </div>
                    <div className="field-row">
                      <label>CPU 上限（核）</label>
                      <input type="number" min={0.1} step={0.5} value={sec.sandbox?.cpus ?? 2}
                        onChange={(e) => void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), cpus: Number(e.target.value) || 2 } })} />
                    </div>
                  </div>
                  <div className="gateway-grid">
                    <div className="field-row">
                      <label>进程数上限</label>
                      <input type="number" min={16} value={sec.sandbox?.pidsLimit ?? 256}
                        onChange={(e) => void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), pidsLimit: Number(e.target.value) || 256 } })} />
                    </div>
                    <div className="field-row">
                      <label>命令超时（秒）</label>
                      <input type="number" min={1} value={sec.sandbox?.timeoutSec ?? 120}
                        onChange={(e) => void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), timeoutSec: Number(e.target.value) || 120 } })} />
                    </div>
                  </div>
                  <p className="muted-text">
                    镜像与容器内 shell 走设置文件（<code>security.sandbox.image / shell</code>）。
                    默认 <code>node:22-alpine</code> 只带 node/npm/sh，<strong>没有 bash 和 git</strong> ——
                    需要它们在容器里可用时，请换一个自带这些工具的镜像。
                  </p>

                  <h3 className="sub">附加挂载（读写删分别授权）</h3>
                  <p className="muted-text">
                    会话目录恒为可读写。这里按<strong>最小权限</strong>把外部目录挂进容器：
                    只给读就不给写，给了写才谈删。
                    注意 —— 写与删同属目录项变更，<strong>无法只给其一</strong>：
                    只给其一时会降级为只读（取更严一侧），执行输出里会写明。
                  </p>
                  {(sec.sandbox?.mounts ?? []).map((m, i) => (
                    <div className="sec-rule-row" key={`mnt-${i}`}>
                      <input value={m.path} placeholder="~/docs 或 /绝对路径" style={{ flex: 2 }}
                        onChange={(e) => {
                          const next = [...(sec.sandbox?.mounts ?? [])];
                          next[i] = { ...next[i], path: e.target.value };
                          void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), mounts: next } });
                        }} />
                      <label className="check-label">
                        <input type="checkbox" checked={m.read}
                          onChange={(e) => {
                            const next = [...(sec.sandbox?.mounts ?? [])];
                            next[i] = { ...next[i], read: e.target.checked };
                            void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), mounts: next } });
                          }} />读
                      </label>
                      <label className="check-label">
                        <input type="checkbox" checked={m.write}
                          onChange={(e) => {
                            const next = [...(sec.sandbox?.mounts ?? [])];
                            next[i] = { ...next[i], write: e.target.checked };
                            void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), mounts: next } });
                          }} />写
                      </label>
                      <label className="check-label">
                        <input type="checkbox" checked={m.delete}
                          onChange={(e) => {
                            const next = [...(sec.sandbox?.mounts ?? [])];
                            next[i] = { ...next[i], delete: e.target.checked };
                            void saveSec({ ...sec, sandbox: { ...(sec.sandbox ?? DEFAULT_SBX_VIEW), mounts: next } });
                          }} />删
                      </label>
                      <button className="icon-button" title="移除"
                        onClick={() => void saveSec({
                          ...sec,
                          sandbox: {
                            ...(sec.sandbox ?? DEFAULT_SBX_VIEW),
                            mounts: (sec.sandbox?.mounts ?? []).filter((_, j) => j !== i),
                          },
                        })}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                  <button className="secondary-button small"
                    onClick={() => void saveSec({
                      ...sec,
                      sandbox: {
                        ...(sec.sandbox ?? DEFAULT_SBX_VIEW),
                        mounts: [...(sec.sandbox?.mounts ?? []), { path: "", read: true, write: false, delete: false }],
                      },
                    })}>
                    <Plus size={12} /> 添加挂载
                  </button>

                  <h3 className="sub">进程策略（环境裁剪）</h3>
                  <p className="muted-text">
                    容器里<strong>没有</strong>某个程序，就真的无法调用它 —— 这是内核级事实。
                    但<strong>「不许运行某个已存在的程序」无法在容器内可靠强制</strong>
                    （外层包装只检查首个命令词，会被 <code>a; b</code> 复合命令绕过；实测）。
                    所以这里只做两件能真正生效的事：声明不该存在的程序 → 存在就拒绝执行；声明要用的 → 缺失时告警。
                  </p>
                  <div className="setting-row">
                    <div>
                      <b>启用进程策略</b>
                      <small>拒绝在"具备不该有能力"的镜像里执行命令（换镜像才是根本手段）</small>
                    </div>
                    <button className={`switch ${sec.sandbox?.process?.enabled ? "on" : ""}`}
                      onClick={() => void saveSec({
                        ...sec,
                        sandbox: {
                          ...(sec.sandbox ?? DEFAULT_SBX_VIEW),
                          process: { ...(sec.sandbox?.process ?? DEFAULT_SBX_VIEW.process), enabled: !sec.sandbox?.process?.enabled },
                        },
                      })}>
                      {sec.sandbox?.process?.enabled ? <><Check size={12} /> 开</> : "关"}
                    </button>
                  </div>
                  <div className="gateway-grid">
                    <div className="field-row">
                      <label>不应存在（逗号分隔，命中即拒绝执行）</label>
                      <input
                        defaultValue={(sec.sandbox?.process?.denied ?? []).join(", ")}
                        placeholder="curl, nc, git"
                        onBlur={(e) => void saveSec({
                          ...sec,
                          sandbox: {
                            ...(sec.sandbox ?? DEFAULT_SBX_VIEW),
                            process: {
                              ...(sec.sandbox?.process ?? DEFAULT_SBX_VIEW.process),
                              denied: e.target.value.split(",").map((x) => x.trim()).filter(Boolean),
                            },
                          },
                        })} />
                    </div>
                    <div className="field-row">
                      <label>预期要用（缺失只告警）</label>
                      <input
                        defaultValue={(sec.sandbox?.process?.allowed ?? []).join(", ")}
                        placeholder="node, npm"
                        onBlur={(e) => void saveSec({
                          ...sec,
                          sandbox: {
                            ...(sec.sandbox ?? DEFAULT_SBX_VIEW),
                            process: {
                              ...(sec.sandbox?.process ?? DEFAULT_SBX_VIEW.process),
                              allowed: e.target.value.split(",").map((x) => x.trim()).filter(Boolean),
                            },
                          },
                        })} />
                    </div>
                  </div>

                  <h3 className="sub">信任与路径守卫</h3>
                  <div className="setting-row">
                    <div>
                      <b>信任级别</b>
                      <small>partial = bash / powershell 走审批；full = 放行（安全规则仍然生效）</small>
                    </div>
                    <div className="seg">
                      <button className={rt.trust === "partial" ? "selected" : ""} onClick={() => void rt.setTrust("partial")}>部分信任</button>
                      <button className={rt.trust === "full" ? "selected" : ""} onClick={() => void rt.setTrust("full")}>完全信任</button>
                    </div>
                  </div>
                  <div className="setting-row">
                    <div><b>bash 当前行为</b>
                      <small>{rt.snapshot?.bash === "blocked" ? "命令不会执行，理由回给模型" : "命令可执行（受安全规则与审批约束）"}</small>
                    </div>
                    <span className={`tag ${rt.snapshot?.bash === "blocked" ? "" : "danger"}`}>
                      {rt.snapshot?.bash === "blocked" ? "已阻断" : "未隔离"}
                    </span>
                  </div>
                  <div className="setting-row">
                    <div><b>文件写入</b><small>任何信任级别下都受会话目录约束</small></div>
                    <span className="task-status 已完成">始终隔离</span>
                  </div>
                  <p className="muted-text">
                    <ShieldCheck size={12} /> 安全中心的规则、删除保护与行为审查在 <strong>完全信任下同样生效</strong> ——
                    信任级别回答"工具要不要人确认"，安全规则回答"这件事用户明说了怎么处理"。
                  </p>

                  <h4>路径守卫自检</h4>
                  <p className="muted-text">
                    下面是本次运行对这几条路径真实调用 <code>decidePath()</code> 的结果 —— 换会话或换工作区，结果会跟着变。
                  </p>
                  {rt.guard.length === 0 ? (
                    <EmptyState title="未取到守卫结果" hint="需要cortex就绪。" />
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
                </>
              )}
            </>
          )}

          {tab === "插件" && <PluginPanel notify={notify} />}

          {tab === "应用管理" && (
            <>
              <h3>应用管理</h3>
              {!rt.env ? (
                <EmptyState title="读不到进程信息" hint="需要 Electron 主进程提供。" />
              ) : (
                <>
                  <div className="setting-row"><div><b>应用版本</b><small>cortex</small></div><span>{rt.env.appVersion}</span></div>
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