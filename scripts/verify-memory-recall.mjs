/**
 * verify-memory-recall —— 召回评测基线门禁。
 *
 * ## 门禁即契约（ADR-0003）
 *
 * 这是上一轮讨论里"召回评测基线"的落地：注入事实 → 用**改述查询**
 * （不是原话）检索 → 断言命中率。没有这个门禁，写入/淘汰/检索的
 * 任何调参都无法验证。
 *
 * ## 评测集设计
 *
 *   · 措辞改述：查询词 ≠ 存储措辞（旧 searchHistory 的子串 grep 会挂）；
 *   · 中文时间锚定：「上周」→ 日期过滤；
 *   · 噪声抵抗：查询里的「那个/怎么」不得把结果稀释成空；
 *   · 引号转义：查询含 FTS 保留字符不得抛错；
 *   · 空产出短路：无检索词的查询返回空而不是全库。
 *
 * 纯逻辑门禁：esbuild 打包 memory-recall.ts 后 import 真跑（AGENTS.md §7）。
 */

import { build } from "esbuild";
import { writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "verify-memrecall-"));
const outFile = path.join(tmp, "memory-recall.mjs");
await build({
  entryPoints: ["electron/plugins/enterprise/memory/memory-recall.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: outFile,
  logLevel: "silent",
  external: ["node:sqlite"],
});
const mod = await import(`file://${outFile}`);

/* ─────────── 评测集：20 条事实（中文为主） ─────────── */

const FACTS = [
  "构建命令为 cd web && npm run build",
  "前端产物输出到 dist2 目录，不是 dist",
  "Vite 清空 dist 前需设置 CODEBUDDY_SAFE_DELETE_ENABLED=0",
  "Pandoc 导出 docx 时 reference.docx 会覆盖纸张设置",
  "认证中间件 401 的根因是 lease 过期后静默失败",
  "auth bug 修复方式：supervisor 心跳每 30 秒续租一次",
  "Sandbox gRPC 镜像使用 cerebro-scanner，白名单表 tenant_scan_scopes",
  "Docker 清理只用 image prune -f，绝不用 prune -a",
  "Docker pull 挂起时改用 daemon HTTP API curl unix-socket",
  "Electron 启动必须 env -u ELECTRON_RUN_AS_NODE",
  "preload 必须是 CommonJS，fix-preload.mjs 负责改名 .cjs",
  "多会话并行时只 add 自己改的文件，绝不 git add -A",
  "推送约定：只推 codeup，不推 github",
  "用户偏好结论先行的沟通格式",
  "FTS5 trigram 分词器支持中文，unicode61 不行",
  "BM25 排序值越小相关性越高",
  "引用计数淘汰需要宽限期防止冷启动饿死",
  "衰减公式 score = sum(hit * 0.5^(age/halfLife))",
  "WinFormData 平台订单导出走 oracle 网关",
  "供应商对账单每月 5 号前提交财务系统",
];

function factFile() {
  return ["# 项目记忆", "", ...FACTS.map((f) => `- ${f}`), ""].join("\n");
}

/** 评测查询：改述 + 期望命中的事实下标。改述 = 部分词重叠（现实场景的常态）。 */
const EVAL_CASES = [
  { q: "上周那个 auth bug 是怎么修的", expect: [4, 5], time: true },
  { q: "前端怎么打包构建", expect: [0, 1] },
  { q: "docker 清理注意事项", expect: [7, 8] },
  { q: "启动 electron 需要的环境变量", expect: [9, 10] },
  { q: "git 提交纪律", expect: [11, 12] },
  { q: "中文搜索分词", expect: [14] },
  { q: "记忆淘汰机制", expect: [16] },
  { q: "对账单什么时候交", expect: [19] },
];

/**
 * 能力边界用例：措辞与存储**完全**无重叠的查询，词法召回（FTS5）
 * 找不到是预期行为 —— 这是"模糊联想"的活，属于未来 provider 插槽。
 * 门禁把它钉在这里，防止未来有人误把语义召回的责任算到 FTS 头上。
 */
const OUT_OF_SCOPE_CASE = { q: "页面样式美化", text: "供应商对账单每月 5 号前提交财务系统" };

test("parseRecallQuery: 时间解析与停用词", () => {
  const now = new Date("2026-10-30T12:00:00+08:00");
  const p1 = mod.parseRecallQuery("上周那个 auth bug 是怎么修的", now);
  assert.ok(p1.hadTime, "应解析出时间");
  assert.ok(p1.sinceMs < now.getTime(), "sinceMs 应在过去");
  assert.ok(!p1.terms.includes("那个"), "停用词应剔除");
  assert.ok(p1.terms.some((t) => /auth|bug|修/.test(t)), `应保留实义词: ${p1.terms}`);

  const p2 = mod.parseRecallQuery("3 天前的事", now);
  assert.ok(p2.hadTime && p2.sinceMs != null, "N 天前应解析");

  const p3 = mod.parseRecallQuery("前端构建", now);
  assert.equal(p3.hadTime, false, "无时间词不应有时间");
  assert.ok(p3.terms.includes("前端构建") || p3.terms.length >= 1);
});

test("parseRecallQuery: 空产出短路", () => {
  assert.deepEqual(mod.parseRecallQuery("").terms, []);
  assert.deepEqual(mod.parseRecallQuery("那个 这个 的").terms, [], "纯停用词 → 空检索词");
});

test("评测基线：改述查询命中率 8/8", () => {
  const idx = new mod.RecallIndex(path.join(tmp, "mem1"));
  const stats = idx.ensureFresh(
    [{ file: "MEMORY.md", domain: "general" }],
    [],
    (f) => (f === "MEMORY.md" ? factFile() : ""),
  );
  assert.equal(stats.facts, FACTS.length, "20 条事实全部入索引");

  let hits = 0;
  const misses = [];
  for (const c of EVAL_CASES) {
    const got = idx.searchFacts(c.q, 8);
    const texts = got.map((h) => h.text);
    const ok = c.expect.some((i) => texts.includes(FACTS[i]));
    if (ok) hits += 1;
    else misses.push({ q: c.q, top: texts.slice(0, 3) });
  }
  assert.equal(hits, EVAL_CASES.length, `改述查询应全部命中；未命中: ${JSON.stringify(misses)}`);
  idx.close();
});

test("能力边界：完全不同措辞的查询不命中（词法召回边界）", () => {
  const idx = new mod.RecallIndex(path.join(tmp, "mem1b"));
  idx.ensureFresh([{ file: "MEMORY.md", domain: "general" }], [], () => factFile());
  const got = idx.searchFacts(OUT_OF_SCOPE_CASE.q, 8);
  assert.ok(
    !got.some((h) => h.text === OUT_OF_SCOPE_CASE.text),
    "语义无关的查询不应命中 —— 模糊联想属 provider 插槽职责",
  );
  idx.close();
});

test("时间锚定过滤：旧事实被排除", () => {
  const idx = new mod.RecallIndex(path.join(tmp, "mem2"));
  idx.ensureFresh([{ file: "MEMORY.md", domain: "general" }], [], () => factFile());
  // 直接改 first_seen_at：一条 60 天前，一条刚刚
  const db = idx["open"]();
  db.prepare("UPDATE facts SET first_seen_at = ? WHERE text LIKE ?").run(
    Date.now() - 60 * 86_400_000, "%供应商对账单%",
  );
  const hits = idx.searchFacts("上个月对账单", 8);
  assert.ok(!hits.some((h) => h.text.includes("供应商对账单")), "60 天前的事实在上个月窗口外应被过滤");
  const hits2 = idx.searchFacts("对账单", 8);
  assert.ok(hits2.some((h) => h.text.includes("供应商对账单")), "无时间过滤时应命中");
  idx.close();
});

test("日记检索：跨文件 + 中文", () => {
  const idx = new mod.RecallIndex(path.join(tmp, "mem3"));
  const diaryA = ["## 14:20 认证中间件排查", "- 回复：定位到 lease 过期导致 401，修复方式是续租", ""].join("\n");
  const diaryB = ["## 09:00 发布", "- 工具：write、edit", "- 产出：deploy.yml", ""].join("\n");
  idx.ensureFresh(
    [],
    [
      { file: "2026-10-20.md", day: "2026-10-20" },
      { file: "2026-10-28.md", day: "2026-10-28" },
    ],
    (f) => (f === "2026-10-20.md" ? diaryA : diaryB),
  );
  const hits = idx.searchDiary("lease 过期 401", 8);
  assert.ok(hits.some((h) => h.text.includes("lease 过期")), "改述查询应命中日记行");
  idx.close();
});

test("usage 回写与衰减淘汰", () => {
  const idx = new mod.RecallIndex(path.join(tmp, "mem4"));
  idx.ensureFresh([{ file: "MEMORY.md", domain: "general" }], [], () => factFile());
  const hits = idx.searchFacts("docker 清理", 8);
  assert.ok(hits.length > 0);
  idx.recordHits(hits, "docker 清理");

  const now = Date.now();
  const cands = idx.evictionCandidates({ now, graceDays: 0, halfLifeDays: 30, limit: 20 });
  assert.ok(cands.length > 0, "grace=0 时应有淘汰候选");
  // 被召回过的条目分数应高于从未被召回的
  const dockerCand = cands.find((c) => c.text.includes("prune -f"));
  const neverHit = cands.find((c) => c.text.includes("供应商对账单"));
  assert.ok(dockerCand && neverHit, "两条都应在候选列表");
  assert.ok(dockerCand.score > neverHit.score, "被召回条目分数应更高");
  idx.close();
});

test("冷启动宽限期：新条目不参与淘汰", () => {
  const idx = new mod.RecallIndex(path.join(tmp, "mem5"));
  idx.ensureFresh([{ file: "MEMORY.md", domain: "general" }], [], () => factFile());
  const now = Date.now();
  const cands = idx.evictionCandidates({ now, graceDays: 14, limit: 20 });
  assert.equal(cands.length, 0, "全部条目都在 14 天宽限期内 → 无淘汰候选");
  idx.close();
});

test("FTS 保留字符不炸", () => {
  const idx = new mod.RecallIndex(path.join(tmp, "mem6"));
  idx.ensureFresh([{ file: "MEMORY.md", domain: "general" }], [], () => factFile());
  assert.doesNotThrow(() => idx.searchFacts('prune -f 与 "引号" 查询', 8));
  idx.close();
});

test("ensureFresh: mtime 不变时零重建", () => {
  const idx = new mod.RecallIndex(path.join(tmp, "mem7"));
  const files = [{ file: "MEMORY.md", domain: "general" }];
  const s1 = idx.ensureFresh(files, [], () => factFile());
  assert.equal(s1.rebuilt, true);
  const s2 = idx.ensureFresh(files, [], () => factFile());
  assert.equal(s2.rebuilt, false, "mtime 未变不应重建");
  idx.close();
});

test("源码接线：searchPastSessions 应改用 RecallIndex", async () => {
  const { readFileSync } = await import("node:fs");
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
  const src = strip(readFileSync("electron/pi-runtime.ts", "utf8"));
  assert.ok(/RecallIndex/.test(src), "pi-runtime 应接线 RecallIndex");
});

rmSync(tmp, { recursive: true, force: true });
