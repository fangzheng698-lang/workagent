/**
 * 办公文档的创建与局部修改。
 *
 * WorkBuddy 的本地编辑器走专有 editor_sdk，二进制不能搬。
 * 这里用本机已有的 python-docx / openpyxl / python-pptx 做同一类事：
 * 新建、替换段落、改单元格、加幻灯片。模型不写脚本，也不把文件切成 txt。
 *
 * PDF 不在这里改。生成 PDF 会把可编辑稿变成死文件，那是上次事故的旁路。
 * 扫描件识别另走 ocr_office；本机没有 tesseract 时如实说装不上，不编造文字。
 */
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { legacyOfficeExt, officeExtOf } from "./office-extract.js";

export const OFFICE_MUTATE_MAX_BYTES = 64 * 1024 * 1024;

export interface OfficeOp {
  op: string;
  sheet?: string;
  cell?: string;
  value?: string;
  find?: string;
  replace?: string;
  title?: string;
  bullets?: string[];
  rows?: string[][];
  formula?: string;
}

export interface OfficeMutateRequest {
  path: string;
  ops: OfficeOp[];
  create?: boolean;
}

export interface OfficeMutateOk {
  ok: true;
  path: string;
  bytes: number;
  summary: string;
}

export interface OfficeMutateErr {
  ok: false;
  error: string;
}

const CREATABLE = new Set(["docx", "xlsx", "xlsm", "pptx", "csv", "tsv", "md", "markdown"]);
const MUTABLE = new Set(["docx", "xlsx", "xlsm", "pptx", "csv", "tsv", "md", "markdown"]);

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err && "code" in err && typeof err.code === "number" ? err.code : err ? 1 : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

async function which(name: string): Promise<string | null> {
  const r = await run("which", [name], 3_000);
  const hit = r.stdout.trim().split("\n")[0];
  return r.code === 0 && hit ? hit : null;
}

function extOf(filePath: string): string {
  return officeExtOf(filePath) ?? "";
}

export function officeMutateReject(filePath: string, create: boolean): string | null {
  const legacy = legacyOfficeExt(filePath);
  if (legacy) return `${filePath} 是旧格式 ${legacy}。另存为 docx / xlsx / pptx 后再改，不要用 soffice 自己转换。`;
  const ext = extOf(filePath);
  if (ext === "pdf") return "PDF 不在这里改，也不要另存成 PDF。可编辑稿留在 docx / xlsx / pptx。";
  if (!ext || !(create ? CREATABLE : MUTABLE).has(ext)) {
    return `${filePath} 不是可编辑的办公文档。office_edit 只处理 docx / xlsx / pptx / csv / md。`;
  }
  return null;
}

function normalizeOps(raw: unknown): OfficeOp[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return "缺少 ops。每次只改点名的段落、单元格或幻灯片，不要重写整个文件。";
  if (raw.length > 40) return "一次最多 40 步。拆开再改，不要把整份文档塞进一次调用。";
  const ops: OfficeOp[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return "ops 里有无法识别的步骤。";
    const src = item as Record<string, unknown>;
    const op = String(src.op ?? "").trim();
    if (!op) return "每个步骤都要有 op。";
    const bullets = Array.isArray(src.bullets) ? src.bullets.map((x) => String(x)).slice(0, 12) : undefined;
    const rows = Array.isArray(src.rows)
      ? src.rows.slice(0, 200).map((row) => Array.isArray(row) ? row.slice(0, 30).map((cell) => String(cell ?? "")) : [])
      : undefined;
    ops.push({
      op,
      sheet: typeof src.sheet === "string" ? src.sheet : undefined,
      cell: typeof src.cell === "string" ? src.cell : undefined,
      value: typeof src.value === "string" ? src.value : undefined,
      find: typeof src.find === "string" ? src.find : undefined,
      replace: typeof src.replace === "string" ? src.replace : undefined,
      title: typeof src.title === "string" ? src.title : undefined,
      bullets,
      rows,
      formula: typeof src.formula === "string" ? src.formula : undefined,
    });
  }
  return ops;
}

