/**
 * 结构化上下文引用（@file mention）—— DSH file-reference 协议的 Cortex 移植。
 *
 * ## 解决什么问题
 *
 * Composer 的 @ 补全把 `@path` 作为**纯文本**发给模型。模型看到
 * `@src/app.ts` 只是一个字符串：它不知道这是不是真实存在的文件、
 * 不知道相对于哪个根、更不知道"用户提到了它但我应该自己 read"。
 * 实际行为全靠模型猜——猜对是运气，猜错就 hallucinate 一个路径。
 *
 * DSH file-reference 的协议语义（关键取舍）：
 *
 *   · 选中候选**绝不附带内容** —— 文件内容永远由模型自己调文件工具
 *     获取。这样引用是"指针"不是"拷贝"：不重复占上下文、不怕文件
 *     在引用后又被修改（模型 read 到的永远是当下版本）。
 *   · 解析发生在发送前（宿主侧）：mention 变成**结构化块**——验证过
 *     的绝对路径、存在性、修改时间。模型拿到的是"已被宿主确认存在
 *     的指针"，不是要它自己碰运气的字符串。
 *
 * ## Cortex 的落法
 *
 * UI 补全已有（Composer + file-candidates，候选来自 filetree 真实数据）。
 * 缺的是发送侧：`pi:prompt` 进 runtime 之前，把文本里的 `@path` /
 * `@"path with spaces"` 解析成结构化引用块。纯函数在这里，接线在 main.ts。
 */

import * as fs from "node:fs";
import * as path from "node:path";

/**
 * 提取文本里的 @ mention。
 *
 * 两种形态（与 Composer 插入逻辑一致）：
 *   · `@"path with spaces"` —— 带引号，支持空格路径
 *   · `@path/to/file.ts`     —— 不带引号，遇空白结束
 *
 * 只在**词首**识别（前面是行首/空白/中文标点），避免把邮箱
 * `user@host`、`decorator@2x` 误判成引用。
 */
export function extractMentions(text: string): Array<{ raw: string; relPath: string; index: number }> {
  const s = String(text ?? "");
  const out: Array<{ raw: string; relPath: string; index: number }> = [];
  // 边界字符：ASCII 空白/标点 + 全角标点 + CJK 汉字（中文里 @ 紧贴汉字是常态，
  // "对比@src/x.md" 必须命中；排除的是 ASCII 字母数字中间的 @ —— 那是邮箱/装饰符）
  const re = /(^|[\s（(【，,。；;：】）)「」『』\u4e00-\u9fff])@("([^"]+)"|([^\s，,。；;：）)】「」『』]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const raw = m[2];
    const relPath = (m[3] ?? m[4] ?? "").trim();
    if (relPath) out.push({ raw, relPath, index: m.index + m[1].length });
  }
  return out;
}

/** 单个 mention 的解析结果。 */
export interface ResolvedMention {
  raw: string;
  /** 用户写的相对路径。 */
  relPath: string;
  /** 存在时的绝对路径（会话工作区解析）。 */
  absolutePath?: string;
  exists: boolean;
  isDir: boolean;
  /** 最后修改时间（存在时）。帮模型判断"这个引用新鲜吗"。 */
  modifiedAt?: string;
  /** 不存在时的提示（最近的同名文件，帮模型/用户发现拼写错误）。 */
  suggestion?: string;
}

/**
 * 解析一批 mention：对每个 relPath 做会话内路径解析 + 存在性检查。
 *
 * 解析顺序（与 path-guard 的锚点语义一致）：
 *   1. 相对会话工作区（主锚点——@ 补全的候选就来自 filetree，同一根）
 *   2. 不存在时尝试相对工作卷根（跨会话引用上一会话产物的场景）
 *
 * 永不读文件内容——这里只验证"指针有效"。
 */
