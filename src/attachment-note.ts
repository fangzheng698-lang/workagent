/**
 * 附件路径 → 附加说明。
 *
 * ## 为什么需要这个模块
 *
 * 附件进模型时只是**一行路径**（`- /Users/qz/Desktop/报表.pdf`）。对普通
 * 文件这够用：模型会调 read，二进制文档则用 bash 转换后再读。但拖进来的可能是**目录**或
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
 * 二进制办公文档。没有专用读取工具：和普通文件一样，用 bash 转成文本再 read。
 * 不在这里发明节号、页号或「不许自己转换」。
 */
const OFFICE: Record<string, string> = {
  docx: "用 pandoc 转成 markdown 再 read",
  dotx: "用 pandoc 转成 markdown 再 read",
  docm: "用 pandoc 转成 markdown 再 read",
  dotm: "用 pandoc 转成 markdown 再 read",
  doc: "旧 Word，先转成 docx 再读",
  dot: "旧 Word 模板，先转成 docx 再读",
  wps: "WPS 文字，先转成 docx 再读",
  wpt: "WPS 模板，先转成 docx 再读",
  xlsx: "用 python 读表，不要整份当文本 read",
  xlsm: "用 python 读表，不要整份当文本 read",
  xltx: "用 python 读表，不要整份当文本 read",
  xltm: "用 python 读表，不要整份当文本 read",
  xls: "旧 Excel，先转成 xlsx 再读",
  xlt: "旧 Excel 模板，先转成 xlsx 再读",
  csv: "文本表，直接 read",
  tsv: "文本表，直接 read",
  pptx: "用 python 抽每页文字再 read",
  ppsx: "用 python 抽每页文字再 read",
  potx: "用 python 抽每页文字再 read",
  ppt: "旧演示文稿，先转成 pptx 再读",
  pps: "旧演示文稿，先转成 pptx 再读",
  pot: "旧演示模板，先转成 pptx 再读",
  pdf: "用 pdftotext 或 python 抽文本再 read；扫出来的页再看图",
};

/**
 * 附件卡片上的类型角标。
 *
 * 只服务「一眼认出这是什么文件」，不承担给模型的读法提示
 * （那是 attachmentNote 的事，两套文案不能混）。
 * 角标用大写短词，和豆包的「PDF / MD」同一信息密度，但词表按
 * Cortex 实际会收到的扩展名收，不照抄它的配色。
 */
const KIND_LABEL: Record<string, string> = {
  pdf: "PDF",
  md: "MD", markdown: "MD",
  txt: "TXT", log: "LOG",
  doc: "DOC", docx: "DOC", dot: "DOC", dotx: "DOC", wps: "DOC", wpt: "DOC",
  xls: "XLS", xlsx: "XLS", xlsm: "XLS", csv: "CSV", tsv: "TSV",
  ppt: "PPT", pptx: "PPT",
  png: "IMG", jpg: "IMG", jpeg: "IMG", gif: "IMG", webp: "IMG", bmp: "IMG", svg: "SVG",
  zip: "ZIP", tar: "TAR", gz: "GZ", tgz: "GZ", rar: "RAR", "7z": "7Z",
  mp4: "VID", mov: "VID", mkv: "VID", webm: "VID",
  mp3: "AUD", wav: "AUD", m4a: "AUD", flac: "AUD",
  json: "JSON", yaml: "YML", yml: "YML", xml: "XML", html: "HTML",
  ts: "TS", tsx: "TSX", js: "JS", jsx: "JSX", py: "PY", go: "GO", rs: "RS",
};

/** 卡片角标。目录优先于扩展名——目录没有「类型」，标 DIR 比空着清楚。 */
export function attachmentKind(path: string, isDir = false): string {
  if (isDir || path.endsWith("/")) return "DIR";
  const ext = extOf(path);
  if (!ext) return "FILE";
  return KIND_LABEL[ext] ?? ext.slice(0, 4).toUpperCase();
}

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
  if (OFFICE[ext]) return `${ext}，${OFFICE[ext]}`;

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

/** 历史里两种附件块头。新消息用「附加文件」，目标模式用「相关文件」。 */
const ATTACHMENT_HEADS = ["[附加文件]", "相关文件："] as const;

export interface VisibleAttachment {
  path: string;
  isDir: boolean;
}

/**
 * 把一条已发出的用户消息拆成「人看的话」和「文件卡片」。
 *
 * 发送时路径和读法说明必须跟着进模型（它从文件名看不出该 read 还是先解压）。
 * 那一段写在会话记录里，重开窗口后界面只能拿到这一整段。展示时拆回来：
 * 气泡只留用户自己写的字，文件画成卡片。读法说明不进卡片。
 *
 * 只认固定块头后的路径行。正文里偶然出现的路径不当成附件。
 */
export function splitUserAttachments(text: string): { text: string; files: VisibleAttachment[] } {
  const raw = text ?? "";
  let cut = -1;
  let headLen = 0;
  for (const head of ATTACHMENT_HEADS) {
    const marker = `\n\n${head}\n`;
    const at = raw.lastIndexOf(marker);
    if (at > cut) {
      cut = at;
      headLen = marker.length;
    }
  }
  if (cut < 0) return { text: raw, files: [] };

  const body = raw.slice(0, cut);
  const tail = raw.slice(cut + headLen);
  const files: VisibleAttachment[] = [];
  for (const line of tail.split("\n")) {
    const row = line.trim();
    if (!row) continue;
    if (!row.startsWith("- ")) return { text: raw, files: [] };
    const item = row.slice(2).trim();
    const noted = /^(.*)\s+（[^）]*）\s*$/.exec(item);
    const path = (noted ? noted[1] : item).trim();
    if (!path.startsWith("/")) return { text: raw, files: [] };
    files.push({ path, isDir: path.endsWith("/") || /先 ls/.test(item) });
  }
  if (!files.length) return { text: raw, files: [] };
  return { text: body.trimEnd(), files };
}
