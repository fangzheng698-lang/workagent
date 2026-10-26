import { useCallback, useEffect, useState } from "react";
import { Ban, FileText, FolderOpen, FolderTree, RefreshCw, ShieldCheck } from "lucide-react";
import type { FileNode } from "../data";
import { EmptyState } from "../components";
import type { Runtime } from "../usePiRuntime";

/**
 * 工作区。
 *
 * 之前只有一棵只读文件树。现在补上四件真东西：
 *   · 点文件 → 预览（走主进程 `readFile`，同样过路径守卫，越界读不到）
 *   · 隔离边界 → 展示**这次运行真实跑出来**的路径裁决（guardProbe）
 *   · 上下文 → Pi 原生用量 + 立即压缩
 *   · 项目面板（children 注入）→ 项目记忆与会话历史的管理入口
 *
 * 项目不再占用主导航（对齐 WorkBuddy），它的管理界面收进工作区页：
 * 两者本来就是同一件事 —— 都是"磁盘上的目录怎么组织"。
 */
export default function WorkspacePage({ rt, notify, children }: {
  rt: Runtime; notify: (m: string) => void;
  /** 项目面板（ProjectPanel）。由 App 注入，切换会话的回调集中在 App。 */
  children?: React.ReactNode;
}) {
  const [tree, setTree] = useState<FileNode[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ path: string; content: string; truncated: boolean; size: number } | null>(null);
  const [previewError, setPreviewError] = useState("");
  /** 压缩中：给按钮一个可见状态，避免"点了没反应"的错觉。 */
  const [contextCompacting, setContextCompacting] = useState(false);

  const loadTree = useCallback(async () => {
    const r = await window.cerebro?.filetree();
    if (r?.ok) setTree(r.tree as unknown as FileNode[]);
    else setTree([]);
  }, []);

  useEffect(() => {
    if (rt.conn === "ready") void loadTree();
  }, [rt.conn, loadTree]);

  const openFile = async (rel: string) => {
    setSelected(rel);
    setPreviewError("");
    setPreview(null);
    const r = await rt.readFile(rel);
    if (r.ok) setPreview({ path: r.path, content: r.content, truncated: r.truncated, size: r.size });
    else setPreviewError(r.error);
  };

  const ctx = rt.snapshot?.context ?? null;

  return (
    <section className="content-page" data-page="workspace">
      <div className="content-title">
        <div><h2>工作区</h2><p>会话目录解析规则与 Python / Go 侧一致</p></div>
        <div className="title-actions">
          <button className="secondary-button" onClick={() => void loadTree()}><RefreshCw size={15} /> 刷新</button>
          <button className="secondary-button" onClick={() => {
            if (rt.workspace) void window.cerebro?.openPath(rt.workspace);
            else notify("工作区未就绪");
          }}>
            <FolderOpen size={15} /> 在访达中打开
          </button>
        </div>
      </div>

      <div className="path-banner">
        <FolderTree size={17} />
        <code>{rt.workspace || "未就绪"}</code>
        <span className="tag">{rt.workspace ? "会话目录" : "未配置"}</span>
      </div>

      <div className="workspace-layout">
        <div className="tree-card">
          <div className="phead">文件（真实目录）</div>
          {rt.conn !== "ready" ? (
            <EmptyState title="等待运行时启动" hint="会话目录要在 Cortex 启动之后才存在。" />
          ) : tree.length === 0 ? (
            <EmptyState title="会话目录还是空的" hint="让 Cortex 干点活，文件就会出现在这里。" />
          ) : (
            <div className="file-list">
              {tree.map((n) => (
                <FileRow key={n.name} node={n} depth={0} parent="" onPick={openFile} selected={selected} />
              ))}
            </div>
          )}
        </div>

        <div className="tree-side">
          <div className="pcard">
            <div className="phead">文件预览</div>
            {previewError ? (
              <div className="block-reason"><Ban size={13} /><div><b>{previewError}</b></div></div>
            ) : preview ? (
              <>
                <div className="mini-row"><span>{preview.path.split("/").slice(-1)[0]}</span><b>{preview.size} B</b></div>
                <pre className="file-preview">{preview.content}</pre>
                {preview.truncated && <span className="muted-text">已截断到 256 KB 预览</span>}
              </>
            ) : (
              <EmptyState title="未选择文件" hint="点左侧文件名预览内容（读取同样受会话目录约束）。" />
            )}
          </div>

          <div className="pcard">
            <div className="phead">隔离边界（真实裁决）</div>
            {rt.guard.length === 0 ? (
              <EmptyState title="未取到守卫结果" hint="需要 Cortex 就绪才能跑路径裁决。" />
            ) : (
              <div className="guard-list">
                {rt.guard.map((g, i) => (
                  <div className={`guard-row ${g.kind}`} key={`${g.tool}-${i}`}>
                    <span className="guard-tool">{g.tool}</span>
                    <code className="guard-input">{g.input}</code>
                    <span className={`guard-kind ${g.kind}`}>
                      {g.kind === "block" ? "拦截"
                        : g.kind === "approval" ? "需审批"
                        : g.kind === "rewrite" ? "改写" : "放行"}
                    </span>
                    <span className="guard-note">
                      {g.kind === "block" || g.kind === "approval" ? g.reason : (g.path ?? "")}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <div className="mini-row" style={{ marginTop: 10 }}>
              <span>bash / powershell</span>
              <b className={rt.snapshot?.bash === "blocked" ? "good" : "bad"}>
                {rt.snapshot?.bash === "blocked" ? "部分信任已阻断" : "完全信任未隔离"}
              </b>
            </div>
            <p className="muted-text" style={{ marginTop: 8 }}>
              <ShieldCheck size={12} /> 上表不是说明文字，而是本次运行对这几条路径
              真实调用 <code>decidePath()</code> 的结果。
            </p>
          </div>

          <div className="pcard">
            <div className="phead">上下文（实时）</div>
            <div className="ctx-bar">
              <span style={{ width: `${Math.min(100, ctx?.percent ?? 0)}%` }} />
            </div>
            <div className="mini-row">
              <span>已用</span>
              <b>{ctx?.tokens != null ? `${ctx.tokens} / ${ctx.window} tok` : "—"}</b>
            </div>
            <div className="mini-row"><span>自动压缩阈值</span><b>70%</b></div>
            <div className="mini-row">
              <span>证据链</span>
              <b>{rt.snapshot ? `${rt.snapshot.trace.count} 条` : "—"}</b>
            </div>
            <button
              className="secondary-button full"
              disabled={contextCompacting}
              onClick={() => void (async () => {
                setContextCompacting(true);
                notify((await rt.compact()).message);
                setContextCompacting(false);
              })()}
            >
              <RefreshCw size={14} className={contextCompacting ? "spin" : ""} />
              {contextCompacting ? "压缩中…" : "立即压缩"}
            </button>
          </div>
        </div>
      </div>

      {/* 项目面板：项目记忆 / 会话历史 / 删除项目的管理入口 */}
      {children}
    </section>
  );
}

/** 子节点路径要拼父路径 —— 直接拿 node.name 会让深层文件永远读不到。 */
function FileRow({ node, depth, parent, onPick, selected }: {
  node: FileNode; depth: number; parent: string; onPick: (path: string) => void; selected: string | null;
}) {
  const [open, setOpen] = useState(depth === 0);
  const path = parent ? `${parent}/${node.name}` : node.name;
  return (
    <div>
      <div
        className={`file-row ${selected === path ? "selected" : ""}`}
        style={{ paddingLeft: 10 + depth * 16 }}
        onClick={() => (node.kind === "dir" ? setOpen(!open) : void onPick(path))}
      >
        {node.kind === "dir" ? <FolderOpen size={14} /> : <FileText size={14} />}
        <span>{node.name}</span>
        {node.size != null && <small className="muted-text">{node.size} B</small>}
      </div>
      {node.kind === "dir" && open && node.children?.map((c) => (
        <FileRow key={c.name} node={c} depth={depth + 1} parent={path} onPick={onPick} selected={selected} />
      ))}
    </div>
  );
}
