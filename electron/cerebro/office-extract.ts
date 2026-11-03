/**
 * 办公文档一次读完 —— docx / xlsx / pdf / pptx。
 *
 * ## 为什么不能让模型自己解析
 *
 * task-1793698358118 的实测：一份 32KB 的 Word，模型用 python-docx
 * 转成 txt，再被 read/bash 截断，于是切成 48 个 txt、309 轮才交答案。
 * 时间几乎全花在模型往返，不在解析。
 *
 * 修法是把「解析 + 大纲 + 按节取正文」收成一个只读工具。
 * 模型第一轮拿到目录和各节预览，需要哪节再取哪节，
 * 不必把整份文档灌进上下文，也不必自己写脚本、切临时文件。
 *
 * ## 为什么用本机已有的命令，不新装依赖
 *
 * pandoc / pdftotext / markitdown 在这台机器上已经装好。
 * 缺命令时返回明确错误，不静默退化成「请你自己用 bash 解析」——
 * 那正是把模型推回切片回路的话。
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as readline from "node:readline";
import * as os from "node:os";
import * as path from "node:path";

export const OFFICE_EXTS = [
  "docx", "dotx", "docm", "dotm",
  "xlsx", "xlsm", "xltx", "xltm", "csv", "tsv",
  "pdf",
  "pptx", "ppt", "ppsx", "potx",
  "md", "markdown",
] as const;
export type OfficeExt = (typeof OFFICE_EXTS)[number];

/**
 * 一次交回的正文上限。
 *
 * 十几 KB 的需求书全文大约 1.3 万字，一次放进上下文完全够。
 * 几十 MB / 几百 MB 不能沿用这条：整份转成文本再切，会把内存和上下文一起打满。
 * 大文件只回目录；点名取的那一页/那张表才进上下文。
 */
export const OFFICE_BODY_BUDGET = 24_000;
/** 超过这个体积就不再「一次交全文」，只交目录。 */
export const OFFICE_OUTLINE_ONLY_BYTES = 2 * 1024 * 1024;
/**
 * 不再按体积拒绝。
 *
 * 512MB 挡掉的是用户真会遇到的扫描件和报表。大文件的约束是不整份读入，
 * 不是把文件本身判成不可读。损坏、加密、单页抽不出字，各自返回具体原因。
 */
/** 大纲里最多列多少节。几百页的 PDF 不能把每一页 id 都写进上下文。 */
export const OFFICE_OUTLINE_CAP = 40;
/** 单节预览长度。够判断「这节讲什么」，不够把整表灌进来。 */
export const OFFICE_PREVIEW_CHARS = 160;
/** 没有标题的大块按这个长度切开，保证每一段都能单独取到后文。 */
export const OFFICE_PAGE_CHARS = 6_000;
/** 单次工具返回的字符上限。大文件的一页也不许超过它。 */
export const OFFICE_SECTION_CAP = 8_000;

export interface OfficeSection {
  id: string;
  title: string;
  chars: number;
  preview: string;
  body: string;
}

export interface OfficeExtract {
  ok: true;
  kind: OfficeExt;
  path: string;
  bytes: number;
  sections: number;
  chars: number;
  /** 给模型的第一轮文本：大纲 + 预算内正文。 */
  text: string;
  /** 按 id 取节。工具层用，不进第一轮。 */
  sectionById: Map<string, OfficeSection>;
}

export interface OfficeExtractError {
  ok: false;
  error: string;
}

export function officeExtOf(filePath: string): OfficeExt | null {
  const base = filePath.split("/").pop() ?? "";
  const i = base.lastIndexOf(".");
  if (i <= 0) return null;
  const ext = base.slice(i + 1).toLowerCase();
  return (OFFICE_EXTS as readonly string[]).includes(ext) ? (ext as OfficeExt) : null;
}

export function isOfficePath(filePath: string): boolean {
  return officeExtOf(filePath) !== null;
}

const LEGACY_OFFICE = new Set(["doc", "dot", "wps", "wpt", "xls", "xlt", "pps", "pot"]);

export function legacyOfficeExt(filePath: string): string | null {
  const base = filePath.split("/").pop() ?? "";
  const i = base.lastIndexOf(".");
  if (i <= 0) return null;
  const ext = base.slice(i + 1).toLowerCase();
  return LEGACY_OFFICE.has(ext) ? ext : null;
}

