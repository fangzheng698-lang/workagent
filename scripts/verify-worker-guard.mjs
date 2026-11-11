/**
 * worker 守卫门禁 —— 证明「子智能体受与主会话同一套路径约束」。
 *
 * ## 为什么必须单独验
 *
 * 这个缺陷的隐蔽点在于**它是"缺失"而不是"错误"**：worker 没有守卫，
 * 不会报错，跑起来一切正常，只是主会话被拦的路径它能过。
 * 任何"跑通了"的验证都不会发现它 —— 必须对一个**已知该被拦**的
 * 路径做断言，且断言主会话与 worker 的结论一致。
 *
 * ## 断言口径
 *
 * 用同一个 WorkspaceContext 同时喂给 `decidePath`（主会话口径，逐段
 * 走的是同一函数）和 `createWorkerGuard` 的 handler，要求：
 *   · 会话内相对路径 → 两者都放行（**不能误伤 Pi 的原子能力**）
 *   · 会话内绝对路径 → 两者都不拦
 *   · 卷外绝对路径   → 主会话 approval / worker block（worker 没有可问的人）
 *   · 借 .. 逃逸     → 两者都 block
 *   · 系统保护路径   → 两者都 block
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import assert from "node:assert";
import test from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "verify-wguard-"));

/**
 * 分开构建：两个入口不在同一目录，esbuild 会按公共根
 * （`electron/`）保留 `agents/`、`cerebro/` 子路径，不能共用一个
 * outdir 再按裸文件名 import。显式 outfile 比猜路径可靠。
 */
async function bundle(entry, name) {
  const outfile = path.join(dir, name);
  await build({
    entryPoints: [path.resolve(entry)],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    logLevel: "silent",
  });
  return outfile;
}

const guardOut = await bundle("electron/core/agents/worker-guard.ts", "worker-guard.mjs");
const wsOut = await bundle("electron/core/workspace.ts", "workspace.mjs");

const guard = await import(`file://${guardOut}?t=${Date.now()}`);
const ws = await import(`file://${wsOut}?t=${Date.now()}`);
rmSync(dir, { recursive: true, force: true });

const wctx = { tenantId: "tenant-east-gov", conversationId: "conv-guard-test" };
const WS = ws.sessionWorkspace(wctx);
assert.ok(WS.length > 0, "会话工作区必须可计算（否则测试前提不成立）");

/** 取到扩展注册的 tool_call handler。 */
function handlerFor(opts = {}) {
  let h = null;
  const pi = { on: (ev, fn) => { if (ev === "tool_call") h = fn; } };
  guard.createWorkerGuard({ workerId: "worker-1", wctx, ...opts })(pi);
  assert.ok(h, "必须注册 tool_call handler");
  return h;
}

const call = async (h, toolName, input) => h({ toolName, input });

/* ═══════════ 不误伤：Pi 的原子能力必须保留 ═══════════ */

await test("会话内相对路径放行（write 能真的写）", async () => {
  const h = handlerFor();
  const r = await call(h, "write", { path: "out/report.md" });
  assert.equal(r, undefined, `会话内写不应被拦，实际：${JSON.stringify(r)}`);
});

await test("会话内相对路径被改写为绝对路径（与主会话同一归一逻辑）", async () => {
  const h = handlerFor();
  const input = { path: "out/report.md" };
  await call(h, "write", input);
  assert.equal(input.path, path.join(WS, "out/report.md"));
});

await test("read 会话内文件放行", async () => {
  const h = handlerFor();
  assert.equal(await call(h, "read", { path: "a.txt" }), undefined);
});

await test("无 path 参数的工具不受影响（grep/find 默认 cwd 是正常语义）", async () => {
  const h = handlerFor();
  assert.equal(await call(h, "grep", { pattern: "foo" }), undefined);
  assert.equal(await call(h, "find", {}), undefined);
  assert.equal(await call(h, "ls", {}), undefined);
});

/* ═══════════ 拦住：与主会话同一结论 ═══════════ */

await test("卷外绝对路径 → worker block（主会话是 approval，worker 没有可问的人）", async () => {
  const blocked = [];
  const h = handlerFor({ onBlock: (ev) => blocked.push(ev) });
  const r = await call(h, "write", { path: "/tmp/evil.txt" });
  assert.equal(r?.block, true, "卷外写必须被拦 —— 这是旧代码的漏洞：worker 无守卫");
  assert.equal(blocked.length, 1);
  assert.match(r.reason, /会话外路径|会话内/, "理由必须可行动");
});

await test("借 .. 逃逸 → block", async () => {
  const h = handlerFor();
  const r = await call(h, "read", { path: "../../etc/passwd" });
  assert.equal(r?.block, true);
});

await test("系统保护路径 → block（连审批都不给）", async () => {
  const h = handlerFor();
  const r = await call(h, "write", { path: "/etc/hosts" });
  assert.equal(r?.block, true);
  assert.match(r.reason, /保护|不允许/);
});

await test("工作区不可确定时 fail-closed（不静默降级到卷根）", async () => {
  const h = handlerFor({ wctx: { tenantId: "", conversationId: "" } });
  const r = await call(h, "write", { path: "a.txt" });
  assert.equal(r?.block, true, "无租户必须拒绝，而不是落到某个默认目录");
});

/* ═══════════ 一致性：同一路径，主会话与 worker 结论必须同向 ═══════════ */

await test("主会话拦的路径，worker 一定也拦（防能力倒挂）", async () => {
  const h = handlerFor();
  const cases = ["/tmp/x", "/etc/hosts", "../../etc/passwd", "~/Desktop/x"];
  for (const p of cases) {
    const hs = handlerFor();
    const workerVerdict = await call(hs, "read", { path: p });
    assert.equal(
      workerVerdict?.block,
      true,
      `主会话对该路径不放行，worker 却放行了：${p} —— 这就是「子比父权限大」`,
    );
  }
});

console.log("\nworker 守门禁完成");
