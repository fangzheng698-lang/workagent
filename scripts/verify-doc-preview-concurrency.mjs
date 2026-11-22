/**
 * 同一文件并发预览必须合并成一次 LibreOffice 转换。
 *
 * 回归场景：旧实现让两个 soffice 共用 outDir/profile，第二个进程空退出，
 * 界面显示「文档转换失败，栏内无法预览」。这里用最小 docx 真跑两次并发，
 * 再核对缓存命中与临时文件清理。源码断言先剥注释，避免注释骗过门禁。
 */
import assert from "node:assert";
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-doc-concurrency-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

const docx = path.join(tmp, "并发预览.docx");
writeMinimalDocx(docx);

const bundle = path.join(tmp, "doc-preview.mjs");
await build({
  entryPoints: ["electron/core/doc-preview.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: bundle,
  logLevel: "silent",
});
const mod = await import(pathToFileURL(bundle).href);

let pages = [];

await test("并发两次转换都成功且复用同一结果", async () => {
  const [a, b] = await Promise.all([
    mod.renderPagePreview(docx),
    mod.renderPagePreview(docx),
  ]);
  assert.equal(a.ok, true, `第一次失败: ${a.error || ""}`);
  assert.equal(b.ok, true, `第二次失败: ${b.error || ""}`);
  assert.equal(a.via, "libreoffice");
  assert.equal(b.via, "libreoffice");
  assert.ok(a.pages.length > 0, "应转出至少一页");
  assert.deepEqual(b.pages, a.pages, "两次请求应拿到同一组预览页");
  pages = a.pages;
  assert.ok(fs.statSync(pages[0]).size > 500, "预览页不应是空图");
});

await test("转换后不残留 profile、锁文件和临时文件", () => {
  assert.ok(pages.length > 0, "前一项须先成功");
  const dir = path.dirname(pages[0]);
  const leftovers = fs.readdirSync(dir).filter((name) =>
    name.startsWith("profile") || name.startsWith(".~lock.") || name.endsWith(".tmp"),
  );
  assert.deepEqual(leftovers, [], `缓存目录残留: ${leftovers.join(", ")}`);
  assert.ok(fs.readdirSync(dir).some((name) => name.toLowerCase().endsWith(".pdf")), "应保留 PDF");
});

await test("第三次请求命中缓存，不再转换", async () => {
  const c = await mod.renderPagePreview(docx);
  assert.equal(c.ok, true, c.error || "");
  assert.equal(c.via, "cache");
  assert.deepEqual(c.pages, pages);
});

await test("源码接线：去重、独立 profile、诊断日志、清理", () => {
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
  const src = strip(fs.readFileSync("electron/core/doc-preview.ts", "utf8"));
  assert.match(src, /inflight\.get\(outDir\)/, "缺进程内去重");
  assert.match(src, /profile-\$\{process\.pid\}/, "缺独立 LibreOffice profile");
  assert.match(src, /stdio: \["ignore", "pipe", "pipe"\]/, "stdout 未被收集");
  assert.match(src, /logRun\("soffice"/, "soffice 失败未写诊断");
  assert.match(src, /SOFFICE_RETRIES/, "缺冷启动超时重试");
  assert.match(src, /cleanArtifacts\(outDir, profile\)/, "转换结束未清理临时文件");
});

function writeMinimalDocx(file) {
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>并发预览</w:t></w:r></w:p></w:body>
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

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-docx-"));
  fs.mkdirSync(path.join(dir, "word"), { recursive: true });
  fs.mkdirSync(path.join(dir, "_rels"), { recursive: true });
  fs.writeFileSync(path.join(dir, "word", "document.xml"), document);
  fs.writeFileSync(path.join(dir, "[Content_Types].xml"), contentTypes);
  fs.writeFileSync(path.join(dir, "_rels", ".rels"), rels);
  const zipped = spawnSync("zip", ["-q", file, "word/document.xml", "[Content_Types].xml", "_rels/.rels"], {
    cwd: dir,
    encoding: "utf8",
  });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(zipped.status, 0, `zip 失败: ${zipped.stderr || ""}`);
}
