/**
 * 右侧栏「变更」。
 *
 * 数据来自主进程当场问 git，不是上一轮结束时的缓存。
 * 不是 git 目录就说明原因，不画一张空的成功表。
 */
import { useEffect, useState } from "react";

type Change = { path: string; status: string; added: number; removed: number };

export function ChangesPanel({
  active,
  onOpenFile,
}: {
  active: boolean;
  onOpenFile: (path: string) => void;
}) {
  const [files, setFiles] = useState<Change[]>([]);
  const [note, setNote] = useState("正在读取变更…");
  const [sum, setSum] = useState("");

  useEffect(() => {
    if (!active) return;
    let stop = false;
    const slow = window.setTimeout(() => {
      if (!stop) setNote("变更读取超时。可能还没有工作区，或 git 没有返回。");
    }, 4000);
    void window.cerebro?.workspaceChanges?.().then((r) => {
      window.clearTimeout(slow);
      if (stop) return;
      if (!r?.ok) {
        setFiles([]);
        setNote(r?.error || "读取变更失败");
        setSum("");
        return;
      }
      const list = r.changes?.files ?? [];
      setFiles(list);
      if (!r.changes || list.length === 0) {
        setNote("工作区相对 git 没有改动，或这里不是 git 目录。");
        setSum("");
        return;
      }
      setNote("");
      setSum(`+${r.changes.totalAdded}  -${r.changes.totalRemoved}`);
    }).catch((e) => {
      window.clearTimeout(slow);
      if (!stop) setNote((e as Error).message);
    });
    return () => {
      stop = true;
      window.clearTimeout(slow);
    };
  }, [active]);

  return (
    <div className="changes-panel">
      {sum ? <div className="fv-path">{sum}</div> : null}
      {note ? <p className="muted-text">{note}</p> : null}
      {files.map((file) => (
        <button
          key={`${file.status}:${file.path}`}
          type="button"
          className="panel-file"
          title={file.path}
          onClick={() => onOpenFile(file.path)}
        >
          <span className="chg-status">{file.status}</span>
          <span>{file.path.split("/").pop()}</span>
          <small>+{file.added} -{file.removed}</small>
        </button>
      ))}
    </div>
  );
}
