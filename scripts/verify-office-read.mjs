/**
 * read_office 门禁。
 *
 * 防的是 task-1793698358118：一份 Word 被模型切成几十个 txt、309 轮才读完。
 * 这里不跑模型。验三件事：
 *   1. 四个格式都能一次交出大纲，且正文里没有「中间部分已省略」
 *   2. 附件说明指向 read_office，不再只说「别用 read」
 *   3. 工具真的进了会话工具面，L1 不会把刚读到的正文清掉
 */
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const tmp = path.join(os.tmpdir(), `verify-office-read-${Date.now()}`);
fs.mkdirSync(tmp, { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: ["electron/cerebro/office-mutate.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: path.join(tmp, "mutate.mjs"),
  logLevel: "silent",
});
await build({
  absWorkingDir: root,
  entryPoints: ["electron/cerebro/office-extract.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: path.join(tmp, "extract.mjs"),
  logLevel: "silent",
});
await build({
  absWorkingDir: root,
  entryPoints: ["src/attachment-note.ts"],
  bundle: true,
  format: "esm",
  outfile: path.join(tmp, "note.mjs"),
  logLevel: "silent",
});
await build({
  absWorkingDir: root,
  entryPoints: ["electron/cerebro/session-prune.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: path.join(tmp, "prune.mjs"),
  logLevel: "silent",
});

const mutate = await import(`file://${path.join(tmp, "mutate.mjs")}?t=${Date.now()}`);
const extract = await import(`file://${path.join(tmp, "extract.mjs")}?t=${Date.now()}`);
const note = await import(`file://${path.join(tmp, "note.mjs")}?t=${Date.now()}`);
const prune = await import(`file://${path.join(tmp, "prune.mjs")}?t=${Date.now()}`);

const docx = path.join(tmp, "need.docx");
const xlsx = path.join(tmp, "need.xlsx");
const pdf = path.join(tmp, "need.pdf");
const pptx = path.join(tmp, "need.pptx");

execFileSync("pandoc", ["-o", docx], {
  input: [
    "# 服务需求",
    "",
    "甲方采购互联网区安全检测。",
    "",
    "## 服务清单",
    "",
    "1. 资产梳理  2. 漏洞扫描  3. 应急响应",
    "",
    "## 考核",
    "",
    "服务费 30% 与考核结果绑定。",
  ].join("\n"),
});
execFileSync("/usr/local/bin/python3", ["-c", `
from openpyxl import Workbook
wb = Workbook()
ws = wb.active
ws.title = "报价"
ws.append(["项", "金额"])
ws.append(["检测", 12])
ws.append(["响应", 8])
wb.save(${JSON.stringify(xlsx)})
`]);
execFileSync("/usr/local/bin/python3", ["-c", `
from pptx import Presentation
p = Presentation()
s = p.slides.add_slide(p.slide_layouts[1])
s.shapes.title.text = "范围"
s.placeholders[1].text = "互联网区边界与云上资产"
p.save(${JSON.stringify(pptx)})
`]);
execFileSync("/usr/local/bin/python3", ["-c", `
from reportlab.pdfgen import canvas
c = canvas.Canvas(${JSON.stringify(pdf)})
c.drawString(72, 720, "page one asset scan")
c.showPage()
c.drawString(72, 720, "page two response")
c.save()
`]);

for (const file of [docx, xlsx, pdf, pptx]) {
  const out = await extract.extractOffice(file);
  check(`${path.extname(file)} 一次解析成功`, out.ok === true, out.ok ? "" : out.error);
  if (!out.ok) continue;
  check(`${path.extname(file)} 有大纲且未中间省略`, out.text.includes("大纲") && !out.text.includes("中间部分已省略"), `节=${out.sections} 字=${out.chars}`);
  check(`${path.extname(file)} 正文进了返回`, out.chars > 0 && out.text.length > 40);
}

const doc = await extract.extractOffice(docx);
if (doc.ok) {
  const one = await extract.extractOffice(docx, "s02");
  check("按节再取不重解析失败", one.ok === true);
  if (one.ok) {
    check("按节返回带节 id", one.text.includes("s02"));
    check("按节返回短于整份重读", one.text.length < doc.text.length + 200);
  }
}

const paged = extract.pageSections([{
  id: "s01",
  title: "长表",
  chars: 13000,
  preview: "",
  body: Array.from({ length: 13 }, (_, i) => `第${i + 1}段 ${"甲".repeat(900)}`).join("\n"),
}]);
check("超长节切成后续页，而不是同一段开头", paged.length >= 2 && paged[0].id === "s01p1" && paged[1].id === "s01p2");
check("后续页是后文", paged[1].body.includes("第") && !paged[1].body.startsWith(paged[0].body.slice(0, 40)));
const rendered = extract.renderOfficeText(docx, "docx", 100, paged);
check("装得下的正文一次交完，不标未取完", !rendered.includes("未放入本次返回") && rendered.includes("第13段"));

const missing = await extract.extractOffice(docx, "s99");
check("不存在的节给出可选 id，不让模型自己切", missing.ok === false && String(missing.error).includes("s01"));

const noteText = note.attachmentNote(docx);
check("附件说明指向 read_office", noteText.includes("read_office") && noteText.includes("不要自己写脚本"));
check("附件说明不再只说别用 read", !noteText.includes("需用对应解析工具"));
check("xlsx 同样指向 read_office", note.attachmentNote(xlsx).includes("read_office"));
check("pdf 同样指向 read_office", note.attachmentNote(pdf).includes("read_office"));
check("pptx 同样指向 read_office", note.attachmentNote(pptx).includes("read_office"));
check("普通 txt 不误标", note.attachmentNote("/tmp/a.txt") === "");
check("md 指向 read_office", note.attachmentNote("/tmp/a.md").includes("read_office"));
check("旧 doc 要求另存", note.attachmentNote("/tmp/a.doc").includes("另存"));

const big = "甲".repeat(4000);
const pruned = prune.pruneMessages([
  { role: "toolResult", toolName: "read_office", content: [{ type: "text", text: big }] },
], { keepRecent: 0, maxCharsPerResult: 1500 });
const kept = JSON.stringify(pruned.messages);
check("L1 不清掉 read_office 正文", kept.includes(big) && pruned.cleared === 0);
check("read_office 在不清理名单里", prune.NEVER_PRUNABLE_TOOLS.includes("read_office"));

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const runtime = strip(fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8"));
const resident = strip(fs.readFileSync(path.join(root, "electron/cerebro/capability-install.ts"), "utf8"));
const settings = strip(fs.readFileSync(path.join(root, "electron/cerebro/settings-store.ts"), "utf8"));
check("会话工具面挂了 read_office", /buildOfficeTool\(/.test(runtime));
check("会话工具面挂了 office_edit", /buildOfficeEditTool\(/.test(runtime));
check("常驻名单有 read_office", /"read_office"/.test(resident));
check("常驻名单有 office_edit", /"office_edit"/.test(resident));
check("预设迁移会补 read_office", /OFFICE_TOOLS/.test(settings));
check("allowlist 有 read_office", /"read_office"/.test(runtime));

check("不再按 512MB 拒绝", extract.OFFICE_MAX_BYTES === undefined);
const runtimeText = fs.readFileSync(path.join(root, "electron/cerebro/office-extract.ts"), "utf8");
check("入口不再按体积整份拒绝", !/超过 \$\{formatBytes\(OFFICE_MAX_BYTES\)\}/.test(runtimeText));

const catalog = extract.renderOfficeText("/tmp/big.xlsx", "xlsx", 40 * 1024 * 1024, [{
  id: "sheet:报价",
  title: "报价",
  chars: 20,
  preview: "项 | 金额",
  body: "项 | 金额",
}], undefined, { outlineOnly: true });
check("几十 MB 的第一轮只有目录", catalog.includes("只给目录") && !catalog.includes("## sheet:报价"));
const page = extract.renderOfficeText("/tmp/big.pdf", "pdf", 80 * 1024 * 1024, [{
  id: "p12",
  title: "第 12 页",
  chars: 12,
  preview: "",
  body: "第十二页正文",
}], { id: "p12", title: "第 12 页", chars: 12, preview: "", body: "第十二页正文" });
check("点名取页时正文进返回，不被体积阈值吞掉", page.includes("第十二页正文") && !page.includes("只给目录"));

const bypass = extract.officeBypassReason;
check("read 办公文档被拒绝", String(bypass("read", { path: "/tmp/a.docx" })).includes("read_office"));
check("read 普通文本不拦", bypass("read", { path: "/tmp/a.txt" }) === null);
check("bash 转 docx 被拒绝", String(bypass("bash", { command: "python3 -c \"from docx import Document; Document('/tmp/a.docx')\"" })).includes("read_office"));
check("自己把 docx 转 PDF 数页仍被拒绝", String(bypass("bash", { command: "soffice --headless --convert-to pdf --outdir /tmp /tmp/a.docx" })).includes("docx_pages"));
check("复制 docx 不拦", bypass("bash", { command: "cp /tmp/a.docx /tmp/b.docx" }) === null);
check("文件名里的 python 不误伤", bypass("bash", { command: "cp /tmp/python.docx /tmp/b.docx" }) === null);
const runtimeLive = fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8");
check("工具钩子接了办公文档拦截", runtimeLive.includes("officeBypassReason(event.toolName"));
check("数页工具进了会话工具面", runtimeLive.includes("buildDocxPagesTool()"));
check("! 命令同样拦截", runtimeLive.includes("officeBypassReason(\"bash\""));

const md = path.join(tmp, "need.md");
fs.writeFileSync(md, ["# 总览", "", "这是开头。", "", "## 考核", "", "服务费 30% 绑定。"].join("\n"));
const mdOut = await extract.extractOffice(md);
check("markdown 一次给出大纲和正文", mdOut.ok === true && mdOut.text.includes("考核") && mdOut.text.includes("大纲"));
const sparse = extract.markSparsePdfPages("   \fpage two has enough words here");
check("扫描页标明抽不出字，不当成空白", sparse.includes("不是空白页") && sparse.includes("page two"));
check("旧 doc 不进解析器", extract.officeExtOf("/tmp/a.doc") === null && extract.legacyOfficeExt("/tmp/a.doc") === "doc");
check("csv 属于可读办公文档", extract.officeExtOf("/tmp/a.csv") === "csv");
const bigMd = path.join(tmp, "big.md");
fs.writeFileSync(bigMd, Array.from({ length: 9100 }, (_, i) => i === 8999 ? "## 后部考核" : `第${i + 1}行`).join("\n"));
fs.truncateSync(bigMd, 2 * 1024 * 1024 + 100);
const bigCatalog = await extract.extractOffice(bigMd);
check("大 markdown 第一轮只给目录", bigCatalog.ok === true && bigCatalog.text.includes("只给目录") && !bigCatalog.text.includes("后部考核"));
const bigPage = await extract.extractOffice(bigMd, "L9000");
check("大 markdown 可从行号取后文", bigPage.ok === true && bigPage.text.includes("后部考核") && !bigPage.text.includes("只给目录"));
const made = path.join(tmp, "made.docx");
const madeDoc = await mutate.mutateOffice({
  path: made,
  create: true,
  ops: [{ op: "add_heading", title: "验收" }, { op: "add_paragraph", value: "服务费 30% 绑定。" }],
});
check("能新建 docx", madeDoc.ok === true && fs.existsSync(made));
const pages = await mutate.countDocxPages(made);
check("写完的 docx 能读出页数", pages.ok === true && pages.pages >= 1 && pages.text.includes("估算"), pages.ok ? pages.text : pages.error);
check("数页结果不含正文", pages.ok === true && !pages.text.includes("服务费"));
const markedCount = mutate.readDocxPageCount('<w:t>甲</w:t><w:br w:type="page"/><w:t>乙</w:t><w:lastRenderedPageBreak/>');
check("分页标记按读取计数，不用属性里的 1", markedCount.pages === 3 && markedCount.source === "breaks");
check("属性里的 Pages=1 不当成真页数", mutate.readDocxPageCount("<w:t>甲</w:t>", "<Pages>1</Pages>").source === "estimate");
const replaced = await mutate.mutateOffice({
  path: made,
  ops: [{ op: "replace", find: "30%", replace: "40%" }],
});
check("能替换 docx 段落", replaced.ok === true);
const readBack = await extract.extractOffice(made);
check("改完仍能一次读回", readBack.ok === true && readBack.text.includes("40%"));
const sheet = path.join(tmp, "made.xlsx");
const madeSheet = await mutate.mutateOffice({
  path: sheet,
  create: true,
  ops: [{ op: "set_cell", cell: "A1", value: "项" }, { op: "set_cell", cell: "B1", formula: "=1+1" }],
});
check("能新建 xlsx 并写入公式", madeSheet.ok === true && fs.existsSync(sheet));
const deck = path.join(tmp, "made.pptx");
const madeDeck = await mutate.mutateOffice({
  path: deck,
  create: true,
  ops: [{ op: "add_slide", title: "结论", bullets: ["不另存 PDF", "不切 txt"] }],
});
check("能新建 pptx", madeDeck.ok === true && fs.existsSync(deck));
check("拒绝改 PDF", (await mutate.mutateOffice({ path: pdf, ops: [{ op: "add_paragraph", value: "x" }] })).ok === false);
check("write 重写 docx 被拒绝", String(extract.officeBypassReason("write", { path: made })).includes("office_edit"));
check("小 markdown 仍允许 write", extract.officeBypassReason("write", { path: md }) === null);
const pageImage = await mutate.renderPdfPage(pdf, 1);
check("PDF 可导出单页", pageImage.ok === true && fs.existsSync(pageImage.image));
check("不把整份 PDF 转成图片", (await mutate.renderPdfPage(pdf, 4)).ok === false);
const ocr = await mutate.ocrPdfPage(pdf, 1);
check("没有 OCR 引擎时如实失败", ocr.ok === false && String(ocr.error).includes("tesseract"));
check("小 markdown 仍允许 read", extract.officeBypassReason("read", { path: md }) === null);
check("大 markdown 不允许 read 整份", String(extract.officeBypassReason("read", { path: bigMd })).includes("read_office"));

fs.rmSync(tmp, { recursive: true, force: true });

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\nread_office 门禁通过");
assert.equal(fails, 0);