export async function mutateOffice(req: OfficeMutateRequest): Promise<OfficeMutateOk | OfficeMutateErr> {
  const filePath = path.resolve(req.path);
  const create = req.create === true || !fs.existsSync(filePath);
  const rejected = officeMutateReject(filePath, create);
  if (rejected) return { ok: false, error: rejected };
  if (!create) {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { ok: false, error: `${filePath} 不是文件。` };
    if (stat.size > OFFICE_MUTATE_MAX_BYTES) {
      return { ok: false, error: `${filePath} 超过 64MB。office_edit 不做整包重写，请先用 read_office 定位，再改小范围。` };
    }
  }
  const py = await which("python3");
  if (!py) return { ok: false, error: "未找到 python3，无法编辑办公文档。不要改用 bash 自己写脚本。" };
  const payload = JSON.stringify({ path: filePath, create, ops: req.ops });
  const r = await run(py, ["-c", MUTATE_SCRIPT, payload], 60_000);
  let parsed: { ok?: boolean; error?: string; summary?: string } = {};
  try { parsed = JSON.parse(r.stdout.trim().split("\n").pop() || ""); } catch { parsed = {}; }
  if (!parsed.ok) {
    const why = parsed.error || r.stderr.trim().slice(0, 400) || "编辑失败";
    return { ok: false, error: `${why}。不要改用 bash / python 自己重写文件。` };
  }
  const bytes = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
  return { ok: true, path: filePath, bytes, summary: parsed.summary || "已写入。" };
}

export async function mutateOfficeFromUnknown(params: unknown): Promise<OfficeMutateOk | OfficeMutateErr> {
  const src = (params ?? {}) as Record<string, unknown>;
  const filePath = typeof src.path === "string" ? src.path : "";
  if (!filePath) return { ok: false, error: "缺少 path。" };
  const ops = normalizeOps(src.ops);
  if (typeof ops === "string") return { ok: false, error: ops };
  return mutateOffice({ path: filePath, ops, create: src.create === true });
}

export async function renderPdfPage(filePath: string, page: number): Promise<{ ok: true; image: string; text: string } | OfficeMutateErr> {
  const abs = path.resolve(filePath);
  if (officeExtOf(abs) !== "pdf") return { ok: false, error: "只有 PDF 能导出页面图。Word / Excel / PPT 用 read_office 或 office_edit。" };
  if (!Number.isInteger(page) || page < 1 || page > 3) {
    return { ok: false, error: "一次只导出 1 到 3 页中的一页。不要把几百页都转成图片。" };
  }
  const ppm = await which("pdftoppm");
  if (!ppm) return { ok: false, error: "未找到 pdftoppm，无法导出 PDF 页面图。不要用 bash 自己转。" };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-pdf-"));
  const prefix = path.join(dir, "page");
  const r = await run(ppm, ["-png", "-f", String(page), "-l", String(page), "-r", "72", abs, prefix], 30_000);
  if (r.code !== 0) return { ok: false, error: `页面图导出失败：${r.stderr.trim().slice(0, 240)}` };
  const image = fs.readdirSync(dir).map((name) => path.join(dir, name)).find((p) => p.endsWith(".png"));
  if (!image) return { ok: false, error: "pdftoppm 没有写出页面图。" };
  return {
    ok: true,
    image,
    text: `已导出第 ${page} 页：${image}。这是页面图，不是全文。文字仍用 read_office 的 section=p${page}。不要把其余页都转成图片。`,
  };
}

export async function ocrPdfPage(filePath: string, page: number): Promise<{ ok: true; text: string } | OfficeMutateErr> {
  const bin = await which("tesseract");
  if (!bin) {
    return {
      ok: false,
      error: "本机没有 tesseract，OCR 不可用。扫描页不是空白页，但现在不能编造文字。请安装 tesseract 后再试，不要用 bash 下载识别引擎。",
    };
  }
  const rendered = await renderPdfPage(filePath, page);
  if (!rendered.ok) return rendered;
  const r = await run(bin, [rendered.image, "stdout", "-l", "chi_sim+eng"], 60_000);
  if (r.code !== 0) return { ok: false, error: `OCR 失败：${r.stderr.trim().slice(0, 240)}` };
  const text = r.stdout.trim();
  if (!text) return { ok: false, error: "OCR 没有识别出文字。不要把这一页当成空白，也不要自己猜内容。" };
  return { ok: true, text: `第 ${page} 页 OCR：\n${text.slice(0, 4000)}` };
}

/**
 * 从 docx 里读页数，不转 PDF。
 *
 * 分页标记和 Word 打开后写回的 lastRenderedPageBreak 是文件里的事实。
 * docProps 里的 Pages 不是：python-docx 新建的文件会留着模板的 1。
 * 没有分页标记时按字数估算，并写明这不是排版页数。
 */
export function readDocxPageCount(xml: string, appXml = ""): { pages: number; source: "breaks" | "estimate"; chars: number } {
  const rendered = xml.match(/<w:lastRenderedPageBreak\b/g)?.length ?? 0;
  const explicit = xml.match(/<w:br\b[^>]*w:type="page"/g)?.length ?? 0;
  const chars = [...xml.matchAll(/<w:t\b[^>]*>([^<]*)<\/w:t>/g)].reduce((n, m) => n + m[1].length, 0);
  if (rendered > 0 || explicit > 0) {
    return { pages: rendered + explicit + 1, source: "breaks", chars };
  }
  const recorded = /<Pages>(\d+)<\/Pages>/.exec(appXml);
  const recordedPages = recorded ? Number(recorded[1]) : 0;
  if (recordedPages > 1 && chars > 0) {
    return { pages: recordedPages, source: "breaks", chars };
  }
  return { pages: Math.max(1, Math.ceil(chars / 900)), source: "estimate", chars };
}

