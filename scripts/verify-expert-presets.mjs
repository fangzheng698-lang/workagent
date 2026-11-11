/**
 * qclaw 专家移植门禁。
 *
 * ## 守的契约
 *
 * ① 技能扫描：cybersecurity-solution / bid-writing-expertise /
 *    bid-assembly 三个技能被 Pi 识别；
 * ② 预设迁移：旧盘配置 loadSettings 后补齐 solution-expert/bid-expert，
 *    已存在不重复、persona 完整；
 * ③ 域过滤：bid-expert.domains=["bid","office"] 下，bid 域技能保留、
 *    coding 域技能被滤掉（filterSkillsByDomain 真实行为）；
 * ④ 真实会话：切 bid-expert 发标书任务，trace 首步自发读 bid 技能。
 *
 * 纪律：420s 硬超时自杀 + 进展判定续跑，无死等。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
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
  console.log("!! 硬超时 420s");
  dumpEvidence("timeout");
  process.exit(2);
}, 420_000);

for (const line of fs.readFileSync(path.resolve(".env.local"), "utf-8").split("\n")) {
  const t = line.trim();
  if (!t || t.startsWith("#")) continue;
  const i = t.indexOf("=");
  process.env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}

let pass = 0, fail = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? "  " + extra : ""}`);
  ok ? pass++ : fail++;
};
let session = null, TRACE = [], projectDir = null;
function dumpEvidence(tag) {
  try {
    const out = path.join(os.tmpdir(), "cortex-expert-trace.json");
    fs.writeFileSync(out, JSON.stringify({ projectDir, tag, trace: TRACE }, null, 2));
    if (session) fs.writeFileSync(out.replace(".json", "-messages.json"),
      JSON.stringify((session.messages ?? []).map((m) => ({ role: m?.role, content: m?.content })), null, 2));
  } catch { /* 尽力而为 */ }
}

/* ══════ ① 技能扫描 ══════ */
const agentDir = path.resolve(".agentdir");
fs.mkdirSync(agentDir, { recursive: true });
const loader = new DefaultResourceLoader({
  cwd: agentDir,
  agentDir,
  settingsManager: SettingsManager.create(agentDir, agentDir),
});
await loader.reload();
const skillBundle = loader.getSkills?.() ?? {};
const allSkills = skillBundle.skills ?? [];
const names = allSkills.map((s) => s.name ?? s.dir?.split("/").pop());
for (const need of ["cybersecurity-solution", "bid-writing-expertise", "bid-assembly"]) {
  check(`① 技能扫描命中: ${need}`, names.includes(need));
}

/* ══════ ② 预设迁移 ══════ */
const settingsMod = await import(pathToFileURL(path.resolve("dist-electron/core/settings-store.js")).href);
const legacy = { tenantId: "t", agents: [
  { id: "coding", name: "C", tools: ["read"], trust: "full", persona: "", builtIn: true, tone: "blue" },
]};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "expert-gate-"));
fs.writeFileSync(path.join(tmp, "cerebro-settings.json"), JSON.stringify(legacy));
const migrated = settingsMod.loadSettings(tmp);
const be = migrated.agents.find((a) => a.id === "bid-expert");
const se = migrated.agents.find((a) => a.id === "solution-expert");
check("② 旧盘迁移补齐 bid-expert", be != null);
check("② bid-expert persona 含三铁律", be?.persona.includes("证据型写作") && be?.persona.includes("评分权重") && be?.persona.includes("生死线"));
check("② solution-expert persona 含八要素", se?.persona.includes("八要素"));
check("② 两者 domains=[bid,office]", JSON.stringify(be?.domains) === '["bid","office"]' && JSON.stringify(se?.domains) === '["bid","office"]');
// 已存在不重复
fs.writeFileSync(path.join(tmp, "cerebro-settings.json"), JSON.stringify({ tenantId: "t", agents: [
  ...legacy.agents, { id: "bid-expert", name: "自定义投标", tools: ["read"], trust: "full", persona: "用户自定义", builtIn: true, tone: "amber" },
]}));
const l3 = settingsMod.loadSettings(tmp);
check("② 已存在不重复且保留用户自定义", l3.agents.filter((a) => a.id === "bid-expert").length === 1
  && l3.agents.find((a) => a.id === "bid-expert")?.persona === "用户自定义");
fs.rmSync(tmp, { recursive: true, force: true });

