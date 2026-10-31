/**
 * FileViewer —— 右侧文件查看器（inspector "file" tab）。
 *
 * 截图对齐 WorkBuddy：顶部文件名 + 关闭，正文行号 + 等宽文本。
 * 超过 512KB / 非 workspace 文件由主进程拒绝，这里只渲染错误态。
 * diff 模式下（带 changed 集合）对应行加高亮背景。
 */

import { useEffect, useState } from "react";
import { X } from "lucide-react";

export interface FileViewerData {
  path: string;
  /** 要高亮的行号（1-based，来自 diff 的 +/- 行）。 */
  changedLines?: Set<number>;
}

export function FileViewer({
  file,
  onClose,
}: {
  file: FileViewerData;
  onClose: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let stop = false;
    setText(null);
    setError("");
    void window.cerebro
      ?.fileRead(file.path)
      .then((r) => {
        if (stop) return;
        if (r?.ok) setText(r.text ?? "");
        else setError(r?.error ?? "读取失败");
      })
      .catch((e) => {
        if (!stop) setError((e as Error).message);
      });
    return () => {
      stop = true;
    };
  }, [file.path]);

  const name = file.path.split("/").pop() ?? file.path;
  const lines = (text ?? "").split("\n");

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      {/* 头：文件名 + 关闭（对齐截图：tab 样式 + 右上角 ×） */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px 6px" }}>
        <span
          style={{
            display: "inline-flex", alignItems: "center", gap: 6,
            fontSize: 12, color: "#1f2937", background: "#eef2f8",
            padding: "4px 12px", borderRadius: 8, maxWidth: 340,
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
        </span>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          onClick={onClose}
          title="关闭"
          style={{ border: 0, background: "transparent", cursor: "pointer", color: "#6b7280", padding: 4, borderRadius: 6 }}
        >
          <X size={16} />
        </button>
      </div>
      <div style={{ fontSize: 11, color: "#8b98ac", padding: "0 12px 6px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {file.path}
      </div>

      {/* 正文 */}
      <div style={{ flex: 1, overflow: "auto", minHeight: 0, borderTop: "1px solid rgba(15,23,42,0.06)" }}>
        {error ? (
          <p className="muted-text" style={{ padding: 16 }}>{error}</p>
        ) : text === null ? (
          <p className="muted-text" style={{ padding: 16 }}>加载中…</p>
        ) : (
          <table style={{ borderCollapse: "collapse", width: "100%", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11.5 }}>
            <tbody>
              {lines.map((line, i) => {
                const no = i + 1;
                const changed = file.changedLines?.has(no);
                return (
                  <tr key={no} style={{ background: changed ? (line.startsWith("+") ? "rgba(46,158,91,0.08)" : line.startsWith("-") ? "rgba(217,92,74,0.08)" : "rgba(59,130,246,0.05)") : undefined }}>
                    <td style={{ textAlign: "right", color: "#b3bdc9", padding: "0 8px", userSelect: "none", width: 1, whiteSpace: "nowrap", verticalAlign: "top" }}>{no}</td>
                    <td style={{ padding: "0 10px 0 4px", whiteSpace: "pre-wrap", wordBreak: "break-all", color: "#37424f", lineHeight: 1.55 }}>{line || " "}</td>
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
