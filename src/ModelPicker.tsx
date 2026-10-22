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
import { Check, ChevronDown, Plus, Settings2, Trash2, X } from "lucide-react";
import type { Runtime } from "./usePiRuntime";
import type { CustomModel } from "./bridge";

export function ModelPicker({ rt, notify, onOpenSettings }: {
  rt: Runtime;
  notify: (m: string) => void;
  onOpenSettings: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({ name: "", baseUrl: "", apiKey: "", model: "", providerId: "" });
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

  const models = localModels;
  const gw = rt.snapshot?.gateway;
  const current = gw ? `${gw.providerId}/${gw.model}` : (rt.snapshot?.model ? `${rt.snapshot.model.provider}/${rt.snapshot.model.id}` : "未选定");

  // 关掉弹层时顺手收起表单，避免下次打开还挂着半截输入
  useEffect(() => {
    if (!open) setAddOpen(false);
  }, [open]);

  const switchTo = async (m: CustomModel) => {
    setBusy(true);
    await rt.saveSettings({ gateway: { baseUrl: m.baseUrl, apiKey: m.apiKey, model: m.model, providerId: m.providerId } });
    const ok = await rt.start();
    setBusy(false);
    setOpen(false);
    notify(ok ? `已切换到 ${m.name || m.model}` : `切换失败：${rt.error}`);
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
    };
    const next = await rt.saveSettings({ models: [...models, entry] });
    const fresh = next?.models ?? [...models, entry];
    setLocalModels(fresh);
    setDraft({ name: "", baseUrl: "", apiKey: "", model: "", providerId: "" });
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
                      <small>{m.providerId} · {m.model}</small>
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

            {addOpen ? (
              <div className="model-form">
                <div className="mf-row">
                  <label>显示名</label>
                  <input value={draft.name} placeholder="例如 百智 DeepSeek" autoFocus
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                </div>
                <div className="mf-row">
                  <label>Base URL</label>
                  <input value={draft.baseUrl} placeholder="https://…/api/openai"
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