const OFFICE_PATH_RE = /(?:^|[\s"'`=])([^\s"'`]+\.(?:docx|dotx|docm|dotm|xlsx|xlsm|xltx|xltm|csv|tsv|pdf|pptx|ppt|ppsx|potx|md|markdown))(?=$|[\s"'`])/i;
const CONVERTER_NAMES = new Set([
  "pandoc", "pdftotext", "pdfinfo", "markitdown", "python", "python3",
  "soffice", "textutil", "libreoffice", "antiword", "catdoc", "docx2txt", "unzip",
]);

function commandTokens(cmd: string): string[] {
  return cmd.split(/[\s;|&<>]+/).map((w) => w.replace(/^['"]|['"]$/g, "")).filter(Boolean);
}

function isConverterToken(token: string): boolean {
  const base = token.split("/").pop() ?? "";
  if (CONVERTER_NAMES.has(base)) return true;
  return /^python\d*(?:\.\d+)?$/.test(base);
}

/**
 * 拦住「不用 read_office、自己把办公文档切成 txt」的那条路。
 *
 * task-1793698358118 里，附件说明只写了「别用 read」。模型于是改走 bash +
 * python-docx，再把 /tmp 里的 txt 读了 300 多轮。提示不够，必须在工具入口拒绝。
 * 返回 null 表示放行。复制、移动办公文档不拦。
 */
export function officeBypassReason(
  tool: string,
  input: Record<string, unknown> | null | undefined,
): string | null {
  const name = tool.toLowerCase();
  if (name === "read" || name === "grep" || name === "find") {
    const filePath = typeof input?.path === "string" ? input.path : "";
    const legacy = legacyOfficeExt(filePath);
    if (legacy) {
      return `${filePath} 是旧格式 ${legacy}，read_office 读不了。请另存为 docx / xlsx / pptx，不要用 ${tool} 或 bash 自己转换。`;
    }
    if (!isOfficePath(filePath)) return null;
    const ext = officeExtOf(filePath);
    if (ext === "md" || ext === "markdown" || ext === "csv" || ext === "tsv") {
      let size = 0;
      try { size = fs.statSync(filePath).size; } catch { return null; }
      if (size < OFFICE_OUTLINE_ONLY_BYTES) return null;
    }
    return `${filePath} 是办公文档或长文本，不能用 ${tool}。改用 read_office。要改内容用 office_edit，不要用 write 重写整份文件。小文件一次给大纲和正文；大文件只给目录，再用 section 取一块。扫描页抽不出字时会标明，不要当成空白页，也不要转成 txt。`;
  }
  if (name === "write" || name === "edit") {
    const filePath = typeof input?.path === "string" ? input.path : "";
    const legacy = legacyOfficeExt(filePath);
    if (legacy) return `${filePath} 是旧格式 ${legacy}。另存为 docx / xlsx / pptx 后用 office_edit，不要用 ${tool} 重写。`;
    const ext = officeExtOf(filePath);
    if (ext === "md" || ext === "markdown" || ext === "csv" || ext === "tsv") return null;
    if (ext) return `${filePath} 是办公文档，不能用 ${tool} 重写。用 office_edit 改点名的段落、单元格或幻灯片。不要另存成 PDF。`;
    return null;
  }
  if (name !== "bash" && name !== "powershell") return null;
  const cmd = typeof input?.command === "string"
    ? input.command
    : typeof input?.script === "string" ? input.script : "";
  if (!OFFICE_PATH_RE.test(cmd)) return null;
  const converts = commandTokens(cmd).some(isConverterToken);
  const dumpsTxt = /(?:>>?|\btee\b)\s*['"]?[^\s'"]+\.txt\b/i.test(cmd);
  if (!converts && !dumpsTxt) return null;
  if (/\b(?:soffice|libreoffice)\b/i.test(cmd) && /--convert-to\s+pdf\b/i.test(cmd)) {
    return "不要自己把 docx 转成 PDF。页数用 docx_pages，它只返回页数。读内容用 read_office。";
  }
  return "这条命令在自己解析办公文档。停下来，改用 read_office。不要 pandoc / python / pdftotext，也不要把结果切成 txt 再 read。";
}

/**
 * 附件说明。办公文档必须指向 read_office，不能只说「别用 read」。
 * 后半句是这次事故的直接原因：模型知道不能 read，于是自己写脚本切文件。
 */
export function officeAttachmentNote(filePath: string): string {
  const ext = officeExtOf(filePath);
  if (!ext) return "";
  return (
    `${ext}，用 read_office 读，不要用 read，也不要自己写脚本转成 txt 再切片。` +
    `小文件看大纲和正文；大文件只给目录，用 section（p12、sheet:表名、slide:3）取需要的那一块，不要逐页读完。`
  );
}

interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: string[], timeoutMs = 20_000): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: stdout?.toString() ?? "",
        stderr: `${err ? (err as Error).message : ""}\n${stderr?.toString() ?? ""}`.trim(),
      });
    });
  });
}

function which(cmd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("which", [cmd], (err, stdout) => {
      if (err) resolve(null);
      else resolve(stdout.toString().trim() || null);
    });
  });
}

/** 按空行 / 标题 / 幻灯片标记切节。空节丢掉。 */
export function splitSections(raw: string, kind: OfficeExt): OfficeSection[] {
  const text = raw.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return [];

  let chunks: string[];
  if (kind === "pptx" || kind === "ppt" || kind === "ppsx" || kind === "potx") {
    chunks = text.split(/(?=^<!--\s*Slide number:)/m).map((s) => s.trim()).filter(Boolean);
    if (chunks.length <= 1) chunks = text.split(/\n(?=^# )/m).map((s) => s.trim()).filter(Boolean);
  } else if (kind === "xlsx" || kind === "xlsm" || kind === "xltx" || kind === "xltm" || kind === "csv" || kind === "tsv") {
    chunks = text.split(/(?=^## )/m).map((s) => s.trim()).filter(Boolean);
  } else if (kind === "pdf") {
    chunks = text.split(/\f+/).map((s) => s.trim()).filter(Boolean);
    if (chunks.length <= 1) {
      const pages = text.split(/\n(?=^Page \d+\b)/m).map((s) => s.trim()).filter(Boolean);
      chunks = pages.length > 1 ? pages : [text];
    }
  } else {
    chunks = text.split(/\n(?=^#{1,3} )/m).map((s) => s.trim()).filter(Boolean);
  }
  if (chunks.length === 0) chunks = [text];

  return pageSections(chunks.map((body, i) => {
    const first = body.split("\n").find((l) => l.trim()) ?? `${kind} ${i + 1}`;
    const title = first.replace(/^#+\s*/, "").replace(/<!--|-->/g, "").trim().slice(0, 80) || `${kind} ${i + 1}`;
    const preview = body.replace(/\s+/g, " ").slice(0, OFFICE_PREVIEW_CHARS);
    return {
      id: `s${String(i + 1).padStart(2, "0")}`,
      title,
      chars: body.length,
      preview,
      body,
    };
  }));
}

/**
 * 把超长节切成 s01、s01-2、s01-3。
 * 切点落在换行上，这样点名取 s01-2 拿到的是后文，不是同一段开头。
 */
export function pageSections(sections: OfficeSection[]): OfficeSection[] {
  const out: OfficeSection[] = [];
  for (const s of sections) {
    if (s.body.length <= OFFICE_PAGE_CHARS) {
      out.push(s);
      continue;
    }
    let start = 0;
    let part = 0;
    while (start < s.body.length) {
      let end = Math.min(start + OFFICE_PAGE_CHARS, s.body.length);
      if (end < s.body.length) {
        const nl = s.body.lastIndexOf("\n", end);
        if (nl > start + 800) end = nl;
      }
      const body = s.body.slice(start, end).trim();
      const id = `${s.id}p${part + 1}`;
      out.push({
        id,
        title: part === 0 ? s.title : `${s.title}（续 ${part + 1}）`,
        chars: body.length,
        preview: body.replace(/\s+/g, " ").slice(0, OFFICE_PREVIEW_CHARS),
        body,
      });
      part += 1;
      start = end;
    }
  }
  return out;
}

export function renderOfficeText(
  filePath: string,
  kind: OfficeExt,
  bytes: number,
  sections: OfficeSection[],
  picked?: OfficeSection,
  opts?: { outlineOnly?: boolean; note?: string },
): string {
  if (picked) {
    const clipped = picked.body.length > OFFICE_SECTION_CAP;
    const body = clipped ? picked.body.slice(0, OFFICE_SECTION_CAP) : picked.body;
    const more = clipped
      ? `\n\n[本节还有 ${picked.body.length - OFFICE_SECTION_CAP} 字未放入。用 query 收窄到具体条目，不要把本节切成 txt。]`
      : "";
    return [
      `# ${path.basename(filePath)} · ${picked.id} ${picked.title}`,
      `本节 ${picked.chars} 字。这是文件的一节，不是整个文件。`,
      "",
      body,
      more,
    ].join("\n");
  }

  const shown = sections.slice(0, OFFICE_OUTLINE_CAP);
  const hidden = sections.length - shown.length;
  const outline = shown
    .map((s) => `- ${s.id} ${s.title}（${s.chars} 字）${s.preview ? ` ${s.preview.slice(0, 80)}` : ""}`)
    .join("\n");
  const outlineTail = hidden > 0
    ? `\n… 还有 ${hidden} 节未列入大纲。用 query 搜关键词定位，不要逐节翻。`
    : "";

  const outlineOnly = opts?.outlineOnly === true || bytes >= OFFICE_OUTLINE_ONLY_BYTES;
  const parts: string[] = [];
  const deferred: string[] = [];
  if (!outlineOnly) {
    let used = 0;
    for (const s of sections) {
      if (used + s.body.length > OFFICE_BODY_BUDGET && parts.length > 0) {
        deferred.push(s.id);
        continue;
      }
      parts.push(`## ${s.id} ${s.title}\n\n${s.body}`);
      used += s.body.length;
    }
  } else {
    deferred.push(...sections.slice(0, 8).map((s) => s.id));
  }

  const tail = outlineOnly
    ? `\n\n这份文件 ${formatBytes(bytes)}，本次只给目录，不给全文。需要正文时用 section 点名（如 ${sections[0]?.id ?? "s01"}）。要搜词必须和 section 一起用，不能全本搜索。不要自己转 txt，也不要逐页读完。`
    : deferred.length
      ? `\n\n未放入本次返回的节：${deferred.slice(0, 12).join("、")}${deferred.length > 12 ? "…" : ""}。需要时用 section 点名。不要自己切文件。`
      : "";

  return [
    `# ${path.basename(filePath)}`,
    `格式 ${kind} · ${formatBytes(bytes)} · ${sections.length} 节 · 正文合计 ${sections.reduce((n, s) => n + s.chars, 0)} 字`,
    opts?.note ?? "这是解析结果，不是二进制。分析任务据此作答；缺的节再点名取，不要转 txt、不要用 read/bash 重读本文件。",
    "",
    "## 大纲",
    (outline || "（空文档）") + outlineTail,
    "",
    ...parts,
    tail,
  ].join("\n").trim();
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

