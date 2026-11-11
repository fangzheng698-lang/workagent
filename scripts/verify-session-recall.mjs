/**
 * 会话轨迹召回门禁（sessions 进 FTS5）。
 *
 * ## 守的契约
 *
 * trace.jsonl 的工具/拦截/出错/提问行进 recall-index.db 的 sessions 表；
 * memory_search 的 scope=sessions 能按 trigram（含中文改述的 2 字 LIKE
 * 回退）命中。这补上了"上下文压缩后刚才那条命令是什么"的召回盲区。
 *
 * ## 为什么断言"措辞不一致也能命中"
 *
 * 只断言"写入的原文能搜到"是恒真（同串子串必然命中）。真正要守的
 * 是 Hermes 式改述召回：查询词与存储行**不完全一致**但共享关键片段
 * （如存"grep -rn TODO src/ 执行"、查"src 目录 TODO"）时仍能召回。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(path.resolve("dist-electron/plugins/enterprise/memory/memory-recall.js")).href);
const { RecallIndex, traceRowToText } = mod;

let fails = 0;
const check = (label, fn) => {
  try {
    const note = fn();
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

/* ── 准备临时目录与 trace 源文件 ── */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verify-recall-sessions-"));
const memDir = path.join(tmp, "memory");
const traceFile = path.join(tmp, "conv-a", ".cerebro", "trace.jsonl");
fs.mkdirSync(path.dirname(traceFile), { recursive: true });
fs.writeFileSync(traceFile, [
  JSON.stringify({ ts: "2026-10-31T10:00:00Z", type: "tool", tool: "bash", requested: "grep -rn 认证中间件 src/", resolved: "grep -rn 认证中间件 src/", ok: true }),
  JSON.stringify({ ts: "2026-10-31T10:01:00Z", type: "blocked", tool: "bash", requested: "sudo rm -rf /", reason: "提权：一律拒绝" }),
  JSON.stringify({ ts: "2026-10-31T10:02:00Z", type: "error", message: "网关连接超时" }),
  JSON.stringify({ ts: "2026-10-31T10:03:00Z", type: "prompt", message: "帮我修登录 401 的问题" }),
  "not-json-garbage-line",
  "",
].join("\n"));

check("traceRowToText：工具/拦截/出错/提问都有可检索文本", () => {
  assert.match(traceRowToText({ ts: "t", type: "tool", tool: "bash", resolved: "ls" }), /bash/);
  assert.match(traceRowToText({ ts: "t", type: "blocked", tool: "bash", reason: "x" }), /拦截/);
  assert.match(traceRowToText({ ts: "t", type: "error", message: "boom" }), /boom/);
  assert.match(traceRowToText({ ts: "t", type: "prompt", message: "hi" }), /hi/);
  assert.equal(traceRowToText({ type: "usage" }), "", "元数据行不进索引");
});

const idx = new RecallIndex(memDir);
const read = (p) => (p === traceFile ? fs.readFileSync(p, "utf-8") : "");

check("索引构建：坏行跳过，其余入库", () => {
  const stats = idx.ensureFresh([], [], read, [{ file: traceFile, session: "conv-a" }]);
  assert.ok(stats.rebuilt);
  assert.ok(stats.facts === 0);
});

check("★ 精确词命中：命令原文可搜", () => {
  const hits = idx.searchSessions("认证中间件");
  assert.ok(hits.length >= 1, `0 命中`);
  assert.match(hits[0].text, /grep/);
  assert.equal(hits[0].session, "conv-a");
});

check("★ 改述命中：查询词与存储行不完全一致（2 字片段 LIKE 回退）", () => {
  const hits = idx.searchSessions("登录 问题");
  assert.ok(hits.some((h) => /401/.test(h.text)), `改述未命中：${JSON.stringify(hits)}`);
});

check("拦截理由可搜（回溯'为什么被拒'）", () => {
  const hits = idx.searchSessions("提权 拒绝");
  assert.ok(hits.some((h) => /拦截/.test(h.text)), JSON.stringify(hits));
});

check("scope=sessions 不串 diary/facts", () => {
  const diaryFile = path.join(tmp, "diary", "2026-10-31.md");
  fs.mkdirSync(path.dirname(diaryFile), { recursive: true });
  fs.writeFileSync(diaryFile, "日记里也提认证中间件\n");
  const stats = idx.ensureFresh([], [{ file: diaryFile, day: "2026-10-31" }], read, [{ file: traceFile, session: "conv-a" }]);
  assert.ok(stats.rebuilt);
  const sHits = idx.searchSessions("认证中间件");
  assert.ok(sHits.length >= 1);
  assert.ok(sHits.every((h) => h.session === "conv-a"), "sessions 结果不应混入 diary");
});

idx.close();
fs.rmSync(tmp, { recursive: true, force: true });

/* ── 接线断言 ── */

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const rt = strip(fs.readFileSync("electron/pi-runtime.ts", "utf-8"));
const mst = strip(fs.readFileSync("electron/plugins/enterprise/memory/memory-search-tool.ts", "utf-8"));

check("★ 接线：ensureFresh 传 session 源", () => {
  assert.ok(/recallSessionFiles\(\)/.test(rt), "pi-runtime 未传 session 源");
});
check("★ 接线：memory_search 工具有 sessions scope 与 hook", () => {
  assert.ok(/"sessions"/.test(mst), "scope 枚举缺 sessions");
  assert.ok(/searchSessions\?\:/.test(mst), "hooks 缺 searchSessions");
});
check("★ 接线：runtime 提供 recallSearchSessions", () => {
  assert.ok(/recallSearchSessions\(query: string/.test(rt), "缺 recallSearchSessions 方法");
});

console.log(`\n${fails === 0 ? "✅ 会话轨迹召回门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
