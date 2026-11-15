/**
 * 右侧文件预览的呈现方式。
 *
 * 判定只看扩展名，不读文件内容——内容可能是二进制，读了再判会把
 * 「能不能预览」和「读没读成功」缠在一起。
 *
 * 类型分开，不把打不开的格式硬塞成源码：
 *   · text / html / image：栏内渲染
 *   · pdf / office / media：栏内不渲染，说明原因后交给系统打开
 */
export type PreviewKind = "text" | "html" | "image" | "pdf" | "office" | "media";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]);
const PDF_EXT = new Set(["pdf"]);
const OFFICE_EXT = new Set(["doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv"]);
const MEDIA_EXT = new Set(["mp3", "wav", "m4a", "aac", "mp4", "mov", "webm", "mkv"]);

export function fileExt(path: string): string {
  const base = path.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export function previewKind(path: string): PreviewKind {
  const ext = fileExt(path);
  if (ext === "html" || ext === "htm") return "html";
  if (IMAGE_EXT.has(ext)) return "image";
  if (PDF_EXT.has(ext)) return "pdf";
  if (OFFICE_EXT.has(ext)) return "office";
  if (MEDIA_EXT.has(ext)) return "media";
  return "text";
}

/** 栏内能直接画出内容的类型。其余只说明原因，不假装打开成功。 */
export function rendersInline(kind: PreviewKind): boolean {
  return kind === "text" || kind === "html" || kind === "image";
}

/**
 * 主进程拒绝文案翻成人话。
 *
 * 不把 `path outside workspace` 原样丢给用户——那是内部边界，
 * 人看到的应是「这个文件不在当前工作区」。
 */
export function previewError(raw: string | undefined, kind: PreviewKind): string {
  const msg = (raw ?? "").trim();
  if (!msg) return "读取失败";
  if (msg === "path outside workspace") return "这个文件不在当前工作区，栏内不打开。可以用系统应用打开。";
  if (msg === "no workspace") return "还没有工作区，栏内无法读取文件。";
  if (msg === "not a file") return "这是目录，不是文件。请从目录里点一个文件。";
  if (msg.startsWith("file too large")) return "文件超过 512KB，栏内不预览。可以用系统应用打开。";
  if (msg.startsWith("binary file")) return unsupported(kind);
  if (msg === "ENOENT" || msg.includes("ENOENT")) return "文件不存在，可能已被移动或删除。";
  return msg;
}

export function unsupported(kind: PreviewKind): string {
  if (kind === "pdf") return "PDF 不在栏内渲染。可以用系统应用打开。";
  if (kind === "office") return "表格和文档不在栏内渲染。可以用系统应用打开。";
  if (kind === "media") return "音视频不在栏内播放。可以用系统应用打开。";
  if (kind === "image") return "这不是能预览的图片。可以用系统应用打开。";
  return "该文件格式暂不支持预览。可以用系统应用打开。";
}

/**
 * 本地绝对路径 → iframe / img 能加载的 URL。
 *
 * file:// 必须自己编码：路径里的中文、空格、# 不编码会截断。
 * 已经是 http(s) 的原样返回，避免二次编码。
 */
export function fileUrl(absPath: string): string {
  if (/^https?:\/\//i.test(absPath)) return absPath;
  const normalized = absPath.replace(/\\/g, "/");
  const prefixed = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return `file://${encodeURI(prefixed).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
}