async function extractRaw(filePath: string, kind: OfficeExt): Promise<{ ok: true; text: string } | OfficeExtractError> {
  if (kind === "docx" || kind === "dotx" || kind === "docm" || kind === "dotm") {
    const pandoc = await which("pandoc");
    if (!pandoc) return { ok: false, error: "未找到 pandoc，无法解析 docx。不要改用 read 或自己写 python-docx。" };
    const r = await run(pandoc, ["-t", "markdown", "--wrap=none", filePath]);
    if (!r.ok && !r.stdout.trim()) return { ok: false, error: `pandoc 解析失败：${r.stderr.slice(0, 300)}` };
    return { ok: true, text: r.stdout };
  }
  if (kind === "md" || kind === "markdown" || kind === "csv" || kind === "tsv") {
    const text = fs.readFileSync(filePath, "utf8");
    if (text.length > OFFICE_BODY_BUDGET * 4) {
      return { ok: false, error: "文本超过一次可读的上限。这条路径不应走到；大文件应先走目录。" };
    }
    return { ok: true, text };
  }
  if (kind === "pdf") {
    const pdf = await which("pdftotext");
    if (!pdf) return { ok: false, error: "未找到 pdftotext，无法解析 pdf。不要改用 read。" };
    const r = await run(pdf, ["-layout", filePath, "-"]);
    if (!r.ok && !r.stdout.trim()) return { ok: false, error: `pdftotext 解析失败：${r.stderr.slice(0, 300)}` };
    return { ok: true, text: markSparsePdfPages(r.stdout) };
  }
  const markitdown = await which("markitdown");
  if (!markitdown) {
    return { ok: false, error: `未找到 markitdown，无法解析 ${kind}。不要改用 read 或自己写脚本。` };
  }
  const r = await run(markitdown, [filePath]);
  if (!r.ok && !r.stdout.trim()) return { ok: false, error: `markitdown 解析失败：${r.stderr.slice(0, 300)}` };
  return { ok: true, text: r.stdout };
}

