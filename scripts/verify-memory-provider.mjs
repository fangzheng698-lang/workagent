/**
 * verify-memory-provider —— 语义召回插槽的契约门禁。
 *
 * ## 锁什么
 *
 * 插槽的价值在于"未来接 Mem0/Honcho 时核心链路一行不改"，前提是
 * 接缝的行为现在就被钉死。本门禁锁四条契约：
 *
 *   1. **fail-open**：provider 抛错 / 超时 / 返回垃圾 → 得到空数组，
 *      绝不把异常泄进主链路；
 *   2. **本地优先 + 归一化去重**：两边命中同一条事实只留本地版；
 *   3. **合并后截断**：limit 作用于合并结果，provider 命中不会被
 *      完全挤出；
 *   4. **插槽未启用 = 行为不变**：null provider 时合并函数根本不该
 *      被调用（由 pi-runtime 保证），这里验证合并函数对空输入恒空。
 *
 * 纯逻辑门禁：esbuild 打包真跑（AGENTS.md §7）。
 */

import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "verify-memprovider-"));
const outFile = path.join(tmp, "memory-provider.mjs");
await build({
  entryPoints: ["electron/plugins/enterprise/memory/memory-provider.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: outFile,
  logLevel: "silent",
});
const mod = await import(`file://${outFile}`);

const normalize = (t) => String(t ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");

test("recallViaProvider: provider 抛错 → 空数组（fail-open）", async () => {
  const bad = {
    name: "broken",
    recall: async () => {
      throw new Error("network down");
    },
  };
  const hits = await mod.recallViaProvider(bad, "auth bug");
  assert.deepEqual(hits, [], "异常必须被吞成空数组");
});

test("recallViaProvider: 超时 → 空数组", async () => {
  const slow = {
    name: "slow",
    recall: () => new Promise((resolve) => setTimeout(() => resolve([{ text: "太晚了", score: 1, provider: "slow" }]), 5000)),
  };
  const t0 = Date.now();
  const hits = await mod.recallViaProvider(slow, "q", { timeoutMs: 50 });
  const elapsed = Date.now() - t0;
  assert.deepEqual(hits, [], "超时应返回空");
  assert.ok(elapsed < 1000, `应在超时点返回（实际 ${elapsed}ms）`);
});

test("recallViaProvider: 正常 provider 透传结果", async () => {
  const ok = {
    name: "mem0",
    recall: async () => [{ text: "语义命中", score: 0.9, provider: "mem0" }],
  };
  const hits = await mod.recallViaProvider(ok, "q");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].provider, "mem0");
});

test("mergeProviderFacts: 归一化去重留本地版 + 分块保序", () => {
  const local = [{ text: "auth bug 修复方式是续租", score: -0.5 }];
  const providerHits = [
    { text: "Auth bug 修复方式是续租。", score: 0.99, provider: "mem0" }, // 同一条，标点差异
    { text: "supervisor 心跳每 30 秒续租", score: 0.8, provider: "mem0" },
  ];
  const merged = mod.mergeProviderFacts(local, providerHits, normalize, 10);
  assert.equal(merged.length, 2, "去重后 2 条");
  // 契约是分块保序（本地块在前，provider 块在后），不是分数混排 ——
  // bm25（负值越小越相关）与语义相似度（0~1 越大越相关）没有公共标尺。
  assert.equal(merged[0].origin, "local", "本地块在前");
  assert.equal(merged[0].text, "auth bug 修复方式是续租", "同一条事实保留本地原文");
  assert.equal(merged[1].origin, "provider", "provider 块在后");
  assert.equal(merged[1].provider, "mem0", "provider 条目带来源");
});

test("mergeProviderFacts: 合并后截断，provider 不被完全挤出", () => {
  const local = [
    { text: "本地一", score: -1 },
    { text: "本地二", score: -2 },
  ];
  const providerHits = [{ text: "高分语义命中", score: 0.99, provider: "mem0" }];
  const merged = mod.mergeProviderFacts(local, providerHits, normalize, 2);
  assert.equal(merged.length, 2, "limit=2 截断");
  assert.ok(merged.some((m) => m.origin === "provider"), "provider 命中进入最终列表");
  assert.equal(merged[0].origin, "local", "本地块整体在前");
});

test("mergeProviderFacts: 空输入恒空、垃圾输入过滤", () => {
  assert.deepEqual(mod.mergeProviderFacts([], [], normalize, 8), []);
  const garbage = mod.mergeProviderFacts(
    [{ text: "   ", score: 1 }, null],
    [{ text: "", score: 1, provider: "x" }, null],
    normalize,
    8,
  );
  assert.deepEqual(garbage, [], "空白/垃圾条目全部过滤");
});

rmSync(tmp, { recursive: true, force: true });
console.log("\n全部通过");
