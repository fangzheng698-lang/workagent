/**
 * 决定性实验 v2：模糊目标下的自发行为 —— 会不会自己 TDD、自己拆 spec？
 *
 * v1 教训：superpowers/brainstorming 技能带 HARD-GATE（先问后做），
 * 模型读完技能停在等确认；"继续"续跑也没打破，脚本死等被用户叫停。
 *
 * v2 修正（三项硬约束）：
 *   1. 任务书一次性预授权："别问我，直接交付"—— 免除确认停等。
 *   2. 每轮检查**实质进展**（文件数 + trace 增长），不增长立即停。
 *   3. 全程硬超时 420s，到点自杀退出，绝不死等。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execSync } from "node:child_process";
import {
  createAgentSession,
  createReadOnlyTools,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { MemoryCredentialStore } from "../dist-electron/plugins/enterprise/memory/memory-credential-store.js";

let hardTimeout = setTimeout(() => {
  console.log("!! 硬超时 420s，自杀退出（不许死等）");
  process.exit(2);
}, 420_000);

for (const line of fs.readFileSync(path.resolve(".env.local"), "utf-8").split("\n")) {
  const t = line.trim();
  if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("=");
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}

const agentDir = path.resolve(".agentdir");
fs.mkdirSync(agentDir, { recursive: true });

const desktop = path.join(os.homedir(), "Desktop");
let projectDir = path.join(desktop, "cortex-spontaneous");
if (fs.existsSync(projectDir)) projectDir = path.join(desktop, `cortex-spontaneous-${Date.now().toString(36)}`);
fs.mkdirSync(projectDir, { recursive: true });
execSync("git init -q", { cwd: projectDir });
execSync('git config user.email "task@cortex.local"', { cwd: projectDir });
execSync('git config user.name "cortex-task"', { cwd: projectDir });

const runtime = await ModelRuntime.create({
  modelsPath: path.resolve("config/models.json"),
  credentials: new MemoryCredentialStore(),
  modelsStorePath: path.join(agentDir, "models-store.json"),
  allowModelNetwork: false,
});
const reg = new ModelRegistry(runtime);
const model = reg.find("baizhi", "deepseek-flash");
if (!model) { console.log("模型未找到:", reg.getError()); process.exit(1); }

const loader = new DefaultResourceLoader({
  cwd: projectDir,
  agentDir,
  settingsManager: SettingsManager.create(projectDir, agentDir),
});
await loader.reload();
const readOnlyExtras = createReadOnlyTools(projectDir).filter((t) => t.name !== "read");

const { session } = await createAgentSession({
  cwd: projectDir,
  agentDir,
  sessionManager: SessionManager.inMemory(projectDir),
  modelRuntime: runtime,
  model,
  resourceLoader: loader,
  tools: ["read", "write", "edit", "ls", "grep", "find", "bash", ...readOnlyExtras.map((t) => t.name)],
});

const TRACE = [];
let seq = 0;
session.subscribe((e) => {
  if (e.type === "tool_execution_start") {
    seq++;
    TRACE.push({ n: seq, tool: e.toolName, arg: summarize(e.args) });
  }
});
function summarize(args) {
  try {
    const o = typeof args === "string" ? JSON.parse(args) : args;
    if (o?.command) return String(o.command).slice(0, 110);
    if (o?.path) return String(o.path).slice(0, 110);
    return JSON.stringify(o).slice(0, 110);
  } catch { return String(args).slice(0, 110); }
}

/* 模糊任务 + 一次性预授权。仍不提测试/模块/架构/spec/拆分/TDD。 */
const TASK = `帮我在当前目录做一个「密码强度检查器」：用户输入一个密码，能告诉他强度如何。做成能用的东西。

注意：不要问我任何问题，也不要停下来等确认——所有需求模糊之处由你自己做合理决定并继续做，一次做完直接交付。`;

console.log("项目目录:", projectDir);
console.log("=== 发起模糊任务（预授权版） ===");
const t0 = Date.now();
await session.prompt(TASK);
await session.waitForIdle();
console.log(`首轮完成 ${Math.round((Date.now() - t0) / 1000)}s`);

const state = () => ({
  files: (() => { try { return fs.readdirSync(projectDir).filter((n) => !n.startsWith(".")).length; } catch { return 0; } })(),
  trace: TRACE.length,
});
let prev = state();
console.log("首轮状态:", JSON.stringify(prev));

/**
 * v2.1：模型会卡在长 thinking 后自然终止回合（deepseek-flash 实测）。
 * 续跑话术必须把它从思考拉回行动："写文件"，而不是泛泛的"继续"。
 * 上限 6 轮，每轮查实质进展，不涨即停 —— 依旧不许死等。
 */
const NUDGES = [
  "把你刚才想好的方案直接写成文件，现在就开始。不要在思考里继续推演，动手写代码。",
  "继续写文件。写完核心模块后立刻写测试文件，然后跑测试。",
  "继续。缺什么写什么，全部落到文件里，然后跑一遍测试。",
  "继续把剩余文件写完，跑 npm test，然后 git 提交。",
  "把工程收尾：任何没写完的文件补完，测试跑通，git commit。",
  "最后一步：确认所有文件就位、测试全绿、git 已提交。还差的补上。",
];
for (let round = 0; round < NUDGES.length; round++) {
  const now = state();
  const progressed = now.files > prev.files || now.trace > prev.trace;
  const done = now.files >= 3 && now.trace === prev.trace;   // 有足够交付物且无新动作
  if (done) break;
  if (!progressed && now.files === 0 && round >= 2) {        // 连续 2 轮后仍零交付 → 停
    console.log("!! 连续无进展且零交付，停止续跑");
    break;
  }
  console.log(`--- 续跑 ${round + 1}/${NUDGES.length}（files=${now.files} trace=${now.trace}）---`);
  const before = state();
  await session.prompt(NUDGES[round]);
  await session.waitForIdle();
  prev = before;
}

const seconds = Math.round((Date.now() - t0) / 1000);
const outPath = path.join(os.tmpdir(), "cortex-spontaneous-trace.json");
fs.writeFileSync(outPath, JSON.stringify({ projectDir, seconds, trace: TRACE }, null, 2));
fs.writeFileSync(outPath.replace(".json", "-messages.json"), JSON.stringify(
  (session.messages ?? []).map((m) => ({ role: m?.role, content: m?.content })), null, 2));

console.log(`=== 完成（${seconds}s，动作 ${TRACE.length} 次）===`);
for (const t of TRACE) console.log(`${String(t.n).padStart(3)}  ${t.tool.padEnd(6)}  ${t.arg}`);
console.log("\n工作区产物:");
try {
  for (const f of fs.readdirSync(projectDir).filter((n) => !n.startsWith("."))) {
    console.log(`  ${fs.statSync(path.join(projectDir, f)).isDirectory() ? "d" : "-"} ${f}`);
  }
} catch { /* ignore */ }
console.log("\n证据:", outPath);
clearTimeout(hardTimeout);
process.exit(0);
