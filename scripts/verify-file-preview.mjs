/**
 * 文件预览分流：HTML / 图片渲染，其余给行号源码。
 * 判定必须在读文件之前完成，否则二进制图片会先被 file-read 拒掉。
 */
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import assert from "node:assert";

const tmp = `/tmp/verify-file-preview-${Date.now()}.mjs`;
await build({
  entryPoints: ["src/file-preview.ts"],
  bundle: true, format: "esm", outfile: tmp, logLevel: "silent",
});
const mod = await import(`file://${tmp}?t=${Date.now()}`);
rmSync(tmp, { force: true });

assert.equal(mod.previewKind("/x/a.html"), "html");
assert.equal(mod.previewKind("/x/a.HTM"), "html");
assert.equal(mod.previewKind("/x/shot.PNG"), "image");
assert.equal(mod.previewKind("/x/a.heic"), "image");
assert.equal(mod.previewKind("/x/a.ts"), "text");
for (const ext of ["py", "go", "rs", "java", "lua", "scala", "dart", "kt", "php", "rb", "swift", "cs"]) {
  assert.equal(mod.previewKind(`/x/a.${ext}`), "text", ext);
}
assert.equal(mod.previewKind("/x/.env"), "text");
assert.equal(mod.previewKind("/x/notes.md"), "markdown");
assert.equal(mod.previewKind("/x/table.csv"), "text");
assert.equal(mod.previewKind("/x/a.pdf"), "pdf");
assert.equal(mod.previewKind("/x/a.docx"), "office");
assert.equal(mod.previewKind("/x/a.odt"), "office");
assert.equal(mod.previewKind("/x/a.rtf"), "office");
assert.equal(mod.previewKind("/x/a.pptx"), "office");
assert.equal(mod.previewKind("/x/a.xlsx"), "office");
assert.equal(mod.previewKind("/x/a.mp4"), "media");
assert.equal(mod.previewKind("/x/a.flac"), "media");
assert.equal(mod.previewKind("/x/a.zip"), "archive");
assert.equal(mod.previewKind("/x/a.woff2"), "binary");
assert.equal(mod.rendersInline("text"), true);
assert.equal(mod.rendersInline("markdown"), true);
assert.equal(mod.rendersInline("media"), true);
assert.equal(mod.rendersInline("pdf"), false);
assert.equal(mod.rendersInline("archive"), false);
assert.equal(mod.isAudio("/x/a.mp3"), true);
assert.equal(mod.isAudio("/x/a.mp4"), false);
assert.match(mod.previewError("path outside workspace", "text"), /不在当前工作区/);
assert.match(mod.previewError("file too large (900KB > 512KB)", "text"), /512KB/);
assert.match(mod.unsupported("office"), /系统应用打开/);
assert.match(mod.unsupported("archive"), /压缩包/);
assert.equal(mod.fileUrl("/Users/qz/资料/a b.html"), "file:///Users/qz/%E8%B5%84%E6%96%99/a%20b.html");
assert.equal(mod.fileUrl("https://example.com/a"), "https://example.com/a");
assert.equal(mod.previewMime("/tmp/a.PNG"), "image/png");
assert.equal(mod.previewMime("/tmp/a.pptx"), "application/octet-stream");

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const viewer = strip(readFileSync("src/FileViewer.tsx", "utf8"));
assert.match(viewer, /previewKind/);
assert.match(viewer, /fv-frame/);
assert.match(viewer, /fv-markdown/);
assert.match(viewer, /fv-media/);
assert.match(viewer, /fv-fit/);
assert.match(viewer, /readPreviewBytes/);
assert.match(viewer, /fv-deck/);
assert.doesNotMatch(viewer, /fileUrl\(pages/);
assert.match(viewer, /MessageBody/);
assert.match(viewer, /openPath/);
assert.match(viewer, /用系统应用打开/);
const main = strip(readFileSync("electron/main.ts", "utf8"));
assert.match(main, /cerebro:preview-bytes/);
assert.match(main, /cortex-preview/);
const page = strip(readFileSync("src/pages/ChatPage.tsx", "utf8"));
assert.match(page, /onOpen=\{onOpenFile\}/);

console.log("file-preview ok");
