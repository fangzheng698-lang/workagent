/**
 * 常用格式的真窗口预览。
 *
 * 不看源码接线。文件先落到这次会话目录，再打开真实预览窗：
 *   · Markdown 必须画出标题，不是一堆井号
 *   · CSV 必须能读到单元格
 *   · 图片必须画出 img
 *   · 音视频必须出现播放器
 *   · PDF 必须转出分页图
 *   · 压缩包不能被当成文本展开
 *
 * 办公文档另走主进程同一条转换函数。本机没有 LibreOffice 时这一项失败，
 * 不记成跳过。
 */
import { _electron as electron } from "playwright";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${!ok && extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `preview-${Date.now()}`;
const host = path.join(os.tmpdir(), `cortex-${run}-ws`);
const conv = `preview-${run}`;
const ws = path.join(host, "local", "_conversations", conv);
fs.mkdirSync(ws, { recursive: true });

const files = {
  md: path.join(ws, "说明.md"),
  csv: path.join(ws, "表.csv"),
  png: path.join(ws, "图.png"),
  mp3: path.join(ws, "声音.mp3"),
  mp4: path.join(ws, "片段.mp4"),
  pdf: path.join(ws, "一页.pdf"),
  zip: path.join(ws, "包.zip"),
  docx: path.join(ws, "文档.docx"),
};
fs.writeFileSync(files.md, "# 预览标题\n\n这是一段说明。\n");
fs.writeFileSync(files.csv, "名称,数量\n样例,3\n");
fs.writeFileSync(files.png, Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
));
fs.writeFileSync(files.mp3, Buffer.alloc(128, 0));
fs.writeFileSync(files.mp4, Buffer.from("00000018667479706d703432", "hex"));
fs.writeFileSync(files.zip, Buffer.from("504b0506000000000000000000000000000000000000", "hex"));
writeOnePagePdf(files.pdf);
await writeMinimalDocx(files.docx);

const app = await electron.launch({
  executablePath: BIN,
  args: [
    path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox",
  ],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_CONVERSATION_ID: conv,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: host,
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => Boolean(window.cerebro?.accountState), null, { timeout: 20000 });
  const account = await page.evaluate(async () => {
    const state = await window.cerebro.accountState();
    if (state.activeUserId || state.tenantMode) return { ok: true };
    if (state.needsClaim) return window.cerebro.claimAccount({ name: "预览测试", password: "preview-e2e-pass" });
    if (!state.users.length) return window.cerebro.createAccount({ name: "预览测试", password: "preview-e2e-pass" });
    return { ok: false, error: "已有账户但没有登录" };
  });
  if (!account?.ok) throw new Error(account?.error || "测试账户没有就绪");
  const started = await page.evaluate(async (conversationId) => window.cerebro.start({ conversationId }), conv);
  if (!started?.ok) throw new Error(started?.error || "会话没有启动");

  const openPreview = async (file) => {
    const before = new Set(app.windows());
    const opened = await page.evaluate(async (target) => window.cerebro.openPreviewWindow(target), file);
    if (!opened?.ok) throw new Error(opened?.error || "预览窗没有打开");
    const deadline = Date.now() + 15000;
    let popup = app.windows().find((w) => !before.has(w));
    while (!popup && Date.now() < deadline) {
      await page.waitForTimeout(200);
      popup = app.windows().find((w) => !before.has(w));
    }
    if (!popup) throw new Error(`没有出现预览窗，现有窗口 ${app.windows().length}`);
    await popup.waitForSelector(".file-view", { timeout: 15000 });
    return popup;
  };

  const md = await openPreview(files.md);
  await md.waitForFunction(() => document.body.innerText.includes("预览标题"), null, { timeout: 8000 });
  const mdHtml = await md.locator(".fv-markdown").innerHTML();
  check("Markdown 画出标题", /<h1[\s>]/.test(mdHtml), mdHtml.slice(0, 180));
  check("Markdown 没有把井号当正文", !mdHtml.includes("# 预览标题"));
  await md.close();

  const csv = await openPreview(files.csv);
  await csv.waitForFunction(() => document.body.innerText.includes("样例"), null, { timeout: 8000 });
  check("CSV 读到单元格", (await csv.locator(".fv-code").innerText()).includes("样例"));
  await csv.close();

  const png = await openPreview(files.png);
  await png.waitForSelector(".fv-image", { timeout: 8000 });
  const imgBox = await png.locator(".fv-image").boundingBox();
  check("图片画出了 img", Boolean(imgBox) && imgBox.width > 0 && imgBox.height > 0);
  await png.close();

  const audio = await openPreview(files.mp3);
  await audio.waitForSelector("audio.fv-media", { timeout: 8000 });
  check("音频出现播放器", await audio.locator("audio.fv-media").count() === 1);
  await audio.close();

  const video = await openPreview(files.mp4);
  await video.waitForSelector("video.fv-media", { timeout: 8000 });
  check("视频出现播放器", await video.locator("video.fv-media").count() === 1);
  await video.close();

  const pdf = await openPreview(files.pdf);
  await pdf.waitForSelector("img.fv-page", { timeout: 30000 });
  const pdfSrc = await pdf.locator("img.fv-page").getAttribute("src");
  const pdfPages = await pdf.locator("img.fv-page").count();
  check("PDF 转出分页图", pdfPages > 0 && Boolean(pdfSrc) && pdfSrc.startsWith("blob:"), `pages=${pdfPages} src=${pdfSrc || ""}`);
  const pdfBox = await pdf.locator("img.fv-page").boundingBox();
  check("PDF 预览页有尺寸", Boolean(pdfBox) && pdfBox.width > 40 && pdfBox.height > 40);
  await pdf.close();

  const zip = await openPreview(files.zip);
  await zip.waitForFunction(() => document.body.innerText.includes("压缩包"), null, { timeout: 8000 });
  check("压缩包没有被当成文本", await zip.locator(".fv-code").count() === 0);
  check("压缩包仍可在访达中显示", await zip.getByTitle("在访达中显示").count() === 1);
  await zip.close();
} catch (err) {
  console.log("❌ 窗口流程中断", err instanceof Error ? err.message : err);
  fails++;
} finally {
  await app.close().catch(() => {});
}

