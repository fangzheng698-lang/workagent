/**
 * 用户 hooks 的单测 —— 解析、匹配、输出语义、真实执行。
 *
 * 执行部分用真实子进程（echo / exit 2 / sleep），因为这层的价值
 * 恰恰在"真的起进程之后行为对不对"：超时会不会杀、退出码 2 会不会
 * 阻断、输出会不会爆。mock 掉 spawn 等于不测。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const out = path.join(os.tmpdir(), `uhooks-${process.pid}-${Date.now()}.mjs`);
await build({
  entryPoints: ["electron/cerebro/user-hooks.ts"],
  bundle: true,
  format: "esm",
  outfile: out,
  logLevel: "silent",
  platform: "node",
});
const U = await import(`file://${out}`);

const runnerOut = path.join(os.tmpdir(), `uhooks-r-${process.pid}-${Date.now()}.mjs`);
await build({
  entryPoints: ["electron/cerebro/user-hooks-runner.ts"],
  bundle: true,
  format: "esm",
  outfile: runnerOut,
  logLevel: "silent",
  platform: "node",
});
const R = await import(`file://${runnerOut}`);
fs.rmSync(out, { force: true });
fs.rmSync(runnerOut, { force: true });

/* ─────────────────── 配置解析 ─────────────────── */

test("解析：默认关闭（有 hooks 不等于自动执行）", () => {
  const r = U.parseHooksConfig({ on: [{ event: "turn_end", command: "echo hi" }] });
  assert.equal(r.enabled, false);
  assert.equal(r.hooks.length, 1);
});

test("解析：enabled:true 才启用", () => {
  const r = U.parseHooksConfig({ enabled: true, on: [{ event: "turn_end", command: "echo hi" }] });
  assert.equal(r.enabled, true);
});

test("解析：推荐写法与简写都接受", () => {
  const a = U.parseHooksConfig({ enabled: true, on: [{ event: "agent_end", command: "x" }] });
  const b = U.parseHooksConfig({ enabled: true, hooks: [{ event: "agent_end", command: "x" }] });
  assert.equal(a.hooks.length, 1);
  assert.equal(b.hooks.length, 1);
});

test("解析：包一层的写法也接受", () => {
  const r = U.parseHooksConfig({
    hooks: { enabled: true, on: [{ event: "agent_end", command: "x" }] },
  });
  assert.equal(r.hooks.length, 1);
});

test("解析：未知事件被拒，且区分拼写错与流式事件", () => {
  const r = U.parseHooksConfig({
    enabled: true,
    on: [
      { event: "turnn_end", command: "x" },
      { event: "message_update", command: "y" },
    ],
  });
  assert.equal(r.hooks.length, 0);
  assert.match(r.errors.join("\n"), /未知事件/);
  assert.match(r.errors.join("\n"), /流式事件/);
});

test("解析：command 为空被拒", () => {
  const r = U.parseHooksConfig({ enabled: true, on: [{ event: "turn_end", command: "  " }] });
  assert.equal(r.hooks.length, 0);
  assert.match(r.errors[0], /command/);
});

test("解析：超时被夹到上限", () => {
  const r = U.parseHooksConfig({ enabled: true, on: [{ event: "turn_end", command: "x", timeoutMs: 999999 }] });
  assert.equal(r.hooks[0].timeoutMs, U.MAX_HOOK_TIMEOUT_MS);
});

test("解析：默认超时", () => {
  const r = U.parseHooksConfig({ enabled: true, on: [{ event: "turn_end", command: "x" }] });
  assert.equal(r.hooks[0].timeoutMs, U.DEFAULT_HOOK_TIMEOUT_MS);
});

test("解析：一条坏的不影响其他条", () => {
  const r = U.parseHooksConfig({
    enabled: true,
    on: [
      { event: "turn_end", command: "a" },
      { event: "bad_event", command: "b" },
      { event: "agent_end", command: "c" },
    ],
  });
  assert.equal(r.hooks.length, 2);
  assert.equal(r.errors.length, 1);
});

test("解析：tool 过滤小写归一", () => {
  const r = U.parseHooksConfig({ enabled: true, on: [{ event: "tool_call", command: "x", tool: "Bash" }] });
  assert.equal(r.hooks[0].tool, "bash");
});

/* ─────────────────── 匹配 ─────────────────── */

test("匹配：无 tool 字段恒触发", () => {
  assert.equal(U.hookMatches({ event: "turn_end", command: "x", timeoutMs: 1, index: 0 }, "bash"), true);
});

test("匹配：指定 tool 时只对同名工具触发", () => {
  const h = { event: "tool_call", command: "x", tool: "bash", timeoutMs: 1, index: 0 };
  assert.equal(U.hookMatches(h, "bash"), true);
  assert.equal(U.hookMatches(h, "BASH"), true);
  assert.equal(U.hookMatches(h, "read"), false);
});

/* ─────────────────── 输出语义 ─────────────────── */