/* ══════ ③ 域过滤真实行为 ══════ */
const domainMod = await import(pathToFileURL(path.resolve("dist-electron/core/skill-domains.js")).href);
const indexMod = await import(pathToFileURL(path.resolve("dist-electron/core/skill-domain-index.js")).href);
/* 域过滤必须传 index（技能名→域），否则 fail-open 全保留——那是门禁自身的错，不是实现的错。 */
const domainIndex = indexMod.DEFAULT_SKILL_DOMAIN_INDEX;
const filtered = domainMod.filterSkillsByDomain(allSkills, ["bid", "office"], domainIndex);
{
  const keptNames = filtered.skills.map((s) => s.name ?? s.dir?.split("/").pop());
  check("③ bid 域技能在过滤后保留", keptNames.includes("bid-writing-expertise") && keptNames.includes("cybersecurity-solution"));
  check("③ coding 域技能被滤掉", !keptNames.includes("test-driven-development"),
    `kept=${filtered.kept}/${filtered.total}，dropped 样例: ${filtered.dropped.slice(0, 3).join(", ")}`);
}

/* ══════ ④ 真实会话自发路由 ══════ */
if (process.env.EXPERT_E2E !== "0") {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-expert-"));
  projectDir = ws;
  const runtime = await ModelRuntime.create({
    modelsPath: path.resolve("config/models.json"),
    credentials: new MemoryCredentialStore(),
    modelsStorePath: path.join(agentDir, "models-store.json"),
    allowModelNetwork: false,
  });
  const reg = new ModelRegistry(runtime);
  const model = reg.find("baizhi", "deepseek-flash");
  if (!model) { console.log("模型未找到，跳过 ④"); process.exit(fail === 0 ? 0 : 1); }

  const bidLoader = new DefaultResourceLoader({
    cwd: ws, agentDir, settingsManager: SettingsManager.create(ws, agentDir),
  });
  await bidLoader.reload();
  const readOnlyExtras = createReadOnlyTools(ws).filter((t) => t.name !== "read");
  const created = await createAgentSession({
    cwd: ws, agentDir,
    sessionManager: SessionManager.inMemory(ws),
    modelRuntime: runtime, model,
    resourceLoader: bidLoader,
    tools: ["read", "write", "edit", "ls", "grep", "find", "bash", ...readOnlyExtras.map((t) => t.name)],
  });
  session = created.session;
  let seq = 0;
  session.subscribe((e) => {
    if (e.type === "tool_execution_start") { seq++; TRACE.push({ n: seq, tool: e.toolName, arg: String(JSON.stringify(e.args ?? "")).slice(0, 120) }); }
  });

  const bidPersona = be?.persona ?? "";
  const TASK = `${bidPersona}\n\n【任务】分析这份招标需求要点并给出响应策略：某市医院内网等保三级改造项目，评分标准为技术 60 分/商务 25 分/报价 15 分，★条款含"支持国密算法"。不要问我，直接给出分析结果。`;
  console.log("=== ④ 发起标书分析任务（bid-expert persona） ===");
  const t0 = Date.now();
  await session.prompt(TASK);
  await session.waitForIdle();
  console.log(`首轮 ${Math.round((Date.now() - t0) / 1000)}s，动作 ${TRACE.length}`);

  const readSkillHits = TRACE.filter((t) => /bid-writing-expertise|cybersecurity-solution|bid-assembly/.test(t.arg));
  check("④ 自发读取 bid 技能（trace 有 SKILL.md 路径）", readSkillHits.length > 0, `${readSkillHits.length} 次`);
  const replyBlocks = (session.messages ?? []).filter((m) => m?.role === "assistant");
  const lastMsg = replyBlocks[replyBlocks.length - 1];
  const text = Array.isArray(lastMsg?.content)
    ? lastMsg.content.map((c) => (c?.type === "text" ? c.text : "")).join("")
    : String(lastMsg?.content ?? "");
  check("④ 回复含评分权重分析", /评分|60 ?分|权重/.test(text), text.slice(0, 80));
  check("④ 回复含★条款响应", /★|国密/.test(text));
  dumpEvidence("done");
} else {
  console.log("④ 跳过（EXPERT_E2E=0）");
}

clearTimeout(hardTimeout);
console.log(`\n=== 门禁：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail === 0 ? 0 : 1);