try {
  const mod = await import(pathToFileURL(path.resolve("dist-electron/core/doc-preview.js")).href);
  const doc = await mod.renderPagePreview(files.docx);
  check("DOCX 转出分页图", doc.ok === true && doc.pages?.some((p) => p.endsWith(".png")), doc.error || "");
  if (doc.ok) {
    const stat = fs.statSync(doc.pages[0]);
    check("DOCX 预览页不是空图", stat.size > 500, `${stat.size} bytes`);
  }
} catch (err) {
  console.log("❌ DOCX 转换中断", err instanceof Error ? err.message : err);
  fails++;
}

fs.rmSync(host, { recursive: true, force: true });
fs.rmSync(path.join(os.tmpdir(), `cortex-${run}-ud`), { recursive: true, force: true });

if (fails) {
  console.log(`preview e2e failed: ${fails}`);
  process.exit(1);
}
console.log("preview e2e ok");

function writeOnePagePdf(file) {
  const stream = "BT /F1 24 Tf 72 720 Td (preview) Tj ET";
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
    `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj\n`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(body.length);
    body += obj;
  }
  const xref = body.length;
  body += `xref\n0 6\n0000000000 65535 f \n`;
  for (let i = 1; i <= 5; i++) body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  body += `trailer << /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  fs.writeFileSync(file, body);
}

function writeMinimalDocx(file) {
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>文档预览</w:t></w:r></w:p></w:body>
</w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
  const dir = stageDocx(document, contentTypes, rels);
  const child = spawn("zip", ["-q", file, "word/document.xml", "[Content_Types].xml", "_rels/.rels"], {
    cwd: dir,
    stdio: "ignore",
  });
  return new Promise((resolve, reject) => {
    const done = (err) => {
      fs.rmSync(dir, { recursive: true, force: true });
      if (err) reject(err);
      else resolve();
    };
    child.on("error", done);
    child.on("close", (code) => done(code === 0 ? null : new Error(`zip 退出 ${code}`)));
  });
}

function stageDocx(document, contentTypes, rels) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-docx-"));
  fs.mkdirSync(path.join(dir, "word"), { recursive: true });
  fs.mkdirSync(path.join(dir, "_rels"), { recursive: true });
  fs.writeFileSync(path.join(dir, "word", "document.xml"), document);
  fs.writeFileSync(path.join(dir, "[Content_Types].xml"), contentTypes);
  fs.writeFileSync(path.join(dir, "_rels", ".rels"), rels);
  return dir;
}
