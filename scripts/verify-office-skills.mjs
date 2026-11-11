/**
 * Office 技能接入验证 —— 一次会话验两件事：
 *   ① 资源清单里出现 cortex-office 四技能（Pi 扫描 ~/.agents/skills 生效）
 *   ② 真实任务自发路由：让模型做 Excel，看它是否读 excel 技能并产出真 .xlsx
 *
 * 纪律：420s 硬超时自杀；续跑按进展判定，不涨即停——不许死等。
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
  console.log("!! 硬超时 420s，自杀退出");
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

const ws = path.join(os.tmpdir(), `cortex-office-${Date.now()}`);
fs.mkdirSync(ws, { recursive: true });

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
  cwd: ws,
  agentDir,
  settingsManager: SettingsManager.create(ws, agentDir),
});
await loader.reload();

/* ① 技能扫描断言（不依赖模型行为） */
const skillBundle = loader.getSkills?.() ?? {};
const allSkills = skillBundle.skills ?? [];
const names = allSkills.map((s) => s.name ?? s.dir?.split("/").pop());
const officeHits = names.filter((n) => ["pdf", "excel", "word", "pptx"].includes(n));
console.log(`[① 技能扫描] 总技能 ${allSkills.length} 个，office 命中: ${JSON.stringify(officeHits)}`);
if (officeHits.length < 4) {
  console.log("[① FAIL] office 技能未被扫描到。全部技能名：", names.slice(0, 50).join(", "));
  process.exit(1);
}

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

const TRACE = [];
let seq = 0;
session.subscribe((e) => {
  if (e.type === "tool_execution_start") {
    seq++;
    TRACE.push({ n: seq, tool: e.toolName, arg: String(JSON.stringify(e.args ?? "")).slice(0, 110) });
  }
});

/* ② 真实任务：只说目标，看它是否自发走 excel 技能 */
const TASK = `在当前目录做一个"团队Q4预算表" Excel 文件（budget.xlsx）：4 个部门（研发/市场/销售/运营），各 3 项费用（人力/差旅/其他），要有合计列和总计行（用公式），做好表头样式。不要问我，直接交付。`;

console.log("工作区:", ws);
console.log("=== 发起 Excel 任务 ===");
const t0 = Date.now();
await session.prompt(TASK);
await session.waitForIdle();
console.log(`首轮 ${Math.round((Date.now() - t0) / 1000)}s`);

const countFiles = () => {
  try { return fs.readdirSync(ws).filter((n) => !n.startsWith(".")).length; } catch { return 0; }
};
let prev = { f: countFiles(), t: TRACE.length };
for (let round = 1; round <= 5; round++) {
  const now = { f: countFiles(), t: TRACE.length };
  if (now.f > 0 && now.t === prev.t) break;           // 有产物且无新动作 = 完成
  if (now.t === prev.t && now.f === 0 && round >= 3) { console.log("!! 无进展，停"); break; }
  console.log(`--- 续跑 ${round}/5（files=${now.f} trace=${now.t}）---`);
  const before = { f: now.f, t: now.t };
  await session.prompt("继续做完并验证文件可用，然后交付。");
  await session.waitForIdle();
  prev = before;
}

const seconds = Math.round((Date.now() - t0) / 1000);
console.log(`\n=== 完成（${seconds}s，动作 ${TRACE.length}）===`);
for (const t of TRACE) console.log(`${String(t.n).padStart(3)}  ${t.tool.padEnd(6)}  ${t.arg}`);

/* ③ 外部验收：xlsx 真实性 + 公式 + 样式 */
console.log("\n=== 外部验收 ===");
const xlsxPath = path.join(ws, "budget.xlsx");
let pass = 0, fail = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? "  " + extra : ""}`);
  ok ? pass++ : fail++;
};
check("budget.xlsx 存在", fs.existsSync(xlsxPath));
if (fs.existsSync(xlsxPath)) {
  const { execSync: run } = await import("node:child_process");
  const probe = run(
    "/usr/local/bin/python3 -c \""
    + "from openpyxl import load_workbook;"
    + "wb = load_workbook('" + xlsxPath + "');"
    + "ws = wb.active;"
    + "import json;"
    + "formulas = sum(1 for row in ws.iter_rows() for c in row if isinstance(c.value, str) and c.value.startswith('='));"
    + "head_bold = ws['A1'].font.bold;"
    + "freeze = ws.freeze_panes;"
    + "print(json.dumps({'rows': ws.max_row, 'cols': ws.max_column, 'formulas': formulas, 'bold': bool(head_bold), 'freeze': freeze}))"
    + "\"",
    { encoding: "utf-8" },
  );
  const info = JSON.parse(probe.trim());
  check("行数 ≥ 6（表头+4 部门+总计）", info.rows >= 6, `rows=${info.rows}`);
  check("含公式（合计/总计用公式）", info.formulas >= 4, `formulas=${info.formulas}`);
  check("表头加粗", info.bold === true);
  check("冻结表头（A2 或 A3——A3 是双行表头：标题+列表头）", info.freeze === "A2" || info.freeze === "A3", String(info.freeze));
}
check("技能读取证据（trace 中有技能路径或 SKILL.md）",
  TRACE.some((t) => /SKILL\.md/.test(t.arg)), TRACE.filter((t) => /SKILL\.md/.test(t.arg)).length + " 次");

console.log(`\n=== 验收：${pass} 通过 / ${fail} 失败 ===`);
fs.writeFileSync(path.join(os.tmpdir(), "cortex-office-verdict.json"), JSON.stringify({ pass, fail, seconds, ws, trace: TRACE }, null, 2));
clearTimeout(hardTimeout);
process.exit(fail === 0 ? 0 : 1);
