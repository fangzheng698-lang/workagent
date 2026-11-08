/**
 * 模型 bash 工具走沙箱的门禁。
 *
 * ## 守的是什么
 *
 * 长期存在的隔离漏洞：SDK 内建 `bash` 工具在**宿主**直接执行，而 Cortex
 * 的沙箱只接在用户 `!` 命令（`runShell`）上。于是：
 *
 *   用户敲 `!npm install`      → 隔离
 *   模型调 bash 工具跑同一条   → 裸跑宿主
 *
 * 后者才是需要约束的（用户本人敲的至少是知情操作）。
 *
 * ## 为什么分两层验
 *
 * 1. **行为层**：`operations.exec` 真的把命令投给 `runInSandbox`，
 *    并且输出、退出码如实透传。这层能真跑（不需要容器）。
 * 2. **接线层**：`sessionToolsFor` 里确实把同名 bash 放进了 customTools。
 *    这层只能读源码断言 —— 但必须做，因为"实现对了但没挂上去"是最容易
 *    漏的一步（本轮前面已经踩过两次：describeIsolation 没分支、
 *    bwrap 漏传 egress.url）。
 *
 * 3. **SDK 契约层**：同名自定义工具**真的**会覆盖内建工具。这条是整个方案
 *    的前提 —— 若不成立，前面两层全对也没用。直接用 SDK 的类型/源码断言。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/sandboxed-bash.js")).href
);
const polMod = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/sandbox-policy.js")).href
);
const { createSandboxedBashOperations, createSandboxedBashTool } = mod;
const { DEFAULT_SANDBOX_CONFIG } = polMod;

let fails = 0;
let passed = 0;
const check = (label, fn) => {
  try {
    const note = fn();
    passed++;
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};
const checkAsync = async (label, fn) => {
  try {
    const note = await fn();
    passed++;
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const ws = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-sbxbash-"));

/* ─────────── 1. 行为层：命令真的投给沙箱执行 ─────────── */

await checkAsync("★ operations.exec 把命令交给 runInSandbox（不是本地 spawn）", async () => {
  let seen = null;
  const ops = createSandboxedBashOperations({
    /** mode=off 时 runInSandbox 直接落回宿主，仍然只有一条执行入口 */
    sandboxConfig: () => ({ ...DEFAULT_SANDBOX_CONFIG, mode: "off" }),
    isAutonomous: () => false,
    workspace: () => ws,
  });
  const chunks = [];
  const r = await ops.exec(
    "echo SANDBOX_PATH_OK",
    ws,
    { onData: (b) => { chunks.push(String(b)); seen = true; } },
  );
  assert.equal(seen, true, "onData 一次都没回调 —— 输出没交给 SDK");
  assert.ok(chunks.join("").includes("SANDBOX_PATH_OK"), "输出内容丢了");
  assert.equal(r.exitCode, 0, `退出码应为 0，实际 ${r.exitCode}`);
  return "输出透传 + exitCode 透传";
});

await checkAsync("★ 非零退出码如实透传（不能吞成 0）", async () => {
  const ops = createSandboxedBashOperations({
    sandboxConfig: () => ({ ...DEFAULT_SANDBOX_CONFIG, mode: "off" }),
    isAutonomous: () => false,
    workspace: () => ws,
  });
  const r = await ops.exec("exit 7", ws, { onData: () => {} });
  assert.equal(r.exitCode, 7, `期望 7，实际 ${r.exitCode}`);
});

await checkAsync("★ 超时 / 沙箱没起来时 exitCode 不为 0（不能报成功）", async () => {
  const ops = createSandboxedBashOperations({
    /**
     * 指一个必然不可用的模式：docker 但 daemon 停掉、或 bwrap 未装，
     * 都会让 runInSandbox 返回 sandboxed:false + exitCode:null。
     * 这里用 bwrap（macOS 上 probe 必失败），结果确定。
     */
    sandboxConfig: () => ({ ...DEFAULT_SANDBOX_CONFIG, mode: "bwrap", timeoutSec: 1 }),
    isAutonomous: () => false,
    workspace: () => ws,
  });
  const chunks = [];
  const r = await ops.exec("echo should-not-run", ws, { onData: (b) => chunks.push(String(b)) });
  assert.notEqual(r.exitCode, 0, "沙箱不可用却报 exitCode=0");
  assert.equal(chunks.join("").includes("should-not-run"), false, "沙箱不可用时命令竟然执行了");
  return "exitCode=" + r.exitCode;
});

