/**
 * 多模块工程编码任务 —— 让 Cortex 从零构建「风险评估引擎」多模块项目。
 *
 * 与 run-coding-task.mjs 的差别：模块间有依赖方向约束（core 零 IO、
 * storage 唯一持 fs、report 纯函数、cli 组装层），真实文件落盘、
 * CLI 端到端、跨模块集成测试 —— 考的是工程组织而不只是算法实现。
 *
 * 项目目录：~/Desktop/risk-engine（会话 cwd 即项目根，写全落在桌面）。
 * 验收由外部完成，不采纳模型自我报告。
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

for (const line of fs.readFileSync(path.resolve(".env.local"), "utf-8").split("\n")) {
  const t = line.trim();
  if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("=");
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}

const agentDir = path.resolve(".agentdir");
fs.mkdirSync(agentDir, { recursive: true });

/* 项目根：桌面。已存在则换名，绝不删除桌面已有内容。 */
const desktop = path.join(os.homedir(), "Desktop");
let projectDir = path.join(desktop, "risk-engine");
if (fs.existsSync(projectDir)) {
  projectDir = path.join(desktop, `risk-engine-${Date.now().toString(36)}`);
}
fs.mkdirSync(projectDir, { recursive: true });
execSync("git init -q", { cwd: projectDir });
execSync('git config user.email "task@cortex.local"', { cwd: projectDir });
execSync('git config user.name "cortex-task"', { cwd: projectDir });
fs.writeFileSync(path.join(projectDir, ".gitkeep"), "");
execSync("git add -A && git commit -qm init", { cwd: projectDir });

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

const TOOL_LOG = [];
session.subscribe((e) => {
  if (e.type === "tool_execution_start") TOOL_LOG.push(e.toolName);
});

const TASK = `你在自己的工作区（cwd，位于桌面）里从零构建一个多模块的「风险评估引擎」Node.js 工程。要求真实可运行、模块边界清晰，禁止 TODO/占位/半成品。

架构与依赖方向（必须遵守；下层模块不得 import 上层模块）：

1) src/core/ —— 纯领域逻辑。零 IO（不准 import node:fs），不准 import core 之外的模块。
   - core/assess.js：assess({probability:0~1, impact:1~5整数}) → {score, level}；score = probability×impact×20 保留 2 位小数；level：low(<40)/medium(<70)/high(<90)/critical(≥90)；非法输入抛 TypeError/RangeError。
   - core/matrix.js：5×5 矩阵。heat(impact) → 按概率 5 档的颜色数组（low→green, medium→yellow, high→orange, critical→red，格子分数用档位代表概率算）；fullMatrix() → 按 impact 1~5 分组的全矩阵。
   - core/portfolio.js：组合风险管理。createPortfolio() → {addRisk(name,probability,impact), removeRisk(name), list(), summary()}；summary() 给出组合总分（各风险 score 按 impact 加权均值）与各 level 的计数分布。

2) src/storage/ —— 持久化。这是唯一允许 import node:fs 的模块；只准 import core（用于校验）。
   - storage/store.js：save(portfolio, file) 把组合序列化成 JSON 落盘；load(file) 读回并校验 schema（每条风险必须有 name/probability/impact 且类型与范围正确），坏数据抛错并指出第几条坏在哪。

3) src/report/ —— 报告渲染。纯函数（不 import node:fs），只准 import core。
   - report/render.js：renderMarkdown(portfolio) → markdown 字符串。必须包含：标题、每条风险一行的小表（名称/概率/影响/分数/等级）、组合 summary 段、以及用 fullMatrix 渲染的 5×5 矩阵表格（用色名文本）。

4) src/cli.js —— 命令行入口（组装层，可以 import 一切）。
   - node src/cli.js demo：生成 3 条示例风险（名字自定，覆盖至少 3 个不同 level），存到 data/portfolio.json，然后打印报告并写 data/report.md。
   - node src/cli.js report [file]：从指定 JSON（默认 data/portfolio.json）读入并打印 markdown 报告。
   - 两个命令都必须真实可跑。

测试（node:test + node:assert，npm test 真实通过）：
   - core 的 assess/matrix/portfolio 各自单元测试（边界值必须覆盖：39.99/40/69.99/70/89.99/90，以及非法输入抛错）。
   - test/integration.test.js：全链路 —— 组合 → save 到临时文件 → load 回来 → 断言与内存对象一致 → renderMarkdown → 断言报告里出现每条风险的名字与等级字符串。临时文件用 os.tmpdir()。

其他：
   - package.json（type: module、test 脚本）、.gitignore（node_modules）。
   - README.md：模块依赖关系（文字版，写清谁依赖谁）、评分公式与等级阈值、CLI 两条命令的用法示例。

完成后依次执行：npm test（必须全绿）、node src/cli.js demo（必须真实跑通）、git add -A && git commit。最后报告：文件清单、npm test 输出原文、demo 命令输出原文。`;

console.log("项目目录:", projectDir);
console.log("=== 发起多模块工程任务 ===");
const t0 = Date.now();
await session.prompt(TASK);
await session.waitForIdle();
console.log(`=== 任务完成（${Math.round((Date.now() - t0) / 1000)}s）===`);

const counts = {};
for (const t of TOOL_LOG) counts[t] = (counts[t] ?? 0) + 1;
console.log("工具调用:", JSON.stringify(counts), "| 总数:", TOOL_LOG.length);

const msgs = (session.messages ?? []).filter((m) => m?.role === "assistant");
const last = msgs[msgs.length - 1];
const reply = typeof last?.content === "string" ? last.content
  : Array.isArray(last?.content) ? last.content.map((c) => c?.text ?? "").join("") : "";
fs.writeFileSync(path.join(os.tmpdir(), `cortex-multimodule-reply-${Date.now()}.md`), reply);
fs.writeFileSync(path.join(os.tmpdir(), "cortex-multimodule-meta.json"), JSON.stringify({ projectDir, tools: counts, seconds: Math.round((Date.now() - t0) / 1000) }, null, 2));
console.log("模型回复与元数据已存 /tmp，外部验收随后进行");
process.exit(0);
