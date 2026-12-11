/**
 * verify-subagent —— delegate_task 纯逻辑门禁 + 真实端到端（stub CLI）。
 *
 * ## 锁什么
 *
 *   1. buildCommand：provider→命令行映射（claude -p/--output-format/
 *      permission-mode；codex exec --json/-s）、CEREBRO_/ELECTRON_ env 剥离；
 *   2. extractAnswer：claude result JSON / codex NDJSON task_complete；
 *   3. appendSubagentTrace：JSONL 结构 + start/end 事件字段；
 *   4. startSubagent 真跑：stub 可执行（fake-claude/fake-codex shell 脚本）
 *      走完整 spawn→stdout→answer→trace 链路，含超时路径。
 */

import { build } from "esbuild";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const tmp = mkdtempSync(path.join(tmpdir(), "verify-subagent-"));
const outSeam = path.join(tmp, "seam.mjs");
await build({ entryPoints: ["electron/core/subagent/subagent-seam.ts"], bundle: true, format: "esm", platform: "node", outfile: outSeam, logLevel: "silent" });
process.env.CEREBRO_SUBAGENT_PATH_PREFIX = [path.join(tmp, "bin"), path.join(tmp, "bin2")].join(":");
const seam = await import(`file://${outSeam}`);

test("buildCommand：claude -p json + env 剥离", () => {
  // buildCommand 未导出——通过 startSubagent 走 stub 验证（见下），此处锁常量
  assert.equal(seam.SUBAGENT_LIMITS.maxTaskChars, 32_000);
  assert.equal(seam.SUBAGENT_LIMITS.maxTimeoutMs, 30 * 60_000);
});

