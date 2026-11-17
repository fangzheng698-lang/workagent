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

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const turn = strip(readFileSync("src/TurnView.tsx", "utf8"));
assert.match(turn, /deliverablesFrom/);
assert.match(turn, /SentFileChips/);
assert.match(turn, /reveal/);
const chips = strip(readFileSync("src/components.tsx", "utf8"));
assert.match(chips, /sent-file-reveal/);
assert.match(chips, /revealPath/);
const viewer = strip(readFileSync("src/FileViewer.tsx", "utf8"));
assert.match(viewer, /docPreview/);
assert.match(viewer, /fv-page/);
const main = strip(readFileSync("electron/main.ts", "utf8"));
assert.match(main, /cerebro:doc-preview/);
const preview = readFileSync("electron/core/doc-preview.ts", "utf8");
for (const ext of ["odt", "rtf", "ods", "odp", "docm", "xlsm", "ppsx"]) {
  assert.match(preview, new RegExp(`"${ext}"`));
}

console.log("deliverables ok");
