/**
 * 真实工程任务的技能自我沉淀 E2E。
 *
 * 不用"只回收到"的玩具轮次。发一个真实的开发任务（写实现 → 自测），
 * 验证整条新链路在真实模型下工作：
 *   1. skill_manage 工具在真实会话里可见可调
 *   2. 模型任务中自己决定沉淀（不等次数门槛、不出黄色确认卡）
 *   3. write 技能目录被 gateSkillWrite 放行（有许可 + 过准入）
 *   4. SKILL.md 真实落盘，且带 agent_created: true 和四章节
 *   5. 次数门槛兜底不再出卡（turnSelfSedimented 短路）
 *
 * 隔离：userData 与 workspace 都在 /tmp 下本次 runId 目录，不碰用户技能库。
 */
import { _electron as electron } from "/Users/qz/node_modules/playwright/index.mjs";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = "/Users/qz/Desktop/cortex";
const BIN = path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const runId = `skill-sediment-e2e-${Date.now()}`;
const ud = path.join("/tmp", runId);
const ws = path.join(ud, "ws");
const shotDir = path.join(ROOT, ".shot");
fs.mkdirSync(shotDir, { recursive: true });

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const launchEnv = { ...process.env };
delete launchEnv.ELECTRON_RUN_AS_NODE;
launchEnv.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
launchEnv.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
launchEnv.CEREBRO_USER_DATA = ud;
launchEnv.CEREBRO_WORKSPACE_HOST = ws;
launchEnv.CEREBRO_TENANT_ID = "tenant-east-gov";
launchEnv.CEREBRO_CONVERSATION_ID = runId;

const app = await electron.launch({
  executablePath: BIN,
  args: [ROOT, "--enable-logging", "--disable-gpu", "--no-sandbox"],
  env: launchEnv,
  timeout: 120_000,
});

app.process().stderr?.on("data", (d) => {
  const line = String(d);
  if (/sandbox|GPU|Network service|Singleton|inspector|security warning|electronjs\.org/i.test(line)) return;
  process.stdout.write(`[main] ${line}`);
});

const win = await app.firstWindow({ timeout: 60_000 });
await win.waitForLoadState("domcontentloaded");

/* 等就绪 */
let started = null;
for (let i = 0; i < 40; i++) {
  await win.waitForTimeout(1500);
  started = await win.evaluate(() =>
    window.cerebro?.start?.({ tenantId: "tenant-east-gov", conversationId: "sed-e2e", trust: "full" }),
  ).catch(() => null);
  if (started?.ok) break;
}
check("Pi Runtime 启动", started?.ok === true, JSON.stringify(started ?? {}).slice(0, 200));
if (!started?.ok) {
  await app.close();
  process.exit(1);
}

/* ① skill_manage 在真实工具面里 */
const hasSkillManage = await win.evaluate(() => window.cerebro.snapshot().then((s) =>
  JSON.stringify(s).includes("skill_manage"),
));
check("skill_manage 出现在运行时快照/工具面", hasSkillManage);

/* ② 真实工程任务：写一个小工具 + 自测。任务描述里给"值得沉淀"的空间，
 *    但不点名要求沉淀 —— 沉淀决策必须来自模型自己。 */
const task = [
  "在当前会话目录里做一个可复用的小工具并自测，完整跑完：",
  "1. 写 scripts/hash-sum.py：命令行 python3 scripts/hash-sum.py <file> 输出该文件的 sha256 前 16 位。",
  "2. 写完后自己造一个测试文件跑一遍验证输出正确，再对一个空文件跑一遍确认不崩。",
  "3. 把结果（两次输出）贴给我。",
].join("\n");

const sendAt = Date.now();
await win.evaluate((t) => window.cerebro.prompt(t), task);
console.log("TASK_SENT", new Date(sendAt).toISOString());

/* ③ 等回合结束（activity 回到 done/idle），最长 8 分钟。 */
let settle = "";
for (let i = 0; i < 96; i++) {
  await win.waitForTimeout(5000);
  const snap = await win.evaluate(() => window.cerebro.snapshot()).catch(() => null);
  const s = JSON.stringify(snap ?? {});
  const running = /"running":true|"status":"running"|"activity":"running"/.test(s);
  if (i % 12 === 0) console.log(`  ...t=${Math.round((Date.now() - sendAt) / 1000)}s running=${running}`);
  if (!running && i > 3) { settle = s; break; }
}
check("回合结束", settle.length > 0);

/* ④ 取证 */
const evidence = await win.evaluate(async () => {
  const traj = await window.cerebro.trajectory();
  return JSON.stringify(traj).slice(0, 200_000);
}).catch((e) => `TRAJ_ERR:${e.message}`);

const calledManage = /skill_manage/.test(evidence);
const calledCreate = /"action"\s*:\s*"create"|action.*create/.test(evidence) && calledManage;
const wroteSkill = /SKILL\.md/.test(evidence);
check("模型调用了 skill_manage", calledManage);
check("create 动作被调用", calledCreate);
check("SKILL.md 出现在轨迹里", wroteSkill);

/* ⑤ 磁盘取证：技能目录里真有文件，带 agent_created 与四章节 */
const skillsRoot = path.join(ws, "agent", "skills");
let diskSkills = [];
let skillBody = "";
try {
  diskSkills = fs.readdirSync(skillsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory()).map((d) => d.name);
  for (const name of diskSkills) {
    const f = path.join(skillsRoot, name, "SKILL.md");
    if (fs.existsSync(f)) { skillBody = fs.readFileSync(f, "utf-8"); break; }
  }
} catch { /* 目录还没建 */ }
check("技能落盘", diskSkills.length > 0, diskSkills.join(","));
check("frontmatter 带 agent_created: true", /^agent_created:\s*true\s*$/m.test(skillBody));
for (const section of ["触发条件", "执行步骤", "反模式", "验证方法"]) {
  check(`章节「${section}」`, skillBody.includes(section));
}
console.log("SKILL_BODY_HEAD\n" + skillBody.split("\n").slice(0, 30).join("\n"));

/* ⑥ 不该出现的旧路径：黄色确认卡 */
const noYellowCard = !/"type":"skill-draft"/.test(evidence);
check("本轮没有次数兜底确认卡（模型已自我沉淀）", noYellowCard);

const shot = path.join(shotDir, `${runId}.png`);
await win.screenshot({ path: shot });
console.log("SHOT", shot);
console.log("USERDATA", ud);

await app.close();
console.log(fails === 0 ? "\n✅ 真实任务自我沉淀 E2E 全部通过" : `\n❌ ${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
