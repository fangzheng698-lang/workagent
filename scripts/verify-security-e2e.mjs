/**
 * 安全中心「真实生效」端到端门禁 —— 真窗口 + 真实 shell + 真实审计落盘。
 *
 * ## 为什么还要这一层
 *
 * verify-security-center.mjs 验的是**决策函数**（注入的替身 deps）；
 * 这一层验的是**接线**：配置从 userData 落盘 → 主进程 → Runtime →
 * 真的没执行命令 → 审计真的写进 security-audit.jsonl。
 *
 * 只看决策函数绿是自欺：历史上本项目就踩过"函数对、接线断"，
 * 表现是界面上什么都对，实际一次都没拦住。
 *
 * ## 三条断言
 *
 *   1. deny 规则：`!sudo …` 被拒绝执行，输出里有安全中心拒绝理由
 *   2. 对照：同一 terminal 里普通命令正常执行（证明不是整体坏掉）
 *   3. 审计：security-audit.jsonl 出现「命令安全 / blocked」记录
 */
import { _electron as electron } from "playwright";
import { cleanupOwnedDirs } from "./e2e-harness.mjs";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `sece2e-${Date.now()}`;
const USER_DATA = path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`);
const WORKSPACE = path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`);

/** 预置配置：一条 deny 规则 + 沙箱总开关开会。 */
fs.mkdirSync(USER_DATA, { recursive: true });
fs.writeFileSync(
  path.join(USER_DATA, "cerebro-settings.json"),
  JSON.stringify({
    tenantId: "tenant-sec-e2e",
    conversationId: RUN_ID,
    trust: "full",
    activeAgentId: "coding",
    agents: [{ id: "coding", name: "Cortex 编码", desc: "", tools: ["read", "write", "bash"], trust: "full", persona: "", builtIn: true, tone: "blue" }],
    ui: { navOpen: true, inspectorOpen: true, compact: false },
    security: {
      enabled: true,
      behaviorReview: false,
      injectionProtection: false,
      sensitiveProtection: true,
      deleteProtection: false,
      batchDeleteThreshold: 0,
      unmatchedDelete: "ask",
      commandRules: [{ id: "e2e-deny", action: "deny", pattern: "touch /tmp/should-not-exist", note: "端到端验证" }],
      fileRules: [],
      networkRules: [],
      autoBackup: { enabled: true, totalCapMB: 3000, fileCapMB: 100 },
    },
  }, null, 2),
);
const CANARY = "/tmp/should-not-exist";
fs.rmSync(CANARY, { force: true });

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu", "--no-sandbox"],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-sec-e2e",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: USER_DATA,
    CEREBRO_WORKSPACE_HOST: WORKSPACE,
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  /**
   * 不等 loadState：页面可能在 launch 返回前就 complete，事件已经错过，
   * 再 waitForLoadState("domcontentloaded") 会白等到超时（实测 30s 超时，
   * 而同一时刻 #root 里已有 2 万字符内容）。
   * 等"渲染真的出内容"这个可观测条件，既稳又更贴近真实可用状态。
   */
  await page.waitForFunction(
    () => (document.getElementById("root")?.childElementCount ?? 0) > 0,
    { timeout: 60000 },
  );
  await page.waitForTimeout(7000);

  /* 1. 被拒绝的 `!` 命令：走真实 runShell 链路 */
  const denied = await page.evaluate(async (canary) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return window.cerebro.shell(`touch ${canary}`);
  }, CANARY);
  check("deny 规则：命令被拒绝执行", denied?.ok === false, JSON.stringify(denied).slice(0, 220));
  check("拒绝理由可读（指向安全中心 + 规则）",
    String(denied?.output ?? "").includes("安全中心"), String(denied?.output ?? "").slice(0, 160));
  check("命令确实没有落盘（canary 文件不存在）", !fs.existsSync(CANARY));

  /* 2. 对照：普通命令正常执行（排除"整体坏掉"） */
  const okRun = await page.evaluate(async () => window.cerebro.shell("echo cortex-security-alive"));
  check("对照命令正常执行", okRun?.ok === true && String(okRun?.output ?? "").includes("cortex-security-alive"),
    JSON.stringify(okRun).slice(0, 160));

  /* 3. 审计真实落盘 */
  await page.waitForTimeout(400);
  const auditFile = path.join(USER_DATA, "security-audit.jsonl");
  check("审计文件已生成", fs.existsSync(auditFile));
  const rows = fs.existsSync(auditFile)
    ? fs.readFileSync(auditFile, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l))
    : [];
  const blocked = rows.find((r) => r.kind === "命令安全" && r.action === "blocked");
  check("审计记录命中「命令安全 / blocked」", Boolean(blocked), JSON.stringify(blocked ?? null));
  check("审计记录了被拦的命令原文", String(blocked?.detail ?? "").includes("touch /tmp/should-not-exist"),
    String(blocked?.detail ?? ""));

  /* 4. IPC 查询链路（UI 审计中心读的就是它） */
  const viaIpc = await page.evaluate(async () => window.cerebro.securityAuditList(20));
  check("IPC 审计列表能读到同一条记录",
    Array.isArray(viaIpc) && viaIpc.some((r) => r.kind === "命令安全" && r.action === "blocked"),
    JSON.stringify(viaIpc).slice(0, 200));

  /* 5. 导出 / 清空链路真实可用 */
  const exported = await page.evaluate(async () => window.cerebro.securityAuditExport());
  check("导出日志返回真实路径且文件存在", Boolean(exported) && fs.existsSync(exported), String(exported));
  const cleared = await page.evaluate(async () => {
    const ok = await window.cerebro.securityAuditClear();
    return { ok, list: await window.cerebro.securityAuditList(20) };
  });
  check("清空记录后列表为空", cleared?.ok === true && cleared.list.length === 0, JSON.stringify(cleared).slice(0, 160));
} finally {
  await app.close().catch(() => {});
  fs.rmSync(CANARY, { force: true });
  cleanupOwnedDirs({
    userData: USER_DATA,
    workspace: WORKSPACE,
    passed: fails === 0,
    runId: RUN_ID,
  });
}

console.log(`\n${fails === 0 ? "✅ 端到端门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