export interface OfficeQuery {
  /** 节 id，或 PDF 页码 `p12` / `p12-14`，或 Excel `sheet:表名`。 */
  section?: string;
  /** 在文档里搜这段文字，只回命中的短摘录。 */
  query?: string;
}

function finish(
  filePath: string,
  kind: OfficeExt,
  bytes: number,
  sections: OfficeSection[],
  picked?: OfficeSection,
  note?: string,
  outlineOnly?: boolean,
): OfficeExtract {
  return {
    ok: true,
    kind,
    path: filePath,
    bytes,
    sections: sections.length,
    chars: sections.reduce((n, s) => n + s.chars, 0),
    text: renderOfficeText(filePath, kind, bytes, sections, picked, {
      // 点名取到的那一页/那张表必须带正文。体积阈值只约束「没点名」的第一轮。
      outlineOnly: outlineOnly ?? (bytes >= OFFICE_OUTLINE_ONLY_BYTES && !picked),
      note,
    }),
    sectionById: new Map(sections.map((s) => [s.id, s])),
  };
}

function parsePdfRange(section: string, pageCount: number): { from: number; to: number } | null {
  const m = /^p(\d+)(?:-(\d+))?$/.exec(section.trim());
  if (!m) return null;
  const from = Number(m[1]);
  const to = m[2] ? Number(m[2]) : from;
  if (from < 1 || to < from || from > pageCount) return null;
  return { from, to: Math.min(to, from + 2, pageCount) };
}

