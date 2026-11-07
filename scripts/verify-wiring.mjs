/**
 * verify-wiring —— mandate 与 effect 队列接线进真实链路的门禁。
 * 不启动 Electron，不连模型。
 *
 * 判据：
 *   1. mandate 接进 gateShell：签发后同前缀命令静默放行，不同前缀仍弹卡。
 *   2. deny 规则恒赢：Mandate 覆盖的命令被规则 deny 时仍拦截。
 *   3. 规则热更撤销全部 Mandate：reloadApprovalRules 后授权失效。
 *   4. 工作图写回与 effect 同事务：record_fact 后 drain 才执行通知；
 *      崩溃重开库后 effect 仍在。
 *   5. 不传队列时 WorkGraphRuntime 行为不变（facts 照样写回）。
 *   6. 审批卡经 resolveApproval("always") 才签发，不走调试签发。
 *   7. 生产挂载自带队列：工具写回后 drain；重开挂载能补执行崩溃留下的 effect。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const built = path.join(root, "dist-electron");

async function load(rel) {
  const source = path.join(built, rel.slice("electron/".length)).replace(/\.ts$/, ".js");
  return import(pathToFileURL(source).href + `?t=${Date.now()}`);
}

/**
 * 构造一个最小 PiRuntime（只用于 gateShell 判定，不起会话）。
 *
 * pi-runtime 顶层 import 了 electron，node 直跑会炸 —— 用自定义 loader
 * 把 electron 解析成桩模块。桩只需要 `app`（构造函数读 userData 路径），
 * 其余导出不会在判定链路里被触达。
 */
async function makeRuntime(userDataDir) {
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-stub-"));
  /*
   * electron 桩必须是「带 package.json 的目录」：Node 对无 package.json 的
   * 目录按 CJS 解析，named export 会直接炸。type:module 让 .js 按 ESM 处理。
   */
  const stubPkg = path.join(stubDir, "electron-stub");
  fs.mkdirSync(stubPkg);
  fs.writeFileSync(path.join(stubPkg, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(stubPkg, "index.js"), `/**
 * electron 通用桩：判定链路不触达任何 electron API，
 * 但 import 图很深，缺哪个具名导出就炸哪个。用 Proxy 兜底全部具名导出。
 */
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
export const app = { getPath: () => ${JSON.stringify(userDataDir)}, isPackaged: false, getVersion: () => "test" };
export default new Proxy({ app }, { get: (t, k) => (k in t ? t[k] : stub) });
export const BrowserWindow = stub;
export const session = stub;
export const safeStorage = stub;
export const WebContentsView = stub;
export const ipcMain = stub;
export const dialog = stub;
export const shell = stub;
export const screen = stub;
`);
  const loader = path.join(stubDir, "loader.mjs");
  fs.writeFileSync(loader, `export async function resolve(specifier, ctx, next) {
  if (specifier === "electron") return { url: ${JSON.stringify(pathToFileURL(path.join(stubPkg, "index.js")).href)}, shortCircuit: true };
  return next(specifier, ctx);
}
`);
  const { spawnSync } = await import("node:child_process");
  const probe = path.join(stubDir, "probe.mjs");
  fs.writeFileSync(probe, `import { register } from "node:module";
import { pathToFileURL } from "node:url";
register(${JSON.stringify(pathToFileURL(loader).href)});
process.env.CEREBRO_E2E = "1";
const mod = await import(pathToFileURL(${JSON.stringify(path.join(built, "pi-runtime.js"))}).href + "?t=" + Date.now());
const events = [];
const rt = new mod.PiRuntime({ userDataDir: ${JSON.stringify(userDataDir)}, workspaceDir: ${JSON.stringify(userDataDir)}, model: "test" }, (e) => events.push(e));
const [cmd, arg] = process.argv.slice(2);
if (cmd === "gate") {
  const r = await rt.__debugGate("bash", { command: arg });
  process.stdout.write("\\n__WIRE__" + JSON.stringify(r) + "\\n");
} else if (cmd === "issue-then-gate") {
  const [prefix, command] = arg.split("||");
  rt.__debugIssueMandate("bash", prefix);
  const r = await rt.__debugGate("bash", { command });
  process.stdout.write("\\n__WIRE__" + JSON.stringify({ ...r, count: rt.__debugMandateCount() }) + "\\n");
} else if (cmd === "reload") {
  rt.__debugIssueMandate("bash", arg);
  const before = await rt.__debugGate("bash", { command: arg });
  rt.reloadApprovalRules();
  const after = await rt.__debugGate("bash", { command: arg });
  process.stdout.write("\\n__WIRE__" + JSON.stringify({ before: before.outcome, after: after.outcome, count: rt.__debugMandateCount() }) + "\\n");
} else if (cmd === "card") {
  const [prefix, command] = arg.split("||");
  const pending = rt.__debugGateAwait("bash", { command: prefix });
  const listed = [];
  for (let i = 0; i < 40 && listed.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 25));
    listed.push(...rt.pendingApprovalList());
  }
  if (listed.length === 0) {
    process.stdout.write("\\n__WIRE__" + JSON.stringify({ error: "审批卡没有发出" }) + "\\n");
  } else {
    const card = listed[0];
    const applied = rt.resolveApproval(card.id, "always");
    const first = await pending;
    const same = await rt.__debugGate("bash", { command });
    const other = await rt.__debugGate("bash", { command: "git push origin main" });
    process.stdout.write("\\n__WIRE__" + JSON.stringify({
      applied,
      cardTool: card.tool,
      cardTarget: card.command,
      first: first.outcome,
      same: same.outcome,
      other: other.outcome,
      count: rt.__debugMandateCount(),
    }) + "\\n");
  }
}
`);
  const run = (args) => {
    const r = spawnSync(process.execPath, [probe, ...args], { encoding: "utf-8", timeout: 60_000 });
    if (r.status !== 0) throw new Error(`probe 失败: ${(r.stderr || r.stdout).slice(0, 400)}`);
    const line = r.stdout.split("\n").find((l) => l.startsWith("__WIRE__"));
    if (!line) throw new Error(`probe 无结果行: ${r.stdout.slice(0, 300)}`);
    return JSON.parse(line.slice("__WIRE__".length));
  };
  return { run };
}

test("mandate 接线：签发后同前缀静默放行，异前缀仍弹卡", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-md-"));
  const { run } = await makeRuntime(dir);
  const before = run(["gate", "git status"]);
  assert.equal(before.outcome, "pending", "无授权时应待审批");

  const same = run(["issue-then-gate", "git status||git status --short"]);
  assert.equal(same.outcome, "allowed", "同前缀应被 mandate 静默放行");
  assert.equal(same.count.live, 1);

  const other = run(["issue-then-gate", "git status||git push origin main"]);
  assert.equal(other.outcome, "pending", "异前缀不在授权范围，仍弹卡");
});

