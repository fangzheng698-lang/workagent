#!/usr/bin/env node
/**
 * 统计真实会话里的压缩情况。
 *
 * ## 回答什么问题
 *
 * "压缩是不是太频繁""阈值该不该调"—— 这两个问题以前只能靠感觉，
 * 现在有了净收益度量，但**历史数据里没有净收益文件**（功能刚做）。
 * 所以这个脚本换一条路：直接读会话文件与 trace，能算多少算多少，
 * **算不出来的明确标注**，不假装有数据。
 *
 * ## 为什么必须区分"成功"与"失败"
 *
 * 实测发现本机 trace 里的压缩记录大量是 `? → ? tok`，而那些会话的
 * session 文件里没有 compaction 条目 —— 它们是**失败的压缩**。
 * 把失败算进"压缩频次"会得出完全错误的结论（"压了 30 次"其实一次没成）。
 *
 * 所以统计把三者分开：
 *   · 成功（session 里有 compaction 条目）
 *   · 失败（trace 有记录、但无条目；本机主因是网关拒摘要）
 *   · 无记录（只有 trace 的 `? → ?`，无法判断，归入失败）
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.join(os.homedir(), "CerebroWorkspace");

/** 读 jsonl，逐行解析（坏行跳过）。 */
function readJsonl(file) {
  const out = [];
  let raw;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return out;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 坏行不影响整体统计 */
    }
  }
  return out;
}

/** 列出所有会话目录。 */
function listConversations() {
  const out = [];
  let tenants = [];
  try {
    tenants = fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return out;
  }
  for (const tenant of tenants) {
    const convRoot = path.join(ROOT, tenant, "_conversations");
    let convs = [];
    try {
      if (!fs.statSync(convRoot).isDirectory()) continue;
      convs = fs.readdirSync(convRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue;
    }
    for (const conv of convs) {
      out.push({ tenant, conv, dir: path.join(convRoot, conv, ".cerebro") });
    }
  }
  return out;
}

const conversations = listConversations();

let sessionFiles = 0;
let compactionEntries = 0; // 成功的压缩（session 里有条目）
let traceCompactionLines = 0;
let failureLike = 0; // trace 有但 session 无条目
let withTokens = 0;
let withoutTokens = 0;
const reasons = {};
const entryDetails = [];
const failureSamples = [];

for (const c of conversations) {
  /* ── session 文件里的 compaction 条目 = 成功压缩 ── */
  const sdir = path.join(c.dir, "sessions");
  let files = [];
  try {
    files = fs.readdirSync(sdir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    files = [];
  }
  let convHadEntry = false;
  for (const f of files) {
    sessionFiles += 1;
    for (const r of readJsonl(path.join(sdir, f))) {
      if (r?.type !== "compaction") continue;
      convHadEntry = true;
      compactionEntries += 1;
      const before = typeof r.tokensBefore === "number" ? r.tokensBefore : null;
      const usage = r.usage ?? null;
      const summary = typeof r.summary === "string" ? r.summary : "";
      const details = r.details ?? {};
      entryDetails.push({
        tenant: c.tenant,
        conv: c.conv,
        before,
        summaryChars: summary.length,
        usageInput: usage?.input ?? null,
        usageOutput: usage?.output ?? null,
        readFiles: Array.isArray(details.readFiles) ? details.readFiles.length : 0,
        modifiedFiles: Array.isArray(details.modifiedFiles) ? details.modifiedFiles.length : 0,
      });
      if (before !== null) withTokens += 1;
      else withoutTokens += 1;
    }
  }

  /* ── trace 里的压缩记录 ── */
  const trace = path.join(c.dir, "trace.jsonl");
  const traceLines = readJsonl(trace).filter((r) => r?.type === "compaction");
  traceCompactionLines += traceLines.length;
  if (traceLines.length > 0 && !convHadEntry) {
    /* trace 说压缩过，但 session 里没有条目 → 失败 */
    failureLike += traceLines.length;
    for (const r of traceLines) {
      const msg = String(r.message ?? "");
      const m = /（([^）]*)）/.exec(msg);
      if (m) reasons[m[1]] = (reasons[m[1]] ?? 0) + 1;
      if (failureSamples.length < 3) failureSamples.push({ tenant: c.tenant, conv: c.conv, message: msg });
    }
  }
}

/* ── 输出 ── */
const pct = (n, d) => (d === 0 ? "—" : `${((n / d) * 100).toFixed(1)}%`);

console.log("═══ 真实会话压缩统计 ═══\n");
console.log(`租户 / 会话      ${new Set(conversations.map((c) => c.tenant)).size} 个租户，${conversations.length} 个会话`);
console.log(`session 文件     ${sessionFiles} 个`);
console.log("");
console.log(`✅ 成功压缩      ${compactionEntries} 次（session 里有 compaction 条目）`);
console.log(`❌ 失败压缩      ${failureLike} 次（trace 有记录但无条目，多为网关拒摘要）`);
console.log(`   trace 记录合计 ${traceCompactionLines} 条`);
console.log("");

if (compactionEntries === 0) {
  console.log("结论：**没有任何一次成功的压缩**。");
  console.log("");
  console.log("  这不是「压缩太频繁」或「阈值偏高」的问题 —— 连一次都没成功。");
  console.log("  主因是网关对摘要请求一律 502（见 commit d1e28b0），");
  console.log("  所以净收益度量目前**没有真实样本**，趋势判断无法成立。");
  console.log("");
  console.log("  要拿到真实数据，需要摘要请求能成功：");
  console.log("  · mock 网关（门禁用的那条路）能跑通链路，但 usage 不可信；");
  console.log("  · 真实网关恢复后，压缩成功才会产生净收益记录。");
} else {
  const scanned = entryDetails.filter((x) => x.before !== null);
  const avgBefore = scanned.length ? Math.round(scanned.reduce((s, x) => s + x.before, 0) / scanned.length) : null;
  const avgSummary = Math.round(entryDetails.reduce((s, x) => s + x.summaryChars, 0) / entryDetails.length);
  const withUsage = entryDetails.filter((x) => x.usageInput !== null);
  const avgUsageIn = withUsage.length
    ? Math.round(withUsage.reduce((s, x) => s + x.usageInput, 0) / withUsage.length)
    : null;

  console.log(`平均压缩前 token  ${avgBefore === null ? "未知" : avgBefore.toLocaleString()}`);
  console.log(`平均摘要长度      ${avgSummary} 字符`);
  console.log(`摘要 usage        ${withUsage.length}/${entryDetails.length} 条有记录${avgUsageIn !== null ? `，平均输入 ${avgUsageIn.toLocaleString()} tok` : ""}`);
  console.log(`带有 tokensBefore 的条目 ${withTokens}/${compactionEntries}（${pct(withTokens, compactionEntries)}）`);
  console.log("");
  if (withTokens < compactionEntries) {
    console.log("⚠️ 部分条目缺 tokensBefore —— 无法算腾出量，这些不计入趋势。");
  }
}

if (Object.keys(reasons).length > 0) {
  console.log("\n失败记录的原因分布：");
  for (const [k, v] of Object.entries(reasons).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k}: ${v} 次`);
  }
}

if (failureSamples.length > 0) {
  console.log("\n失败样例：");
  for (const s of failureSamples) {
    console.log(`  ${s.tenant}/${s.conv}: ${s.message}`);
  }
}

console.log("\n提示：净收益历史文件（compaction-payoff.json）在功能上线后的会话里才会出现。");
