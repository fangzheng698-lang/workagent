/**
 * 用真实会话验证 L1 修剪能省多少。
 *
 * 用法：
 *   node scripts/analyze-prune.mjs            # 全部会话
 *   node scripts/analyze-prune.mjs <路径>     # 单个会话
 *
 * ## 为什么先离线跑一遍
 *
 * 修剪看起来总是"省点东西"，但省得够不够多、会不会误伤，必须先用真实
 * 数据看。如果真实会话里可清理的量只有几百 token，那么接入运行时带来的
 * 复杂度（缓存判据、竞态、可观测）就完全不值得。
 *
 * 这个脚本不改任何东西，只统计。
 */
import * as fs from "node:fs";
import * as path from "node:path";

const WS = process.env.CEREBRO_WORKSPACE || "/Users/qz/CerebroWorkspace";
const { pruneMessages, estimateTokensFromChars, DEFAULT_PRUNE_OPTIONS } = await import(
  "../dist-electron/cerebro/session-prune.js"
);

function loadMessages(fp) {
  const out = [];
  for (const line of fs.readFileSync(fp, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r?.type !== "message") continue;
    const m = r.message ?? r;
    if (m?.role) out.push(m);
  }
  return out;
}

function listSessions() {
  const out = [];
  for (const tenant of fs.readdirSync(WS)) {
    const convRoot = path.join(WS, tenant, "_conversations");
    if (!fs.existsSync(convRoot)) continue;
    for (const conv of fs.readdirSync(convRoot)) {
      const sdir = path.join(convRoot, conv, ".cerebro", "sessions");
      if (!fs.existsSync(sdir)) continue;
      for (const fn of fs.readdirSync(sdir)) {
        if (fn.endsWith(".jsonl")) out.push(path.join(sdir, fn));
      }
    }
  }
  return out;
}

const target = process.argv[2];
const files = target ? [target] : listSessions();

console.log("═".repeat(74));
console.log(`L1 修剪收益分析（keepRecent=${DEFAULT_PRUNE_OPTIONS.keepRecent}, maxChars=${DEFAULT_PRUNE_OPTIONS.maxCharsPerResult}）`);
console.log("═".repeat(74));
console.log(`会话数: ${files.length}\n`);

let totalBefore = 0;
let totalSaved = 0;
let sessionsWithGain = 0;
const rows = [];

for (const fp of files) {
  let msgs;
  try {
    msgs = loadMessages(fp);
  } catch {
    continue;
  }
  if (!msgs.length) continue;

  const r = pruneMessages(msgs, DEFAULT_PRUNE_OPTIONS);
  const beforeTok = estimateTokensFromChars(r.beforeChars);
  const savedTok = estimateTokensFromChars(r.savedChars);
  totalBefore += beforeTok;
  totalSaved += savedTok;
  if (r.changed) sessionsWithGain += 1;
  rows.push({ fp, beforeTok, savedTok, cleared: r.cleared, soft: r.softTrimmed, thinking: r.thinkingSeen });
}

rows.sort((a, b) => b.savedTok - a.savedTok);

console.log("可清理量最大的 8 个会话：");
console.log("  节省tok   原tok   清空  软修剪  thinking      会话");
for (const r of rows.slice(0, 8)) {
  const name = r.fp.replace(WS + "/", "").split("/").slice(0, 3).join("/");
  console.log(
    `  ${String(r.savedTok).padStart(7)}  ${String(r.beforeTok).padStart(7)}  ` +
      `${String(r.cleared).padStart(5)}  ${String(r.soft).padStart(6)}  ` +
      `${String(r.thinking).padStart(8)}  ${name}`,
  );
}

const pct = totalBefore > 0 ? (totalSaved / totalBefore) * 100 : 0;
console.log("\n" + "─".repeat(74));
console.log("汇总");
console.log("─".repeat(74));
console.log(`  全部会话的工具结果+thinking 合计: ${totalBefore.toLocaleString()} tok`);
console.log(`  L1 可省:                          ${totalSaved.toLocaleString()} tok  (${pct.toFixed(1)}%)`);
console.log(`  有收益的会话:                     ${sessionsWithGain} / ${rows.length}`);
console.log("");

/* 与真实缓存对比：这是关键判断 */
console.log("─".repeat(74));
console.log("与缓存成本对比（决定「修剪是否值得」）");
console.log("─".repeat(74));
console.log("  实测：492 条消息里 477 条 cacheRead > 0，单次 cacheRead 常达 1.2万~1.4万 tok。");
const typical = 13_000;
console.log(`  取典型命中量 ${typical.toLocaleString()} tok → 打破缓存成本需省 ≥ ${Math.ceil(typical * 1.5).toLocaleString()} tok。`);
const qualifying = rows.filter((r) => r.savedTok >= typical * 1.5);
console.log(`  满足该门槛的会话: ${qualifying.length} / ${rows.length}`);
if (qualifying.length > 0) {
  console.log("\n  这些会话修剪是净赚的：");
  for (const r of qualifying.slice(0, 5)) {
    const name = r.fp.replace(WS + "/", "").split("/").slice(0, 3).join("/");
    console.log(`    ${r.savedTok.toLocaleString().padStart(7)} tok  ${name}`);
  }
} else {
  console.log("  ⚠️ 没有任何会话满足门槛 —— 说明「一律修剪」会亏，必须靠缓存过期判据。");
}