async function pdfPageCount(filePath: string): Promise<number | OfficeExtractError> {
  const info = await which("pdfinfo");
  if (!info) return { ok: false, error: "未找到 pdfinfo，无法只读页目录。不要改用 read。" };
  const r = await run(info, [filePath], 15_000);
  const m = /Pages:\s+(\d+)/.exec(r.stdout);
  if (!m) return { ok: false, error: `pdfinfo 没有给出页数：${r.stderr.slice(0, 200)}` };
  return Number(m[1]);
}

async function pdfPages(filePath: string, from: number, to: number): Promise<{ ok: true; text: string } | OfficeExtractError> {
  const pdf = await which("pdftotext");
  if (!pdf) return { ok: false, error: "未找到 pdftotext，无法按页读取。不要改用 read。" };
  const r = await run(pdf, ["-f", String(from), "-l", String(to), "-layout", filePath, "-"], 30_000);
  if (!r.ok && !r.stdout.trim()) return { ok: false, error: `pdftotext 读第 ${from}-${to} 页失败：${r.stderr.slice(0, 240)}` };
  return { ok: true, text: markSparsePdfPages(r.stdout, from) };
}

/**
 * WorkBuddy 的 PDF 纪律：文字过少不能当成空白页。
 * 本机没有 OCR，所以只标明，不假装识别了扫描件。
 */
export function markSparsePdfPages(raw: string, firstPage = 1): string {
  const parts = raw.split(/\f/);
  return parts.map((part, i) => {
    const text = part.trim();
    const words = text.replace(/\s+/g, "");
    if (words.length >= 20) return part;
    const page = firstPage + i;
    return `${part}\n[第 ${page} 页几乎没有可抽取文字。这不是空白页，可能是扫描件或图片。本机没有 OCR，不要把这一页当成没有内容。]\n`;
  }).join("\f");
}

async function catalogPdf(
  filePath: string,
  bytes: number,
  query?: OfficeQuery,
): Promise<OfficeExtract | OfficeExtractError> {
  const pages = await pdfPageCount(filePath);
  if (typeof pages !== "number") return pages;
  const stubs = pdfOutline(pages);
  const wanted = query?.section ? parsePdfRange(query.section, pages) : null;
  if (query?.section && !wanted) {
    return { ok: false, error: `没有页 ${query.section}。PDF 用 p1、p12 或 p12-14，共 ${pages} 页。不要逐页转 txt。` };
  }
  // 没点名就停在目录。不抽前几页，否则模型会从 p1 翻到最后。
  if (!wanted) {
    return finish(filePath, "pdf", bytes, stubs, undefined,
      `共 ${pages} 页。本次只给目录，没有抽取任何一页。用 section=pN 读某一页（一次最多 3 页）。query 必须和页码一起用，不能全文件搜索。`,
      true);
  }
  const raw = await pdfPages(filePath, wanted.from, wanted.to);
  if (!raw.ok) return raw;
  const chunks = raw.text.split(/\f+/).map((s) => s.trim()).filter(Boolean);
  const sections: OfficeSection[] = [];
  for (let n = wanted.from; n <= wanted.to; n++) {
    const body = (chunks[n - wanted.from] ?? "").slice(0, OFFICE_SECTION_CAP);
    sections.push({
      id: `p${n}`,
      title: `第 ${n} 页`,
      chars: body.length,
      preview: body.replace(/\s+/g, " ").slice(0, OFFICE_PREVIEW_CHARS),
      body,
    });
  }
  if (query?.query) {
    const hit = sections.filter((s) => s.body.includes(query.query!));
    const shown = (hit.length ? hit : []).map((s) => ({
      ...s,
      body: excerptAround(s.body, query.query!, 500),
      chars: 500,
    }));
    if (!shown.length) {
      return finish(filePath, "pdf", bytes, stubs, undefined,
        `第 ${wanted.from}-${wanted.to} 页没有「${query.query}」。不要改从下一页机械翻完。让用户给页码，或换一个 section 范围。`,
        true);
    }
    return finish(filePath, "pdf", bytes, shown, shown[0],
      `「${query.query}」只在第 ${wanted.from}-${wanted.to} 页里检索，不是全文件。`);
  }
  const picked = sections.find((s) => s.id === `p${wanted.from}`) ?? sections[0];
  return finish(
    filePath,
    "pdf",
    bytes,
    sections,
    picked,
    `这是第 ${wanted.from}-${wanted.to} 页，不是整个 PDF。一次最多 3 页。不要逐页转 txt。`,
  );
}

function pdfOutline(pages: number): OfficeSection[] {
  return Array.from({ length: pages }, (_, i) => ({
    id: `p${i + 1}`,
    title: `第 ${i + 1} 页`,
    chars: 0,
    preview: "",
    body: "",
  }));
}

