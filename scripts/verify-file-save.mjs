/**
 * 侧栏在线编辑的保存通道。
 *
 * 这里只做源码级接线检查：saveFile 是否存在、范围判定是否和只读预览同口径、
 * 冲突检测有没有、以及 IPC/preload/渲染层三处是否接上。
 * 真正的读写行为靠 e2e（真启动应用）验，不在这个脚本里假装跑通。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

const runtime = strip(read("electron/pi-runtime.ts"));
const main = strip(read("electron/main.ts"));
const preload = strip(read("electron/preload.ts"));
const bridge = strip(read("src/bridge.ts"));
const viewer = strip(read("src/FileViewer.tsx"));

test("保存走 runtime.saveFile，范围与只读预览同口径", () => {
  assert.match(runtime, /saveFile\(relPath: string, content: string/);
  const body = runtime.slice(runtime.indexOf("saveFile(relPath"), runtime.indexOf("private previewLinkedFile"));
  assert.match(body, /previewLinkedFile/);
  assert.match(body, /isUnder\(abs, ws\)/);
  /* 不允许出现绕过守卫的裸写：必须经过 abs 判定之后才写盘 */
  assert.ok(body.indexOf("isUnder(abs, ws)") < body.indexOf("writeFileSync"));
});

test("编辑期间文件被别人改过就拒写，不静默覆盖", () => {
  assert.match(runtime, /expectedText/);
  assert.match(runtime, /文件在编辑期间被改动过/);
});

test("二进制和大文件不给写", () => {
  const body = runtime.slice(runtime.indexOf("saveFile(relPath"), runtime.indexOf("private previewLinkedFile"));
  assert.match(body, /二进制/);
  assert.match(body, /512 \* 1024/);
});

test("IPC / preload / 渲染层三处接上同一个入口", () => {
  assert.match(main, /cerebro:file-save/);
  assert.match(main, /"saveFile", String\(payload\?\.path/);
  assert.match(preload, /fileSave:/);
  assert.match(preload, /cerebro:file-save/);
  assert.match(bridge, /fileSave\(payload/);
  assert.match(viewer, /window\.cerebro\?\.fileSave/);
});

test("编辑态只有文本文件，且未保存时拦关闭", () => {
  assert.match(viewer, /const canEdit = kind === "text"/);
  assert.match(viewer, /guardDirty/);
  assert.match(viewer, /function LineEditor/);
});
