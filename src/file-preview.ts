/**
 * 右侧文件预览的呈现方式。
 *
 * 判定只看扩展名，不读文件内容——内容可能是二进制，读了再判会把
 * 「能不能预览」和「读没读成功」缠在一起。
 *
 * 类型分开，不把打不开的格式硬塞成源码：
 *   · text / markdown / html / image / media：栏内直接看
 *   · pdf / office：转成分页图再看
 *   · archive / binary：说明原因，只给系统打开和访达定位
 */
export type PreviewKind = "text" | "markdown" | "html" | "image" | "pdf" | "office" | "media" | "archive" | "binary";

const TEXT_EXT = new Set([
  "md", "markdown", "txt", "text", "log", "csv", "tsv", "json", "jsonl", "ndjson",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "xml", "svg",
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue", "svelte",
  "py", "pyi", "pyw", "rb", "go", "rs", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp",
  "m", "mm", "cs", "php", "sh", "bash", "zsh", "fish", "ps1", "sql", "graphql", "gql",
  "css", "scss", "less", "html", "htm", "mmd", "mermaid",
  "lua", "pl", "pm", "r", "scala", "sc", "clj", "cljs", "ex", "exs", "erl", "hrl",
  "hs", "ml", "mli", "dart", "nim", "zig", "v", "fs", "fsx", "vb", "pas", "d",
  "groovy", "gradle", "cmake", "makefile", "mk", "dockerfile", "tf", "hcl",
  "proto", "thrift", "sol", "move", "hx", "elm", "rkt", "jl", "coffee", "litcoffee",
  "gitignore", "dockerignore", "editorconfig", "lock",
]);
const MARKDOWN_EXT = new Set(["md", "markdown", "mdx"]);
const IMAGE_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif", "tif", "tiff", "heic", "heif",
]);
const PDF_EXT = new Set(["pdf"]);
/** LibreOffice 能转成 PDF 的常见办公格式。csv/tsv 是文本，不走这条。 */
const OFFICE_EXT = new Set([
  "doc", "docx", "dot", "dotx", "docm", "dotm", "wps", "wpt", "rtf", "odt",
  "xls", "xlsx", "xlsm", "xlt", "xltx", "xltm", "ods", "et", "ett",
  "ppt", "pptx", "pps", "ppsx", "pot", "potx", "odp", "dps", "dpt",
]);
const AUDIO_EXT = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "oga"]);
const VIDEO_EXT = new Set(["mp4", "mov", "webm", "mkv", "m4v", "avi", "ogv"]);
const ARCHIVE_EXT = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "rar", "7z"]);
/** 常见二进制，既不能当文本读，也不能转成分页图。 */
const BINARY_EXT = new Set([
  "exe", "dll", "so", "dylib", "bin", "dmg", "iso", "pkg", "apk", "ipa",
  "woff", "woff2", "ttf", "otf", "eot", "wasm", "class", "pyc", "pyo",
]);

export function fileExt(path: string): string {
  const base = path.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export function previewKind(path: string): PreviewKind {
  const ext = fileExt(path);
  if (ext === "html" || ext === "htm") return "html";
  if (MARKDOWN_EXT.has(ext)) return "markdown";
  if (IMAGE_EXT.has(ext)) return "image";
  if (PDF_EXT.has(ext)) return "pdf";
  if (OFFICE_EXT.has(ext)) return "office";
  if (AUDIO_EXT.has(ext) || VIDEO_EXT.has(ext)) return "media";
  if (ARCHIVE_EXT.has(ext)) return "archive";
  if (BINARY_EXT.has(ext)) return "binary";
  if (TEXT_EXT.has(ext) || ext === "") return "text";
  /* 没见过的扩展名不猜成源码。点开后由主进程的 NUL 检测兜底。 */
  return "binary";
}

/** 栏内能直接画出内容的类型。分页预览和打不开的格式不走这条。 */
export function rendersInline(kind: PreviewKind): boolean {
  return kind === "text" || kind === "markdown" || kind === "html" || kind === "image" || kind === "media";
}

export function isAudio(path: string): boolean {
  return AUDIO_EXT.has(fileExt(path));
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
  if (kind === "pdf") return "PDF 预览没有生成。可以用系统应用打开。";
  if (kind === "office") return "这份文档预览没有生成。可以用系统应用打开。";
  if (kind === "media") return "这个音视频栏内播不了。可以用系统应用打开。";
  if (kind === "image") return "这张图片栏内显示不了。可以用系统应用打开。";
  if (kind === "archive") return "压缩包不在栏内展开。可以用系统应用打开，或在访达中显示。";
  if (kind === "binary") return "这个文件格式栏内看不了。可以用系统应用打开。";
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
  if (absPath.startsWith("data:") || absPath.startsWith("blob:")) return absPath;
  const normalized = absPath.replace(/\\/g, "/");
  const prefixed = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return `file://${encodeURI(prefixed).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
}

const PREVIEW_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  avif: "image/avif",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  oga: "audio/ogg",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  m4v: "video/mp4",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  html: "text/html;charset=utf-8",
  htm: "text/html;charset=utf-8",
};

export function previewMime(path: string): string {
  return PREVIEW_MIME[fileExt(path)] ?? "application/octet-stream";
}