export function resolveMentions(
  mentions: Array<{ raw: string; relPath: string; index: number }>,
  sessionDir: string,
  volumeRoot?: string,
): ResolvedMention[] {
  const out: ResolvedMention[] = [];
  for (const m of mentions) {
    const rel = m.relPath;
    const primary = path.resolve(sessionDir, rel);
    let resolved: ResolvedMention = { raw: m.raw, relPath: rel, exists: false, isDir: false };
    try {
      const st = fs.existsSync(primary) ? fs.statSync(primary) : null;
      if (st) {
        resolved = {
          ...resolved,
          absolutePath: primary,
          exists: true,
          isDir: st.isDirectory(),
          modifiedAt: st.mtime.toISOString(),
        };
      } else if (volumeRoot) {
        const secondary = path.resolve(volumeRoot, rel);
        const st2 = fs.existsSync(secondary) ? fs.statSync(secondary) : null;
        if (st2) {
          resolved = {
            ...resolved,
            absolutePath: secondary,
            exists: true,
            isDir: st2.isDirectory(),
            modifiedAt: st2.mtime.toISOString(),
          };
        }
      }
    } catch {
      /* stat 失败按不存在处理——引用块会如实标注 */
    }
    if (!resolved.exists) {
      resolved.suggestion = nearestSibling(sessionDir, rel);
    }
    out.push(resolved);
  }
  return out;
}

/** 找同目录下名字最接近的存在文件：扩展名相同优先（不管名字），其次名字前缀/包含。 */
function nearestSibling(sessionDir: string, relPath: string): string | undefined {
  try {
    const dir = path.dirname(path.resolve(sessionDir, relPath));
    const base = path.basename(relPath).toLowerCase();
    if (!fs.existsSync(dir)) return undefined;
    const ext = path.extname(base);
    const names = fs.readdirSync(dir);
    // ① 同扩展名的任一文件（用户多半是记错了文件名，扩展名通常不会错）
    // ② 名字前缀/包含匹配（扩展名错了但名字对）
    const hit =
      (ext && names.find((n) => n.toLowerCase().endsWith(ext))) ||
      names.find((n) => n.toLowerCase().includes(base.slice(0, Math.min(4, base.length))));
    return hit ? path.join(path.relative(sessionDir, dir), hit) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 渲染引用块（追加在 prompt 原文之后，不改写用户原文）。
 *
 * 设计取舍：
 *   · **不改写原文** —— 用户打的 `@path` 原样保留（模型在对话历史里
 *     能对上用户说的话），结构化块作为附录追加。改写原文会让 trace
 *     与用户输入对不上。
 *   · 每个引用一行，字段精简：存在与否、绝对路径、mtime、（目录时）
 *     是目录。不存在的给出 suggestion。
 *   · 绝不附带文件内容 —— 内容永远由模型自己 read（DSH 协议核心）。
 */
export function renderReferenceBlock(resolved: ResolvedMention[]): string {
  if (resolved.length === 0) return "";
  const lines = resolved.map((r) => {
    if (r.exists) {
      const kind = r.isDir ? "目录" : "文件";
      const mtime = r.modifiedAt ? `，修改于 ${r.modifiedAt}` : "";
      return `- ${r.raw} → ${kind}（已确认存在）：${r.absolutePath}${mtime}`;
    }
    const sugg = r.suggestion ? `；同目录相近文件：${r.suggestion}` : "";
    return `- ${r.raw} → 未找到（相对会话工作区与工作卷均不存在${sugg}）。不要猜测内容，先向用户确认路径。`;
  });
  return (
    "\n\n<context-references>\n" +
    "以下是本轮消息中 @ 引用的解析结果（宿主已验证；文件内容未附带，需要时用 read 工具获取）：\n" +
    lines.join("\n") +
    "\n</context-references>"
  );
}

/** 发送前总入口：解析 + 渲染，返回 [增强后的 prompt, 解析结果]。 */
export function applyContextReferences(
  text: string,
  sessionDir: string,
  volumeRoot?: string,
): { prompt: string; resolved: ResolvedMention[] } {
  const mentions = extractMentions(text);
  if (mentions.length === 0) return { prompt: text, resolved: [] };
  const resolved = resolveMentions(mentions, sessionDir, volumeRoot);
  return { prompt: text + renderReferenceBlock(resolved), resolved };
}