test("deny 规则恒赢：mandate 覆盖不了被规则禁止的命令", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-deny-"));
  fs.writeFileSync(path.join(dir, "policy-rules.json"), JSON.stringify({
    deny: ["bash(git push:*)"], allow: [], ask: [],
  }));
  const { run } = await makeRuntime(dir);
  const r = run(["issue-then-gate", "git||git push --force origin main"]);
  assert.equal(r.outcome, "blocked", "deny 规则应压过 mandate");
});

test("规则热更撤销全部 mandate", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-reload-"));
  const { run } = await makeRuntime(dir);
  const r = run(["reload", "git status"]);
  assert.equal(r.before, "allowed", "热更前应放行");
  assert.equal(r.after, "pending", "热更后授权失效，回到弹卡");
  assert.equal(r.count.live, 0, "热更后应全部撤销");
});

test("工作图写回与 effect 同事务：drain 才执行，崩溃可恢复", async () => {
  const { WorkGraphStore } = await load("electron/cerebro/workgraph/store.ts");
  const { EffectQueue } = await load("electron/cerebro/workgraph/effects.ts");
  const { WorkGraphRuntime } = await load("electron/cerebro/workgraph/runtime.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-fx-"));
  const file = path.join(dir, "wg.db");

  const store = new WorkGraphStore(file);
  const queue = new EffectQueue(store.queueAccessForTest());
  const notified = [];
  queue.register("workgraph.written", (p) => notified.push(p));
  const rt = new WorkGraphRuntime(store, queue);

  const taskId = rt.open("接线测试");
  const added = rt.call(taskId, { role: "planner", name: "add_work", args: { title: "第一步" } });
  const workId = /已派工\s+([\w-]+)/.exec(added.text)[1];
  const written = rt.call(taskId, {
    role: "worker", name: "record_fact",
    args: { workId, body: "完成了第一步" },
  });
  assert.equal(written.ok, true);
  assert.deepEqual(notified, [], "commit 后未 drain 不应执行");
  assert.equal(queue.list("pending").length, 1, "effect 应随事务落库");

  /* 模拟崩溃：弃用旧实例，重开同一个库 */
  const store2 = new WorkGraphStore(file);
  const queue2 = new EffectQueue(store2.queueAccessForTest());
  const recovered = [];
  queue2.register("workgraph.written", (p) => recovered.push(p.factId));
  assert.equal(queue2.drain(), 1, "恢复后 effect 仍在并执行");
  assert.equal(recovered.length, 1);
  assert.match(recovered[0], /^fact-for-/);
});

