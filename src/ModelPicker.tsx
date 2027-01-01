/**
 * 对话框右下角的模型选择器 + 内联自定义配置。
 *
 * 对齐 WorkBuddy 的交互：底部直接选模型，旁边就有「自定义配置」，
 * 不用为了加一个模型跑到设置页去翻。
 *
 * ## 数据来源
 *
 *   · 当前在用：settings 里的「会话覆盖优先、全局默认兜底」
 *   · 可选清单：settings.models（用户存过的端点）+ snapshot 里的模型列表
 *   · 切换 = 选作用范围后写 settings.conversationModels 或 gateway，再重启 Runtime
 *     仅此会话只影响当前会话；全部会话改全局默认，并解除当前会话的覆盖
 *
 * ⚠️ 不伪造"可选模型"：Pi 引擎换不了 provider 人格，能换的只有
 * 网关端点与模型 id。所以这里列的是"你配过的端点"，不是厂商全家桶。
 */
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronUp, Plus, Settings2, Trash2, X } from "lucide-react";
import type { Runtime } from "./usePiRuntime";
import type { CustomModel, ProviderApi, RouteGroupView } from "./bridge";

const GROUP_TEMPLATES = [
  { kind: "never-stuck", name: "永不卡住", strategy: "ordered", description: "主路失败时按你配的顺序依次换路。" },
  { kind: "spread-evenly", name: "均匀分担", strategy: "rotate", description: "失败后从上次换到的下一位开始找。" },
  { kind: "balanced-use", name: "最省优先", strategy: "least-used", description: "失败后优先选换路次数最少的那条。" },
  { kind: "least-called", name: "调用最少", strategy: "usage", description: "失败后换到真实回复次数最少的端点。" },
  { kind: "fastest-first", name: "响应最快", strategy: "fastest", description: "失败后换到实测回复最快的端点，未测的轮流探测。" },
] as const;

function apiLabel(api: ProviderApi | undefined): string {
  return api === "anthropic-messages" ? "Anthropic 兼容" : "OpenAI 兼容";
}

