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
const progressEvents = [];

await test("并发两次转换都成功且复用同一结果", async () => {
  const [a, b] = await Promise.all([
    mod.renderPagePreview(docx, (p) => progressEvents.push(p)),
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

await test("转换阶段会实时推送给预览面板", () => {
  assert.ok(progressEvents.some((p) => p.stage === "convert"), "缺转换阶段进度");
  assert.ok(progressEvents.some((p) => p.stage === "rasterize"), "缺出图阶段进度");
  assert.ok(progressEvents.some((p) => p.stage === "first" && p.preview), "缺首页快览事件");
  for (const p of progressEvents) {
    assert.equal(p.file, docx, "进度事件应带上目标文件");
    assert.ok(p.label.length > 0, "进度事件应带人话说明");
    assert.ok(p.elapsedMs >= 0, "进度事件应带耗时");
  }
});

await test("大文件转换超时按体积放宽", () => {
  const small = path.join(tmp, "small.pptx");
  const big = path.join(tmp, "big.pptx");
  const huge = path.join(tmp, "huge.pptx");
  for (const file of [small, big, huge]) fs.writeFileSync(file, "");
  fs.truncateSync(big, 16 * 1024 * 1024);
  fs.truncateSync(huge, 69 * 1024 * 1024);
  const smallMs = mod.sofficeTimeoutMs(small);
  const bigMs = mod.sofficeTimeoutMs(big);
  const hugeMs = mod.sofficeTimeoutMs(huge);
  assert.ok(smallMs >= 90_000 && smallMs <= 120_000, `小文件超时不合理: ${smallMs}`);
  assert.ok(bigMs >= 180_000, `16MB 文件超时不应仍是 60s: ${bigMs}`);
  assert.equal(hugeMs, 600_000, `69MB 文件应拿到 10 分钟上限: ${hugeMs}`);
});

await test("超时上限可用环境变量覆盖，且有硬顶", () => {
  const file = path.join(tmp, "huge.pptx");
  process.env.CORTEX_SOFFICE_TIMEOUT_CAP_MS = "420000";
  try {
    assert.equal(mod.sofficeTimeoutMs(file), 420_000, "环境变量未生效");
  } finally {
    delete process.env.CORTEX_SOFFICE_TIMEOUT_CAP_MS;
  }
  const extreme = path.join(tmp, "extreme.pptx");
  fs.writeFileSync(extreme, "");
  fs.truncateSync(extreme, 200 * 1024 * 1024);
  process.env.CORTEX_SOFFICE_TIMEOUT_CAP_MS = "99999999";
  try {
    assert.equal(mod.sofficeTimeoutMs(extreme), 900_000, "硬顶失效");
  } finally {
    delete process.env.CORTEX_SOFFICE_TIMEOUT_CAP_MS;
  }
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
  assert.match(src, /sofficeTimeoutMs\(abs\)/, "缺按体积放宽的转换超时");
  assert.match(src, /CORTEX_SOFFICE_TIMEOUT_CAP_MS/, "缺可配置的转换超时上限");
  assert.match(src, /pdftoppmTimeoutMs\(\)/, "出图阶段仍用固定 30s");
  assert.match(src, /CORTEX_PREVIEW_DPI/, "出图 DPI 不可配置");
  assert.match(src, /firstPagePreview\(abs, outDir, emit\)/, "缺并行首页快览");
  assert.match(src, /preview\?: string/, "进度事件未带首页预览路径");
  assert.match(src, /setInterval\(/, "缺每秒一次的心跳进度");
});

await test("源码接线：主进程推送进度，面板画出进度条", () => {
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
  const main = strip(fs.readFileSync("electron/main.ts", "utf8"));
  const preload = strip(fs.readFileSync("electron/preload.ts", "utf8"));
  const bridge = strip(fs.readFileSync("src/bridge.ts", "utf8"));
  const viewer = strip(fs.readFileSync("src/FileViewer.tsx", "utf8"));
  assert.match(main, /send\("cerebro:doc-preview-progress"/, "主进程未推送进度事件");
  assert.match(main, /renderPagePreview\(read\.path, pushProgress\)/, "转换调用未接进度回调");
  assert.match(preload, /onDocPreviewProgress/, "preload 未暴露进度订阅");
  assert.match(bridge, /onDocPreviewProgress\(fn:/, "渲染桥缺少进度订阅类型");
  assert.match(viewer, /onDocPreviewProgress\?\.\(/, "预览面板未订阅进度");
  assert.match(viewer, /fv-progress-track/, "预览面板未画进度条");
  assert.match(viewer, /p\.preview\) loadCover\(p\.preview\)/, "首页快览未接线");
  assert.match(viewer, /fv-cover/, "预览面板未画首页快览");
  assert.match(viewer, /p\.requestId !== requestId/, "切文件后旧进度事件可能串台");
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
