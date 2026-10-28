/**
 * 粘贴图片 —— 判断、编码、命名。
 *
 * ## 核心区分：有路径 vs 只有 Blob
 *
 * 剪贴板里的东西分两种：
 *
 *   · 从访达复制的文件 —— 有磁盘落地，`webUtils.getPathForFile` 能拿到
 *     真实路径（走 preload 的 `pathsForFiles`），直接当附件即可。
 *   · **截图** —— 只是一个内存里的 Blob，从来没落过盘，拿不到路径。
 *
 * 后者若不处理，`filter(Boolean)` 会把它丢掉：用户粘了张截图，输入框
 * **什么都没发生**。这是最容易让人困惑的一类缺陷：不是报错，是静默
 * 无反应。用户会反复粘贴、怀疑剪贴板、怀疑程序坏了。
 *
 * （历史注记：早期这里还叠着一个更基础的问题 —— 代码直接读 Electron 的
 * 非标准 `File.path`，而那东西在 Electron 32 已被移除，导致**所有**粘贴
 * 和拖拽都拿不到路径。现在统一走 preload 的 webUtils。）
 *
 * ## 做法：落盘成临时文件
 *
 * 模型工具只认路径（read 工具需要路径，这也符合"每步留痕"的既有约束）。
 * 所以粘贴的图片必须先写到**会话临时目录**，拿到真实路径再作为附件。
 *
 * 这样做的额外好处：路径是真实的，`read` 工具能读，路径守卫也照常生效。
 * 如果改成"把 base64 直接塞进消息"，模型收到的是一坨无法用工具处理的
 * 数据，还会撑爆上下文。
 *
 * ## 这个模块只做纯逻辑
 *
 * 真正的写盘在主进程（`savePastedImage`）。这里负责判断、扩展名、
 * 体积上限 —— 都能在 Node 里直接测。
 */

/** 允许粘贴的图片类型 → 扩展名。 */
const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
};

/**
 * 单张图片的体积上限（5 MB）。
 *
 * ## 为什么要有上限
 *
 * 写盘是一回事，**模型读它**是另一回事。一张 20MB 的高清截图转成
 * base64 进上下文，几轮就把窗口撑满。5MB 足够容纳绝大多数截图，
 * 又不会一发就爆。
 *
 * 超限时明确告知用户，而不是静默失败。
 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** 粘贴项的分类结果。 */
export type PasteKind =
  | { kind: "image"; mime: string; ext: string }
  | { kind: "file"; path: string }
  | { kind: "text" }
  | { kind: "reject"; reason: string };

/**
 * 判断一个粘贴项是什么。
 *
 * ## 为什么先判图片再判 path
 *
 * 有些平台从文件管理器复制图片时，clipboard 里既有 `path` 又有
 * 图片 MIME。这时取 `path` 更好（不需要重新落盘）。所以：
 *
 *   · 有 path 且能读到 → 当文件（最省事）
 *   · 没有 path 但有图片 MIME → 落盘（这才是截图的情况）
 *   · 都没有 → 纯文本，交给浏览器默认行为
 */
export function classifyPaste(opts: {
  mime: string;
  hasPath: boolean;
  size: number;
}): PasteKind {
  const mime = (opts.mime ?? "").toLowerCase();

  if (opts.hasPath) return { kind: "file", path: "" };

  const ext = MIME_EXT[mime];
  if (!ext) {
    /**
     * 不认识的图片类型。
     *
     * 如果 MIME 以 `image/` 开头但不在白名单里（比如 `image/tiff`），
     * 明确说不支持 —— 静默丢弃会让用户以为没粘上。
     */
    if (mime.startsWith("image/")) {
      return { kind: "reject", reason: `不支持的图片格式：${mime}` };
    }
    return { kind: "text" };
  }

  if (opts.size > MAX_IMAGE_BYTES) {
    const mb = (opts.size / 1024 / 1024).toFixed(1);
    return {
      kind: "reject",
      reason: `图片 ${mb}MB 超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 上限（模型读它会把上下文撑满）`,
    };
  }
  if (opts.size === 0) {
    return { kind: "reject", reason: "这张图片是空的，可能粘贴时没读到内容" };
  }

  return { kind: "image", mime, ext };
}

/**
 * 生成临时文件名。
 *
 * ## 为什么带时间戳而不是随机 id
 *
 * 用户在对话里看到路径时，时间戳能帮他判断"这是刚才那张还是更早的"。
 * 纯随机 id（`a3f9b2.png`）完全不可读。
 *
 * 用 `paste-<时间戳>.<ext>` 而不带空格和中文：路径会进 shell 命令
 * 和工具参数，特殊字符是麻烦来源。
 */
export function pastedImageName(now: number, ext: string, index = 0): string {
  const suffix = index > 0 ? `-${index}` : "";
  return `paste-${now}${suffix}.${ext}`;
}

/**
 * 一批粘贴项的汇总判断。
 *
 * 用于 onPaste 里一次性决定：接受哪些、拒绝哪些（并给出合并后的提示）。
 *
 * ## 为什么把拒绝原因合并成一句
 *
 * 一次粘 3 张图、其中 1 张超限，弹 3 个提示会淹没界面。合并成
 * "1 张图未添加：超过 5MB" 更清楚。
 */
export function summarizePaste(
  items: Array<{ mime: string; hasPath: boolean; size: number }>,
): { accepted: PasteKind[]; rejects: string[] } {
  const accepted: PasteKind[] = [];
  const rejects: string[] = [];
  for (const it of items) {
    const r = classifyPaste(it);
    if (r.kind === "reject") rejects.push(r.reason);
    else accepted.push(r);
  }
  return { accepted, rejects };
}

/**
 * 图片附件在 UI 上是否该显示缩略图。
 *
 * 只有本会话粘贴进来的图片才有本地路径可预览。用户从别处附加的
 * 文件路径（可能是不存在的、可能是远端路径）不该尝试当图片加载 ——
 * 会得到一个破图图标，比不显示更糟。
 */
export function isPreviewableImage(path: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(path) && path.includes("/");
}
