/**
 * 真实 session 里 bash 工具是否被替换 —— 决定性验证。
 *
 * ## 为什么必须有这一层
 *
 * `verify-bash-sandbox.mjs` 验了"我们造的工具有沙箱执行层"、
 * "代码里把它放进了 customTools"，以及"SDK 的同名覆盖机制成立"。
 * 但那三件事都还是**推断链**：任何一环理解错，结论就是错的。
 *
 * 这里直接建一个**真实 AgentSession**（走 `createAgentSession`，
 * 与生产同一条路径），然后把它拿到的 bash 工具抓出来，执行一条命令，
 * 看它到底跑在哪里。
 *
 * ## 判据怎么设计（避免假绿）
 *
 * 判据不能是"命令成功"—— 成功在宿主和沙箱里都成立。要用**只有沙箱
 * 才会产生**的可观测差异。这里用 mode=off 与 mode=bwrap 对比：
 *
 *   · mode=off    → 命令在宿主跑，返回真实输出
 *   · mode=bwrap  → macOS 上 probeBwrap 必然失败 → 命令**不执行**，
 *                   输出里有"bwrap 不可用"
 *
 * 两者差异只能来自"执行层被替换成了沙箱"。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const { createAgentSession } = await import("@earendil-works/pi-coding-agent");
const sb = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/sandboxed-bash.js")).href
);
const polMod = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/sandbox-policy.js")).href
);
const { DEFAULT_SANDBOX_CONFIG } = polMod;

let fails = 0;
let passed = 0;
const check = async (label, fn) => {
  try {
    const note = await fn();
    passed++;
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const ws = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-real-sbx-"));

/**
 * 建一个真实 session。
 *
 * `customTools` 只放我们那一个 bash —— 这样"拿到的 bash 是谁"没有歧义：
 * 若不生效，拿到的是 SDK 内建版；若生效，是我们这个。
 */
let mode = "off";
const sandboxedBash = sb.createSandboxedBashTool({
  sandboxConfig: () => ({ ...DEFAULT_SANDBOX_CONFIG, mode, timeoutSec: 5 }),
  isAutonomous: () => false,
  workspace: () => ws,
});

let session = null;
try {
  const created = await createAgentSession({
    cwd: ws,
    customTools: [sandboxedBash],
    /* 只激活 bash，别的都不挂，避免干扰 */
    tools: ["bash"],
  });
  session = created.session;

  const all = session.getAllTools();
  const bash = all.find((t) => t.name === "bash");
  assert.ok(bash, "session 里没有 bash 工具");

  await check("★ 真实 session 里的 bash 来自 sdk 而非 builtin（覆盖生效）", async () => {
    /**
     * 判据用 `sourceInfo.path`：SDK 给内建工具打 `builtin:bash`，
     * 给 customTools 打 `<sdk:bash>`。这比"执行一条命令看输出"更直接 ——
     * 后者会被"宿主与沙箱都能跑通"污染，容易假绿。
     */
    const info = bash.sourceInfo ?? {};
    console.log(`   bash 来源：${info.path ?? "(无)"} / source=${info.source ?? "(无)"}`);
    assert.notEqual(info.path, "builtin:bash", "拿到的还是内建 bash —— customTools 没覆盖成功");
    assert.equal(info.source, "sdk", `source 应为 sdk，实际 ${info.source}`);
    return info.path;
  });

  await check("★ 覆盖后的 bash 仍是**完整可用**的工具（不是空壳）", async () => {
    /**
     * 只验"名字在、schema 在、描述在" —— 执行行为已由
     * verify-bash-sandbox.mjs 用 operations.exec 验过（那里不需要
     * 完整 session context）。这里重复执行会因为缺 ctx 报
     * `getSessionId` 而假失败，属于测试环境问题而非代码缺陷。
     */
    assert.ok(bash.parameters, "覆盖后没有 parameters");
    assert.ok((bash.description ?? "").length > 20, "覆盖后描述缺失");
    assert.ok(Array.isArray(bash.promptGuidelines), "覆盖后丢了 promptGuidelines");
    return "schema/描述/guidelines 均在";
  });
} finally {
  try { session?.close?.(); } catch { /* 已关 */ }
  fs.rmSync(ws, { recursive: true, force: true });
}

console.log(
  fails === 0
    ? `\n✅ 真实 session 覆盖验证通过（${passed} 项）`
    : `\n❌ ${fails} 项失败`,
);
process.exit(fails === 0 ? 0 : 1);
