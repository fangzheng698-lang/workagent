/**
 * 展示密度门禁（transcriptDisplayMode：flat / command-first / fully-folded）+ thinking 开关。
 *
 * ## 为什么单独一个脚本而不并进 verify-turn.mjs
 *
 * verify-turn.mjs 是共享文件（多会话并行改同一仓库）。密度逻辑自成
 * 一体，独立脚本避免和别人抢同一个文件的 diff，也避免把我的断言和
 * 别人的断言混在同一个失败计数里。
 *
 * ## 守的规则（对齐差距分析 P0-4）
 *
 * 1. 默认 fully-folded（一轮很长时先把答案露出来最重要）
 * 2. 三档都恰好一个外层折叠体，差别只在内层怎么组织
 * 3. **顺序不变量**：任何一档的输出顺序必须 == 输入顺序（聚合不改变先后）
 * 4. flat 完全平铺、不聚合；fully-folded 把连续 edit/write 聚合成组；
 *    command-first 把 shell 命令提到外层单独成行、其余仍聚合
 * 5. 脏值（手改配置/旧版本遗留）归一回默认，不崩
 * 6. 归一在渲染期做（脏值下次重绘即正常），不在存储期
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
  try {
    fn();
    console.log(`✅ ${label}`);
  } catch (e) {
    console.log(`❌ ${label}\n   ${e.message}`);
    fails++;
  }
};

const esbuildBin = fs
  .readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) {
  console.log("❌ 找不到 esbuild 平台二进制");
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-density-"));
const build = (entry, name) => {
  const out = path.join(tmpDir, name);
  execFileSync(esbuildBin, [
    path.resolve(entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
  ], { stdio: "pipe" });
  return out;
};

const d = await import(pathToFileURL(build("src/density.ts", "density.mjs")).href);
const {
  DEFAULT_DENSITY, DENSITY_META, normalizeDensity, usesInnerGroups,
  liftsCommands, isRunTool, shouldDetach, planDensityGroups,
} = d;

/* ══════════════ ① 默认值与不变量 ══════════════ */

check("★ DEFAULT_DENSITY 为 fully-folded（差距分析 P0-4 要求）", () => {
  assert.equal(DEFAULT_DENSITY, "fully-folded");
});

check("DENSITY_META 恰好三种，id 与类型一致", () => {
  assert.deepEqual(DENSITY_META.map((m) => m.id), ["fully-folded", "command-first", "flat"]);
  for (const m of DENSITY_META) assert.ok(m.label && m.hint, `${m.id} 需有 label 与 hint`);
});

/* ══════════════ ② normalizeDensity：脏值归一 ══════════════ */

check("normalizeDensity：合法值原样返回", () => {
  for (const v of ["flat", "command-first", "fully-folded"]) {
    assert.equal(normalizeDensity(v), v);
  }
});

check("★ normalizeDensity：脏值/旧版本遗留回退默认，不崩", () => {
  for (const junk of [undefined, null, 42, "", "keepCommandsExpanded", true, { x: 1 }]) {
    assert.equal(normalizeDensity(junk), DEFAULT_DENSITY, `脏值 ${JSON.stringify(junk)} 应回退默认`);
  }
});

/* ══════════════ ③ 档位判定函数 ══════════════ */

check("usesInnerGroups：仅 flat 不分组", () => {
  assert.equal(usesInnerGroups("flat"), false);
  assert.equal(usesInnerGroups("command-first"), true);
  assert.equal(usesInnerGroups("fully-folded"), true);
});

check("liftsCommands：仅 command-first 提命令", () => {
  assert.equal(liftsCommands("command-first"), true);
  assert.equal(liftsCommands("flat"), false);
  assert.equal(liftsCommands("fully-folded"), false);
});

check("isRunTool：bash/powershell/shell 算命令", () => {
  for (const t of ["bash", "powershell", "shell"]) assert.equal(isRunTool(t), true);
  assert.equal(isRunTool("edit"), false);
  assert.equal(isRunTool("read"), false);
});

check("shouldDetach：仅 command-first 下的命令脱离", () => {
  assert.equal(shouldDetach("command-first", "bash"), true);
  assert.equal(shouldDetach("command-first", "edit"), false);
  assert.equal(shouldDetach("fully-folded", "bash"), false);
  assert.equal(shouldDetach("flat", "bash"), false);
});

/* ══════════════ ④ planDensityGroups：三档行为 ══════════════ */

const mk = (id, kind, tool) => ({ id, kind, ...(tool ? { call: { tool } } : {}) });
const body = [
  mk("t1", "thinking"),
  mk("e1", "tool", "edit"),
  mk("e2", "tool", "edit"),
  mk("b1", "tool", "bash"),
  mk("w1", "tool", "write"),
  mk("w2", "tool", "write"),
  mk("r1", "tool", "read"),
];
const ORDER = body.map((b) => b.id);
const flatIds = (items) => items.flatMap((it) =>
  it.kind === "edit-group" ? it.group.map((b) => b.id) : [it.block.id]);