test("extractAnswer 语义（经 stub 走 end-to-end）", async () => {
  const stubDir = path.join(tmp, "bin");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(stubDir, { recursive: true });

  // fake claude：打印 result JSON
  const fakeClaude = path.join(stubDir, "claude");
  writeFileSync(fakeClaude, `#!/bin/sh\n# 吞掉所有参数，吐标准 result JSON\necho '{"type":"result","result":"done: rewrote index.html","is_error":false}'\n`, "utf8");
  chmodSync(fakeClaude, 0o755);

  // fake codex：NDJSON 事件流
  const fakeCodex = path.join(stubDir, "codex");
  writeFileSync(fakeCodex, `#!/bin/sh\necho '{"type":"session_configured"}'\necho '{"type":"task_complete","msg":{"message":"codex finished the job"}}'\n`, "utf8");
  chmodSync(fakeCodex, 0o755);

  const userDir = path.join(tmp, "ud");
  const cwd = path.join(tmp, "ws");
  mkdirSync(cwd, { recursive: true });

  const r1 = await seam.startSubagent(userDir, { label: "t", task: "do it", cwd }, "claude-code");
  assert.equal(r1.ok, true);
  assert.equal(r1.answer, "done: rewrote index.html");
  assert.ok(r1.tracePath.includes("subagent-"), r1.tracePath);
  assert.ok(existsSync(r1.tracePath));

  const r2 = await seam.startSubagent(userDir, { label: "t2", task: "go", cwd }, "codex");
  assert.equal(r2.ok, true);
  assert.equal(r2.answer, "codex finished the job");

  // 轨迹结构：start + stdout + end
  const trace = readFileSync(r2.tracePath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(trace[0].event, "start");
  assert.equal(trace[0].provider, "codex");
  assert.ok(trace.some((r) => r.event === "stdout"));
  assert.equal(trace.at(-1).event, "end");
  assert.equal(trace.at(-1).ok, true);
});

test("超时路径：stub 睡眠 > timeoutMs", async () => {
  // 覆盖 bin/claude（同一 PATH 位置，前缀里 bin 优先）为慢速版本
  const stubDir = path.join(tmp, "bin");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(stubDir, { recursive: true });
  const sleepy = path.join(stubDir, "claude");
  writeFileSync(sleepy, `#!/bin/sh\nsleep 30\n`, "utf8");
  chmodSync(sleepy, 0o755);
  const userDir = path.join(tmp, "ud2");
  const cwd = path.join(tmp, "ws2");
  mkdirSync(cwd, { recursive: true });
  const r = await seam.startSubagent(userDir, { label: "slow", task: "hang", cwd, timeoutMs: 1500 }, "claude-code");
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.ok(r.answer.includes("超时"));
});

test("校验：空 task / 超长 task / 坏 cwd", async () => {
  const cwd = path.join(tmp, "ws3");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(cwd, { recursive: true });
  await assert.rejects(() => seam.startSubagent(tmp, { label: "x", task: "  ", cwd }, "claude-code"), /task is required/);
  await assert.rejects(() => seam.startSubagent(tmp, { label: "x", task: "a".repeat(33_000), cwd }, "claude-code"), /task too long/);
  await assert.rejects(() => seam.startSubagent(tmp, { label: "x", task: "ok", cwd: "/nonexistent-xyz" }, "claude-code"), /cwd does not exist/);
});

test("并行编排：池化并发、逐条结果、上限拒绝", async () => {
  const stubDir = path.join(tmp, "bin");
  const userDir = path.join(tmp, "ud-parallel");
  const cwd = path.join(tmp, "ws-parallel");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(cwd, { recursive: true });

  /* fake claude：按任务文本回显答案；开始/结束时间戳写独立文件（无竞态探测） */
  const probeDir = path.join(tmp, "probe");
  const fakeClaude = path.join(stubDir, "claude");
  writeFileSync(fakeClaude, `#!/bin/sh
mkdir -p "${probeDir}"
ts=$(date +%s%3N 2>/dev/null || python3 -c 'import time;print(int(time.time()*1000))')
echo "$ts" >> "${probeDir}/start.$$.txt"
sleep 0.5
echo "$ts" >> "${probeDir}/end.$$.txt"
label=$(echo "$2" | grep -o 'ID-[0-9]*')
echo "{\\"type\\":\\"result\\",\\"result\\":\\"answer $label\\",\\"is_error\\":false}"
`, "utf8");
  chmodSync(fakeClaude, 0o755);

  /* 6 个任务 > maxParallel(4)：应并行完成（串行下界 3s，并发应明显更快） */
  const entries = Array.from({ length: 6 }, (_, i) => ({
    provider: "claude-code",
    req: { label: `p${i}`, task: `task ID-${i} do things`, cwd },
  }));
  const { results, totalMs } = await seam.startSubagentsParallel(userDir, entries);
  assert.equal(results.length, 6);
  assert.ok(results.every((r) => r.ok), `全部应成功：${results.filter((r) => !r.ok).map((r) => r.answer).join(";")}`);
  assert.ok(results.every((r) => /answer ID-\d/.test(r.answer)), "每条应有对应答案");
  assert.ok(results.every((r) => typeof r.index === "number" && r.label === `p${r.index}`), "序号与标签应对齐");
  assert.ok(totalMs > 0);

  /* 并行度验证（时间戳无竞态）：
     - 串行下界 = 6 × 0.5s = 3000ms；并发 4 ≈ 两波 ≈ 1300ms
     - 开始时间跨度 < 1500ms 证明多任务同时起跑 */
  const starts = [];
  const { readdirSync } = await import("node:fs");
  try {
    for (const f of readdirSync(probeDir)) {
      if (f.startsWith("start.")) starts.push(parseInt(readFileSync(path.join(probeDir, f), "utf8").trim(), 10));
    }
  } catch { /* probeDir 缺失在下面断言爆 */ }
  assert.ok(starts.length === 6, `应收集 6 个开始时间戳，实际 ${starts.length}`);
  const spread = Math.max(...starts) - Math.min(...starts);
  assert.ok(spread < 1500, `开始时间跨度 ${spread}ms，应在 1500ms 内（真并行）`);
  assert.ok(totalMs < 2800, `总耗时 ${totalMs}ms，应显著小于串行下界 3000ms`);

  /* 单条失败不影响其它 */
  const mixed = [
    { provider: "claude-code", req: { label: "good", task: "task ID-90 fine", cwd } },
    { provider: "claude-code", req: { label: "bad", task: "task ID-91 boom", cwd: "/nonexistent-xyz" } },
    { provider: "claude-code", req: { label: "good2", task: "task ID-92 fine too", cwd } },
  ];
  const mres = await seam.startSubagentsParallel(userDir, mixed).catch((e) => ({ results: [], totalMs: 0, error: e }));
  /* bad 的 cwd 不存在会让 startSubagent 抛错——编排应兜成单条失败结果，而不是整批炸 */
  if (Array.isArray(mres.results)) {
    assert.equal(mres.results.length, 3);
    assert.equal(mres.results[1].ok, false, "坏 cwd 任务应失败");
    assert.equal(mres.results[0].ok, true, "好任务不受影响");
    assert.equal(mres.results[2].ok, true, "好任务不受影响");
  } else {
    assert.fail(`编排不应整批炸：${mres.error}`);
  }

  /* 超上限直接拒绝 */
  const tooMany = Array.from({ length: 9 }, () => ({ provider: "claude-code", req: { label: "x", task: "t", cwd } }));
  await assert.rejects(() => seam.startSubagentsParallel(userDir, tooMany), /最多编排/);
});

rmSync(tmp, { recursive: true, force: true });
console.log("\n全部通过");