function excerptAround(text: string, query: string, cap: number): string {
  const at = text.indexOf(query);
  if (at < 0) return text.slice(0, cap);
  const start = Math.max(0, at - 120);
  return text.slice(start, start + cap);
}

const TEXT_PAGE_LINES = 200;

function textWindow(section: string | undefined): { from: number; id: string } | null {
  if (!section) return null;
  const page = /^s(\d+)$/.exec(section);
  if (page) {
    const n = Number(page[1]);
    if (n < 1) return null;
    return { from: (n - 1) * TEXT_PAGE_LINES + 1, id: `s${String(n).padStart(2, "0")}` };
  }
  const line = /^L(\d+)$/.exec(section);
  if (!line) return null;
  const n = Number(line[1]);
  return n >= 1 ? { from: n, id: `L${n}` } : null;
}

/**
 * 大 Markdown / CSV 不整份读进内存。
 * 没点名时只扫标题或表头；点名后按 200 行一页取，和 WorkBuddy 的 offset 一样。
 */
async function catalogPlainText(
  filePath: string,
  kind: OfficeExt,
  bytes: number,
  query?: OfficeQuery,
): Promise<OfficeExtract | OfficeExtractError> {
  const wanted = textWindow(query?.section);
  if (query?.section && !wanted) {
    return { ok: false, error: `大文本的 section 用 s01、s02（每页 ${TEXT_PAGE_LINES} 行）或 L120。不要自己切文件。` };
  }
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const heads: OfficeSection[] = [];
  const bodyLines: string[] = [];
  let lineNo = 0;
  let header = "";
  try {
    for await (const line of rl) {
      lineNo += 1;
      if (lineNo === 1 && (kind === "csv" || kind === "tsv")) header = line.slice(0, 400);
      if (!wanted && (kind === "md" || kind === "markdown") && /^#{1,3} /.test(line) && heads.length < OFFICE_OUTLINE_CAP) {
        heads.push({
          id: `L${lineNo}`,
          title: line.replace(/^#+\s*/, "").slice(0, 80),
          chars: 0,
          preview: "",
          body: "",
        });
      }
      if (wanted && lineNo >= wanted.from && bodyLines.length < TEXT_PAGE_LINES) {
        bodyLines.push(line.slice(0, 500));
      }
      if (!wanted && lineNo >= 8_000) break;
      if (wanted && lineNo >= wanted.from + TEXT_PAGE_LINES) break;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  if (!wanted) {
    const sections = heads.length ? heads : [{
      id: "s01",
      title: header || "开头",
      chars: 0,
      preview: header.slice(0, OFFICE_PREVIEW_CHARS),
      body: "",
    }];
    return finish(filePath, kind, bytes, sections, undefined,
      `大文本不整份读入。已扫到第 ${lineNo} 行。用 section=s01 取开头 ${TEXT_PAGE_LINES} 行，或 section=L行号 从标题所在行接着读。不要切文件。`,
      true);
  }
  let body = bodyLines.join("\n").slice(0, OFFICE_SECTION_CAP);
  if (header && wanted.from > 1) body = `表头：${header}\n${body}`;
  if (query?.query && !body.includes(query.query)) {
    return finish(filePath, kind, bytes, [{
      id: wanted.id, title: `第 ${wanted.from} 行起`, chars: 0, preview: "", body: `这 ${TEXT_PAGE_LINES} 行没有「${query.query}」。`,
    }], undefined, "这一页没有命中。不要从 s01 机械翻到文件末尾。", true);
  }
  const picked: OfficeSection = {
    id: wanted.id,
    title: `第 ${wanted.from} 行起`,
    chars: body.length,
    preview: body.slice(0, OFFICE_PREVIEW_CHARS),
    body,
  };
  return finish(filePath, kind, bytes, [picked], picked,
    `这是从第 ${wanted.from} 行起的一页，不是整个文件。下一页用 section=s${String(Math.floor((wanted.from - 1) / TEXT_PAGE_LINES) + 2).padStart(2, "0")}。`);
}

async function catalogZipOffice(
  filePath: string,
  kind: OfficeExt,
  bytes: number,
  query?: OfficeQuery,
): Promise<OfficeExtract | OfficeExtractError> {
  const py = await which("python3");
  if (!py) return { ok: false, error: "未找到 python3，无法按表/按页读取大文件。不要改用 read。" };
  const script = `
import json, sys, zipfile, re
path, kind, section, query = sys.argv[1:5]
out = {"entries": []}
# 没点名时忽略 query，避免第一轮把每张表扫到 8000 行。
if not section:
    query = ""

def clip(v):
    return ("" if v is None else str(v))[:80]

if kind in ("xlsx", "xlsm", "xltx", "xltm", "csv", "tsv"):
    from openpyxl import load_workbook
    wb = load_workbook(path, read_only=True, data_only=True)
    want = section[6:] if section.startswith("sheet:") else section
    for ws in wb.worksheets:
        picked = bool(want) and (ws.title == want or section == "sheet:" + ws.title)
        if want and not picked:
            out["entries"].append({"id": "sheet:" + ws.title, "title": ws.title, "rows": 0, "preview": []})
            continue
        rows = []
        hits = []
        n = 0
        keep = 40 if picked else 6
        # 没给关键词就只预览开头。给了关键词才往下扫，扫到 12 条或 8000 行即停。
        for row in ws.iter_rows(values_only=True):
            n += 1
            cells = [clip(c) for c in list(row)[:12]]
            if n <= keep:
                rows.append(cells)
            if query and query in " | ".join(cells) and len(hits) < 12:
                hits.append([str(n)] + cells)
            if (query and len(hits) >= 12) or (not query and n >= keep) or n >= 8000:
                break
        mode = "hits" if hits else ("miss" if query else "preview")
        out["entries"].append({
            "id": "sheet:" + ws.title,
            "title": ws.title,
            "rows": n,
            "mode": mode,
            "preview": hits if query else rows,
        })
    wb.close()
elif kind in ("pptx", "ppt", "ppsx", "potx"):
    z = zipfile.ZipFile(path)
    def slide_no(name):
        m = re.search(r"slide(\\d+)\\.xml$", name)
        return int(m.group(1)) if m else 0
    names = sorted([n for n in z.namelist() if re.match(r"ppt/slides/slide\\d+\\.xml$", n)], key=slide_no)
    want_no = 0
    m = re.search(r"(\\d+)", section or "")
    if section.startswith("slide:") and m:
        want_no = int(m.group(1))
    out["total"] = len(names)
    shown = names if want_no else names[:40]
    for name in shown:
        i = slide_no(name)
        if want_no and i != want_no:
            continue
        xml = z.read(name).decode("utf-8", "replace")
        texts = re.findall(r"<a:t[^>]*>([^<]*)</a:t>", xml)
        cap = 6000 if want_no else 180
        out["entries"].append({"id": f"slide:{i}", "title": (texts[0] if texts else f"幻灯片 {i}")[:80], "text": " ".join(texts)[:cap]})
    z.close()
else:
    z = zipfile.ZipFile(path)
    info = z.getinfo("word/document.xml")
    if info.file_size > 8 * 1024 * 1024:
        out["paras"] = [{"heading": True, "text": f"正文 XML {info.file_size} 字节，不整份展开。请用户给章节名或关键词后再取。"}]
        print(json.dumps(out, ensure_ascii=False))
        sys.exit(0)
    xml = z.read("word/document.xml").decode("utf-8", "replace")
    texts = [t.strip() for t in re.findall(r"<w:t[^>]*>([^<]*)</w:t>", xml) if t.strip()]
    if query:
        hits = []
        blob = "\\n".join(texts)
        start = 0
        while len(hits) < 8:
            at = blob.find(query, start)
            if at < 0:
                break
            hits.append(blob[max(0, at - 80):at + 400])
            start = at + len(query)
        out["paras"] = [{"heading": False, "text": h} for h in hits] or [{"heading": True, "text": "没有命中。不要改用 bash 把文档切成 txt。"}]
    else:
        heads = []
        for p in xml.split("<w:p ")[:600]:
            style = re.search(r'w:val="(Heading[^"]+)"', p)
            text = "".join(re.findall(r"<w:t[^>]*>([^<]*)</w:t>", p)).strip()
            if text and style:
                heads.append(text[:200])
        source = heads or texts[:20]
        out["paras"] = [{"heading": True, "text": t} for t in source[:40]]
    z.close()
print(json.dumps(out, ensure_ascii=False))
`;
  const r = await run(py, ["-c", script, filePath, kind, query?.section ?? "", query?.query ?? ""], 45_000);
  // 超大 docx 的 XML 用 SystemExit 提前结束。只要 stdout 是 JSON，就算成功。
  if (!r.stdout.trim()) {
    return { ok: false, error: `大文件目录读取失败：${r.stderr.slice(0, 300)}。不要改用 read 或自己切文件。` };
  }
  let parsed: { entries?: Array<{ id: string; title: string; rows?: number; mode?: string; preview?: string[][]; text?: string }>; paras?: Array<{ heading: boolean; text: string }> };
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { ok: false, error: "大文件目录不是合法 JSON。不要改用 read。" };
  }
  if (parsed.paras) {
    const heads = parsed.paras.filter((p) => p.heading);
    const source = heads.length ? heads : parsed.paras.slice(0, 30);
    const q = query?.query;
    const picked = q ? source.filter((p) => p.text.includes(q)) : source;
    const sections = (picked.length ? picked : source).slice(0, OFFICE_OUTLINE_CAP).map((p, i) => ({
      id: `s${String(i + 1).padStart(2, "0")}`,
      title: p.text.slice(0, 80),
      chars: p.text.length,
      preview: p.text.slice(0, OFFICE_PREVIEW_CHARS),
      body: p.text,
    }));
    const hit = Boolean(query?.query);
    return finish(filePath, kind, bytes, sections, hit ? sections[0] : undefined,
      hit ? "这是关键词附近的摘录，不是整份 Word。" : "大 Word 只抽了标题，没有展开正文、图片和未命中的段落。",
      !hit);
  }
  if (query?.query && !query.section && (kind === "xlsx" || kind === "xlsm" || kind === "pptx" || kind === "ppt")) {
    return { ok: false, error: "大文件不能全本搜索。先看目录，再用 section=sheet:表名 或 section=slide:3，并带上 query。不要自己切文件。" };
  }
  let entries = parsed.entries ?? [];
  if (query?.section) {
    entries = entries.filter((e) => e.id === query.section || e.title === query.section);
    if (!entries.length) {
      return { ok: false, error: `没有 ${query.section}。可选：${(parsed.entries ?? []).slice(0, 12).map((e) => e.id).join("、")}` };
    }
  }
  const sections = entries.slice(0, OFFICE_OUTLINE_CAP).map((e) => {
    const previewText = (e.preview ?? []).map((row) => row.join(" | ")).join("\n");
    const body = e.text
      ?? (previewText || (e.mode === "miss" ? `前 ${e.rows ?? 0} 行没有这段文字。这不是全表，不要把预览当成结果。` : ""));
    const title = e.mode === "hits"
      ? `${e.title}（命中，扫到第 ${e.rows} 行停下）`
      : e.mode === "miss"
        ? `${e.title}（前 ${e.rows} 行没有这段文字）`
        : e.rows
          ? `${e.title}（只预览了前 ${e.preview?.length ?? 0} 行，不是全表）`
          : e.title;
    return {
      id: e.id,
      title,
      chars: body.length,
      preview: body.replace(/\s+/g, " ").slice(0, OFFICE_PREVIEW_CHARS),
      body: body.slice(0, OFFICE_SECTION_CAP),
    };
  });
  const picked = query?.section ? sections[0] : undefined;
  const missed = Boolean(query?.query && picked && entries[0]?.mode === "miss");
  return finish(filePath, kind, bytes, sections, picked,
    missed
      ? `这张表只扫了前 ${entries[0]?.rows ?? 0} 行，没有「${query?.query}」。没有扫完整表。让用户缩小范围或换关键词，不要导出全部行。`
      : picked
        ? "这是点名的那一张表或那一页幻灯片，不是整个文件。不要把其余表或媒体再转成 txt。"
        : "大文件只读了结构（表名/幻灯片标题/前几行），没有把媒体和全部行灌进上下文。",
    !picked);
}

export async function extractOffice(
  filePath: string,
  sectionOrQuery?: string | OfficeQuery,
): Promise<OfficeExtract | OfficeExtractError> {
  const query: OfficeQuery = typeof sectionOrQuery === "string"
    ? { section: sectionOrQuery }
    : (sectionOrQuery ?? {});
  const kind = officeExtOf(filePath);
  if (!kind) return { ok: false, error: `不是办公文档：${filePath}` };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (e) {
    return { ok: false, error: `读不到文件：${(e as Error).message}` };
  }
  if (!stat.isFile()) return { ok: false, error: `不是文件：${filePath}` };

  if (stat.size >= OFFICE_OUTLINE_ONLY_BYTES) {
    if (kind === "pdf") return catalogPdf(filePath, stat.size, query);
    if (kind === "md" || kind === "markdown" || kind === "csv" || kind === "tsv") {
      return catalogPlainText(filePath, kind, stat.size, query);
    }
    return catalogZipOffice(filePath, kind, stat.size, query);
  }

  const raw = await extractRaw(filePath, kind);
  if (!raw.ok) return raw;
  const sections = splitSections(raw.text, kind);
  if (query.query) {
    const hit = sections.filter((s) => s.body.includes(query.query!));
    return finish(filePath, kind, stat.size, hit.length ? hit : sections, undefined,
      hit.length ? `命中 ${hit.length} 节。` : "没有命中。大纲仍在，不要改用 bash 重切文件。");
  }
  const picked = query.section ? sections.find((s) => s.id === query.section || s.title.includes(query.section!)) : undefined;
  if (query.section && !picked) {
    const ids = sections.slice(0, 12).map((s) => s.id).join("、");
    return { ok: false, error: `没有节 ${query.section}。可选：${ids || "（空）"}。不要自己切文件。` };
  }
  return finish(filePath, kind, stat.size, sections, picked);
}

/** 给测试用的临时目录，避免污染 /tmp 里上次任务的切片。 */
export function officeTestDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cortex-office-"));
}