test("审批卡点总是允许才签发：同前缀放行，异前缀仍弹卡", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-card-"));
  const { run } = await makeRuntime(dir);
  const r = run(["card", "git status||git status --short"]);
  assert.equal(r.error, undefined, r.error ?? "");
  assert.equal(r.applied, true, "必须经 resolveApproval 回写");
  assert.equal(r.cardTool, "bash");
  assert.match(r.cardTarget, /git status/);
  assert.equal(r.first, "allowed", "点总是允许后本次应放行");
  assert.equal(r.same, "allowed", "同前缀后续命令应静默放行");
  assert.equal(r.other, "pending", "异前缀不在授权范围");
  assert.equal(r.count.live, 1);
});

test("生产挂载带队列：写回后 drain 执行，重开挂载能恢复未执行的 effect", async () => {
  const { mountWorkGraph } = await load("electron/cerebro/workgraph/mount.ts");
  const { WorkGraphStore } = await load("electron/cerebro/workgraph/store.ts");
  const { EffectQueue } = await load("electron/cerebro/workgraph/effects.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-mount-"));

  const mounted = mountWorkGraph(dir, "生产接线", "task-prod");
  let role = "planner";
  const tools = mounted.tools(() => role, (turn) => { role = turn.role; });
  const add = tools.find((t) => t.name === "add_work");
  const record = tools.find((t) => t.name === "record_fact");
  assert.ok(add && record, "生产挂载应交出工作图工具");

  const added = await add.execute("c1", { title: "写回一步" });
  const workId = /已派工\s+([\w-]+)/.exec(added.details.text)?.[1];
  assert.ok(workId, `派工应返回工作项编号，实际：${added.details.text}`);
  assert.equal(role, "worker", "派工成功后应切到 worker 再写回");
  const written = await record.execute("c2", { workId, body: "生产路径写回" });
  assert.equal(written.details.ok, true);

  const live = new EffectQueue(new WorkGraphStore(path.join(dir, "graph.sqlite")).queueAccessForTest());
  assert.equal(live.list("pending").length, 0, "工具执行后应已 drain");
  assert.equal(live.list("done").length, 1, "写回副作用应已执行");

  /* 崩溃窗口：状态与 effect 已提交，drain 还没跑。重开生产挂载必须补执行。 */
  const crashDir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-mount-crash-"));
  const store = new WorkGraphStore(path.join(crashDir, "graph.sqlite"));
  const parked = new EffectQueue(store.queueAccessForTest());
  const taskId = "task-crash";
  store.openTask("崩溃恢复", taskId);
  store.addNode({ taskId, kind: "goal", title: "目标", id: `${taskId}-goal` });
  store.addNode({ taskId, kind: "work", title: "未通知", id: "work-1" });
  parked.enqueue({ key: "written:task-crash", kind: "workgraph.written", payload: { taskId, factId: "fact-for-work-1" } });
  assert.equal(parked.list("pending").length, 1);

  const logs = [];
  const orig = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    mountWorkGraph(crashDir, "崩溃恢复", taskId);
  } finally {
    console.log = orig;
  }
  const after = new EffectQueue(new WorkGraphStore(path.join(crashDir, "graph.sqlite")).queueAccessForTest());
  assert.equal(after.list("pending").length, 0, "重开挂载应 drain 崩溃前的 effect");
  assert.equal(after.list("done").length, 1);
  assert.match(logs.join("\n"), /恢复执行 1 条/);
});

test("不传队列时 WorkGraphRuntime 行为不变", async () => {
  const { WorkGraphStore } = await load("electron/cerebro/workgraph/store.ts");
  const { WorkGraphRuntime } = await load("electron/cerebro/workgraph/runtime.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-plain-"));
  const rt = new WorkGraphRuntime(new WorkGraphStore(path.join(dir, "wg.db")));
  const taskId = rt.open("无队列");
  const added = rt.call(taskId, { role: "planner", name: "add_work", args: { title: "一步" } });
  const workId = /已派工\s+([\w-]+)/.exec(added.text)[1];
  const written = rt.call(taskId, { role: "worker", name: "record_fact", args: { workId, body: "结果" } });
  assert.equal(written.ok, true);
  assert.match(written.text, /事实 fact-for-/);
});
