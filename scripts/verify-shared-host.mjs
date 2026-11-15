/**
 * 共享会话宿主：一个进程挂多条会话，事件和调用按 id 分开。
 *
 * 这是多会话并行真正会卡住的地方，源码形态守不住：
 *   · 停放只清本地 sink、不通知宿主 → 后台事件灌进当前画面
 *   · drop 拆光 / 退出进程 → 一条回收把别人的任务掐掉
 *   · prompt 用全局忙态当理由 → A 在跑，B 发不出去
 *
 * 协议用父进程里的假 parentPort 跑真实 session-host.js。
 * 不启 Electron，不建 PiRuntime（init 会去拉 SDK，那是另一层）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hostJs = path.join(root, "dist-electron", "session-host.js");
const mainSrc = fs.readFileSync(path.join(root, "electron", "main.ts"), "utf8");
const proxySrc = fs.readFileSync(path.join(root, "electron", "runtime-proxy.ts"), "utf8");

function strip(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
}

const HARNESS = `
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const inbox = new EventEmitter();
const hostTag = process.env.CORTEX_HOST_TAG;
process.parentPort = {
  postMessage(msg) {
    if (process.send) process.send({ ...msg, __tag: hostTag });
  },
  on(ev, fn) {
    if (ev === "message") inbox.on("message", fn);
  },
};
process.on("message", (msg) => {
  inbox.emit("message", { data: msg });
});

/*
 * 真 PiRuntime 会拉 SDK 和模型目录，测的不是协议。
 * 这里换成同目录的假模块：start 立刻成功，prompt 按 id 发一条事件。
 * 宿主的 Map / drop / eventSink 仍是编译产物里的真代码。
 */
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-host-"));
const stub = path.join(stubDir, "pi-runtime.js");
fs.writeFileSync(stub, \`
export class PiRuntime {
  constructor(opts, emit) {
    this.opts = opts;
    this.emit = emit;
    this.workspace = "/tmp/ws-" + (opts.conversationId || "x");
    this.modelName = "stub";
  }
  async start() {}
  conversationKey() {
    return this.opts.projectId
      ? this.opts.projectId + "::" + this.opts.conversationId
      : String(this.opts.conversationId || "");
  }
  currentConversationId() { return String(this.opts.conversationId || ""); }
  async prompt(text) {
    this.emit({ type: "text", text: String(text), who: this.currentConversationId() });
    return "ok";
  }
  sessionBusy() { return false; }
  async dispose() { this.disposed = true; }
}
\`);
const hostSrc = fs.readFileSync(process.env.CORTEX_HOST_ENTRY, "utf8")
  .replace('from "./pi-runtime.js"', 'from ' + JSON.stringify(pathToFileURL(stub).href));
const patched = path.join(stubDir, "session-host.js");
fs.writeFileSync(patched, hostSrc);
process.argv.push("--entry-dir=" + stubDir);
await import(pathToFileURL(patched).href);
`;

function startHost() {
  assert.equal(fs.existsSync(hostJs), true, "先编译 dist-electron/session-host.js");
  const tag = `host-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", HARNESS], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, CORTEX_HOST_ENTRY: hostJs, CORTEX_HOST_TAG: tag },
  });
  let stderr = "";
  child.stderr?.on("data", (buf) => {
    stderr += String(buf);
  });
  child.stdout?.on("data", () => {});
  const queue = [];
  const waiters = [];
  const rawSeen = [];
  child.on("message", (msg) => {
    rawSeen.push(msg?.t + ":" + (msg?.id ?? "") + ":" + (msg?.seq ?? ""));
    if (msg?.__tag !== tag) return;
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  const next = (ms = 2000) => new Promise((resolve, reject) => {
    if (queue.length) {
      resolve(queue.shift());
      return;
    }
    const timer = setTimeout(() => {
      const i = waiters.indexOf(wrapped);
      if (i >= 0) waiters.splice(i, 1);
      reject(new Error(`宿主无回包 tag=${tag} seen=${rawSeen.join(",")}${stderr ? ` stderr=${stderr.slice(-400)}` : ""}`));
    }, ms);
    const wrapped = (msg) => {
      clearTimeout(timer);
      resolve(msg);
    };
    waiters.push(wrapped);
  });
  return {
    child,
    pending() {
      return queue.slice();
    },
    send(msg) {
      child.send(msg);
    },
    next,
    async until(pred, ms = 2000) {
      const deadline = Date.now() + ms;
      const held = [];
      try {
        while (Date.now() < deadline) {
          const msg = await next(Math.max(1, deadline - Date.now()));
          if (pred(msg)) return msg;
          held.push(msg);
        }
      } finally {
        if (held.length) queue.unshift(...held);
      }
      throw new Error(`没等到期望回包 seen=${rawSeen.join(",")}`);
    },
    kill() {
      child.kill("SIGKILL");
    },
  };
}

test("一个宿主里两条会话的事件按 id 分开，drop 不拆另一条", async () => {
  const host = startHost();
  try {
    const up = await host.next();
    assert.equal(up.t, "host-up");

    host.send({
      t: "call", id: "sess-a", seq: 1, method: "init",
      args: [{ conversationId: "sess-a" }],
    });
    host.send({
      t: "call", id: "sess-b", seq: 2, method: "init",
      args: [{ conversationId: "sess-b" }],
    });
    const readyA = await host.until((m) => m.t === "ready" && m.id === "sess-a");
    const readyB = await host.until((m) => m.t === "ready" && m.id === "sess-b");
    assert.equal(readyA.info.conversationId, "sess-a");
    assert.equal(readyB.info.conversationId, "sess-b");

    host.send({ t: "eventSinkOff", id: "sess-a" });
    host.send({ t: "call", id: "sess-a", seq: 3, method: "prompt", args: ["from-a"] });
    host.send({ t: "call", id: "sess-b", seq: 4, method: "prompt", args: ["from-b"] });

    const resultA = await host.until((m) => m.t === "result" && m.seq === 3);
    const resultB = await host.until((m) => m.t === "result" && m.seq === 4);
    const eventB = await host.until((m) => m.t === "event" && m.id === "sess-b");
    assert.equal(resultA.ok, true);
    assert.equal(resultB.ok, true);
    assert.equal(eventB.event.who, "sess-b");
    assert.equal(eventB.event.text, "from-b");
    const leaked = host.pending().filter((m) => m.t === "event" && m.id === "sess-a");
    assert.equal(leaked.length, 0, "停放的 A 不得把事件打出来");

    host.send({ t: "eventSinkOn", id: "sess-a" });
    const replay = await host.until((m) => m.t === "event" && m.id === "sess-a");
    assert.equal(replay.event.text, "from-a", "接回时必须补上停放期间的事件，不能丢也不能串到 B");

    host.send({ t: "drop", id: "sess-a", seq: 7 });
    const dropped = await host.until((m) => m.t === "result" && m.seq === 7);
    assert.equal(dropped.id, "sess-a");
    assert.equal(dropped.ok, true);

    host.send({ t: "call", id: "sess-b", seq: 8, method: "sessionBusy", args: [] });
    const stillThere = await host.until((m) => m.t === "result" && m.seq === 8);
    assert.equal(stillThere.id, "sess-b");
    assert.equal(stillThere.ok, true);
    assert.equal(stillThere.value, false);

    host.send({ t: "call", id: "sess-a", seq: 9, method: "sessionBusy", args: [] });
    const gone = await host.until((m) => m.t === "result" && m.seq === 9);
    assert.equal(gone.ok, false);
    assert.match(String(gone.value), /未初始化/);

    const exited = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 400);
      host.child.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    assert.equal(exited, false, "drop 一条后宿主进程必须还在");
  } finally {
    host.kill();
  }
});

test("没有 id 的 drop 不得拆光，dispose 才退出", async () => {
  const host = startHost();
  try {
    await host.until((m) => m.t === "host-up");
    host.send({ t: "drop", seq: 1 });
    const dropped = await host.until((m) => m.t === "result" && m.seq === 1);
    assert.equal(dropped.ok, true);
    const alive = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), 300);
      host.child.once("exit", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    assert.equal(alive, true, "无 id 的 drop 退出了宿主");

    host.send({ t: "dispose", seq: 2 });
    const gone = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 2000);
      host.child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(gone, 0);
  } finally {
    host.kill();
  }
});

test("代理停发后不把后台事件打进当前画面，接回时补上", async () => {
  const tmp = path.join(root, "dist-electron", `runtime-proxy-under-test-${Date.now()}.mjs`);
  const { build } = await import("esbuild");
  await build({
    entryPoints: [path.join(root, "electron/runtime-proxy.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: tmp,
    logLevel: "silent",
    external: ["electron"],
  });
  const mod = await import(`${pathToFileURL(tmp).href}?t=${Date.now()}`);
  fs.rmSync(tmp, { force: true });

  const posted = [];
  const proc = new EventEmitter();
  proc.postMessage = (msg) => posted.push(msg);
  proc.kill = () => {};
  const seen = [];
  const proxy = mod.spawnRuntimeProxy(proc, "sess-a", () => {}, { sharedExit: true });
  proxy.setEventSink((e) => seen.push(e));
  proc.emit("message", { t: "event", id: "sess-a", event: { type: "text", text: "while-looking" } });
  assert.deepEqual(seen.map((e) => e.text), ["while-looking"]);

  proxy.setEventSink(null);
  assert.equal(posted.at(-1)?.t, "eventSinkOff");
  proc.emit("message", { t: "event", id: "sess-a", event: { type: "text", text: "while-parked" } });
  proc.emit("message", { t: "event", id: "sess-b", event: { type: "text", text: "other" } });
  assert.deepEqual(seen.map((e) => e.text), ["while-looking"], "停放期间不得打进当前画面");

  const after = [];
  proxy.setEventSink((e) => after.push(e));
  assert.equal(posted.at(-1)?.t, "eventSinkOn");
  assert.deepEqual(after.map((e) => e.text), ["while-parked"], "接回只补自己的，不带上别人的");
});

test("切走必须停发，发送不得再被别的会话的忙态拦住", () => {
  const main = strip(mainSrc);
  const proxy = strip(proxySrc);
  const park = main.slice(main.indexOf("function parkRuntime"), main.indexOf("function touchHost"));
  assert.match(park, /setEventSink\(null\)/, "停放必须通知代理停发");
  assert.doesNotMatch(park, /setEventSink\(\(\) => \{\}\)/, "空函数仍会被当成有 sink");

  assert.match(proxy, /eventSinkOff/);
  assert.match(proxy, /eventSinkOn/);
  assert.match(proxy, /mutedBuffer/, "停发窗口里的事件必须留着，不能丢掉也不能打进当前画面");

  const prompt = main.slice(main.indexOf('ipcMain.handle("pi:prompt"'), main.indexOf('ipcMain.handle("pi:prompt"') + 900);
  assert.doesNotMatch(prompt, /另一条会话还在执行/, "prompt 不得再用全局执行态当拒绝理由");
  assert.doesNotMatch(prompt, /anyRuntimeExecuting\(\)/, "prompt 不得扫别的会话的执行态");
  assert.match(prompt, /pendingStartKey/, "自己这条还在 start 时要等，而不是当成别的会话在忙");
});
