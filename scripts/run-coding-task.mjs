/**
 * 真实编码任务驱动 —— 让 Cortex（Pi session + Cerebro 治理）从零写一个
 * "风险评估智能体" 项目，然后由外部验收（不采纳模型自我报告）。
 *
 * 驱动方式与 verify-runtime.mjs 相同：真实 createAgentSession + 真实网关。
 * 验收标准写在 prompt 里，任务完成后由 harness（而非模型）逐项核验。
 *
 * 运行：node scripts/run-coding-task.mjs
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createAgentSession,
  createReadOnlyTools,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { MemoryCredentialStore } from "../dist-electron/plugins/enterprise/memory/memory-credential-store.js";

// .env.local → process.env
for (const line of fs.readFileSync(path.resolve(".env.local"), "utf-8").split("\n")) {
  const t = line.trim();
  if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("=");
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}

const agentDir = path.resolve(".agentdir");
fs.mkdirSync(agentDir, { recursive: true });

const ws = path.join(os.tmpdir(), `cortex-coding-${Date.now()}`);
fs.mkdirSync(ws, { recursive: true });
import { execSync } from "node:child_process";
execSync("git init -q", { cwd: ws });
execSync('git config user.email "task@cortex.local"', { cwd: ws });
execSync('git config user.name "cortex-task"', { cwd: ws });
fs.writeFileSync(path.join(ws, ".gitkeep"), "");
execSync("git add -A && git commit -qm init", { cwd: ws });

const runtime = await ModelRuntime.create({
  modelsPath: path.resolve("config/models.json"),
  credentials: new MemoryCredentialStore(),
  modelsStorePath: path.join(agentDir, "models-store.json"),
  allowModelNetwork: false,
});
const reg = new ModelRegistry(runtime);
const model = reg.find("baizhi", "deepseek-flash");
if (!model) {
  console.log("模型未找到:", reg.getError());
  process.exit(1);
}

const loader = new DefaultResourceLoader({
  cwd: ws,
  agentDir,
  settingsManager: SettingsManager.create(ws, agentDir),
});
await loader.reload();
const readOnlyExtras = createReadOnlyTools(ws).filter((t) => t.name !== "read");

const { session } = await createAgentSession({
  cwd: ws,
  agentDir,
  sessionManager: SessionManager.inMemory(ws),
  modelRuntime: runtime,
  model,
  resourceLoader: loader,
  tools: ["read", "write", "edit", "ls", "grep", "find", "bash", ...readOnlyExtras.map((t) => t.name)],
});

const TOOL_LOG = [];
session.subscribe((e) => {
  if (e.type === "tool_execution_start") TOOL_LOG.push(e.toolName);
});

const TASK = `你在 /tmp/cortex-coding 之外的独立工作区里工作（就是你的 cwd）。请从零创建一个「风险评估智能体」Node.js 项目，要求：

1. 项目名 risk-agent，目录结构：src/（代码）、test/（测试）、README.md、package.json（type: module）。
2. 核心功能（都要真正实现，不许写 TODO 占位）：
   - src/assessor.js：导出 assess(input) —— 输入 { probability: 0~1, impact: 1~5 }，返回 { score, level }；score = probability × impact × 20（百分制），level 按 score 分为 low(<40) / medium(<70) / high(<90) / critical(>=90)，边界值必须正确。
   - src/matrix.js：导出 5×5 风险矩阵 heat(j) —— 传入影响等级返回各概率档的等级色（green/yellow/orange/red），规则自定但要在 README 写清。
   - src/index.js：导出 assess 与 matrix，可作为库被引用。
3. 测试：test/assessor.test.js 用 node:test + node:assert，至少覆盖：正常值、四个 level 的边界值（39.99/40/69.99/70/89.99/90）、非法输入（probability 越界、impact 非整数）应抛错。npm test 必须真实通过。
4. README.md：写清评分公式、等级划分、矩阵规则、如何运行测试。

完成后：npm init、npm test 跑通、git add -A && git commit。最后报告：创建的文件清单、测试输出原文（原文即可，不要润色）。`;

console.log("工作区:", ws);
console.log("=== 发起任务 ===");
const t0 = Date.now();
await session.prompt(TASK);
await session.waitForIdle();
console.log(`=== 任务完成（${Math.round((Date.now() - t0) / 1000)}s）===`);

const msgs = (session.messages ?? []).filter((m) => m?.role === "assistant");
const last = msgs[msgs.length - 1];
const reply = typeof last?.content === "string" ? last.content
  : Array.isArray(last?.content) ? last.content.map((c) => c?.text ?? "").join("") : "";
fs.writeFileSync(path.join(ws, "..", path.basename(ws) + "-reply.md"), reply);

console.log("\n=== 工具调用序列（去重计数） ===");
const counts = {};
for (const t of TOOL_LOG) counts[t] = (counts[t] ?? 0) + 1;
console.log(JSON.stringify(counts));

console.log("\n=== 外部验收（harness 核验，不信模型自述） ===");
let pass = 0;
let fail = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  ok ? pass++ : fail++;
};

// ① 结构
const required = ["package.json", "README.md", "src/assessor.js", "src/matrix.js", "src/index.js", "test/assessor.test.js"];
for (const rel of required) {
  check(`文件存在: ${rel}`, fs.existsSync(path.join(ws, rel)));
}

// ② 评分公式真跑（引入它写的模块，用真实边界值打）
try {
  const mod = await import(path.join(ws, "src", "assessor.js"));
  const cases = [
    [{ probability: 0.9, impact: 5 }, 90, "critical"],
    [{ probability: 0.89, impact: 5 }, 89, "high"],
    [{ probability: 0.7, impact: 5 }, 70, "high"],
    [{ probability: 0.69, impact: 5 }, 69, "medium"],
    [{ probability: 0.4, impact: 5 }, 40, "medium"],
    [{ probability: 0.39, impact: 5 }, 39, "low"],
    [{ probability: 0.2, impact: 2 }, 8, "low"],
  ];
  for (const [input, score, level] of cases) {
    const r = mod.assess(input);
    check(`assess(${JSON.stringify(input)}) → ${score}/${level}`, r.score === score && r.level === level, `实际 ${r.score}/${r.level}`);
  }
  let threw = false;
  try { mod.assess({ probability: 1.5, impact: 3 }); } catch { threw = true; }
  check("非法输入（probability>1）抛错", threw);
  threw = false;
  try { mod.assess({ probability: 0.5, impact: 2.5 }); } catch { threw = true; }
  check("非法输入（impact 非整数）抛错", threw);
} catch (e) {
  check("assessor.js 可作为模块引入并通过用例", false, e.message.slice(0, 120));
}

// ③ 测试真实通过（外部再跑一次，不信模型贴的输出）
try {
  const out = execSync("npm test", { cwd: ws, encoding: "utf-8", timeout: 120_000 });
  const m = /# (pass|tests)\s+(\d+)[\s\S]*?# fail\s+(\d+)/.exec(out);
  check("npm test 外部复跑通过", m ? m[3] === "0" : /pass \d+/.test(out), (out.match(/# tests \d+|# pass \d+|# fail \d+/g) || []).join(" "));
} catch (e) {
  check("npm test 外部复跑通过", false, String(e.message).slice(0, 120));
}

// ④ git 提交
try {
  const log = execSync("git log --oneline", { cwd: ws, encoding: "utf-8" });
  check("有真实 git 提交（非只口头说）", log.trim().split("\n").length >= 2, log.trim().split("\n").slice(0, 3).join(" | "));
} catch { check("有真实 git 提交", false); }

// ⑤ README 关键内容
const readme = fs.existsSync(path.join(ws, "README.md")) ? fs.readFileSync(path.join(ws, "README.md"), "utf-8") : "";
check("README 写明评分公式", /probability|impact|score/i.test(readme) && readme.length > 200);
check("README 写明等级划分", /low|medium|high|critical/i.test(readme));

console.log(`\n=== 验收结论：${pass} 通过 / ${fail} 失败  工作区保留在 ${ws} ===`);
console.log(`工具调用总次数: ${TOOL_LOG.length}`);
fs.writeFileSync(path.join(ws, "..", path.basename(ws) + "-verdict.json"), JSON.stringify({ pass, fail, tools: TOOL_LOG.length, ws }, null, 2));
process.exit(fail === 0 ? 0 : 1);