export function countDocxPages(filePath: string): { ok: true; pages: number; text: string } | OfficeMutateErr {
  const abs = path.resolve(filePath);
  if (officeExtOf(abs) !== "docx") return { ok: false, error: "只有 docx 能数页。PDF 用 read_office，不要另存成 PDF。" };
  if (!fs.existsSync(abs)) return { ok: false, error: `${abs} 不存在。先写完再数页。` };
  let documentXml = "";
  let appXml = "";
  try {
    const buf = fs.readFileSync(abs);
    const unzipped = execFileSyncUnzip(buf);
    documentXml = unzipped.documentXml;
    appXml = unzipped.appXml;
  } catch (e) {
    return { ok: false, error: `读不到文档结构：${e instanceof Error ? e.message : String(e)}` };
  }
  const counted = readDocxPageCount(documentXml, appXml);
  const basis = counted.source === "breaks"
    ? `读到 ${counted.pages} 页`
    : `没有分页标记，按 ${counted.chars} 字估算 ${counted.pages} 页，不是排版页数`;
  return { ok: true, pages: counted.pages, text: `${abs}：${basis}。不要转 PDF，也不要把正文切成 txt。` };
}

function execFileSyncUnzip(buf: Buffer): { documentXml: string; appXml: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-docx-pages-"));
  const zip = path.join(dir, "in.docx");
  try {
    fs.writeFileSync(zip, buf);
    execFileSync("unzip", ["-o", "-q", zip, "word/document.xml", "-d", dir], { timeout: 15_000 });
    try { execFileSync("unzip", ["-o", "-q", zip, "docProps/app.xml", "-d", dir], { timeout: 15_000 }); } catch { /* 没有属性页也能数分页标记 */ }
    return {
      documentXml: fs.readFileSync(path.join(dir, "word/document.xml"), "utf8"),
      appXml: fs.existsSync(path.join(dir, "docProps/app.xml"))
        ? fs.readFileSync(path.join(dir, "docProps/app.xml"), "utf8")
        : "",
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function recalcWorkbook(filePath: string): Promise<{ ok: true; text: string } | OfficeMutateErr> {
  const abs = path.resolve(filePath);
  const ext = officeExtOf(abs);
  if (ext !== "xlsx" && ext !== "xlsm") return { ok: false, error: "只有 xlsx / xlsm 能重算。CSV 没有公式。" };
  const soffice = await which("soffice");
  if (!soffice) return { ok: false, error: "未找到 LibreOffice，公式未重算。不要改用 bash 自己起一套办公套件。" };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-recalc-"));
  const r = await run(soffice, ["--headless", "--calc", "--convert-to", "xlsx", "--outdir", dir, abs], 90_000);
  if (r.code !== 0) return { ok: false, error: `公式重算失败：${r.stderr.trim().slice(0, 240)}` };
  const produced = fs.readdirSync(dir).find((name) => name.endsWith(".xlsx"));
  if (!produced) return { ok: false, error: "LibreOffice 没有写出重算结果。" };
  fs.copyFileSync(path.join(dir, produced), abs);
  return { ok: true, text: `已用 LibreOffice 重算 ${abs}。再用 read_office 核对结果，不要假设每个公式都已求值。` };
}

const MUTATE_SCRIPT = String.raw`
import json, sys, os
req = json.loads(sys.argv[1])
path, create, ops = req["path"], req["create"], req["ops"]
ext = path.rsplit(".", 1)[-1].lower()

def finish(summary):
    print(json.dumps({"ok": True, "summary": summary}, ensure_ascii=False))

def fail(msg):
    print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False))
    sys.exit(0)

try:
    if ext in ("md", "markdown"):
        text = "" if create and not os.path.exists(path) else open(path, encoding="utf-8").read()
        notes = []
        for step in ops:
            op = step["op"]
            if op == "set_text":
                text = step.get("value") or ""
                notes.append("重写正文")
            elif op == "append":
                text += ("\n" if text and not text.endswith("\n") else "") + (step.get("value") or "")
                notes.append("追加一段")
            elif op == "replace":
                find, repl = step.get("find") or "", step.get("replace") or ""
                if not find or find not in text:
                    fail("找不到要替换的文字：" + find[:40])
                text = text.replace(find, repl, 1)
                notes.append("替换一处")
            else:
                fail("markdown 不支持 " + op)
        open(path, "w", encoding="utf-8").write(text)
        finish("；".join(notes))
    elif ext in ("csv", "tsv"):
        import csv
        delim = "\t" if ext == "tsv" else ","
        rows = []
        if os.path.exists(path) and not create:
            with open(path, newline="", encoding="utf-8") as f:
                rows = list(csv.reader(f, delimiter=delim))
        notes = []
        for step in ops:
            op = step["op"]
            if op == "append_row":
                rows.append(step.get("rows", [[step.get("value") or ""]])[0])
                notes.append("追加一行")
            elif op == "set_cell":
                cell = step.get("cell") or "A1"
                col = ord(cell[0].upper()) - 65
                row = int(cell[1:]) - 1
                while len(rows) <= row:
                    rows.append([])
                while len(rows[row]) <= col:
                    rows[row].append("")
                rows[row][col] = step.get("value") or ""
                notes.append("写入 " + cell)
            else:
                fail("csv 不支持 " + op)
        with open(path, "w", newline="", encoding="utf-8") as f:
            csv.writer(f, delimiter=delim).writerows(rows)
        finish("；".join(notes))
    elif ext == "docx":
        from docx import Document
        doc = Document() if create and not os.path.exists(path) else Document(path)
        notes = []
        for step in ops:
            op = step["op"]
            if op == "add_heading":
                doc.add_heading(step.get("title") or step.get("value") or "无标题", level=1)
                notes.append("加标题")
            elif op == "add_paragraph":
                doc.add_paragraph(step.get("value") or "")
                notes.append("加段落")
            elif op == "replace":
                find, repl = step.get("find") or "", step.get("replace") or ""
                hit = False
                for p in doc.paragraphs:
                    if find and find in p.text:
                        p.text = p.text.replace(find, repl, 1)
                        hit = True
                        break
                if not hit:
                    fail("找不到要替换的段落：" + find[:40])
                notes.append("替换段落")
            else:
                fail("docx 不支持 " + op + "。表格请用 xlsx。")
        doc.save(path)
        finish("；".join(notes))
    elif ext in ("xlsx", "xlsm"):
        from openpyxl import Workbook, load_workbook
        wb = Workbook() if create and not os.path.exists(path) else load_workbook(path)
        notes = []
        for step in ops:
            op = step["op"]
            name = step.get("sheet") or wb.sheetnames[0]
            if name not in wb.sheetnames:
                wb.create_sheet(name)
            ws = wb[name]
            if op == "set_cell":
                ws[step.get("cell") or "A1"] = step.get("formula") or step.get("value") or ""
                notes.append(name + "!" + (step.get("cell") or "A1"))
            elif op == "append_row":
                ws.append((step.get("rows") or [[]])[0])
                notes.append(name + " 追加一行")
            elif op == "add_sheet":
                if name not in wb.sheetnames:
                    wb.create_sheet(name)
                notes.append("加表 " + name)
            else:
                fail("xlsx 不支持 " + op)
        if "Sheet" in wb.sheetnames and len(wb.sheetnames) > 1 and wb["Sheet"].max_row == 1 and wb["Sheet"]["A1"].value is None:
            del wb["Sheet"]
        wb.save(path)
        finish("；".join(notes) + "。公式未在本次求值，需要结果时再调重算。")
    elif ext == "pptx":
        from pptx import Presentation
        prs = Presentation() if create and not os.path.exists(path) else Presentation(path)
        from pptx.util import Inches
        blank = prs.slide_layouts[6] if len(prs.slide_layouts) > 6 else prs.slide_layouts[0]
        notes = []
        for step in ops:
            op = step["op"]
            if op != "add_slide":
                fail("pptx 目前只支持 add_slide。不要整包重写。")
            slide = prs.slides.add_slide(blank)
            title = step.get("title") or "无标题"
            box = slide.shapes.add_textbox(Inches(0.6), Inches(0.35), Inches(12), Inches(0.8))
            box.text_frame.text = title
            body = slide.shapes.add_textbox(Inches(0.8), Inches(1.4), Inches(11.5), Inches(5))
            frame = body.text_frame
            frame.clear()
            bullets = step.get("bullets") or [step.get("value") or ""]
            for i, item in enumerate(bullets):
                p = frame.paragraphs[0] if i == 0 else frame.add_paragraph()
                p.text = item
                p.level = 0
            notes.append(title)
        prs.save(path)
        finish("新增幻灯片：" + "、".join(notes))
    else:
        fail("不支持的扩展名 " + ext)
except Exception as e:
    fail(type(e).__name__ + ": " + str(e)[:240])
`;
