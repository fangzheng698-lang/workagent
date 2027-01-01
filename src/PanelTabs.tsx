/**
 * 右侧栏头。
 *
 * 常驻只有对话信息和专家信息。其余从 + 打开，打开后才有标签，
 * 标签自带关闭。没有页面的预览留在菜单里，但是灰的。
 */
import { useEffect, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { PanelExpandIcon } from "./PanelExpandIcon";
import {
  EXTRA_PANELS,
  PINNED_PANELS,
  type ExtraPanel,
  type PanelTab,
} from "./panel-tabs";

const PINNED_LABEL: Record<(typeof PINNED_PANELS)[number], string> = {
  conv: "对话信息",
  expert: "专家信息",
};

export function PanelTabs({
  active,
  openExtras,
  extraLabel,
  previewReady,
  pluginPanelsReady,
  expanded,
  onToggleExpand,
  onSelect,
  onOpenExtra,
  onCloseExtra,
}: {
  active: PanelTab;
  openExtras: ExtraPanel[];
  extraLabel: (id: ExtraPanel) => string;
  previewReady: boolean;
  pluginPanelsReady: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  onSelect: (id: PanelTab) => void;
  onOpenExtra: (id: ExtraPanel) => void;
  onCloseExtra: (id: ExtraPanel) => void;
}) {
  const [menu, setMenu] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  return (
    <div className="inspector-tabs" ref={boxRef}>
      {PINNED_PANELS.map((id) => (
        <button
          key={id}
          type="button"
          className={active === id ? "active" : ""}
          onClick={() => onSelect(id)}
        >
          {PINNED_LABEL[id]}
        </button>
      ))}
      {openExtras.map((id) => (
        <button
          key={id}
          type="button"
          className={`panel-chip${active === id ? " active" : ""}`}
          title={extraLabel(id)}
          onClick={() => onSelect(id)}
        >
          <span>{extraLabel(id)}</span>
          <span
            className="panel-chip-x"
            role="button"
            aria-label={`关闭${extraLabel(id)}`}
            onClick={(e) => {
              e.stopPropagation();
              onCloseExtra(id);
            }}
          >
            <X size={12} />
          </span>
        </button>
      ))}
      <span className="panel-actions">
        <button
          type="button"
          className="panel-plus"
          title="打开文件、预览或浏览器"
          aria-label="打开更多面板"
          aria-expanded={menu}
          onClick={() => setMenu((v) => !v)}
        >
          <Plus size={14} />
        </button>
        <button
          type="button"
          className={`panel-expand${expanded ? " on" : ""}`}
          title={expanded ? "还原预览" : "最大化预览"}
          aria-label={expanded ? "还原预览" : "最大化预览"}
          aria-pressed={expanded}
          onClick={onToggleExpand}
        >
          <PanelExpandIcon expanded={expanded} />
        </button>
      </span>
      {menu && (
        <div className="panel-menu" role="menu">
          {EXTRA_PANELS.map((item) => {
            const disabled =
              (item.id === "preview" && !previewReady) || (item.id === "plugin" && !pluginPanelsReady);
            const disabledHint =
              item.id === "preview" ? "还没有可预览的页面" : item.id === "plugin" ? "还没有已启用的插件面板" : "";
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={disabled}
                title={disabled ? disabledHint : item.hint}
                onClick={() => {
                  if (disabled) return;
                  setMenu(false);
                  onOpenExtra(item.id);
                }}
              >
                <b>{item.label}</b>
                <small>{disabled ? disabledHint : item.hint}</small>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
