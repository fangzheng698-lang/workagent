/**
 * 独立设置窗。
 *
 * 点设置不再把主窗口换成设置页。对话、执行中的会话留在主窗口。
 * 这个窗不调用 pi:start：会话宿主只有主窗口一份，这里只读主进程里
 * 已经活着的设置和快照。
 */
import { useEffect, useState } from "react";
import { X } from "lucide-react";
import SettingsPage from "./pages/SettingsPage";
import { usePiRuntime } from "./usePiRuntime";
import { applyFontSize, normalizeFontSizeLevel } from "./font-size";
import { normalizeThemeMode, setThemeMode } from "./theme";

const TABS = ["个人主页", "通用", "外观", "快捷键", "记忆与进化", "模型", "数据管理", "安全中心", "插件", "应用管理"];

function readQuery(): { tab: string; anchor: string } {
  const q = new URLSearchParams(window.location.search);
  const tab = q.get("tab") ?? "";
  return {
    tab: TABS.includes(tab) ? tab : "个人主页",
    anchor: q.get("anchor") ?? "",
  };
}

export function SettingsWindow() {
  const initial = readQuery();
  const [tab, setTab] = useState(initial.tab);
  const [anchor, setAnchor] = useState(initial.anchor);
  const [toast, setToast] = useState("");
  /*
   * observe：只拉设置和快照，不 pi:start。
   * 会话宿主归主窗口。这里再启动一次会抢走当前会话。
   */
  const rt = usePiRuntime({ observe: true });

  useEffect(() => {
    document.documentElement.dataset.window = "settings";
    return () => { delete document.documentElement.dataset.window; };
  }, []);

  useEffect(() => {
    return window.cerebro?.onSettingsNavigate?.((target) => {
      if (target.tab && TABS.includes(target.tab)) setTab(target.tab);
      setAnchor(target.anchor ?? "");
    });
  }, []);

  /*
   * 主窗口用热键改了字号，或另一处改了主题，这个窗要跟着变。
   * localStorage 已经是同一份，这里只负责把档位应用到当前文档。
   */
  useEffect(() => {
    return window.cerebro?.onAppearance?.((detail) => {
      if (detail.kind === "theme" && detail.mode) {
        setThemeMode(normalizeThemeMode(detail.mode));
      }
      if (detail.kind === "font" && detail.level != null) {
        const level = normalizeFontSizeLevel(detail.level);
        applyFontSize(level, document.documentElement.style, null);
        document.documentElement.dispatchEvent(new CustomEvent("cortex:font-size", { detail: { level } }));
      }
    });
  }, []);

  const notify = (m: string) => {
    setToast(m);
    window.setTimeout(() => setToast(""), 2800);
  };

  return (
    <div className="settings-window">
      <header className="settings-window-bar">
        <b>设置</b>
        <button type="button" className="icon-button" aria-label="关闭设置" title="关闭" onClick={() => window.close()}>
          <X size={15} />
        </button>
      </header>
      <SettingsPage rt={rt} notify={notify} initialTab={tab} focusAnchor={anchor} />
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
