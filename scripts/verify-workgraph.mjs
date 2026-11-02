/**
 * M1–M4 门禁。不启动 Electron，不连模型。
 *
 * 判据：
 *   1. 未标域时，编码预设工具名与入参逐项相同。
 *   2. 渗透域命中后，域 MCP 工具名才出现；离开该域后消失。
 *   3. 默认启动文件不 import 工作图。
 *   4. 工作图重启后还能读回；默认路径不建库。
 *   5. worker 不能派工。写回一条 fact 后，只领取依赖已满足的下一步。
 *   6. 没有证据不能记漏洞。渗透技能不在启动补种名单里。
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
  const source = rel.startsWith("electron/")
    ? path.join(built, rel.slice("electron/".length)).replace(/\.ts$/, ".js")
    : path.join(root, rel);
  const href = pathToFileURL(source).href;
  return import(`${href}?t=${Date.now()}`);
}

test("M1 未标域时编码工具名不变，命中域才追加", async () => {
  const { readMcpCatalog, toolsVisibleToExpert } = await load("electron/cerebro/domain-binding.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wg-mcp-"));
  const file = path.join(dir, "mcp.json");
  fs.writeFileSync(file, JSON.stringify({
    mcpServers: {
      shared: { command: "echo", toolNames: ["shared_lookup"] },
      pentest: { command: "echo", domains: ["pentest"], toolNames: ["report_finding"] },
      off: { command: "echo", domains: ["pentest"], enabled: false, toolNames: ["hidden_scan"] },
    },
  }));
  const catalog = readMcpCatalog(file);
  const coding = ["read", "write", "bash"];
  const plain = toolsVisibleToExpert(coding, catalog, ["coding"]);
  assert.deepEqual(plain, coding);
  assert.notEqual(plain, coding);

  const pentest = toolsVisibleToExpert(coding, catalog, ["Pentest"]);
  assert.deepEqual(pentest, ["read", "write", "bash", "report_finding"]);
  assert.equal(pentest.includes("shared_lookup"), false);
  assert.equal(pentest.includes("hidden_scan"), false);

  const left = toolsVisibleToExpert(coding, catalog, []);
  assert.deepEqual(left, coding);
});

test("M1 applyPreset 使用域视野，不改预设数组", () => {
  const main = fs.readFileSync(path.join(root, "electron/main.ts"), "utf8");
  const fn = main.slice(main.indexOf("function applyPreset"));
  assert.match(fn, /toolsVisibleToExpert\(/);
  assert.match(fn, /readMcpCatalog\(runtime\.mcpConfigPath\(\)\)/);
  assert.match(fn, /runtime\.setActiveTools\(visibleTools\)/);
  assert.doesNotMatch(fn.slice(0, fn.indexOf("function createWindow")), /preset\.tools\.push\(/);
});

test("M2/M3 默认启动不 import 工作图", () => {
  const files = ["electron/main.ts", "electron/pi-runtime.ts", "electron/bootstrap.cjs"];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(root, rel)).toString("utf8").replaceAll("\u0000", "");
    assert.equal(text.includes("workgraph/store"), false, rel);
    assert.equal(text.includes("workgraph/engine"), false, rel);
    assert.equal(text.includes("pentest-pack"), false, rel);
  }
});

test("M2 工作图重启可读回，且测试外不建库", async () => {
  const { WorkGraphStore } = await load("electron/cerebro/workgraph/store.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wg-store-"));
  const file = path.join(dir, "nested", "graph.sqlite");
  const first = new WorkGraphStore(file);
  const taskId = first.openTask("隔离任务", "task-fixed");
  first.addNode({ taskId, kind: "goal", title: "证明目标", id: "goal-1", status: "open" });
  first.close();

  const second = new WorkGraphStore(file);
  const nodes = second.listNodes(taskId);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].id, "goal-1");
  assert.equal(nodes[0].kind, "goal");
  second.close();
  assert.equal(fs.existsSync(path.join(root, "graph.sqlite")), false);
});

test("M3 写回后只领依赖已满足的下一步，worker 不能派工", async () => {
  const { WorkGraphStore } = await load("electron/cerebro/workgraph/store.ts");
  const { WorkGraphEngine, toolsForRole } = await load("electron/cerebro/workgraph/engine.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wg-engine-"));
  const store = new WorkGraphStore(path.join(dir, "graph.sqlite"));
  const taskId = store.openTask("闭环");
  store.addNode({ taskId, kind: "work", title: "先取证", id: "work-1" });
  store.addNode({
    taskId, kind: "work", title: "再验证", id: "work-2", dependsOn: ["fact-1"],
  });

  const plans = [];
  const runs = [];
  const engine = new WorkGraphEngine(store, {
    plan(nodes) {
      plans.push(nodes.map((node) => node.id));
      return [{ title: "不该在可领时派工" }];
    },
    run(work) {
      runs.push(work.id);
      return { factTitle: "已取证", factBody: "响应原文" };
    },
  });

  const first = engine.tick(taskId);
  assert.deepEqual(runs, ["work-1"]);
  assert.deepEqual(plans, []);
  assert.equal(first.skipped.length, 1);
  const fact = store.getNode(first.writtenFacts[0]);
  assert.equal(fact.kind, "fact");
  assert.equal(fact.status, "done");

  store.setStatus(fact.id, "done");
  store.addNode({
    taskId, kind: "fact", title: "补齐依赖", id: "fact-1", status: "done",
  });
  const second = engine.tick(taskId);
  assert.deepEqual(second.claimed, ["work-2"]);
  assert.equal(second.skipped.length, 0);

  const worker = toolsForRole("worker", ["bash", "add_work", "read"]);
  assert.deepEqual(worker.rejected, ["add_work"]);
  assert.equal(worker.tools.includes("add_work"), false);
  const planner = toolsForRole("planner", ["bash", "add_work"]);
  assert.deepEqual(planner.rejected, ["bash"]);
  assert.deepEqual(planner.tools, ["add_work"]);
  store.close();
});

test("M4 无证据拒绝漏洞，技能不进默认补种", async () => {
  const { acceptFinding, pentestRoleTools, pentestSkillDir } = await load(
    "electron/cerebro/workgraph/pentest-pack.ts",
  );
  const rejected = acceptFinding({ title: "疑似注入" });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.deliverable, undefined);

  const accepted = acceptFinding({ title: "已触发", evidence: "请求与响应原文" });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.deliverable.kind, "deliverable");
  assert.equal(accepted.deliverable.type, "finding");

  const worker = pentestRoleTools("worker");
  assert.equal(worker.includes("add_work"), false);
  assert.equal(worker.includes("report_finding"), true);
  assert.equal(pentestRoleTools("planner").includes("bash"), false);

  const skill = pentestSkillDir();
  assert.equal(fs.existsSync(path.join(skill, "SKILL.md")), true);
  const office = fs.readFileSync(path.join(root, "electron/cerebro/office-skills.ts"), "utf8");
  assert.equal(office.includes("api-recon"), false);
  const runtime = fs.readFileSync(path.join(root, "electron/pi-runtime.ts")).toString("utf8").replaceAll("\u0000", "");
  assert.equal(runtime.includes("api-recon"), false);
});

test("闭环：写回文本才能唤醒下一步，旁路编号无效", async () => {
  const { WorkGraphStore } = await load("electron/cerebro/workgraph/store.ts");
  const { WorkGraphRuntime, bindWrittenFact } = await load("electron/cerebro/workgraph/runtime.ts");
  const { buildWorkGraphTools } = await load("electron/cerebro/workgraph/pi-tools.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wg-loop-"));
  const store = new WorkGraphStore(path.join(dir, "graph.sqlite"));
  const runtime = new WorkGraphRuntime(store);
  const taskId = runtime.open("闭环任务", "loop-1");
  const wakes = [];
  const tools = buildWorkGraphTools("worker", {
    taskId: () => taskId,
    runtime,
    afterWrite: (reply) => {
      const next = runtime.continuation(reply);
      if (next) wakes.push(next);
    },
  });
  const record = tools.find((tool) => tool.name === "record_fact");
  const complete = tools.find((tool) => tool.name === "complete_work");

  const dispatched = runtime.call(taskId, {
    role: "planner", name: "add_work", args: { title: "先取证" },
  });
  assert.equal(dispatched.ok, true);
  const workId = /已派工\s+([\w-]+)/.exec(dispatched.text)[1];
  store.addNode({ taskId, kind: "work", title: "再验证", id: "work-next", status: "open", dependsOn: ["fact-missing"] });
  const busy = runtime.call(taskId, {
    role: "planner", name: "add_work", args: { title: "不该再派" },
  });
  assert.equal(busy.ok, false);

  const denied = runtime.call(taskId, { role: "worker", name: "add_work", args: { title: "越权" } });
  assert.equal(denied.ok, false);
  const plannerWrite = runtime.call(taskId, {
    role: "planner", name: "record_fact", args: { workId, body: "不该由 planner 写" },
  });
  assert.equal(plannerWrite.ok, false);

  const written = await record.execute("call-1", { workId, body: "响应原文" });
  assert.match(written.content[0].text, new RegExp(`事实 fact-for-${workId}`));
  assert.equal(wakes.length, 1);
  assert.match(wakes[0], /上一轮已写回/);
  assert.match(wakes[0], /fact-for-/);
  assert.equal(wakes[0].includes("可领工作"), false);
  assert.doesNotMatch(wakes[0], /graph\.sqlite/);

  const invented = runtime.call(taskId, {
    role: "planner", name: "add_work", args: { title: "自填编号", dependsOn: [`fact-for-${workId}`] },
  });
  assert.equal(invented.ok, false);
  const fromWake = runtime.call(taskId, {
    role: "planner", name: "add_work", args: { title: "按写回验证", wakeText: wakes[0] },
  });
  assert.equal(fromWake.ok, true);
  const created = store.listNodes(taskId).find((node) => node.title === "按写回验证");
  assert.equal(created.dependsOn[0], `fact-for-${workId}`);

  const planted = bindWrittenFact(store, taskId, "事实 fact-for-not-written");
  assert.equal(planted.ok, false);
  const bound = bindWrittenFact(store, taskId, written.content[0].text);
  assert.equal(bound.ok, true);
  assert.match(bound.text, /可领工作 work-next/);
  assert.equal(store.getNode("work-next").dependsOn[0], `fact-for-${workId}`);

  const noFact = await complete.execute("call-2", { title: "空交付" });
  assert.match(noFact.content[0].text, /拒绝/);
  assert.equal(noFact.details.stopped, false);
  const cited = await complete.execute("call-3", { title: "已交付", summary: "响应原文" });
  assert.equal(cited.details.ok, true);
  assert.equal(cited.details.stopped, true);
  assert.match(cited.content[0].text, /目标已交付/);
  assert.equal(store.listNodes(taskId).some((node) => node.kind === "deliverable" && node.body === "响应原文"), true);
  store.close();
});

test("角色工具面：写回切规划者，派工切执行者", async () => {
  const { WorkGraphStore } = await load("electron/cerebro/workgraph/store.ts");
  const { WorkGraphRuntime, namesForRole } = await load("electron/cerebro/workgraph/runtime.ts");
  const { buildWorkGraphTools } = await load("electron/cerebro/workgraph/pi-tools.ts");
  const base = ["read", "bash", "powershell", "graph_overview", "add_work", "list_facts", "record_fact", "complete_work"];
  assert.deepEqual(namesForRole(false, "planner", base), base);
  assert.deepEqual(namesForRole(false, "worker", base), base);

  const planner = namesForRole(true, "planner", base);
  assert.equal(planner.includes("bash"), false);
  assert.equal(planner.includes("powershell"), false);
  assert.equal(planner.includes("record_fact"), false);
  assert.equal(planner.includes("complete_work"), false);
  assert.equal(planner.includes("add_work"), true);
  assert.equal(planner.includes("read"), true);

  const worker = namesForRole(true, "worker", base);
  assert.equal(worker.includes("add_work"), false);
  assert.equal(worker.includes("graph_overview"), false);
  assert.equal(worker.includes("record_fact"), true);
  assert.equal(worker.includes("bash"), true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wg-role-"));
  const store = new WorkGraphStore(path.join(dir, "graph.sqlite"));
  const runtime = new WorkGraphRuntime(store);
  const taskId = runtime.open("角色切换", "role-1");
  let role = "planner";
  const turns = [];
  const tools = buildWorkGraphTools(() => role, {
    taskId: () => taskId,
    runtime,
    afterWrite(reply) {
      const next = runtime.nextTurn(reply);
      if (!next) return;
      turns.push(next);
      role = next.role;
    },
  });
  const add = tools.find((tool) => tool.name === "add_work");
  const record = tools.find((tool) => tool.name === "record_fact");
  const dispatched = await add.execute("role-add", { title: "取证" });
  assert.equal(dispatched.details.ok, true);
  assert.equal(role, "worker");
  assert.equal(turns[0].role, "worker");
  assert.match(turns[0].text, /已派工/);
  assert.equal(turns[0].text.includes("可领工作"), false);
  assert.match(turns[0].text, /不要再派工/);

  const workId = /已派工\s+([\w-]+)/.exec(dispatched.content[0].text)[1];
  const denied = await add.execute("role-deny", { title: "执行者不得再派" });
  assert.equal(denied.details.ok, false);
  assert.equal(role, "worker");
  assert.equal(turns.length, 1);

  const written = await record.execute("role-write", { workId, body: "响应原文" });
  assert.equal(written.details.ok, true);
  assert.equal(role, "planner");
  assert.equal(turns[1].role, "planner");
  assert.match(turns[1].text, /上一轮已写回/);
  assert.equal(runtime.nextTurn({ ok: false, text: "拒绝", stopped: false }), null);
  assert.equal(runtime.nextTurn({ ok: true, text: "目标已证明", stopped: true }), null);

  const runtimeText = fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8").replaceAll("\u0000", "");
  assert.match(runtimeText, /setWorkGraphWake\(turn\.text, turn\.role\)/);
  assert.match(runtimeText, /this\.applyRoleSurface\(\);\s*await this\.session\.prompt\(next\)/);
  assert.match(runtimeText, /if \(!session \|\| !this\.workGraphMode\) return;/);
  assert.match(runtimeText, /new Set\(\["bash", "powershell", "record_fact", "complete_work"\]\)/);
  assert.match(runtimeText, /new Set\(\["add_work", "graph_overview"\]\)/);
  store.close();
});

test("界面开关默认关闭，保存后才传给运行时", () => {
  const settings = fs.readFileSync(path.join(root, "electron/cerebro/settings-store.ts"), "utf8");
  const main = fs.readFileSync(path.join(root, "electron/main.ts"), "utf8");
  const page = fs.readFileSync(path.join(root, "src/pages/SettingsPage.tsx"), "utf8");
  const runtime = fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8").replaceAll("\u0000", "");
  assert.match(settings, /workGraphEnabled: false/);
  assert.match(settings, /typeof raw\.workGraphEnabled === "boolean"/);
  assert.match(main, /workGraphEnabled: settings\.workGraphEnabled === true/);
  assert.match(main, /await runtime\.setWorkGraphEnabled\(patch\.workGraphEnabled\)/);
  assert.match(page, /工作模式里选择「图」/);
  assert.match(page, /tab === "通用"[\s\S]*复杂任务闭环/);
  assert.doesNotMatch(page.slice(page.indexOf('tab === "安全中心"')), /复杂任务闭环/);
  assert.match(page, /workGraphEnabled: on/);
  assert.match(page, /请在输入框工作模式中选择「图」/);
  assert.doesNotMatch(page, /下一次新建会话后，模型才能看见工作图工具/);
  assert.match(runtime, /workGraphEnabled\?: boolean/);
  assert.match(runtime, /opts\?\.workGraphEnabled === true \|\| process\.env\.CEREBRO_WORKGRAPH === "1"/);
  assert.match(runtime, /async setWorkGraphEnabled\(enabled: boolean\)/);
  assert.match(runtime, /if \(!this\.workGraphMode\) return resident/);
  assert.match(runtime, /async setWorkGraphMode\(enabled: boolean\)/);
  assert.match(runtime, /if \(!rt\.isWorkGraphEnabled\(\)\) return \[\]/);
  assert.equal(runtime.includes('from "./cerebro/workgraph/mount.js"'), false);
});

test("默认启动只在开关打开后动态加载挂载入口", () => {
  const text = fs.readFileSync(path.join(root, "electron/pi-runtime.ts")).toString("utf8").replaceAll("\u0000", "");
  assert.equal(text.includes("workgraph/store"), false);
  assert.equal(text.includes("workgraph/engine"), false);
  assert.equal(text.includes("workgraph/runtime"), false);
  assert.equal(text.includes("workgraph/pi-tools"), false);
  assert.equal(text.includes("pentest-pack"), false);
  assert.match(text, /CEREBRO_WORKGRAPH === "1"/);
  assert.match(text, /if \(!rt\.isWorkGraphEnabled\(\)\) return \[];/);
  assert.match(text, /import\("\.\/cerebro\/workgraph\/mount\.js"\)/);
  assert.equal(text.includes('from "./cerebro/workgraph/mount.js"'), false);
  const off = text.slice(text.indexOf("function workGraphEnabled"), text.indexOf("async function workGraphToolsFor"));
  assert.equal(off.includes("workgraph/mount"), false);
});

test("同一会话中断后接回未完成图，做完的和别的会话不接", async () => {
  const { WorkGraphStore } = await load("electron/cerebro/workgraph/store.ts");
  const { WorkGraphRuntime } = await load("electron/cerebro/workgraph/runtime.ts");
  const { mountWorkGraph } = await load("electron/cerebro/workgraph/mount.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wg-resume-"));
  const file = path.join(dir, "graph.sqlite");
  const first = new WorkGraphStore(file);
  const runtime = new WorkGraphRuntime(first);
  runtime.open("本机会话", "conv-a");
  runtime.call("conv-a", { role: "planner", name: "add_work", args: { title: "先取证" } });
  first.close();

  const again = mountWorkGraph(dir, "不该新建", "conv-a");
  assert.equal(again.taskId, "conv-a");
  assert.equal(again.resumed, true);
  assert.match(again.resumeText, /可领工作/);
  assert.match(again.resumeText, /不要另开一套步骤/);
  const reopened = new WorkGraphStore(file);
  assert.equal(reopened.listNodes("conv-a").filter((node) => node.kind === "goal").length, 1);
  reopened.close();

  const done = new WorkGraphStore(file);
  done.addNode({ taskId: "conv-a", kind: "deliverable", title: "已交付", status: "done" });
  done.close();
  const finished = mountWorkGraph(dir, "不该续跑", "conv-a");
  assert.equal(finished.resumed, false);
  assert.equal(finished.resumeText, null);

  const other = mountWorkGraph(dir, "另一会话", "conv-b");
  assert.equal(other.taskId, "conv-b");
  assert.equal(other.resumed, false);
  const isolated = new WorkGraphStore(file);
  assert.equal(isolated.listNodes("conv-b").some((node) => node.title === "先取证"), false);
  assert.equal(isolated.listNodes("conv-a").filter((node) => node.kind === "goal").length, 1);
  isolated.close();

  const runtimeText = fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8").replaceAll("\u0000", "");
  assert.match(runtimeText, /mountWorkGraph\(dir, "复杂任务", rt\.workGraphTaskId\(\)\)/);
  assert.match(runtimeText, /if \(!this\.workGraphMode \|\| !this\.workGraphResumeText\) return text;/);
  assert.match(runtimeText, /this\.session\.prompt\(this\.consumeWorkGraphResume\(text\)\)/);
  assert.match(runtimeText, /guard < 8/);
  assert.match(runtimeText, /this\.handoffWorkGraphWindow\(\)/);
  assert.match(runtimeText, /同一条消息的续跑已到 8 轮上限/);
});

test("迁回原应用后不改聆析身份和数据目录", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const boot = fs.readFileSync(path.join(root, "electron/bootstrap.cjs"), "utf8");
  const app = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
  assert.equal(pkg.name, "cortex");
  assert.equal(pkg.build.productName, "聆析");
  assert.equal(pkg.build.appId, "dev.cortex.desktop");
  assert.equal(boot.includes('app.setName("聆析")'), true);
  assert.equal(boot.includes("聆析2"), false);
  assert.equal(boot.includes("cortex-workgraph"), false);
  assert.equal(app.includes(">聆析2<"), false);
});
