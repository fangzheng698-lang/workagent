/**
 * 右侧文件页。
 *
 * 展示当前会话目录里的真实文件，并标出本轮工具写过的路径。
 * 不是完整编辑器：点文件只读预览，写操作仍走原来的审批。
 */
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen, PanelLeft, RefreshCw, Search } from "lucide-react";
import type { Runtime } from "./usePiRuntime";
import type { FileNode } from "./data";
import { collapsePaths, externalRoots, externalTouchedPaths, touchedPaths, visibleTree, type TouchSource } from "./session-files";

export function SessionFiles({
  rt,
  owner = "conversation",
  onOpenFile,
  selectedPath,
  onToggleTree,
}: {
  rt: Runtime;
  /** conversation：这次对话写出的文件。agent：某个智能体运行写出的文件。 */
  owner?: "conversation" | "agent";
  /** 点文件交给右侧预览。不传时仍在树下读文本，给对话信息页用。 */
  onOpenFile?: (path: string) => void;
  selectedPath?: string;
  /** 文件页用来收起左侧文件树。不传就不显示这个按钮。 */
  onToggleTree?: () => void;
}) {
  const [tree, setTree] = useState<FileNode[]>([]);
  const [linked, setLinked] = useState<string[]>([]);
  const [selected, setSelected] = useState("");
  const [preview, setPreview] = useState("");
  const [error, setError] = useState("");
  /** 产出文件夹/改过路径默认收拢：先看结论，要细节再点开。 */
  const [showRoots, setShowRoots] = useState(false);
  const [showTouched, setShowTouched] = useState(false);
  const [query, setQuery] = useState("");
  /** 侧栏正在看的根。空表示当前会话目录，不改任务的写出位置。 */
  const [browseRoot, setBrowseRoot] = useState("");
  const [rootsOpen, setRootsOpen] = useState(false);
  /** 展开的是相对当前浏览根的目录。换根后清空，避免把上一棵树的展开状态套过来。 */
  const [openDirs, setOpenDirs] = useState<Set<string>>(() => new Set());

  const load = async (root = browseRoot) => {
    const r = await rt.filetree(root || undefined);
    if (r.ok) {
      setTree(r.tree as FileNode[]);
      setError("");
      if (r.root && r.root !== (rt.workspace || "")) setBrowseRoot(r.root);
    } else {
      setTree([]);
      setError(r.error);
    }
  };

  useEffect(() => {
    if (rt.conn === "ready") void load(browseRoot);
    // 工具块变化代表可能有新文件，重新扫一次真实目录。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rt.conn, rt.workspace, browseRoot, rt.blocks.length]);

  useEffect(() => {
    const pid = rt.snapshot?.projectId;
    if (!pid || rt.conn !== "ready") {
      setLinked([]);
      return;
    }
    let cancelled = false;
    void rt.projects().then((list) => {
      if (cancelled) return;
      const hit = list.find((p) => p.id === pid);
      setLinked(hit?.linkedDirs ?? []);
    }).catch(() => {
      if (!cancelled) setLinked([]);
    });
    return () => { cancelled = true; };
  }, [rt.conn, rt.snapshot?.projectId, rt.projects]);

  const touched = useMemo(() => new Set(touchedPaths(
    rt.blocks.flatMap((b) => {
      const agentOwned = b.kind === "agent-run";
      if (owner === "agent" && !agentOwned) return [];
      if (owner === "conversation" && agentOwned) return [];
      if (b.kind === "tool" && b.call) {
        return [{ tool: b.call.tool, arg: b.call.arg, result: b.call.result }];
      }
      if (b.kind === "agent-run" && b.run) {
        return Object.values(b.run.workers).flatMap((worker) => worker.steps.map((step) => ({
          tool: step.tool,
          arg: step.arg,
        })));
      }
      return [];
    }),
    rt.workspace,
  )), [owner, rt.blocks, rt.workspace]);

  const outside = useMemo(() => externalTouchedPaths(
    rt.blocks.flatMap((b): TouchSource[] => {
      const agentOwned = b.kind === "agent-run";
      if (owner === "agent" && !agentOwned) return [];
      if (owner === "conversation" && agentOwned) return [];
      if (b.kind === "assistant" && b.text) {
        return [{ tool: "assistant", text: b.text }];
      }
      if (b.kind === "tool" && b.call) {
        return [{ tool: b.call.tool, arg: b.call.arg, result: b.call.result }];
      }
      if (b.kind === "agent-run" && b.run) {
        return Object.values(b.run.workers).flatMap((worker) => worker.steps.map((step) => ({
          tool: step.tool,
          arg: step.arg,
        })));
      }
      return [];
    }),
    rt.workspace,
  ), [owner, rt.blocks, rt.workspace]);
  const outsideRoots = useMemo(() => {
    const fromTools = externalRoots(outside);
    // 关联目录也按「最外层」收一次：父子同时列出来就是刷屏。
    return collapsePaths([...linked, ...fromTools]);
  }, [linked, outside]);
  const touchedList = useMemo(() => collapsePaths([...touched]), [touched]);

  const rows = useMemo(
    () => visibleTree(tree, openDirs, query),
    [openDirs, query, tree],
  );
  const sessionRoot = rt.workspace || "";
  const root = browseRoot || sessionRoot;
  const rootName = root ? root.split("/").filter(Boolean).at(-1) || root : "工作区未就绪";
  const recentKey = "cortex:file-browse-roots";
  const [rootStamp, setRootStamp] = useState(0);
  const recentRoots = useMemo(() => {
    const saved = (() => {
      try { return JSON.parse(localStorage.getItem(recentKey) || "[]") as string[]; }
      catch { return []; }
    })();
    return [...new Set([sessionRoot, browseRoot, ...saved].filter(Boolean))].slice(0, 8);
  }, [browseRoot, rootStamp, sessionRoot]);
  const rememberRoot = (dir: string) => {
    const next = [dir, ...recentRoots.filter((item) => item !== dir)].slice(0, 8);
    localStorage.setItem(recentKey, JSON.stringify(next));
  };
  const pickRoot = async () => {
    const picked = await window.cerebro?.chooseDirectory?.({ title: "选择要浏览的文件夹" });
    if (!picked) return;
    rememberRoot(picked);
    setOpenDirs(new Set());
    setBrowseRoot(picked);
    setRootStamp((n) => n + 1);
    setRootsOpen(false);
  };
  const useRoot = (dir: string) => {
    setOpenDirs(new Set());
    setBrowseRoot(dir === sessionRoot ? "" : dir);
    setRootsOpen(false);
  };
  const toggleDir = (rel: string) => {
    setOpenDirs((prev) => {
      const next = new Set(prev);
      if (next.has(rel)) next.delete(rel);
      else next.add(rel);
      return next;
    });
  };
  const fullPath = (rel: string) => (rel.startsWith("/") ? rel : root ? `${root}/${rel}` : rel);
  /** 在访达里选中这个路径。没有定位接口时才退回直接打开。 */
  const reveal = (target: string) => {
    const api = window.cerebro;
    if (!target || !api) return;
    if (api.revealPath) void api.revealPath(target);
    else void api.openPath(target);
  };

  const open = async (rel: string) => {
    setSelected(rel);
    setPreview("");
    const r = await rt.readFile(rel);
    setPreview(r.ok ? r.content : r.error);
  };

  return (
    <div className="session-files">
      <div className="sf-root" title={root || "工作区未就绪"}>
        <button
          type="button"
          className="sf-root-pick"
          aria-expanded={rootsOpen}
          title={root || "工作区未就绪"}
          onClick={() => setRootsOpen((v) => !v)}
        >
          <Folder size={13} />
          <b>{rootName}</b>
          <ChevronDown size={12} />
        </button>
        {onToggleTree && (
          <button className="icon-button" title="收起文件树" aria-expanded onClick={onToggleTree}>
            <PanelLeft size={13} />
          </button>
        )}
        <button className="icon-button" title="在访达中显示工作区" onClick={() => reveal(root)}>
          <FolderOpen size={13} />
        </button>
        <button className="icon-button" title="刷新目录" onClick={() => void load()}>
          <RefreshCw size={13} />
        </button>
      </div>
      {rootsOpen && (
        <div className="sf-roots" role="listbox" aria-label="切换浏览的文件夹">
          {recentRoots.map((dir) => (
            <button
              key={dir}
              type="button"
              className={`sf-root-item ${dir === root ? "active" : ""}`}
              title={dir}
              onClick={() => useRoot(dir)}
            >
              <Folder size={12} />
              <span>{dir.split("/").filter(Boolean).at(-1)}</span>
              {dir === sessionRoot ? <em>当前会话</em> : null}
            </button>
          ))}
          <button type="button" className="sf-root-item" onClick={() => void pickRoot()}>
            <FolderOpen size={12} />
            <span>选择其他文件夹</span>
          </button>
        </div>
      )}
      <label className="sf-search">
        <Search size={12} />
        <input
          value={query}
          placeholder="搜索文件"
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {touched.size > 0 && (
        <div className="sf-group">
          <button
            className="sf-toggle"
            aria-expanded={showTouched}
            title={showTouched ? "收拢改过的路径" : "展开看具体路径"}
            onClick={() => setShowTouched((v) => !v)}
          >
            {showTouched ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span className="sf-note">{owner === "agent" ? "智能体改过" : "对话改过"} {touched.size} 个路径</span>
          </button>
          {showTouched && (
            <div className="sf-paths">
              {touchedList.map((rel) => (
                <button
                  key={rel}
                  className="sf-where"
                  title={`在访达中显示 ${fullPath(rel)}`}
                  onClick={() => reveal(fullPath(rel))}
                >
                  <code>{rel}</code>
                  <FolderOpen size={12} />
                </button>
              ))}
              {touchedList.length < touched.size && (
                <p className="sf-hint">另有 {touched.size - touchedList.length} 个路径在以上文件夹内</p>
              )}
            </div>
          )}
        </div>
      )}
      {outsideRoots.length > 0 && (
        <div className="sf-group">
          <button
            className="sf-toggle"
            aria-expanded={showRoots}
            title={showRoots ? "收拢产出文件夹" : "展开产出文件夹"}
            onClick={() => setShowRoots((v) => !v)}
          >
            {showRoots ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span className="sf-note sf-note-quiet">
              最终文件所在文件夹{outsideRoots.length > 1 ? ` ${outsideRoots.length}` : ""}
            </span>
          </button>
          {showRoots && (
            <div className="sf-paths">
              {outsideRoots.map((dir) => (
                <button key={dir} className="sf-where" title={`在访达中显示 ${dir}`} onClick={() => reveal(dir)}>
                  <code>{dir}</code>
                  <FolderOpen size={12} />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {error ? <p className="muted-text">{error}</p> : null}
      {rows.length === 0 ? (
        <p className="muted-text">目录还是空的。任务写出文件后会出现在这里。</p>
      ) : (
        <div className="sf-list">
          {rows.map((row) => (
            <div
              key={row.path}
              className={`sf-row ${selected === row.path || selectedPath === fullPath(row.path) ? "active" : ""} ${touched.has(row.path) ? "touched" : ""}`}
              style={{ paddingLeft: 8 + row.depth * 12 }}
            >
              <button
                type="button"
                className="sf-row-main"
                aria-expanded={row.kind === "dir" ? openDirs.has(row.path) || query.trim().length > 0 : undefined}
                onClick={() => {
                  if (row.kind === "dir") {
                    toggleDir(row.path);
                    return;
                  }
                  if (onOpenFile) onOpenFile(fullPath(row.path));
                  else void open(row.path);
                }}
                title={fullPath(row.path)}
              >
                {row.kind === "dir"
                  ? (openDirs.has(row.path) || query.trim() ? <ChevronDown size={12} /> : <ChevronRight size={12} />)
                  : <span className="sf-chevron-gap" />}
                {row.kind === "dir" ? <Folder size={12} /> : <FileText size={12} />}
                <span>{row.path.split("/").at(-1)}</span>
              </button>
              <button
                type="button"
                className="sf-reveal"
                title="在访达中显示"
                onClick={() => reveal(fullPath(row.path))}
              >
                <FolderOpen size={12} />
              </button>
              {touched.has(row.path) ? <em>{owner === "agent" ? "智能体" : "对话"}</em> : null}
            </div>
          ))}
        </div>
      )}
      {selected && !onOpenFile && (
        <>
          <button className="sf-where" title="在访达中显示这个文件" onClick={() => reveal(fullPath(selected))}>
            <FolderOpen size={12} />
            <code>{fullPath(selected)}</code>
          </button>
          <pre className="sf-preview">{preview || "读取中…"}</pre>
        </>
      )}
    </div>
  );
}
