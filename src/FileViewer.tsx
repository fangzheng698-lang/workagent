/**
 * FileViewer —— 右侧文件预览。
 *
 * 借鉴的是「对话还在，文件在旁边打开」，以及打不开时说明原因，
 * 不是另一套编辑器：
 *   · 文本：行号 + 等宽，diff 行高亮
 *   · HTML：iframe 渲染页面
 *   · 图片：直接显示
 *   · PDF / 表格文档 / 音视频：栏内不渲染，说明原因后交给系统打开
 * 工具栏只留刷新、用系统打开、打开所在文件夹、关闭。不在栏内编辑。
 *
 * 超过 512KB / 工作区外的文件由主进程拒绝，这里把拒绝翻成人话。
 */

import { useEffect, useState } from "react";
import { AppWindow, ExternalLink, FolderOpen, RefreshCw, X } from "lucide-react";
import { fileUrl, previewError, previewKind, rendersInline, unsupported, type PreviewKind } from "./file-preview";

export interface FileViewerData {
  path: string;
  /** 要高亮的行号（1-based，来自 diff 的 +/- 行）。 */
  changedLines?: Set<number>;
}

export function FileViewer({
  file,
  onClose,
  onPopout,
}: {
  file: FileViewerData;
  onClose: () => void;
  /** 在新窗口只看这个文件。不传就不显示按钮。 */
  onPopout?: () => void;
}) {
  const kind = previewKind(file.path);
  const inline = rendersInline(kind);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const [resolved, setResolved] = useState("");

  useEffect(() => {
    let stop = false;
    setText(null);
    setError("");
    setResolved("");
    if (!inline) {
      setResolved(file.path.startsWith("/") ? file.path : "");
      setError(unsupported(kind));
      return () => { stop = true; };
    }
    void window.cerebro
      ?.fileRead(file.path)
      .then((r) => {
        if (stop) return;
        if (r?.ok) {
          setText(r.text ?? "");
          setResolved(r.path ?? file.path);
        } else if (kind === "text") {
          setError(previewError(r?.error, kind));
        } else {
          /* HTML / 图片走 file://。绝对路径才能这么做；相对路径读失败就说明原因。 */
          setResolved(file.path.startsWith("/") ? file.path : "");
          if (!file.path.startsWith("/")) setError(previewError(r?.error, kind));
        }
      })
      .catch((e) => {
        if (!stop && kind === "text") setError(previewError((e as Error).message, kind));
      });
    return () => { stop = true; };
  }, [file.path, kind, inline, tick]);

  const name = file.path.split("/").pop() ?? file.path;
  const shown = resolved || file.path;
  const lines = (text ?? "").split("\n");
  const src = resolved && inline && !error ? `${fileUrl(resolved)}${tick ? `?t=${tick}` : ""}` : "";
  const openExternal = () => { if (shown) void window.cerebro?.openPath(shown); };
  const reveal = () => {
    if (!shown) return;
    const api = window.cerebro;
    if (api?.revealPath) void api.revealPath(shown);
    else {
      const slash = shown.lastIndexOf("/");
      const dir = slash > 0 ? shown.slice(0, slash) : shown;
      if (dir) void api?.openPath(dir);
    }
  };

  return (
    <div className="file-view">
      <div className="fv-bar">
        <b title={shown}>{name}</b>
        {inline && (
          <button className="icon-button" title="重新读取" onClick={() => setTick((n) => n + 1)}>
            <RefreshCw size={14} />
          </button>
        )}
        <button className="icon-button" title="用系统应用打开" onClick={openExternal}>
          <ExternalLink size={14} />
        </button>
        <button className="icon-button" title="在访达中显示" onClick={reveal}>
          <FolderOpen size={14} />
        </button>
        {onPopout && (
          <button className="icon-button" title="在新窗口打开" onClick={onPopout}>
            <AppWindow size={14} />
          </button>
        )}
        <button className="icon-button" title="关闭预览，回到对话" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="fv-path" title={shown}>{shown}</div>

      <div className="fv-body">
        {inline && src ? (
          <Rendered kind={kind} src={src} name={name} />
        ) : error ? (
          <div className="fv-msg">
            <p className="muted-text">{error}</p>
            <button className="secondary-button" onClick={openExternal}>用系统应用打开</button>
          </div>
        ) : text === null ? (
          <p className="muted-text fv-msg">加载中…</p>
        ) : (
          <table className="fv-code">
            <tbody>
              {lines.map((line, i) => {
                const no = i + 1;
                const changed = file.changedLines?.has(no);
                const tone = !changed ? "" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
                return (
                  <tr key={no} className={tone ? `changed ${tone}` : ""}>
                    <td className="fv-no">{no}</td>
                    <td>{line || " "}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

function Rendered({ kind, src, name }: { kind: PreviewKind; src: string; name: string }) {
  if (kind === "image") return <img className="fv-image" src={src} alt={name} />;
  return (
    <iframe
      className="fv-frame"
      src={src}
      title={name}
      sandbox="allow-forms allow-scripts allow-same-origin"
    />
  );
}
