/**
 * 对话框右下角的模型选择器 + 内联自定义配置。
 *
 * 对齐 WorkBuddy 的交互：底部直接选模型，旁边就有「自定义配置」，
 * 不用为了加一个模型跑到设置页去翻。
 *
 * ## 数据来源
 *
 *   · 当前在用：snapshot.gateway（真实生效的 provider/model）
 *   · 可选清单：settings.models（用户存过的端点）+ snapshot 里的模型列表
 *   · 切换就是写 settings.gateway 再重启 Runtime —— 与设置页同一条链路
 *
 * ⚠️ 不伪造"可选模型"：Pi 引擎换不了 provider 人格，能换的只有
 * 网关端点与模型 id。所以这里列的是"你配过的端点"，不是厂商全家桶。
 */
import { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronUp, Plus, Settings2, Trash2, X } from "lucide-react";
import type { Runtime } from "./usePiRuntime";
import type { CustomModel, ProviderApi } from "./bridge";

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

  const models = localModels;
  const gw = rt.snapshot?.gateway;
  const current = gw ? `${gw.providerId}/${gw.model}` : (rt.snapshot?.model ? `${rt.snapshot.model.provider}/${rt.snapshot.model.id}` : "未选定");

  // 关掉弹层时顺手收起表单，避免下次打开还挂着半截输入
  useEffect(() => {
    if (!open) setAddOpen(false);
  }, [open]);

  const switchTo = async (m: CustomModel) => {
    setBusy(true);
    await rt.saveSettings({ gateway: { baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model, providerId: m.providerId, api: m.api ?? "openai-completions" } });
    const res = await rt.start();
    setBusy(false);
    setOpen(false);
    /* "view" 是只读视图，不是切换成功 —— 不能当成 truthy 报假绿 */
    notify(res === true ? `已切换到 ${m.name || m.model}`
      : res === "view" ? "另一条会话还在执行，新 Key 已生效，模型稍后重建" : `切换失败：${rt.error}`);
  };

  const saveChain = async (next: Array<{ providerId: string; model: string }>) => {
    setLocalChain(next);
    const saved = await rt.saveSettings({ fallbackChain: next });
    const fresh = saved?.fallbackChain ?? next;
    setLocalChain(fresh);
    notify(fresh.length === 0
      ? "已关闭备用：失败后不换模型"
      : `备用顺序：${fresh.map((r) => r.model).join(" → ")}`);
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
          <div className="model-menu" onClick={(e) => e.stopPropagation()}>
            <div className="model-menu-head">
              <b>模型</b>
              <button className="icon-button" onClick={() => setOpen(false)}><X size={13} /></button>
            </div>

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
            )}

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
