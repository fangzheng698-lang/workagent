/**
 * 附件路径 → 附加说明。
 *
 * ## 为什么需要这个模块
 *
 * 附件进模型时只是**一行路径**（`- /Users/qz/Desktop/报表.pdf`）。对普通
 * 文件这够用：模型会调 read / pdf 工具。但拖进来的可能是**目录**或
 * **压缩包**，这时「只给路径」会把模型带进坑：
 *
 *   · 目录 —— 模型直接 `read <目录>`，工具报错（read 只吃文件），
 *     白白消耗一轮；它其实该先 `ls`。
 *   · 压缩包 —— 模型试图把 zip 当文本读，得到乱码；它其实该先解压。
 *   · 视频 —— 塞进 read 会读出一堆二进制；它其实该先抽音轨/抽帧。
 *
 * 这些都不是模型的错：**它从路径里看不出该用哪种读法**。所以在路径后面
 * 标一句「这是目录，先 ls」「这是压缩包，先解压」，让它一步走对。
 *
 * ## 为什么按扩展名判断目录/压缩包
 *
 * 目录在路径字符串上**没有任何标记**（不像 URL 有结尾斜杠）。这里用
 * 扩展名反向判断：没有扩展名或有名的目录都当目录是错的（`Makefile`
 * 没有扩展名但是文件）。所以更保守：只有**看起来像压缩包/媒体**才标注，
 * 目录由调用方传入的 `isDir` 标记决定 —— 拖拽时主进程能拿到真实类型。
 *
 * 拿不到真实类型时（只有路径），不猜目录，只标扩展名能确定的东西。
 */

/** 压缩包扩展名 → 建议解法。 */
const ARCHIVE: Record<string, string> = {
  zip: "zip",
  tar: "tar",
  gz: "gzip",
  tgz: "gzip",
  bz2: "bzip2",
  xz: "xz",
  rar: "rar",
  "7z": "7z",
};

/** 视频扩展名（需要抽帧/抽音轨，不能直接当文本读）。 */
const VIDEO = new Set(["mp4", "mov", "mkv", "avi", "webm", "m4v", "flv", "wmv"]);

/** 音频扩展名。 */
const AUDIO = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus"]);

/**
 * 富文档。docx/xlsx/pdf/pptx 走 read_office，一次交出大纲。
 * 只说「别用 read」会把模型推去自己写脚本切 txt —— 见 task-1793698358118。
 */
const OFFICE = new Set([
  "docx", "dotx", "docm", "dotm", "doc", "dot", "wps", "wpt",
  "xlsx", "xlsm", "xltx", "xltm", "xls", "xlt", "csv", "tsv",
  "pptx", "ppt", "ppsx", "potx", "pps", "pot",
  "pdf",
  "md", "markdown",
]);

/** 取小写扩展名（不含点）。没有扩展名返回空串。 */
export function extOf(path: string): string {
  const base = path.split("/").pop() ?? "";
  const i = base.lastIndexOf(".");
  /* 隐藏文件（`.env`）不算扩展名：点在最前面 */
  if (i <= 0) return "";
  return base.slice(i + 1).toLowerCase();
}

/**
 * 生成一条附件说明。返回空串表示"普通文件，不需要额外解释"。
 *
 * @param path 绝对路径
 * @param isDir 是否目录。拖拽时能拿到真实类型就传，只有路径时传 undefined
 *              （此时**不猜**目录，避免把 `Makefile` 当目录）
 */
export function attachmentNote(path: string, isDir?: boolean): string {
  if (isDir) return "目录，先 ls 看结构再决定读哪些文件";

  const ext = extOf(path);
  if (!ext) return "";

  const arc = ARCHIVE[ext];
  if (arc) return `压缩包（${arc}），先解压到临时目录再读里面`;

  if (VIDEO.has(ext)) return "视频，不能直接当文本读：需要时抽帧/抽音轨再看";
  if (AUDIO.has(ext)) return "音频，不能直接当文本读：需要时先转写";
  if (OFFICE.has(ext)) {
    if (ext === "doc" || ext === "dot" || ext === "wps" || ext === "wpt" || ext === "xls" || ext === "xlt" || ext === "pps" || ext === "pot") {
      return `${ext} 是旧格式，read_office 读不了。请另存为 docx / xlsx / pptx 后再读，不要自己用 bash 转换。`;
    }
    return `${ext}，用 read_office 读，不要用 read，也不要自己写脚本转成 txt 再切片。小文件看大纲和正文；大文件只给目录，用 section（p12、sheet:表名、slide:3、s03）取需要的那一块。扫描页不会被当成空白页。要改内容用 office_edit，不要用 write 重写，也不要另存成 PDF。`;
  }

  return "";
}

/**
 * 附件清单 → 给模型看的文本块。
 *
 * ## 为什么不写成 markdown 链接
 *
 * 模型要做的是**用工具读这些路径**，不是渲染给人看。路径原样给出最可靠
 * （带空格/中文的路径被包进 []() 反而会让工具参数出错）。说明单独跟在
 * 后面，格式固定 `- <路径>  <说明>`。
 */
export function formatAttachmentList(items: Array<{ path: string; isDir?: boolean }>): string {
  return items
    .map(({ path, isDir }) => {
      const note = attachmentNote(path, isDir);
      return note ? `- ${path}  （${note}）` : `- ${path}`;
    })
    .join("\n");
}
