/**
 * 输入框左下角的「+」聚合菜单（对齐 WorkBuddy）。
 *
 * ## 为什么需要它
 *
 * 之前输入框左下只有两个按钮：信任等级 + 回形针。而"换专家 / 调工具 /
 * 用技能"这些能力**其实都已经存在**（`applyPreset` / `setTools` /
 * `skills()`），只是散在「专家·工具·技能」页里 —— 用户在对话中想换个
 * 专家，得离开对话、翻页面、再回来，上下文断了。
 *
 * 所以这个菜单不是新功能，是**把已有能力的入口搬到手边**。
 *
 * ## 一条铁律：不能出现"点了没反应"
 *
 * 每一项都必须打到真实接口。做不到的（比如连接器还没有后端能力）
 * 宁可不放进来，也不放一个灰色占位 —— 那是假功能，比缺功能更糟。
 */
import { useEffect, useRef, useState } from "react";
import {
  Bot, Check, ChevronRight, Paperclip, Plus, Sparkles, Wrench, X,
} from "lucide-react";
import type { AgentPreset, SkillInfo } from "./bridge";
import type { Runtime } from "./usePiRuntime";

type Panel = "root" | "experts" | "tools" | "skills";

export function PlusMenu({
  rt,
  notify,
  onPickFiles,
  onInsertSkill,
}: {
  rt: Runtime;
  notify: (m: string) => void;
  onPickFiles: () => void;
  /** 选中技能 → 把 `/技能名` 填进输入框（与 `/` 前缀行为一致）。 */
  onInsertSkill: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<Panel>("root");
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [skillsBusy, setSkillsBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  const presets = rt.settings?.agents ?? [];
  const activePreset = presets.find((a) => a.id === rt.activePresetId);
  /**
   * 工具列表来自 snapshot 的 `ToolSnapshot[]`，每项自带 `active` 标记 ——
   * 运行时真实状态，不是我们自己维护的勾选表。
   */
  const toolList = rt.snapshot?.tools ?? [];
  const activeToolNames = toolList.filter((t) => t.active).map((t) => t.name);

  /** 点外面 / Esc 关闭。菜单浮在输入框上方，不能一直钉着。 */
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  /** 关掉时回到主菜单，下次打开不会停在奇怪的分页上。 */
  useEffect(() => {
    if (!open) setPanel("root");
  }, [open]);

  /** 技能列表进面板时才拉 —— 它要走主进程扫盘，不必每次渲染都做。 */
  useEffect(() => {
    if (panel !== "skills" || skills.length > 0 || skillsBusy) return;
    setSkillsBusy(true);
    void (async () => {
      const list = await rt.skills();
      setSkills(list ?? []);
      setSkillsBusy(false);
    })();
  }, [panel, skills.length, skillsBusy, rt]);

  const applyPreset = async (p: AgentPreset) => {
    const r = await rt.applyPreset(p);
    notify(r.ok
      ? `已切换到「${p.name}」：工具 ${r.activeTools.length} 个 · ${r.trust === "full" ? "完全信任" : "部分信任"}`
      : `切换失败：${r.error}`);
    setOpen(false);
  };

  const toggleTool = async (name: string) => {
    const next = activeToolNames.includes(name)
      ? activeToolNames.filter((t) => t !== name)
      : [...activeToolNames, name];
    /* 至少留一个工具，否则运行时等于残废，而用户看不出是自己取消了全部 */
    if (next.length === 0) {
      notify("至少要保留一个工具");
      return;
    }
    const r = await rt.setTools(next);
    notify(r.ok ? `工具已更新：${r.active.length} 个生效` : `更新失败：${r.error}`);
  };

  return (
    <div className="plus-menu" ref={boxRef}>
      <button
        className={`plus-btn ${open ? "active" : ""}`}
        title="添加：专家 / 工具 / 技能 / 文件"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <Plus size={16} style={{ transform: open ? "rotate(45deg)" : undefined, transition: "transform 140ms ease" }} />
      </button>

      {open && (
        <div className="plus-pop" role="menu">
          {panel === "root" && (
            <>
              <div className="plus-pop-head">
                <b>添加</b>
                <button className="icon-button" onClick={() => setOpen(false)} title="关闭"><X size={13} /></button>
              </div>

              <button className="plus-row" onClick={onPickFiles}>
                <span className="plus-row-ic"><Paperclip size={14} /></span>
                <span className="plus-row-text"><b>附加文件</b><small>也可直接拖进来或粘贴</small></span>
              </button>

              <button className="plus-row" onClick={() => setPanel("experts")}>
                <span className="plus-row-ic"><Bot size={14} /></span>
                <span className="plus-row-text">
                  <b>专家</b>
                  <small>{activePreset ? `当前：${activePreset.name}` : "选择专家与工具视野"}</small>
                </span>
                <ChevronRight size={13} />
              </button>

              <button className="plus-row" onClick={() => setPanel("tools")}>
                <span className="plus-row-ic"><Wrench size={14} /></span>
                <span className="plus-row-text">
                  <b>工具</b>
                  <small>已启用 {activeToolNames.length} / {toolList.length}</small>
                </span>
                <ChevronRight size={13} />
              </button>

              <button className="plus-row" onClick={() => setPanel("skills")}>
                <span className="plus-row-ic"><Sparkles size={14} /></span>
                <span className="plus-row-text">
                  <b>技能</b>
                  <small>选中后以 /技能名 填入输入框</small>
                </span>
                <ChevronRight size={13} />
              </button>
            </>
          )}

          {panel === "experts" && (
            <>
              <SubHead title="选择专家" onBack={() => setPanel("root")} />
              {presets.length === 0 ? (
                <p className="plus-empty">设置未加载。</p>
              ) : (
                presets.map((p) => {
                  const on = p.id === rt.activePresetId;
                  return (
                    <button className={`plus-row pick ${on ? "on" : ""}`} key={p.id} onClick={() => void applyPreset(p)}>
                      <span className={`plus-row-ic ${p.tone}`}><Bot size={14} /></span>
                      <span className="plus-row-text">
                        <b>{p.name}</b>
                        <small>{p.desc || "（无说明）"}</small>
                      </span>
                      {on && <Check size={13} />}
                    </button>
                  );
                })
              )}
            </>
          )}

          {panel === "tools" && (
            <>
              <SubHead title="启用工具" onBack={() => setPanel("root")} />
              {toolList.length === 0 ? (
                <p className="plus-empty">运行时未就绪，读不到工具列表。</p>
              ) : (
                toolList.map((t) => {
                  const on = t.active;
                  return (
                    <button className={`plus-row pick ${on ? "on" : ""}`} key={t.name} onClick={() => void toggleTool(t.name)}>
                      <span className="plus-row-ic"><Wrench size={13} /></span>
                      <span className="plus-row-text">
                        <b>{t.name}</b>
                        <small>{t.description.slice(0, 44)}</small>
                      </span>
                      {on && <Check size={13} />}
                    </button>
                  );
                })
              )}
              <p className="plus-note">工具由运行时真实生效，改动会立即影响下一轮。</p>
            </>
          )}

          {panel === "skills" && (
            <>
              <SubHead title="插入技能" onBack={() => setPanel("root")} />
              {skillsBusy && <p className="plus-empty">读取中…</p>}
              {!skillsBusy && skills.length === 0 && <p className="plus-empty">没有可用技能。</p>}
              {skills.map((s) => (
                <button
                  className="plus-row pick"
                  key={s.name}
                  onClick={() => {
                    onInsertSkill(s.name);
                    setOpen(false);
                  }}
                >
                  <span className="plus-row-ic"><Sparkles size={13} /></span>
                  <span className="plus-row-text">
                    <b>{s.name}</b>
                    <small>{s.description.slice(0, 48)}</small>
                  </span>
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function SubHead({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="plus-pop-head">
      <button className="icon-button" onClick={onBack} title="返回">←</button>
      <b>{title}</b>
    </div>
  );
}