test("输出：退出码 2 → 阻断，stderr 作理由", () => {
  const v = U.interpretHookOutput({ code: 2, stdout: "", stderr: "不许这么干" });
  assert.equal(v.block, true);
  assert.equal(v.reason, "不许这么干");
});

test("输出：JSON block:true → 阻断（优先于退出码）", () => {
  const v = U.interpretHookOutput({ code: 0, stdout: '{"block":true,"reason":"规则要求"}', stderr: "" });
  assert.equal(v.block, true);
  assert.equal(v.reason, "规则要求");
});

test("输出：退出码非 0 但不是 2 → 不阻断（hook 自己出 bug 不该卡住用户）", () => {
  const v = U.interpretHookOutput({ code: 1, stdout: "", stderr: "脚本语法错误" });
  assert.equal(v.block, false);
});

test("输出：非 JSON 的 stdout 不报错（打印人话是合理的）", () => {
  const v = U.interpretHookOutput({ code: 0, stdout: "检查完毕，没问题", stderr: "" });
  assert.equal(v.block, false);
});

test("输出：超长输出保留头尾", () => {
  const long = "头".repeat(3000) + "尾".repeat(3000);
  const t = U.truncateHookOutput(long, 1000);
  assert.ok(t.length < 1200);
  assert.match(t, /省略/);
});

/* ─────────────────── 真实执行 ─────────────────── */

test("执行：正常退出不阻断", async () => {
  const r = await R.runHook(
    { event: "turn_end", command: "echo ok", timeoutMs: 5000, index: 0 },
    { event: "turn_end" },
  );
  assert.equal(r.block, false);
  assert.equal(r.timedOut, false);
  assert.match(r.summary, /通过/);
});

test("执行：退出码 2 真的阻断", async () => {
  const r = await R.runHook(
    { event: "tool_call", command: "echo '不许 rm' >&2; exit 2", timeoutMs: 5000, index: 0 },
    { event: "tool_call", tool: "bash" },
  );
  assert.equal(r.block, true);
  assert.match(r.reason, /不许 rm/);
});

test("执行：JSON block 真的阻断", async () => {
  const r = await R.runHook(
    { event: "tool_call", command: `echo '{"block":true,"reason":"自定义拒绝"}'`, timeoutMs: 5000, index: 0 },
    { event: "tool_call", tool: "bash" },
  );
  assert.equal(r.block, true);
  assert.equal(r.reason, "自定义拒绝");
});

test("执行：超时被真的杀掉，且不当成 block", async () => {
  const t0 = Date.now();
  const r = await R.runHook(
    { event: "turn_end", command: "sleep 30", timeoutMs: 400, index: 0 },
    { event: "turn_end" },
  );
  const cost = Date.now() - t0;
  assert.equal(r.timedOut, true);
  /**
   * 超时**不阻断**是有意的：hook 慢不等于它想拒绝。当成 block 会让
   * "我的 hook 有个网络调用超时"变成"所有工具都不能用"。
   */
  assert.equal(r.block, false);
  assert.ok(cost < 5000, `实际耗时 ${cost}ms，说明没杀干净`);
});

test("执行：拿到 stdin 的事件上下文", async () => {
  /* hook 把 stdin 原样打回来 */
  const r = await R.runHook(
    { event: "turn_end", command: "cat", timeoutMs: 5000, index: 0 },
    { event: "turn_end", payload: { hello: "世界" } },
  );
  assert.equal(r.block, false);
  assert.equal(r.exitCode, 0);
});

test("执行：拿到环境变量里的事件名", async () => {
  const r = await R.runHook(
    { event: "tool_call", command: `[ "$CEREBRO_HOOK_EVENT" = "tool_call" ] || exit 2`, timeoutMs: 5000, index: 0 },
    { event: "tool_call", tool: "bash" },
  );
  assert.equal(r.block, false, "环境变量应已注入");
});

test("执行：多个 hook 中任一 block 就 block", async () => {
  const hooks = [
    { event: "tool_call", command: "echo pass", timeoutMs: 5000, index: 0 },
    { event: "tool_call", command: "echo no >&2; exit 2", timeoutMs: 5000, index: 1 },
  ];
  const r = await R.runHooks(hooks, { event: "tool_call", tool: "bash" });
  assert.equal(r.block, true);
  assert.equal(r.results.length, 2, "全部跑完，便于 trace 完整");
});

test("执行：全部通过时不阻断", async () => {
  const hooks = [
    { event: "turn_end", command: "echo a", timeoutMs: 5000, index: 0 },
    { event: "turn_end", command: "echo b", timeoutMs: 5000, index: 1 },
  ];
  const r = await R.runHooks(hooks, { event: "turn_end" });
  assert.equal(r.block, false);
});

test("执行：没有任何 hook 时摘要为空（不刷屏）", async () => {
  assert.equal(R.summarizeHookRun([]), "");
});
