/**
 * read_office —— 模型读 docx/xlsx/pdf/pptx 的唯一入口。
 *
 * 不注册这个工具、只在附件说明里写「别用 read」，模型就会自己写脚本。
 * task-1793698358118 就是这么走成 309 轮的。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { extractOffice, legacyOfficeExt, officeExtOf } from "./office-extract.js";
import { countDocxPages, mutateOfficeFromUnknown, ocrPdfPage, recalcWorkbook, renderPdfPage } from "./office-mutate.js";

function ok(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}
function fail(text: string) {
  return { content: [{ type: "text" as const, text }], details: {}, isError: true };
}

export function buildOfficeTool(): ToolDefinition {
  return {
    name: "read_office",
    label: "读办公文档",
    description:
      "读取 docx / xlsx / xlsm / csv / pdf / pptx / md。" +
      "小文件返回大纲和正文；超过 2MB 只返回目录。扫描页会标明抽不出字，不要当成空白。" +
      "第一步只调一次、不带 section。PDF 用 section=p12（一次最多 3 页），Excel 用 section=sheet:表名，幻灯片用 section=slide:3，Markdown 用 section=s03。" +
      "旧格式 doc/xls/ppt 读不了，让用户另存。不要用 read，不要用 bash 自己转 txt。页数用 docx_pages，不要生成 PDF。",
    promptSnippet: "read_office: 读 Word/Excel/PDF/PPT。大文件只给目录，按页/按表再取",
    promptGuidelines: [
      "看到 docx/xlsx/pdf/pptx 附件，第一轮调用 read_office，不要先 ls、不要先探测 python 库。",
      "返回若写明只给目录，就据此判断要不要继续；用 section 或 query 取需要的那一块。禁止把大文件切成 txt 逐个 read。",
    ],
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "办公文档的绝对路径" },
        section: {
          type: "string",
          description: "可选。节 id（s03）、PDF 页（p12 或 p12-14）、Excel 表（sheet:表名）、幻灯片（slide:3）。",
        },
        query: {
          type: "string",
          description: "可选。和 section 一起用，只回那一页/那张表里的命中行。不能单独拿它从第一页扫到最后。",
        },
      },
      required: ["path"],
    } as never,
    async execute(_id, params: unknown) {
      const { path: filePath, section, query } = (params ?? {}) as { path?: string; section?: string; query?: string };
      if (!filePath) return fail("缺少 path");
      const legacy = legacyOfficeExt(filePath);
      if (legacy) {
        return fail(`${filePath} 是旧格式 ${legacy}。请另存为 docx / xlsx / pptx 后再读。不要用 bash 转换，也不要生成 PDF。`);
      }
      if (!officeExtOf(filePath)) {
        return fail(`${filePath} 不是 docx/xlsx/csv/pdf/pptx/md。普通文本用 read，不要用 read_office。`);
      }
      const extracted = await extractOffice(filePath, {
        section: section?.trim() || undefined,
        query: query?.trim() || undefined,
      });
      if (!extracted.ok) return fail(extracted.error);
      return ok(extracted.text, {
        path: extracted.path,
        kind: extracted.kind,
        bytes: extracted.bytes,
        sections: extracted.sections,
        chars: extracted.chars,
      });
    },
  };
}

export function buildOfficeEditTool(): ToolDefinition {
  return {
    name: "office_edit",
    label: "改办公文档",
    description:
      "创建或局部修改 docx / xlsx / pptx / csv / md。" +
      "用 ops 写明改哪一格、哪一段、哪一页。不要用 write 重写办公文档，不要用 bash 调 python-docx / openpyxl / python-pptx，也不要另存成 PDF。" +
      "xlsx 的公式写进单元格后不会自动求值；需要结果再调用重算。旧格式 doc/xls/ppt 先让用户另存。",
    promptSnippet: "office_edit: 新建或局部修改 Word/Excel/PPT，不重写整份文件",
    promptGuidelines: [
      "改办公文档用 office_edit 的 ops，不要先把原文切成 txt。",
      "一次只改点名的单元格、段落或幻灯片。PDF 不能用这个工具生成或修改。",
    ],
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { destructiveHint: true, idempotentHint: true },
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "要创建或修改的绝对路径" },
        create: { type: "boolean", description: "文件不存在时是否新建。已存在的文件忽略此项。" },
        ops: {
          type: "array",
          description: "修改步骤。docx: add_heading/add_paragraph/replace。xlsx: set_cell/append_row/add_sheet。pptx: add_slide。md: set_text/append/replace。csv: set_cell/append_row。",
          items: { type: "object" },
        },
      },
      required: ["path", "ops"],
    } as never,
    async execute(_id, params: unknown) {
      const done = await mutateOfficeFromUnknown(params);
      if (!done.ok) return fail(done.error);
      return ok(`${done.summary}\n${done.path}（${done.bytes} 字节）。改完用 read_office 核对，不要再整份转 txt。`, {
        path: done.path,
        bytes: done.bytes,
      });
    },
  };
}

export function buildPdfPageTool(): ToolDefinition {
  return {
    name: "pdf_page",
    label: "PDF 页面图",
    description:
      "把 PDF 的单页导出成图片，供查看版式或扫描件。一次一页，页码 1 到 3。" +
      "文字内容仍用 read_office。不要把整份 PDF 转成图片目录。",
    promptSnippet: "pdf_page: 导出 PDF 单页图片，不替代 read_office",
    promptGuidelines: ["只有需要看版式或扫描件时才导出一页。不要逐页把整个 PDF 变成图片。"],
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "PDF 绝对路径" },
        page: { type: "number", description: "页码，从 1 开始，一次只导出这一页" },
      },
      required: ["path", "page"],
    } as never,
    async execute(_id, params: unknown) {
      const src = (params ?? {}) as { path?: string; page?: number };
      if (!src.path) return fail("缺少 path");
      const rendered = await renderPdfPage(src.path, Number(src.page));
      if (!rendered.ok) return fail(rendered.error);
      return ok(rendered.text, { image: rendered.image });
    },
  };
}

export function buildOfficeOcrTool(): ToolDefinition {
  return {
    name: "ocr_office",
    label: "识别扫描页",
    description:
      "识别 PDF 扫描页上的文字。本机没有 tesseract 时直接失败，不得把扫描页当成空白，也不得编造内容。" +
      "有文字层的 PDF 用 read_office，不要先 OCR。",
    promptSnippet: "ocr_office: 只在 read_office 标明抽不出字时使用",
    promptGuidelines: ["先 read_office。只有返回写明抽不出字时才 OCR 那一页。"],
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "PDF 绝对路径" },
        page: { type: "number", description: "要识别的页码，从 1 开始" },
      },
      required: ["path", "page"],
    } as never,
    async execute(_id, params: unknown) {
      const src = (params ?? {}) as { path?: string; page?: number };
      if (!src.path) return fail("缺少 path");
      const recognized = await ocrPdfPage(src.path, Number(src.page));
      if (!recognized.ok) return fail(recognized.error);
      return ok(recognized.text, { path: src.path, page: src.page });
    },
  };
}

export function buildDocxPagesTool(): ToolDefinition {
  return {
    name: "docx_pages",
    label: "数页",
    description:
      "从已写好的 docx 里读取页数，不转 PDF，也不返回正文。" +
      "有分页标记就返回标记页数；没有标记就返回字数估算，并标明不是排版页数。" +
      "不要用 bash 调 LibreOffice 或 python 把文档转成 PDF。",
    promptSnippet: "docx_pages: 从 docx 读取页数，不转 PDF",
    promptGuidelines: [
      "页数验收用 docx_pages。返回写明是估算时，不要把它当成排版页数，也不要自己转 PDF。",
    ],
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "已写好的 docx 绝对路径" },
      },
      required: ["path"],
    } as never,
    async execute(_id, params: unknown) {
      const src = (params ?? {}) as { path?: string };
      if (!src.path) return fail("缺少 path");
      const counted = await countDocxPages(src.path);
      if (!counted.ok) return fail(counted.error);
      return ok(counted.text, { path: src.path, pages: counted.pages });
    },
  };
}

export function buildOfficeRecalcTool(): ToolDefinition {
  return {
    name: "office_recalc",
    label: "重算表格",
    description:
      "用本机 LibreOffice 重算 xlsx 公式。没有 LibreOffice 就失败，不要假设公式已经求出。重算后用 read_office 看结果。",
    promptSnippet: "office_recalc: 重算 xlsx 公式，不替代读取",
    promptGuidelines: ["只有用户要公式结果时才重算。重算失败就说明没求值，不要手算后写回。"],
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { destructiveHint: true, idempotentHint: true },
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "xlsx 或 xlsm 绝对路径" },
      },
      required: ["path"],
    } as never,
    async execute(_id, params: unknown) {
      const src = (params ?? {}) as { path?: string };
      if (!src.path) return fail("缺少 path");
      const done = await recalcWorkbook(src.path);
      if (!done.ok) return fail(done.error);
      return ok(done.text, { path: src.path });
    },
  };
}