check("★ flat：完全平铺、不聚合、顺序保持", () => {
  const items = planDensityGroups(body, "flat");
  assert.equal(items.length, 7, "flat 不应聚合");
  assert.ok(items.every((it) => it.kind === "single"), "flat 全是 single");
  assert.deepEqual(flatIds(items), ORDER, "顺序必须与输入一致");
});

check("★ fully-folded：连续 edit/write 聚合成组，命令留在组内，顺序保持", () => {
  const items = planDensityGroups(body, "fully-folded");
  /* t1, [e1,e2], b1, [w1,w2], r1 → 5 项 */
  assert.equal(items.length, 5);
  assert.equal(items[0].kind, "single");
  assert.equal(items[0].block.id, "t1");
  assert.equal(items[1].kind, "edit-group");
  assert.deepEqual(items[1].group.map((b) => b.id), ["e1", "e2"]);
  assert.equal(items[2].kind, "single");
  assert.equal(items[2].block.id, "b1");
  assert.equal(items[3].kind, "edit-group");
  assert.deepEqual(items[3].group.map((b) => b.id), ["w1", "w2"]);
  assert.equal(items[4].kind, "single");
  assert.equal(items[4].block.id, "r1");
  assert.deepEqual(flatIds(items), ORDER, "顺序必须与输入一致");
});

check("★ command-first：命令脱离外层、其余聚合，顺序保持", () => {
  const items = planDensityGroups(body, "command-first");
  /* t1, [e1,e2], b1(脱离), [w1,w2], r1 → 5 项 */
  assert.equal(items.length, 5);
  assert.equal(items[0].kind, "single");
  assert.equal(items[0].block.id, "t1");
  assert.equal(items[1].kind, "edit-group");
  assert.deepEqual(items[1].group.map((b) => b.id), ["e1", "e2"]);
  assert.equal(items[2].kind, "detached-run");
  assert.equal(items[2].block.id, "b1");
  assert.equal(items[3].kind, "edit-group");
  assert.deepEqual(items[3].group.map((b) => b.id), ["w1", "w2"]);
  assert.equal(items[4].kind, "single");
  assert.equal(items[4].block.id, "r1");
  assert.deepEqual(flatIds(items), ORDER, "顺序必须与输入一致");
});

check("command-first 下非命令工具不被误脱离", () => {
  const items = planDensityGroups(body, "command-first");
  const detached = items.filter((it) => it.kind === "detached-run").map((it) => it.block.id);
  assert.deepEqual(detached, ["b1"], "只有 bash 应脱离");
});

check("脏密度值经归一后仍给出合法计划（不崩）", () => {
  const items = planDensityGroups(body, "not-a-mode");
  assert.ok(Array.isArray(items) && items.length > 0);
  assert.deepEqual(flatIds(items), ORDER);
});

/* ══════════════ ⑤ 源码级接线 ══════════════ */

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "");
const turnSrc = strip(fs.readFileSync(path.resolve("src/TurnView.tsx"), "utf8"));
const chatSrc = strip(fs.readFileSync(path.resolve("src/pages/ChatPage.tsx"), "utf8"));
const setSrc = strip(fs.readFileSync(path.resolve("src/pages/SettingsPage.tsx"), "utf8"));
const rtSrc = strip(fs.readFileSync(path.resolve("src/usePiRuntime.ts"), "utf8"));

check("TurnView 真的用 planDensityGroups 排过程体", () => {
  assert.ok(/planDensityGroups\(turn\.body, mode\)/.test(turnSrc), "渲染层必须消费密度计划");
});

check("ChatPage 把 density 传给 TurnView", () => {
  assert.ok(/density=\{rt\.density\}/.test(chatSrc), "ChatPage 必须下发当前密度");
});

check("★ 设置页有密度切换 UI（DENSITY_META + rt.setDensity）", () => {
  assert.ok(/DENSITY_META/.test(setSrc), "应展示三档元数据");
  assert.ok(/rt\.setDensity/.test(setSrc), "切换必须调用 setDensity（落盘持久化）");
});

check("★ usePiRuntime 暴露 density/setDensity 与 showThinking/setShowThinking，且密度落 ui.density", () => {
  assert.ok(/density, setDensity/.test(rtSrc), "运行时需暴露密度状态");
  assert.ok(/showThinking, setShowThinking/.test(rtSrc), "运行时需暴露 thinking 开关");
  assert.ok(/ui:\s*\{[\s\S]*?density:/.test(rtSrc), "密度必须持久化进 settings.ui.density");
});

check("★ showThinking 默认开（差距分析：桌面版过程可见，默认藏起来等于藏能力）", () => {
  assert.ok(/const \[showThinking, setShowThinking\] = useState\(true\)/.test(rtSrc), "默认应为 true");
});

/* ── 汇总 ── */
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(fails === 0 ? "\n展示密度门禁全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
