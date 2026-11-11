/**
 * verify-memory-recall-curation —— 召回评分驱动清理排序的纯逻辑门禁。
 *
 * ## 验证什么（ADR-0003：纯逻辑走 esbuild 打包真跑）
 *
 * selectCurationItems 接入衰减引用得分（recallScores）后的排序契约：
 *
 *   1. 过期 + 低分（从未被检索命中）排最前 —— 双重信号最该先过目；
 *   2. 过期 + 高分（虽旧但常被命中）排最后 —— "pandoc 约定"这类
 *      旧但关键的事实不该顶在清理列表前面诱导用户删它；
 *   3. 无召回数据（recallScores 缺省 / 得分 null）退化为纯时间排序
 *      —— 评分是增益不是依赖，索引损坏时行为必须与旧版一致；
 *   4. recallScore 字段透传到 StaleItem（界面可展示）。
 *
 * 数据流对应：RecallIndex.evictionCandidates() → memoryCurationList()
 * → selectCurationItems(..., recallScores)。
 */

import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "verify-recall-curation-"));
const outFile = path.join(tmp, "memory-curation.mjs");
await build({
  entryPoints: ["electron/plugins/enterprise/memory/memory-curation.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: outFile,
  logLevel: "silent",
});
const mod = await import(`file://${outFile}`);

const NOW = new Date("2026-10-30T12:00:00+08:00");
/** 40 天前（stale）与 15 天前（aging）。 */
const daysAgoIso = (n) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

const FACTS = [
  { text: "旧但每天被检索命中的事实（pandoc 约定）", domain: "general", path: "/m/MEMORY.md" },
  { text: "旧且从未被检索过的事实", domain: "general", path: "/m/MEMORY.md" },
  { text: "新近过期且低引用的事实", domain: "general", path: "/m/MEMORY.md" },
];

function metaFor() {
  return {
    [__fp("旧但每天被检索命中的事实（pandoc 约定）")]: { firstAt: daysAgoIso(40), lastAt: daysAgoIso(40) },
    [__fp("旧且从未被检索过的事实")]: { firstAt: daysAgoIso(40), lastAt: daysAgoIso(40) },
    [__fp("新近过期且低引用的事实")]: { firstAt: daysAgoIso(15), lastAt: daysAgoIso(15) },
  };
}

// 与 memory-freshness.ts 相同的指纹函数（本门禁只关心键的唯一性）
import { createHash } from "node:crypto";
function __fp(text) {
  const norm = String(text ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

test("低分+过期排最前，高分+过期排最后", () => {
  // recallScores 的键与运行时一致：normalizeFact（pi-runtime 传入侧同键）
  const norm = (t) => String(t).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  const scores = new Map([
    [norm("旧但每天被检索命中的事实（pandoc 约定）"), 2.5],
    [norm("旧且从未被检索过的事实"), 0.02],
    [norm("新近过期且低引用的事实"), 0.05],
  ]);
  const items = mod.selectCurationItems(FACTS, metaFor(), __fp, NOW, scores);
  assert.equal(items.length, 3, "3 条全部 aging/stale");
  assert.equal(items[0].text, "旧且从未被检索过的事实", "0.02 分最该先过目");
  assert.equal(items[items.length - 1].text, "旧但每天被检索命中的事实（pandoc 约定）", "高分虽旧不该排前");
  // 分数透传
  assert.ok(items.every((it) => typeof it.recallScore === "number"), "recallScore 应透传");
});

test("无召回数据 → 纯时间排序（旧行为）", () => {
  const items = mod.selectCurationItems(FACTS, metaFor(), __fp, NOW);
  assert.equal(items[0].text, "旧但每天被检索命中的事实（pandoc 约定）", "40 天的最旧优先");
  assert.ok(items.every((it) => it.recallScore === null), "无数据时 recallScore=null");
});

test("null 分数（索引缺该条）按中性值排序，不冒充最差", () => {
  const norm = (t) => String(t).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  const scores = new Map([[norm("旧且从未被检索过的事实"), 0.02]]);
  const items = mod.selectCurationItems(FACTS, metaFor(), __fp, NOW, scores);
  assert.equal(items[0].text, "旧且从未被检索过的事实", "有低分数据的仍排最前");
  const nullItem = items.find((it) => it.recallScore === null);
  assert.ok(nullItem, "缺数据条目 recallScore=null");
  // 中性值 0.5：应排在 0.02 之后、2.5 之前（本组没有 2.5，验证不在最前即可）
  assert.notEqual(items[items.length - 1].text, "旧且从未被检索过的事实");
});

test("canAct 行为不受评分影响（唯一匹配才可操作）", () => {
  const items = mod.selectCurationItems(FACTS, metaFor(), __fp, NOW);
  assert.ok(items.every((it) => it.canAct === true), "三条均可唯一定位");
});

rmSync(tmp, { recursive: true, force: true });
console.log("\n全部通过");
