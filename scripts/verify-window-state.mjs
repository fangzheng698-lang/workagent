// verify-window-state.mjs — 窗口状态持久化门禁
//
// 两层验证（ADR-0003 模板）：
//   1. 纯逻辑：esbuild 打包 electron/core/window-state.ts → 真跑几何/解析函数
//   2. 源码接线：stripComments 后断言 main.ts 真的接了 load/save 路径
//
// 不变量（对齐 WorkBuddy window-state.json 方案）：
//   - 无状态文件 / 旧版本状态 → 默认 1109x695 主屏居中（当前桌面正在用的尺寸）
//   - 有状态 → 原样恢复（位置 + 大小）；离屏 → 保大小、位置居中
//   - 最大化/全屏不持久化撑满尺寸（getNormalBounds）
//   - main.ts 不再写死 width:1440/height:920，也不再每次启动强制居中

import { build } from "esbuild";
import { rmSync } from "node:fs";
import assert from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";

const tmp = `/tmp/verify-window-state-${Date.now()}.mjs`;
await build({
  entryPoints: ["electron/core/window-state.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: tmp,
  logLevel: "silent",
});
const mod = await import(`file://${tmp}?t=${Date.now()}`);
rmSync(tmp, { force: true });

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const mainSrc = strip(readFileSync("electron/main.ts", "utf8"));

const PRIMARY = { x: 0, y: 0, width: 1440, height: 900 };
const displays = [
  { workArea: PRIMARY },
  { workArea: { x: 1440, y: 0, width: 1920, height: 1080 } }, // 第二块屏
];

await test("无状态文件 → 默认 1109x695 主屏居中（当前桌面尺寸）", async () => {
  const s = mod.resolveWindowState(null, displays, PRIMARY);
  assert.equal(s.bounds.width, 1109);
  assert.equal(s.bounds.height, 695);
  assert.equal(s.bounds.x, Math.round((1440 - 1109) / 2));
  assert.equal(s.bounds.y, Math.round((900 - 695) / 2));
  assert.equal(s.isMaximized, false);
  assert.equal(s.isFullScreen, false);
});

await test("无状态文件 + 屏够大 → 完整 1109x695", async () => {
  const big = { x: 0, y: 0, width: 1920, height: 1200 };
  const s = mod.resolveWindowState(null, [{ workArea: big }], big);
  assert.equal(s.bounds.width, 1109);
  assert.equal(s.bounds.height, 695);
  assert.equal(s.bounds.x, Math.round((1920 - 1109) / 2));
  assert.equal(s.bounds.y, Math.round((1200 - 695) / 2));
});

await test("有状态文件 → 原样恢复（大小 + 位置）", async () => {
  const saved = {
    version: 3,
    bounds: { x: 100, y: 80, width: 1100, height: 700 },
    isMaximized: false,
    isFullScreen: false,
  };
  const s = mod.resolveWindowState(JSON.stringify(saved), displays, PRIMARY);
  assert.deepEqual(s.bounds, saved.bounds);
});

await test("离屏 bounds → 保留大小，位置回主屏居中", async () => {
  const saved = {
    version: 3,
    bounds: { x: 9000, y: 9000, width: 1100, height: 700 }, // 拔掉第二屏后的残留
    isMaximized: false,
    isFullScreen: false,
  };
  const s = mod.resolveWindowState(JSON.stringify(saved), [{ workArea: PRIMARY }], PRIMARY);
  assert.equal(s.bounds.width, 1100);
  assert.equal(s.bounds.height, 700);
  assert.equal(s.bounds.x, Math.round((1440 - 1100) / 2));
  assert.equal(s.bounds.y, Math.round((900 - 700) / 2));
});

await test("损坏/旧版本状态文件 → 回默认", async () => {
  assert.equal(mod.parseWindowState("not json"), null);
  assert.equal(mod.parseWindowState("{}"), null);
  assert.equal(mod.parseWindowState(JSON.stringify({ version: 1, bounds: {} })), null);
  // v2 是改默认尺寸前的落盘。不升版本的话，旧 1440 会盖住新默认。
  assert.equal(
    mod.parseWindowState(JSON.stringify({
      version: 2,
      bounds: { x: 24, y: 133, width: 1109, height: 695 },
    })),
    null,
  );
  assert.equal(
    mod.parseWindowState(JSON.stringify({ version: 3, bounds: { x: 0, y: 0, width: -5, height: 700 } })),
    null,
  );
});

await test("extractWindowState：全屏标记跟窗口当前状态走，退出全屏必须能清掉", async () => {
  const bounds = { x: 10, y: 10, width: 1200, height: 800 };
  const base = {
    isDestroyed: () => false,
    getNormalBounds: () => bounds,
    isMaximized: () => false,
  };
  // 当前全屏 → 记 true（bounds 仍是 normal bounds，不存撑满尺寸）
  const fullscreen = mod.extractWindowState({ ...base, isFullScreen: () => true });
  assert.equal(fullscreen.isFullScreen, true);
  assert.equal(fullscreen.version, 3);
  assert.deepEqual(fullscreen.bounds, bounds);
  // 已退出全屏 → 必须写成 false。旧实现会因「上次是全屏」粘住 true，
  // 下次启动 ready-to-show 再 setFullScreen(true)，表现为关了再开永远全屏。
  const restored = mod.extractWindowState({ ...base, isFullScreen: () => false });
  assert.equal(restored.isFullScreen, false);
  assert.deepEqual(restored.bounds, bounds);
  // 销毁的窗口 → null（不写盘）
  assert.equal(mod.extractWindowState({ ...base, isFullScreen: () => true, isDestroyed: () => true }), null);
});

await test("main.ts 接线：读状态 + 存状态 + 不再写死默认尺寸", async () => {
  assert.ok(/window-state\.json/.test(mainSrc), "main.ts 应读写 window-state.json");
  assert.ok(/resolveWindowState\(/.test(mainSrc), "main.ts 应调用 resolveWindowState");
  assert.ok(/flushWindowStateSave/.test(mainSrc), "main.ts 应有 flushWindowStateSave");
  assert.ok(/scheduleWindowStateSave/.test(mainSrc), "main.ts 应有 debounce 保存");
  assert.ok(/"close", \(\) => flushWindowStateSave\(\)/.test(mainSrc), "close 时应同步保存");
  assert.ok(/clampWindowIntoWorkArea\(\)/.test(mainSrc), "ready-to-show 应走 clamp 而非强制居中");
  // 尺寸只从 window-state 来，main.ts 不写死任何一档
  assert.ok(!/width:\s*1440/.test(mainSrc), "main.ts 不应写死 width:1440");
  assert.ok(!/height:\s*920/.test(mainSrc), "main.ts 不应写死 height:920");
  assert.ok(!/width:\s*1109/.test(mainSrc), "main.ts 不应写死 width:1109");
  assert.ok(!/height:\s*695/.test(mainSrc), "main.ts 不应写死 height:695");
  // 不再在 ready-to-show 无条件强制居中
  assert.ok(!/ready-to-show[\s\S]{0,400}?placeOnVisibleDisplay\(\)/.test(mainSrc),
    "ready-to-show 不应再调用 placeOnVisibleDisplay（会冲掉记住的位置）");
});

await test("默认尺寸是当前桌面正在用的 1109x695", async () => {
  assert.equal(mod.DEFAULT_WINDOW_WIDTH, 1109);
  assert.equal(mod.DEFAULT_WINDOW_HEIGHT, 695);
  assert.equal(mod.WINDOW_STATE_VERSION, 3);
});
