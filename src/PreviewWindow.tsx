/**
 * 从右侧栏拉起的文件预览窗。
 *
 * 只看这一个文件。没有会话、没有审批、没有另一套运行时。
 */
import { FileViewer } from "./FileViewer";

export function PreviewWindow({ path }: { path: string }) {
  return (
    <div className="preview-window">
      <FileViewer file={{ path }} onClose={() => window.close()} />
    </div>
  );
}
