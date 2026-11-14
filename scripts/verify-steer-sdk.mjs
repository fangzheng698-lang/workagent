/**
 * 用真实 Pi SDK 会话验证插话链路依赖的三个契约（不需要 Electron 窗口）。
 *
 * 本机执行沙箱会拦住 Electron 主进程的宿主初始化，窗口级 e2e 不稳定；
 * 但"插话是否真的进了队列 / 队列事件长什么样 / clearQueue 能否取回原文"
 * 可以直接对着 SDK 真跑，这三条正是 P0 设计的前提，不能只靠读源码。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * 进程级看门狗。实测 SDK 包的模块求值会同步阻塞主线程（`import()` 之后
 * 连 setTimeout 都触发不了），所以脚本内超时救不了；必须由不加载 SDK 的
 * 父进程负责 30s 硬杀，并明确报出「卡在 Pi SDK 模块加载」而不是静默挂死。
 */
if (process.env.CORTEX_SDK_CHILD !== "1") {
  /**
   * 注入式 IDE（如 WorkBuddy）会通过 NODE_OPTIONS=--require=<language-shim>
   * 给每个 Node 子进程挂同步钩子。实测该钩子会让 Pi SDK 包的模块求值
   * 永久阻塞主线程（连脚本内 setTimeout 都触发不了）。门禁验证的是 SDK
   * 契约，不是宿主的注入钩子，因此子进程一律用干净环境启动。
   */
  const cleanEnv = { ...process.env, CORTEX_SDK_CHILD: "1" };
  delete cleanEnv.NODE_OPTIONS;
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    env: cleanEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  /** 收集子进程输出：超时时报「最后走到哪一步」，别把所有卡点都归给模块加载。 */
  let tail = "";
  const relay = (stream, chunk) => {
    const s = String(chunk);
    stream.write(s);
    tail = (tail + s).slice(-1600);
  };
  child.stdout.on("data", (c) => relay(process.stdout, c));
  child.stderr.on("data", (c) => relay(process.stderr, c));
  const watchdog = setTimeout(() => {
    const stages = tail.split("\n").filter((l) => /^\s+\[\s*\d+ms\]/.test(l));
    const last = stages.at(-1)?.trim() ?? "（子进程无任何阶段打点，多为模块求值阻塞）";
    console.error(`[FATAL] verify-steer-sdk：子进程 30s 未完成，最后阶段 ${last}，已强杀`);
    try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
  }, 30_000);
  /** 等两个管道都 close 再退出，否则父进程会把子进程最后几行输出吞掉。 */
  const code = await new Promise((resolve) => {
    let codeVal = null;
    let closed = 0;
    const finish = () => { if (codeVal !== null && closed >= 2) resolve(codeVal); };
    child.on("exit", (c, sig) => { codeVal = sig ? 2 : (c ?? 1); finish(); });
    child.stdout.on("close", () => { closed += 1; finish(); });
    child.stderr.on("close", () => { closed += 1; finish(); });
  });
  clearTimeout(watchdog);
  process.exit(code);
}

/**
 * 子进程内再做阶段打点：SDK 加载成功之后，loader.reload / createAgentSession
 * 各自卡在哪一步也能一眼看到。父进程看门狗是兜底，这里只负责进展可见。
 */
const started = Date.now();
const HARD_TIMEOUT_MS = 30_000;
let stage = "import";
let ws = "";
const timer = setTimeout(() => {
  console.error(`[FATAL] Pi SDK 门禁 ${HARD_TIMEOUT_MS}ms 未完成，卡在阶段：${stage}`);
  if (ws) {
    try { fs.rmSync(ws, { recursive: true, force: true }); } catch { /* 已清理 */ }
  }
  process.exit(2);
}, HARD_TIMEOUT_MS);
const mark = (s) => {
  stage = s;
  console.log(`  [${String(Date.now() - started).padStart(5)}ms] ${s}`);
};

/**
 * SDK 包必须动态 import：静态 ESM 模块图加载卡住时，下面的超时 timer
 * 还没注册，外层只能被 SIGTERM 杀掉、拿不到任何线索。
 */
mark("import @earendil-works/pi-coding-agent");
const {
  createAgentSession, DefaultResourceLoader, getAgentDir,
  SessionManager, SettingsManager,
} = await import("@earendil-works/pi-coding-agent");
mark("sdk imported");

let fails = 0;
const check = (label, fn) => {
  try { fn(); console.log(`✅ ${label}`); }
  catch (e) { fails++; console.log(`❌ ${label}  ${e.message}`); }
};

ws = path.join(os.tmpdir(), `cortex-steer-sdk-${Date.now()}`);
fs.mkdirSync(ws, { recursive: true });
mark("loader.reload");
const agentDir = getAgentDir();
const loader = new DefaultResourceLoader({
  cwd: ws, agentDir,
  settingsManager: SettingsManager.create(ws, agentDir),
});
await loader.reload();
mark("createAgentSession");
const { session } = await createAgentSession({
  cwd: ws, agentDir,
  sessionManager: SessionManager.inMemory(ws),
  resourceLoader: loader,
});
mark("session ready");

const updates = [];
const unsubscribe = session.subscribe((e) => {
  if (e.type === "queue_update") updates.push([...e.steering]);
});

try {
  const disposition = await session.steer("SDK-STEER-MARKER");
  check("steer 返回 SDK 的 queued/handled 语义", () => {
    assert.ok(disposition === "queued" || disposition === "handled", String(disposition));
  });
  check("入队触发 queue_update，且带完整队列文本", () => {
    assert.ok(updates.length >= 1, `收到 ${updates.length} 次`);
    assert.ok(updates.at(-1).includes("SDK-STEER-MARKER"), JSON.stringify(updates));
  });
  check("queue_update 的 steering 是 string[]（不是 SDK 消息对象）", () => {
    assert.ok(updates.at(-1).every((x) => typeof x === "string"));
  });

  const before = updates.length;
  const cleared = session.clearQueue();
  check("clearQueue 取回未送达原文（供停止时回填输入框）", () => {
    assert.ok(cleared.steering.includes("SDK-STEER-MARKER"), JSON.stringify(cleared));
    assert.ok(Array.isArray(cleared.followUp));
  });
  check("clearQueue 也会发一次 queue_update（清空快照）", () => {
    assert.ok(updates.length > before, `before=${before} after=${updates.length}`);
    assert.equal(updates.at(-1).length, 0, JSON.stringify(updates.at(-1)));
  });
  check("清空后队列确实是空的", () => {
    assert.equal(session.pendingMessageCount, 0);
  });
} finally {
  unsubscribe?.();
  session.dispose();
  fs.rmSync(ws, { recursive: true, force: true });
}

clearTimeout(timer);
if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\nPi SDK 插话队列契约门禁通过");
