/**
 * FileViewer —— 右侧文件预览。
 *
 * 借鉴的是「对话还在，文件在旁边打开」，以及打不开时说明原因，
 * 不是另一套编辑器：
 *   · 文本：行号 + 等宽，diff 行高亮
 *   · Markdown：按正文渲染，不是一堆井号
 *   · HTML：iframe 渲染页面
 *   · 图片：直接显示
 *   · 音视频：栏内播放
 *   · PDF / 办公文档：转成分页图
 *   · 压缩包和未知二进制：说明原因，只给系统打开和访达定位
 * 文本文件可以就地改（按行编辑，行号固定住），保存走 cerebro:file-save。
 * 编辑是用户的动作，不弹审批卡，但落点范围与只读预览完全一致：
 * 会话目录，或这次会话打开过的关联目录。二进制 / 超大文件不给编辑入口。
 *
 * 超过 512KB / 工作区外的文件由主进程拒绝，这里把拒绝翻成人话。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { AppWindow, ExternalLink, FolderOpen, Pencil, RefreshCw, Save, X } from "lucide-react";
import type { DocPreviewProgress } from "./bridge";
import { isAudio, previewError, previewKind, previewMime, rendersInline, unsupported, type PreviewKind } from "./file-preview";
import { MessageBody } from "./Markdown";

/** 转换进度按阶段推进；这是体感进度，不冒充精确百分比。 */
function previewProgress(p: DocPreviewProgress | null): number {
  if (!p) return 6;
  if (p.stage === "cache") return 90;
  if (p.stage === "failed") return 100;
  if (p.stage === "rasterize") return 86;
  if (p.stage === "retry") return 70;
  const limit = p.timeoutMs || 180_000;
  return Math.min(68, 10 + Math.round((p.elapsedMs / limit) * 58));
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export interface FileViewerData {
  path: string;
  /** 要高亮的行号（1-based，来自 diff 的 +/- 行）。 */
  changedLines?: Set<number>;
  /** 用户在侧栏里点开的本机文件。只读预览不再被会话目录拦住。 */
  userPick?: boolean;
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
  /** PDF / Office 转出的分页图。空表示还没转完，或这个格式不走这条路。 */
  const [pages, setPages] = useState<string[]>([]);
  /** 主进程推送的转换阶段；大文件常常要等 2 分钟以上，不能只剩一句静态文案。 */
  const [progress, setProgress] = useState<DocPreviewProgress | null>(null);
  /** 并行导出的首页 PNG，完整分页图就绪前先给用户看。 */
  const [coverUrl, setCoverUrl] = useState("");
  const [page, setPage] = useState(0);
  /** 分页图默认按栏宽，点「整页」后按原始宽度横滚。 */
  const [fit, setFit] = useState<"width" | "page">("width");
  /**
   * 沙箱窗口读不了应用目录外的 file://。分页图、图片、音视频、HTML
   * 都经主进程读字节，再变成 blob URL 交给栏内标签。
   */
  const [mediaUrl, setMediaUrl] = useState("");
  /** 只在纯文本时给编辑入口：HTML/图片/二进制在这里改没有意义。 */
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState("");

  const canEdit = kind === "text" && !error && text !== null;
  const dirty = editing && draft !== (text ?? "");

  useEffect(() => {
    let stop = false;
    setText(null);
    setError("");
    setResolved("");
    setPages([]);
    setProgress(null);
    setCoverUrl("");
    setPage(0);
    setMediaUrl("");
    /* 换文件时退出编辑态，避免把 A 的草稿存进 B。 */
    setEditing(false);
    setDraft("");
    setSaveMsg("");
    if (kind === "pdf" || kind === "office") {
      setResolved(file.path.startsWith("/") ? file.path : "");
      const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setProgress({ file: file.path, stage: "convert", label: "正在准备转换…", elapsedMs: 0, requestId });
      let coverBlobUrl = "";
      const loadCover = (thumbPath: string) => {
        void window.cerebro?.readPreviewBytes?.(thumbPath).then((r) => {
          if (stop || !r?.ok || !r.data) return;
          const bytes = r.data instanceof Uint8Array ? r.data : new Uint8Array(r.data);
          const url = URL.createObjectURL(new Blob([bytes], { type: r.mime || "image/png" }));
          if (coverBlobUrl) URL.revokeObjectURL(coverBlobUrl);
          coverBlobUrl = url;
          setCoverUrl(url);
        });
      };
      const off = window.cerebro?.onDocPreviewProgress?.((p) => {
        if (stop || p.requestId !== requestId) return;
        setProgress(p);
        if (p.preview) loadCover(p.preview);
      });
      void window.cerebro?.docPreview?.(file.path, { userPick: file.userPick, requestId }).then((r) => {
        if (stop) return;
        if (r?.ok && r.pages && r.pages.length > 0) {
          setPages(r.pages);
          return;
        }
        setError(r?.error || unsupported(kind));
      }).catch((e) => {
        if (!stop) setError(previewError((e as Error).message, kind));
      });
      return () => {
        stop = true;
        off?.();
        if (coverBlobUrl) URL.revokeObjectURL(coverBlobUrl);
      };
    }
    if (!inline) {
      setResolved(file.path.startsWith("/") ? file.path : "");
      setError(unsupported(kind));
      return () => { stop = true; };
    }
    void window.cerebro
      ?.fileRead(file.path, { userPick: file.userPick })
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
  }, [file.path, file.userPick, kind, inline, tick]);

  const name = file.path.split("/").pop() ?? file.path;
  const shown = resolved || file.path;
  const lines = (text ?? "").split("\n");

  const startEdit = () => {
    setDraft(text ?? "");
    setEditing(true);
    setSaveMsg("");
  };
  const cancelEdit = () => {
    setEditing(false);
    setDraft("");
    setSaveMsg("");
  };
  /**
   * 保存。带上打开时的原文做冲突检测：编辑期间 agent 或别的程序改过这个文件，
   * 主进程会拒写并说明，而不是把别人的改动静默覆盖掉。
   */
  const save = async () => {
    if (!canEdit || saving) return;
    setSaving(true);
    setSaveMsg("");
    try {
      const r = await window.cerebro?.fileSave({
        path: resolved || file.path,
        content: draft,
        ...(text !== null ? { expectedText: text } : {}),
      });
      if (r?.ok) {
        setText(draft);
        setEditing(false);
        setSaveMsg(`已保存${typeof r.bytes === "number" ? ` · ${r.bytes} 字节` : ""}`);
      } else {
        setSaveMsg(r?.error || "保存失败");
      }
    } catch (e) {
      setSaveMsg((e as Error).message || "保存失败");
    } finally {
      setSaving(false);
    }
  };

  /** 未保存时关闭/刷新要拦一下，否则改动静默丢掉。 */
  const guardDirty = (action: () => void) => {
    if (dirty && !window.confirm("有未保存的改动，确定丢弃？")) return;
    action();
  };
  const needsBytes = Boolean(resolved) && !error && inline && kind !== "text" && kind !== "markdown";
  const byteTarget = resolved;
  useEffect(() => {
    if (!needsBytes || !byteTarget) {
      setMediaUrl("");
      return;
    }
    let stop = false;
    let url = "";
    setMediaUrl("");
    void window.cerebro?.readPreviewBytes?.(byteTarget).then((r) => {
      if (stop) return;
      if (!r?.ok || !r.data) {
        setError(r?.error || unsupported(kind));
        return;
      }
      const bytes = r.data instanceof Uint8Array ? r.data : new Uint8Array(r.data);
      const mime = r.mime || previewMime(byteTarget);
      const typed = mime.startsWith("text/") && !/charset=/i.test(mime) ? `${mime};charset=utf-8` : mime;
      url = URL.createObjectURL(new Blob([bytes], { type: typed }));
      setMediaUrl(url);
    }).catch((e) => {
      if (!stop) setError(previewError((e as Error).message, kind));
    });
    return () => {
      stop = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [needsBytes, byteTarget, kind, tick]);
  const src = mediaUrl;
  const openExternal = () => { if (file.path) void window.cerebro?.openPath(file.path); };
  const reveal = () => {
    const target = file.path || shown;
    if (!target) return;
    const api = window.cerebro;
    if (api?.revealPath) void api.revealPath(target);
    else {
      const slash = target.lastIndexOf("/");
      const dir = slash > 0 ? target.slice(0, slash) : target;
      if (dir) void api?.openPath(dir);
    }
  };

  const bar = (
      <div className="fv-bar">
        {pages.length > 0 && (
          <span className="fv-preview-tools">
            <span>预览</span>
            <span className="fv-pages">
              <button type="button" title="上一页" disabled={page <= 0} onClick={() => setPage((n) => Math.max(0, n - 1))}>‹</button>
              <em>{page + 1} / {pages.length}</em>
              <button type="button" title="下一页" disabled={page >= pages.length - 1} onClick={() => setPage((n) => Math.min(pages.length - 1, n + 1))}>›</button>
            </span>
          </span>
        )}
        <b title={shown}>
          {name}
          {dirty && <span className="fv-dirty" title="有未保存的改动">●</span>}
        </b>
        {canEdit && !editing && (
          <button className="icon-button" title="在这一栏里编辑" onClick={startEdit}>
            <Pencil size={14} />
          </button>
        )}
        {editing && (
          <>
            <button className="icon-button" title="保存" disabled={saving || !dirty} onClick={() => void save()}>
              <Save size={14} />
            </button>
            <button className="icon-button" title="放弃改动" onClick={cancelEdit}>
              <X size={14} />
            </button>
          </>
        )}
        {inline && !editing && (
          <button className="icon-button" title="重新读取" onClick={() => guardDirty(() => setTick((n) => n + 1))}>
            <RefreshCw size={14} />
          </button>
        )}
        <button className="icon-button" title="用系统应用打开" onClick={openExternal}>
          <ExternalLink size={14} />
        </button>
        <button className="icon-button" title="在访达中显示" onClick={reveal}>
          <FolderOpen size={14} />
        </button>
        {pages.length > 0 && (
          <span className="fv-pages fv-fit-group">
            <button type="button" className={fit === "width" ? "on" : ""} onClick={() => setFit("width")}>宽度</button>
            <button type="button" className={fit === "page" ? "on" : ""} onClick={() => setFit("page")}>整页</button>
          </span>
        )}
        {onPopout && (
          <button className="icon-button" title="在新窗口打开" onClick={onPopout}>
            <AppWindow size={14} />
          </button>
        )}
        <button className="icon-button" title="关闭预览" onClick={() => guardDirty(onClose)}>
          <X size={14} />
        </button>
      </div>
  );

  const progressBlock = (kind === "pdf" || kind === "office") ? (
    <div className="fv-progress" role="status" aria-live="polite">
      <div className="fv-progress-head">
        <span>{progress?.label || "正在准备转换…"}</span>
        <span>{formatElapsed(progress?.elapsedMs ?? 0)}</span>
      </div>
      <div
        className="fv-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={previewProgress(progress)}
      >
        <div className="fv-progress-fill" style={{ width: `${previewProgress(progress)}%` }} />
      </div>
      <p className="muted-text">
        {coverUrl
          ? "首页已显示；完整预览仍在转换，完成后会自动替换。"
          : progress?.timeoutMs && progress.timeoutMs > 120_000
            ? "首页生成中；大文件完整转换较慢，请保持这个面板打开。"
            : "完成后会自动显示在这里。"}
      </p>
    </div>
  ) : null;

  return (
    <div className="file-view">
      {bar}
      <div className="fv-path" title={shown}>{shown}</div>
      {saveMsg && <div className="fv-save-msg">{saveMsg}</div>}

      <div className="fv-body">
        {pages.length > 0 ? (
          <div className="fv-deck">
            {pages.map((p, i) => (
              <PageSlide key={p} path={p} name={name} index={i} active={i === page} fit={fit} />
            ))}
          </div>
        ) : (kind === "pdf" || kind === "office") && coverUrl ? (
          <div className="fv-cover">
            <img src={coverUrl} alt={`${name} 首页`} />
            <div className="fv-cover-note">
              {error ? (
                <>
                  <p className="muted-text">{error}</p>
                  <button className="secondary-button" onClick={openExternal}>用系统应用打开</button>
                </>
              ) : progressBlock}
            </div>
          </div>
        ) : kind === "markdown" && text !== null && !error && !editing ? (
          <div className="fv-markdown"><MessageBody text={text} rich /></div>
        ) : inline && src ? (
          <Rendered kind={kind} src={src} name={name} audio={isAudio(file.path)} />
        ) : error ? (
          <div className="fv-msg">
            <p className="muted-text">{error}</p>
            <button className="secondary-button" onClick={openExternal}>用系统应用打开</button>
          </div>
        ) : progressBlock ? (
          progressBlock
        ) : text === null ? (
          <p className="muted-text fv-msg">加载中…</p>
        ) : editing ? (
          <LineEditor value={draft} onChange={setDraft} />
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

/**
 * 按行编辑。
 *
 * 不用一整块 textarea：侧栏只有 400px，长文件一滚动就看不到行号。
 * 每行一个输入框，行号钉在左边；回车拆行、退格到行首合并上一行、
 * 方向键上下在行首/行尾时跨行移动。粘贴多行按换行摊开。
 *
 * 不做语法高亮 —— 编辑态要的是准确改字，不是好看。
 */
function LineEditor({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const lines = useMemo(() => value.split("\n"), [value]);

  const replaceLine = (index: number, next: string) => {
    const copy = value.split("\n");
    copy[index] = next;
    onChange(copy.join("\n"));
  };
  const insertAfter = (index: number, addition: string) => {
    const copy = value.split("\n");
    (copy as string[]).splice(index + 1, 0, addition);
    onChange(copy.join("\n"));
  };
  const removeLine = (index: number) => {
    if (index === 0) return;
    const copy = value.split("\n");
    const merged = `${copy[index - 1] ?? ""}${copy[index] ?? ""}`;
    copy.splice(index - 1, 2, merged);
    onChange(copy.join("\n"));
  };

  return (
    <div className="fv-edit">
      {lines.map((line, i) => (
        <div className="fv-edit-row" key={i}>
          <span className="fv-no">{i + 1}</span>
          <input
            className="fv-input"
            value={line}
            spellCheck={false}
            data-line={i}
            onChange={(e) => {
              const next = e.target.value;
              if (next.includes("\n")) {
                const parts = next.split("\n");
                const copy = value.split("\n");
                copy.splice(i, 1, ...parts);
                onChange(copy.join("\n"));
              } else {
                replaceLine(i, next);
              }
            }}
            onKeyDown={(e) => {
              const el = e.currentTarget;
              const atStart = el.selectionStart === 0 && el.selectionEnd === 0;
              const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
              if (e.key === "Enter") {
                e.preventDefault();
                insertAfter(i, "");
                window.setTimeout(() => {
                  document.querySelector<HTMLInputElement>(`.fv-input[data-line="${i + 1}"]`)?.focus();
                }, 0);
                return;
              }
              if (e.key === "Backspace" && atStart && i > 0) {
                e.preventDefault();
                removeLine(i);
                const caret = (lines[i - 1] ?? "").length;
                window.setTimeout(() => {
                  const prev = document.querySelector<HTMLInputElement>(`.fv-input[data-line="${i - 1}"]`);
                  prev?.focus();
                  prev?.setSelectionRange(caret, caret);
                }, 0);
                return;
              }
              if ((e.key === "ArrowUp" && atStart && i > 0) || (e.key === "ArrowDown" && atEnd && i < lines.length - 1)) {
                e.preventDefault();
                const target = e.key === "ArrowUp" ? i - 1 : i + 1;
                const next = document.querySelector<HTMLInputElement>(`.fv-input[data-line="${target}"]`);
                next?.focus();
                const caret = Math.min(el.selectionStart ?? 0, next?.value.length ?? 0);
                next?.setSelectionRange(caret, caret);
              }
            }}
          />
        </div>
      ))}
    </div>
  );
}

/**
 * 一页幻灯片。自己读字节：父组件只负责翻页和滚动定位，
 * 不把 file:// 塞进 img —— 沙箱窗口读不了缓存目录。
 */
function PageSlide({
  path, name, index, active, fit,
}: {
  path: string;
  name: string;
  index: number;
  active: boolean;
  fit: "width" | "page";
}) {
  const ref = useRef<HTMLElement | null>(null);
  const [src, setSrc] = useState("");
  useEffect(() => {
    let stop = false;
    let url = "";
    void window.cerebro?.readPreviewBytes?.(path).then((r) => {
      if (stop || !r?.ok || !r.data) return;
      const bytes = r.data instanceof Uint8Array ? r.data : new Uint8Array(r.data);
      url = URL.createObjectURL(new Blob([bytes], { type: r.mime || previewMime(path) }));
      if (!stop) setSrc(url);
    });
    return () => {
      stop = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [path]);
  useEffect(() => {
    const el = ref.current;
    const scroller = el?.closest(".fv-body");
    if (!active || !el || !scroller) return;
    const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTo({ top: Math.max(0, top - 12), behavior: "smooth" });
  }, [active, src]);
  return (
    <figure
      className={`fv-slide${active ? " on" : ""}`}
      ref={(el) => { ref.current = el; }}
    >
      {src ? (
        <img className={`fv-page${fit === "page" ? " page" : ""}`} src={src} alt={`${name} 第 ${index + 1} 页`} />
      ) : (
        <p className="muted-text fv-msg">正在载入第 {index + 1} 页…</p>
      )}
    </figure>
  );
}

function Rendered({ kind, src, name, audio }: { kind: PreviewKind; src: string; name: string; audio?: boolean }) {
  if (kind === "image") return <img className="fv-image" src={src} alt={name} />;
  if (kind === "media") {
    return audio
      ? <audio className="fv-media" src={src} controls preload="metadata" />
      : <video className="fv-media" src={src} controls preload="metadata" />;
  }
  return (
    <iframe
      className="fv-frame"
      src={src}
      title={name}
      /*
       * blob: 页面和栏不是同源。allow-same-origin 会让它变成独立源，
       * 父页面读不到正文，验收只能看到一个空框。预览不需要脚本。
       */
      sandbox=""
    />
  );
}