await checkAsync("配置在**每次执行时**读取（改设置立刻生效）", async () => {
  let calls = 0;
  const ops = createSandboxedBashOperations({
    sandboxConfig: () => { calls++; return { ...DEFAULT_SANDBOX_CONFIG, mode: "off" }; },
    isAutonomous: () => false,
    workspace: () => ws,
  });
  await ops.exec("true", ws, { onData: () => {} });
  await ops.exec("true", ws, { onData: () => {} });
  assert.equal(calls, 2, `配置只读了 ${calls} 次，应当在每次执行时读`);
});

/* ─────────── 2. 工具定义：与内建同名同 schema ─────────── */

check("★ 工具名必须是 bash（否则覆盖不了内建那个）", () => {
  const t = createSandboxedBashTool({
    sandboxConfig: () => DEFAULT_SANDBOX_CONFIG,
    isAutonomous: () => false,
    workspace: () => ws,
  });
  assert.equal(t.name, "bash", `工具名是 ${t.name}，无法覆盖内建 bash`);
  return "name=bash";
});

check("★ 保留了 SDK 的 schema 与描述（只换执行层，不换接口）", () => {
  const t = createSandboxedBashTool({
    sandboxConfig: () => DEFAULT_SANDBOX_CONFIG,
    isAutonomous: () => false,
    workspace: () => ws,
  });
  assert.ok(t.parameters, "没有 parameters schema");
  assert.ok(typeof t.description === "string" && t.description.length > 20, "描述缺失或过短");
  assert.equal(typeof t.execute, "function", "没有 execute");
  return t.description.slice(0, 30) + "…";
});

/* ─────────── 3. 接线层：sessionToolsFor 真的挂上去了 ─────────── */

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/[^\n]*/gm, "$1");
const SRC = strip(fs.readFileSync("electron/pi-runtime.ts", "utf8"));

