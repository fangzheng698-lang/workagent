/**
 * 对话里的生成文件：只认写工具证据，点开走右侧预览，并能在访达定位。
 */
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import assert from "node:assert";

const tmp = `/tmp/verify-deliverables-${Date.now()}.mjs`;
await build({
  entryPoints: ["src/deliverables.ts"],
  bundle: true,
  format: "esm",
  outfile: tmp,
  logLevel: "silent",
});
const mod = await import(`file://${tmp}?t=${Date.now()}`);
rmSync(tmp, { force: true });

const tmpFiles = `/tmp/verify-session-files-${Date.now()}.mjs`;
await build({
  entryPoints: ["src/session-files.ts"], bundle: true, format: "esm",
  outfile: tmpFiles, logLevel: "silent",
});
const filesMod = await import(`file://${tmpFiles}?t=${Date.now()}`);
rmSync(tmpFiles, { force: true });

const ws = "/Users/qz/CerebroWorkspace/local/_projects/demo/_conversations/task-1";

const made = mod.deliverablesFrom([
  { tool: "write", phase: "ok", file: `${ws}/全套技术图.pptx`, arg: JSON.stringify({ path: `${ws}/全套技术图.pptx` }) },
  { tool: "write", phase: "ok", arg: JSON.stringify({ path: "/Users/qz/Desktop/投标/方案.pdf" }) },
  { tool: "read", phase: "ok", file: `${ws}/README.md` },
  { tool: "bash", phase: "ok", arg: "ls /Users/qz/Desktop/投标" },
  { tool: "write", phase: "running", file: `${ws}/还没写完.docx` },
], ws);

assert.deepEqual(made.map((f) => f.name).sort(), ["全套技术图.pptx", "方案.pdf"]);
assert.equal(made.some((f) => f.path.endsWith("README.md")), false);
assert.equal(made.some((f) => f.name === "还没写完.docx"), false);

// 一轮 PPT 任务：拆解切片、模板、工具日志和研究者笔记都不该挂在答案下。
const pptWs = `${ws}/ppt`;
const pptNames = [
  "2.2026数字中国创新大赛 信通院.pptx", "mini.pptx", "mini.pdf",
  "tpl_nosvg.pptx", "pi-bash-664f3977c0abce0.md", "theme1.xml",
  "slide12.xml.rels", "image48.svg", "corpora.json", "business.tsx",
  "architecture.md", "defense-validation-loop.md",
];
const pptSources = pptNames.map((name) => ({
  tool: "bash", phase: "ok", file: `${pptWs}/${name}`,
  arg: JSON.stringify({ path: `${pptWs}/${name}` }),
}));
const plain = mod.deliverablesFrom(pptSources, pptWs);
assert.deepEqual(plain.map((f) => f.name).sort(),
  ["2.2026数字中国创新大赛 信通院.pptx", "mini.pdf", "mini.pptx"]);

// 正文点名过的文件才算交付；点名的过程文件也不放进卡片。
const declared = mod.deliverablesFrom(pptSources, pptWs,
  "已完成：2.2026数字中国创新大赛 信通院.pptx；需要 PDF 我再导一版。");
assert.deepEqual(declared.map((f) => f.name), ["2.2026数字中国创新大赛 信通院.pptx"]);
const declaredNoise = mod.deliverablesFrom(pptSources, pptWs, "过程见 architecture.md / theme1.xml");
assert.deepEqual(declaredNoise.map((f) => f.name).sort(),
  ["2.2026数字中国创新大赛 信通院.pptx", "mini.pdf", "mini.pptx"]);

// 没出成品时，md/txt 本身就是交付。
const notes = mod.deliverablesFrom([
  { tool: "write", phase: "ok", file: `${pptWs}/architecture.md` },
  { tool: "write", phase: "ok", file: `${pptWs}/notes.txt` },
  { tool: "bash", phase: "ok", file: `${pptWs}/theme1.xml` },
], pptWs);
assert.deepEqual(notes.map((f) => f.name).sort(), ["architecture.md", "notes.txt"]);

// 过程文件仍然出现在右侧文件树用的路径清单里。
const touched = filesMod.touchedPaths([
  { tool: "bash", arg: JSON.stringify({ path: "theme1.xml" }) },
], ws);
assert.equal(touched.includes("theme1.xml"), true);

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const turn = strip(readFileSync("src/TurnView.tsx", "utf8"));
assert.match(turn, /deliverablesFrom/);
assert.match(turn, /turn\.answer\?\.text/);
assert.match(turn, /SentFileChips/);
assert.match(turn, /reveal/);
const chips = strip(readFileSync("src/components.tsx", "utf8"));
assert.match(chips, /sent-file-reveal/);
assert.match(chips, /revealPath/);
const viewer = strip(readFileSync("src/FileViewer.tsx", "utf8"));
assert.match(viewer, /docPreview/);
assert.match(viewer, /fv-page/);
const app = strip(readFileSync("src/App.tsx", "utf8"));
assert.match(app, /file-workbench/);
assert.match(app, /拖动调整右侧栏宽度/);
assert.match(app, /拖动调整预览宽度/);
assert.match(app, /SessionFiles/);
const files = strip(readFileSync("src/SessionFiles.tsx", "utf8"));
assert.match(files, /visibleTree/);
assert.match(files, /toggleDir/);
assert.match(files, /选择其他文件夹/);
assert.match(files, /aria-expanded/);
assert.match(files, /收起文件树/);
const appSrc = strip(readFileSync("src/App.tsx", "utf8"));
assert.match(appSrc, /展开文件树/);
assert.match(appSrc, /tree-closed/);
assert.doesNotMatch(files, /flattenTree/);
const tree = strip(readFileSync("src/session-files.ts", "utf8"));
assert.match(tree, /export function visibleTree/);
const main = strip(readFileSync("electron/main.ts", "utf8"));
assert.match(main, /cerebro:filetree/);
assert.match(main, /requested \|\| fallback/);
assert.match(main, /userPick/);
assert.match(main, /cerebro:doc-preview/);
const preview = readFileSync("electron/core/doc-preview.ts", "utf8");
for (const ext of ["odt", "rtf", "ods", "odp", "docm", "xlsm", "ppsx"]) {
  assert.match(preview, new RegExp(`"${ext}"`));
}

console.log("deliverables ok");