export function ModelPicker({ rt, notify, onOpenSettings }: {
  rt: Runtime;
  notify: (m: string) => void;
  onOpenSettings: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({
    name: "", baseUrl: "", apiKey: "", model: "", providerId: "", api: "openai-completions" as ProviderApi,
  });
  /**
   * 本地镜像一份模型列表。
   *
   * 为什么不能只读 rt.settings.models：saveSettings 虽然会 setSettings，
   * 但本组件的弹层是条件渲染，保存瞬间一次重渲染不一定落到新值上，
   * 实测出现「后端已存、列表还是空」。保存成功后显式把返回结果写进
   * 本地 state，UI 与磁盘立刻一致。
   */
  const [localModels, setLocalModels] = useState<CustomModel[]>([]);
  useEffect(() => { setLocalModels(rt.settings?.models ?? []); }, [rt.settings?.models]);
  const [localChain, setLocalChain] = useState<Array<{ providerId: string; model: string }>>([]);
  useEffect(() => { setLocalChain(rt.settings?.fallbackChain ?? []); }, [rt.settings?.fallbackChain]);
  const [localGroups, setLocalGroups] = useState<RouteGroupView[]>([]);
  const [activeGroupId, setActiveGroupId] = useState("");
  useEffect(() => {
    setLocalGroups(rt.settings?.routeGroups ?? []);
    setActiveGroupId(rt.settings?.activeRouteGroupId ?? "");
  }, [rt.settings?.routeGroups, rt.settings?.activeRouteGroupId]);

  /**
   * 当前会话 id。snapshot 是运行时真值：start() 直调不会改 settings.conversationId，
   * 只看 settings 会把覆盖写到上一条会话上（实测门禁踩到）。
   */
  const [identityConv, setIdentityConv] = useState("");
  /**
   * 菜单打开时向主进程取一次权威会话 id。
   * 渲染层的 snapshot/settings 镜像可能落后（例如门禁或外部脚本直接调 start()），
   * 只靠镜像会把会话级模型写到上一条会话上 —— 实测踩到。
   */
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void window.cerebro?.identity?.()
      .then((i) => { if (alive) setIdentityConv(i?.conversationId ?? ""); })
      .catch(() => {});
    return () => { alive = false; };
  }, [open]);
  const convId = identityConv || rt.snapshot?.conversationId || rt.settings?.conversationId
    || rt.conversations.find((c) => c.active)?.id || "";
  const pinnedGateway = convId ? rt.settings?.conversationModels?.[convId] : undefined;
  const pinned = Boolean(pinnedGateway);
  const [scope, setScope] = useState<"session" | "global">(pinned ? "session" : "global");
  /** 切到另一条会话时按那条会话自身的状态重置作用域，不继承上一条的选择。 */
  useEffect(() => { setScope(pinned ? "session" : "global"); }, [convId, pinned]);

  /**
   * 弹层从底部锚点向上展开，内容一多顶部就会越出视口（顶部被截断）。
   * 打开时量一下锚点上方还剩多少空间，按实际可用高度限高，内部各区自行滚动。
   */
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [maxH, setMaxH] = useState<number | null>(null);
  useEffect(() => {
    if (!open) { setMaxH(null); return; }
    const measure = () => {
      const anchor = menuRef.current?.parentElement?.getBoundingClientRect();
      if (!anchor) return;
      /* 弹层底边在锚点底部上方 34px（见 .model-menu 的 bottom），留 8px 视口边距 */
      const menuBottomY = anchor.bottom - 34;
      const space = menuBottomY - 8;
      setMaxH(Math.max(240, Math.min(480, space)));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open]);

  const models = localModels;
  /* settings 是 SSR 镜像，snapshot.gateway 只在真正重建后才更新；先按配置显示 */
  const gw = pinnedGateway ?? rt.settings?.gateway ?? rt.snapshot?.gateway;
  const current = gw ? `${gw.providerId}/${gw.model}` : "未选定";

  // 关掉弹层时顺手收起表单，避免下次打开还挂着半截输入
  useEffect(() => {
    if (!open) setAddOpen(false);
  }, [open]);

  const switchTo = async (m: CustomModel) => {
    setBusy(true);
    const gateway = { baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model, providerId: m.providerId, api: m.api ?? "openai-completions" };
    if (scope === "session") {
      if (!convId) {
        setBusy(false);
        notify("还没有会话 id，先新建或切到一条会话");
        return;
      }
      await rt.saveSettings({ conversationModels: { ...(rt.settings?.conversationModels ?? {}), [convId]: gateway } });
    } else {
      /* 全局默认：同时解除本会话的覆盖，否则点了「全部会话」这条仍用旧模型 */
      const next = { ...(rt.settings?.conversationModels ?? {}) };
      delete next[convId];
      await rt.saveSettings({ gateway, conversationModels: next });
    }
    const res = await rt.start();
    setBusy(false);
    setOpen(false);
    /* "view" 是只读视图，不是切换成功 —— 不能当成 truthy 报假绿 */
    notify(res === true ? `已${scope === "session" ? "在此会话" : "全局"}切换到 ${m.name || m.model}`
      : res === "view" ? "另一条会话还在执行，新 Key 已生效，模型稍后重建" : `切换失败：${rt.error}`);
  };

  const restoreGlobal = async () => {
    if (!pinned || !convId) return;
    setBusy(true);
    const next = { ...(rt.settings?.conversationModels ?? {}) };
    delete next[convId];
    await rt.saveSettings({ conversationModels: next });
    const res = await rt.start();
    setBusy(false);
    setOpen(false);
    notify(res === true ? "此会话已恢复全局默认模型" : `恢复失败：${rt.error}`);
  };

  const activeGroup = localGroups.find((g) => g.id === activeGroupId && g.enabled);

  const saveChain = async (next: Array<{ providerId: string; model: string }>) => {
    setLocalChain(next);
    const saved = await rt.saveSettings(activeGroup
      ? {
        fallbackChain: next,
        routeGroups: localGroups.map((g) => g.id === activeGroup.id ? { ...g, members: next } : g),
      }
      : { fallbackChain: next });
    const fresh = saved?.fallbackChain ?? next;
    setLocalChain(fresh);
    if (saved?.routeGroups) setLocalGroups(saved.routeGroups);
    notify(fresh.length === 0
      ? "已关闭备用：失败后不换模型"
      : `${activeGroup ? `路由组「${activeGroup.name}」` : "备用顺序"}：${fresh.map((r) => r.model).join(" → ")}`);
  };

  const applyTemplate = async (t: typeof GROUP_TEMPLATES[number], enable: boolean) => {
    const members = models
      .filter((m) => !gw || m.providerId !== gw.providerId || m.model !== gw.model)
      .slice(0, 8)
      .map((m) => ({ providerId: m.providerId, model: m.model }));
    if (members.length === 0) {
      notify("至少再配一个端点才能建组；先用「自定义配置」加一个");
      return;
    }
    const existing = localGroups.find((g) => g.id === t.kind);
    const group: RouteGroupView = {
      id: t.kind, name: t.name, strategy: t.strategy,
      members, enabled: true, template: t.kind,
    };
    const groups = existing
      ? localGroups.map((g) => g.id === group.id ? group : g)
      : [...localGroups, group];
    const nextActive = enable ? group.id : activeGroupId;
    const saved = await rt.saveSettings({
      routeGroups: groups,
      activeRouteGroupId: nextActive,
      fallbackChain: enable ? members : rt.settings?.fallbackChain ?? [],
    });
    setLocalGroups(saved?.routeGroups ?? groups);
    setActiveGroupId(saved?.activeRouteGroupId ?? nextActive);
    setLocalChain(enable ? members : rt.settings?.fallbackChain ?? []);
    notify(enable ? `已启用路由组「${t.name}」` : `已创建路由组「${t.name}」，可在下方调整备用顺序`);
  };

  const toggleGroup = async (id: string) => {
    const group = localGroups.find((g) => g.id === id);
    if (!group) return;
    const nextActive = activeGroupId === id ? "" : id;
    const saved = await rt.saveSettings({
      activeRouteGroupId: nextActive,
      fallbackChain: nextActive ? group.members : rt.settings?.fallbackChain ?? [],
    });
    setActiveGroupId(saved?.activeRouteGroupId ?? nextActive);
    setLocalChain(nextActive ? group.members : rt.settings?.fallbackChain ?? []);
    notify(nextActive ? `已启用「${group.name}」` : "已停用路由组，回到原备用链");
  };

  const inChain = (providerId: string, model: string) =>
    localChain.some((r) => r.providerId === providerId && r.model === model);

  const chainName = (providerId: string, model: string) => {
    const hit = models.find((m) => m.providerId === providerId && m.model === model);
    return hit?.name || model;
  };

  const moveChain = (from: number, to: number) => {
    if (to < 0 || to >= localChain.length) return;
    const copy = localChain.slice();
    const [item] = copy.splice(from, 1);
    copy.splice(to, 0, item);
    void saveChain(copy);
  };

  const saveNew = async () => {
    if (!draft.baseUrl.trim() || !draft.model.trim() || !draft.providerId.trim()) {
      notify("Base URL、模型 ID、Provider 三项必填");
      return;
    }
    const entry: CustomModel = {
      id: `model-${Date.now()}`,
      name: draft.name.trim() || draft.model.trim(),
      baseUrl: draft.baseUrl.trim(),
      apiKey: draft.apiKey.trim(),
      model: draft.model.trim(),
      providerId: draft.providerId.trim(),
      api: draft.api,
    };
    const next = await rt.saveSettings({ models: [...models, entry] });
    const fresh = next?.models ?? [...models, entry];
    setLocalModels(fresh);
    setDraft({ name: "", baseUrl: "", apiKey: "", model: "", providerId: "", api: "openai-completions" });
    setAddOpen(false);
    notify(`已添加模型：${entry.name}，点它即可切换`);
  };

  return (
    <div className="model-picker">
      <button className={`model-btn ${busy ? "busy" : ""}`} onClick={() => setOpen(!open)} title="选择或配置模型">
        <span className="model-dot" />
        <span className="model-cur">{current}</span>
        <ChevronDown size={12} />
      </button>

      {open && (
        <>
          <div className="model-backdrop" onClick={() => setOpen(false)} />
          <div className="model-menu" ref={menuRef} style={maxH ? { maxHeight: maxH } : undefined} onClick={(e) => e.stopPropagation()}>
            <div className="model-menu-head">
              <b>模型</b>
              <button className="icon-button" onClick={() => setOpen(false)}><X size={13} /></button>
            </div>

            <div className="model-menu-scroll">
            <div className="mf-row model-scope" style={{ padding: "0 4px 6px" }}>
              <label>作用范围</label>
              <div className="mf-api">
                <button type="button" className={scope === "session" ? "on" : ""}
                  title="只改当前会话，其他会话不受影响"
                  onClick={() => setScope("session")}>仅此会话</button>
                <button type="button" className={scope === "global" ? "on" : ""}
                  title="改全局默认，并解除当前会话的单独设置"
                  onClick={() => setScope("global")}>全部会话</button>
              </div>
            </div>
            {pinned && (
              <p className="model-fallback-hint" style={{ padding: "0 4px 6px" }}>
                本会话已单独指定模型；点「恢复全局默认」可让它跟随全局设置。
              </p>
            )}

            <div className="model-list">
              {models.length === 0 && (
                <p className="model-empty">还没有保存的模型，点下面「自定义配置」添加。</p>
              )}
              {models.map((m) => {
                const isCurrent = gw?.providerId === m.providerId && gw?.model === m.model;
                return (
                  <div className={`model-item ${isCurrent ? "current" : ""}`} key={m.id}>
                    <button className="model-item-main" onClick={() => void switchTo(m)} disabled={busy}>
                      <span className="model-item-name">{m.name || m.model}</span>
                      <small>{apiLabel(m.api)} · {m.providerId}/{m.model}</small>
                    </button>
                    {isCurrent ? (
                      <Check size={13} className="model-check" />
                    ) : (
                      <button className="icon-button danger" title="删除"
                        onClick={() => void (async () => {
                          const rest = models.filter((x) => x.id !== m.id);
                          const next = await rt.saveSettings({ models: rest });
                          setLocalModels(next?.models ?? rest);
                          notify(`已删除：${m.name || m.model}`);
                        })()}>
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {!addOpen && (
              <>
              <div className="model-groups">
                <div className="model-fallback-head">
                  <b>路由组</b>
                  {activeGroup && <span>{activeGroup.name}</span>}
                </div>
                <p className="model-fallback-hint">
                  把已配端点编成组；只在当前模型失败后按策略换路，不改主模型。
                </p>
                {GROUP_TEMPLATES.map((t) => {
                  const existing = localGroups.find((g) => g.id === t.kind);
                  const on = activeGroupId === t.kind;
                  return (
                    <div className={`model-group-card ${on ? "on" : ""}`} key={t.kind}>
                      <div className="model-group-head">
                        <b>{t.name}</b>
                        <span className="model-group-tag">{t.strategy}</span>
                      </div>
                      <p>{t.description}</p>
                      <div className="model-group-actions">
                        {existing ? (
                          <button disabled={busy} onClick={() => void toggleGroup(t.kind)}>
                            {on ? "停用" : "启用"}
                          </button>
                        ) : (
                          <>
                            <button disabled={busy} onClick={() => void applyTemplate(t, true)}>添加</button>
                            <button disabled={busy} onClick={() => void applyTemplate(t, false)}>先编辑</button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="model-fallback">
                <div className="model-fallback-head">
                  <b>备用顺序</b>
                  {localChain.length > 0 && <span>{localChain.length}</span>}
                </div>
                <p className="model-fallback-hint">
                  当前模型重试仍失败时，才按这个顺序换，并在对话里说明。不配就不换。
                </p>
                {localChain.length === 0 ? (
                  <p className="model-empty">还没有备用。加入后，当前模型重试失败才会按这个顺序换。</p>
                ) : (
                  localChain.map((r, i) => (
                    <div className="model-fallback-item" key={`${r.providerId}/${r.model}`}>
                      <span className="model-fallback-idx">{i + 1}</span>
                      <span className="model-fallback-name">
                        {chainName(r.providerId, r.model)}
                        <small>{r.providerId}/{r.model}</small>
                      </span>
                      <button className="icon-button" title="上移" disabled={i === 0 || busy}
                        onClick={() => moveChain(i, i - 1)}><ChevronUp size={12} /></button>
                      <button className="icon-button" title="下移" disabled={i === localChain.length - 1 || busy}
                        onClick={() => moveChain(i, i + 1)}><ChevronDown size={12} /></button>
                      <button className="icon-button danger" title="移出备用" disabled={busy}
                        onClick={() => void saveChain(localChain.filter((_, j) => j !== i))}>
                        <X size={12} />
                      </button>
                    </div>
                  ))
                )}
                {models.filter((m) => !(gw?.providerId === m.providerId && gw?.model === m.model) && !inChain(m.providerId, m.model)).length === 0 && models.length <= 1 ? (
                  <p className="model-empty">备用只能从已保存、且不是当前在用的模型里选。先用「自定义配置」再加一个。</p>
                ) : (
                  models
                    .filter((m) => !(gw?.providerId === m.providerId && gw?.model === m.model) && !inChain(m.providerId, m.model))
                    .map((m) => (
                      <button className="model-fallback-add" key={m.id} disabled={busy}
                        onClick={() => void saveChain([...localChain, { providerId: m.providerId, model: m.model }])}>
                        <Plus size={12} /> 加入 {m.name || m.model}
                      </button>
                    ))
                )}
              </div>
              </>
            )}

            </div>

            {addOpen ? (
              <div className="model-form">
                <div className="mf-row">
                  <label>显示名</label>
                  <input value={draft.name} placeholder="例如 百智 DeepSeek" autoFocus
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                </div>
                <div className="mf-row">
                  <label>接口</label>
                  <div className="mf-api">
                    <button type="button" className={draft.api === "openai-completions" ? "on" : ""}
                      onClick={() => setDraft({ ...draft, api: "openai-completions" })}>OpenAI 兼容</button>
                    <button type="button" className={draft.api === "anthropic-messages" ? "on" : ""}
                      onClick={() => setDraft({ ...draft, api: "anthropic-messages" })}>Anthropic 兼容</button>
                  </div>
                </div>
                <div className="mf-row">
                  <label>Base URL</label>
                  <input value={draft.baseUrl} placeholder={draft.api === "anthropic-messages" ? "https://api.anthropic.com" : "https://…/v1"}
                    onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })} />
                </div>
                <div className="mf-row">
                  <label>API Key</label>
                  <input type="password" value={draft.apiKey} placeholder="sk-…"
                    onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })} />
                </div>
                <div className="mf-grid">
                  <div className="mf-row">
                    <label>模型 ID</label>
                    <input value={draft.model} placeholder="deepseek-v4-flash"
                      onChange={(e) => setDraft({ ...draft, model: e.target.value })} />
                  </div>
                  <div className="mf-row">
                    <label>Provider</label>
                    <input value={draft.providerId} placeholder="baizhi"
                      onChange={(e) => setDraft({ ...draft, providerId: e.target.value })} />
                  </div>
                </div>
                <div className="mf-actions">
                  <button className="secondary-button" onClick={() => setAddOpen(false)}>取消</button>
                  <button className="primary-button" onClick={() => void saveNew()}><Check size={12} /> 保存</button>
                </div>
              </div>
            ) : (
              <div className="model-menu-foot">
                {pinned && <button onClick={() => void restoreGlobal()} disabled={busy}>恢复全局默认</button>}
                <button onClick={() => setAddOpen(true)}><Plus size={13} /> 自定义配置</button>
                <button onClick={() => { setOpen(false); onOpenSettings(); }}>
                  <Settings2 size={13} /> 更多设置
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