check("★ sessionToolsFor 里调用了 createSandboxedBashTool", () => {
  assert.ok(/createSandboxedBashTool\(/.test(SRC), "没有调用 createSandboxedBashTool");
  return "已调用";
});

check("★ 构造出的工具被放进返回数组（造了不用等于没做）", () => {
  /** 找 sessionToolsFor 函数体，确认 sandboxedBash 出现在 return 的数组里 */
  const i = SRC.indexOf("async function sessionToolsFor");
  const body = SRC.slice(i, SRC.indexOf("\n}", i));
  assert.ok(/sandboxedBash/.test(body), "函数体内没有 sandboxedBash 变量");
  assert.ok(/return\s*\[[^\]]*sandboxedBash/s.test(body), "sandboxedBash 没有被放进返回数组");
  return "在返回数组中";
});

check("★ 自主档判据取 policy.exec === allow（与沙箱自动启用同一判据）", () => {
  const i = SRC.indexOf("createSandboxedBashTool(");
  const body = SRC.slice(i, i + 400);
  assert.match(body, /exec\s*===\s*"allow"/, "没有用 policy.exec === 'allow' 判自主档");
  return "判据一致";
});

/* ─────────── 4. SDK 契约层：同名覆盖真的成立 ─────────── */

check("★ SDK 源码确认：自定义工具在内建之后 set（同名后者胜）", () => {
  const sdkFile = "node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js";
  if (!fs.existsSync(sdkFile)) {
    throw new Error(`找不到 SDK 源码：${sdkFile}（依赖结构变了，需重新确认覆盖机制）`);
  }
  const src = fs.readFileSync(sdkFile, "utf8");
  /** 内建先建表 */
  assert.ok(/definitionRegistry\s*=\s*new Map\(/.test(src), "SDK 里没有 definitionRegistry 建表");
  /** 自定义后写入（覆盖） */
  assert.ok(
    /for\s*\(const tool of allCustomTools\)[\s\S]{0,200}definitionRegistry\.set\(tool\.definition\.name/.test(src),
    "SDK 不再用 set(name) 覆盖 —— 同名覆盖方案失效，必须换实现",
  );
  return "本机 SDK 版本成立";
});

fs.rmSync(ws, { recursive: true, force: true });

/* ─────────── 5. 中断：用户点停止必须真的停下 ─────────── */

/**
 * ## 这层为什么必须有
 *
 * 早先 `operations.exec` 只在命令**跑完之后**检查 `signal.aborted`，然后
 * 补一句"[命令被用户中止]" —— 命令照旧跑满 `timeoutSec`。用户点了停止，
 * `npm install` 还在后台改 `node_modules`，界面上却已经"停了"。
 *
 * 更糟的是当时的断言写法会**假绿**：只要检查"输出里有中止提示"就通过，
 * 而那句提示恰恰是命令跑完之后才写进去的。所以要验的是**耗时**和
 * **副作用是否发生**，不是文案。
 */

const abortWs = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-abort-"));
await checkAsync("★ abort 让命令真停下（耗时远小于命令自身时长）", async () => {
  const marker = path.join(abortWs, "orphan-wrote.txt");
  const ops = createSandboxedBashOperations({
    sandboxConfig: () => ({ ...DEFAULT_SANDBOX_CONFIG, mode: "off", timeoutSec: 60 }),
    workspace: () => abortWs,
    isAutonomous: () => false,
  });
  const ac = new AbortController();
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 400);

  /**
   * 命令睡 2.5 秒后写文件。若中断只杀了外层 shell、孙进程变孤儿继续跑，
   * 耗时会是 2500ms 左右，且标记文件会出现 —— 两个判据一起验，
   * 避免"看文案"式的假绿。
   */
  const r = await ops.exec(
    "sleep 2.5; echo ORPHAN > " + marker,
    abortWs,
    { onData: () => {}, signal: ac.signal },
  );
  const ms = Date.now() - t0;

  assert.equal(r.exitCode, 1, `中止后退出码应为 1（非 0），实际 ${r.exitCode}`);
  assert.ok(ms < 1200, `abort 后仍耗 ${ms}ms（命令本身 2500ms）—— 说明只杀了外层 shell，孙进程还在跑`);
  assert.equal(fs.existsSync(marker), false, "命令被中止了却仍写出了文件 —— 孙进程没被杀");
  return `${ms}ms，无副作用`;
});

await checkAsync("★ 已 abort 的信号（后置检查）也能立刻生效", async () => {
  const ops = createSandboxedBashOperations({
    sandboxConfig: () => ({ ...DEFAULT_SANDBOX_CONFIG, mode: "off", timeoutSec: 60 }),
    workspace: () => abortWs,
    isAutonomous: () => false,
  });
  const ac = new AbortController();
  ac.abort(); // 传入时就已中止
  const t0 = Date.now();
  const r = await ops.exec("sleep 5; echo NEVER", abortWs, { onData: () => {}, signal: ac.signal });
  const ms = Date.now() - t0;
  assert.ok(ms < 1200, `预先 abort 仍耗 ${ms}ms —— 没在启动时检查 signal.aborted`);
  assert.equal(r.exitCode, 1);
  return `${ms}ms`;
});

fs.rmSync(abortWs, { recursive: true, force: true });

/* ─────────── 6. 结构：杀进程组（孤儿问题的根因） ─────────── */

/**
 * 只 kill 外层进程是不够的：`shell: true` 时真正干活的是 sh 的子孙。
 * 这条锁住"两条通道都开了 detached 且用 -pid 杀组"，防止有人为了
 * "看起来更简单"把它改回去 —— 改回去后行为断言仍可能通过（见上一条的
 * 耗时判据说明），但孤儿进程会在用户看不到的地方继续改文件。
 */
await checkAsync("★ 宿主/容器两条通道都用进程组终止（detached + -pid）", async () => {
  const src = fs.readFileSync(path.resolve("electron/cerebro/sandbox-exec.ts"), "utf8");
  const detached = (src.match(/detached:\s*true/g) ?? []).length;
  assert.ok(detached >= 1, "spawnOnHost 没开 detached，无法整组终止");
  assert.match(src, /process\.kill\(-child\.pid/, "没有用 process.kill(-pid) 杀进程组");
  const seatbelt = fs.readFileSync(path.resolve("electron/cerebro/seatbelt-exec.ts"), "utf8");
  assert.match(seatbelt, /detached:\s*true/, "seatbelt 通道没开 detached");
  assert.match(seatbelt, /process\.kill\(-child\.pid/, "seatbelt 没杀进程组");
  const bwrap = fs.readFileSync(path.resolve("electron/cerebro/linux-sandbox.ts"), "utf8");
  assert.match(bwrap, /detached:\s*true/, "bwrap 通道没开 detached");
  assert.match(bwrap, /process\.kill\(-child\.pid/, "bwrap 没杀进程组");
  return "三条通道均为组杀";
});

console.log(
  fails === 0
    ? `\n✅ 模型 bash 沙箱门禁通过（${passed} 项）`
    : `\n❌ ${fails} 项失败`,
);
process.exit(fails === 0 ? 0 : 1);
