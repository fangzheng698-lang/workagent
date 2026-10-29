/**
 * 右侧预览页。
 *
 * 关掉它只是关掉这一页，回到「对话信息」。
 * 不关右侧栏，也不停本地服务 —— 服务是别的进程起的，面板只负责看。
 */
import { useEffect, useState } from "react";
import { ExternalLink, RefreshCw, X } from "lucide-react";
import { preferPageUrl, previewLabel } from "./live-preview";

export function LivePreview({
  url,
  onClose,
}: {
  url: string;
  onClose: () => void;
}) {
  const pageUrl = preferPageUrl(url);
  const [tick, setTick] = useState(0);
  const [alive, setAlive] = useState<"checking" | "up" | "down">("checking");
  const [shot, setShot] = useState("");

  useEffect(() => {
    let stop = false;
    setAlive("checking");
    setShot("");
    const probe = () => {
      fetch(pageUrl, { method: "GET", cache: "no-store" })
        .then(async (r) => {
          if (stop) return;
          const type = r.headers.get("content-type") ?? "";
          const page = r.ok && /text\/html|application\/xhtml/i.test(type);
          setAlive(page ? "up" : "down");
          if (page) return;
          const snap = await window.cerebro?.previewShot(pageUrl).catch(() => null);
          if (!stop && snap?.ok && snap.dataUrl) setShot(snap.dataUrl);
        })
        .catch(async () => {
          if (stop) return;
          setAlive("down");
          const snap = await window.cerebro?.previewShot(pageUrl).catch(() => null);
          if (!stop && snap?.ok && snap.dataUrl) setShot(snap.dataUrl);
        });
    };
    probe();
    const timer = window.setInterval(probe, 4000);
    return () => { stop = true; window.clearInterval(timer); };
  }, [pageUrl, tick]);

  return (
    <div className="live-preview">
      <div className="lp-bar">
        <span className={`lp-dot ${alive}`} title={alive === "up" ? "页面可访问" : alive === "down" ? "页面暂时打不开" : "正在确认"} />
        <b title={pageUrl}>{previewLabel(pageUrl)}</b>
        <button className="icon-button" title="刷新" onClick={() => setTick((n) => n + 1)}>
          <RefreshCw size={14} />
        </button>
        <button className="icon-button" title="用系统浏览器打开" onClick={() => { window.open(pageUrl, "_blank", "noopener"); }}>
          <ExternalLink size={14} />
        </button>
        <button className="icon-button" title="关闭预览，回到对话" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      {alive === "down" ? (
        <div className="lp-wait">
          <p>页面还没起来，或刚被重启。</p>
          <small>{previewLabel(pageUrl)}</small>
          {shot && <img className="lp-shot" src={shot} alt="页面截图" />}
        </div>
      ) : (
        <iframe
          key={`${pageUrl}#${tick}`}
          className="lp-frame"
          src={pageUrl}
          title="本地预览"
          sandbox="allow-forms allow-scripts allow-same-origin"
        />
      )}
    </div>
  );
}
