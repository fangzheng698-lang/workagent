/**
 * 右侧栏还没打开文件时的入口。
 *
 * 借的是豆包侧边工作台的空态：先给能做的事，不留一块空白。
 * 不借终端、云盘、浏览器——那些在 Cortex 里没有对应入口，
 * 画上去就是假按钮。
 */
import { useEffect, useState } from "react";
import { FileText, FolderOpen, FolderSearch } from "lucide-react";
import type { Runtime } from "./usePiRuntime";
import type { FileNode } from "./data";

export function PanelHome({
  rt,
  onOpenFile,
}: {
  rt: Runtime;
  onOpenFile: (path: string) => void;
}) {
  const [files, setFiles] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const root = rt.workspace || "";

  useEffect(() => {
    if (rt.conn !== "ready" || !root) {
      setFiles([]);
      setNote(root ? "" : "还没有工作区。可以选择本机文件，栏内打不开时会说明原因。");
      return;
    }
    let stop = false;
    void rt.filetree().then((r) => {
      if (stop) return;
      if (!r.ok) {
        setFiles([]);
        setNote(r.error || "工作区文件列表读取失败");
        return;
      }
      setNote("");
      setFiles(listFiles(r.tree, root).slice(0, 12));
    }).catch((e) => {
      if (!stop) setNote((e as Error).message);
    });
    return () => { stop = true; };
  }, [rt, root]);

  const choose = async () => {
    const picked = await window.cerebro?.chooseFiles();
    const first = picked?.[0];
    if (first) onOpenFile(first);
  };

  return (
    <div className="panel-home">
      <p className="muted-text">还没有打开文件。</p>
      <button type="button" className="panel-entry" onClick={() => void choose()}>
        <FileText size={14} />
        <span>选择文件</span>
      </button>
      <button
        type="button"
        className="panel-entry"
        disabled={!root}
        title={root || "还没有工作区"}
        onClick={() => { if (root) void window.cerebro?.openPath(root); }}
      >
        <FolderOpen size={14} />
        <span>打开工作区文件夹</span>
      </button>
      {note ? <p className="muted-text">{note}</p> : null}
      {files.length > 0 && (
        <div className="panel-files">
          <div className="section-title"><FolderSearch size={12} /> 工作区文件</div>
          {files.map((p) => (
            <button key={p} type="button" className="panel-file" title={p} onClick={() => onOpenFile(p)}>
              {(p.split("/").pop() ?? p)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 只列文件，目录展开一层。空态不是文件树，列太深会把入口挤没。 */
function listFiles(nodes: FileNode[], prefix: string): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    const path = `${prefix}/${node.name}`;
    if (node.kind === "file") out.push(path);
    else if (node.children) out.push(...listFiles(node.children, path));
    if (out.length >= 12) break;
  }
  return out;
}
