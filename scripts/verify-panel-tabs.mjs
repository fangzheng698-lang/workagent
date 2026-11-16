/**
 * 右侧栏标签：常驻两页，其余按需打开。
 * 预览没有页面时必须拒绝，不能开出一个空标签。
 */
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import assert from "node:assert";

const tmp = `/tmp/verify-panel-tabs-${Date.now()}.mjs`;
await build({
  entryPoints: ["src/panel-tabs.ts"],
  bundle: true, format: "esm", outfile: tmp, logLevel: "silent",
});
const mod = await import(`file://${tmp}?t=${Date.now()}`);
rmSync(tmp, { force: true });

assert.deepEqual(mod.PINNED_PANELS, ["conv", "expert"]);
const blocked = mod.openExtra([], "preview", { previewReady: false });
assert.equal(blocked.error, "还没有可预览的页面");
assert.deepEqual(blocked.open, []);

const opened = mod.openExtra([], "file");
assert.deepEqual(opened.open, ["file"]);
assert.equal(opened.active, "file");
const again = mod.openExtra(opened.open, "file");
assert.equal(again.open.length, 1);

const closed = mod.closeExtra(["file", "browser"], "file", "file");
assert.deepEqual(closed.open, ["browser"]);
assert.equal(closed.active, "conv");

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const app = strip(readFileSync("src/App.tsx", "utf8"));
assert.doesNotMatch(app, /browser-aside/);
assert.doesNotMatch(app, /<Globe /);
assert.match(app, /onOpenFile=\{openFileInPanel\}/);
assert.match(app, /PanelTabs/);
const menu = strip(readFileSync("src/PanelTabs.tsx", "utf8"));
assert.match(menu, /还没有可预览的页面/);
assert.match(menu, /最大化预览/);
assert.match(menu, /还原预览/);
assert.match(readFileSync("src/panel-tabs.ts", "utf8"), /终端/);
assert.match(readFileSync("src/panel-tabs.ts", "utf8"), /变更/);
assert.match(readFileSync("electron/main.ts", "utf8"), /cerebro:panel-terminal:start/);
assert.match(readFileSync("electron/main.ts", "utf8"), /cerebro:open-preview-window/);

console.log("panel-tabs ok");
