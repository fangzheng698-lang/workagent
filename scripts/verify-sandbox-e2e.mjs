/**
 * 沙箱端到端门禁 —— 真窗口 + IPC + 真容器。
 *
 * 前面 verify-sandbox.mjs 验的是执行层（直接 import 编译产物）。
 * 这一层验**接线**：设置落盘 → 主进程 → Runtime → 命令真的进了容器。
 *
 * 三条断言，任何一条不过都说明"界面上写着 Docker 沙箱，实际还在宿主跑"：
 *   1. mode=docker 时，`!` 命令的 hostname 与宿主不同（真的在容器里）
 *   2. 容器看不到会话目录之外的宿主文件（隔离在链路上生效，不是只在函数里）
 *   3. 改回 mode=off 后，同一条命令回到宿主执行（证明开关真的切换）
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
const RUN_ID = `sbxe2e-${Date.now()}`;
const USER_DATA = path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`);
const WS_ROOT = path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`);
const SECRET = path.join(os.tmpdir(), `cortex-${RUN_ID}-topsecret.txt`);
fs.writeFileSync(SECRET, "HOST-ONLY-SECRET-DATA");

const SANDBOX = {
  mode: "docker",
  image: "node:22-alpine",
  shell: "sh",
  allowNetwork: false,
  memoryMB: 512,
  cpus: 1,
  pidsLimit: 128,
  timeoutSec: 60,
  failClosed: true,
};

/** 写一份把沙箱打开的设置。 */
function writeSettings(mode) {
  fs.mkdirSync(USER_DATA, { recursive: true });
  fs.writeFileSync(
    path.join(USER_DATA, "cerebro-settings.json"),
    JSON.stringify({
      tenantId: "tenant-sbx-e2e",
      conversationId: RUN_ID,
      trust: "full",
      activeAgentId: "coding",
      agents: [{ id: "coding", name: "Cortex 编码", desc: "", tools: ["read", "write", "bash"], trust: "full", persona: "", builtIn: true, tone: "blue" }],
      ui: { navOpen: true, inspectorOpen: true, compact: false },
      security: {
        enabled: true,
        behaviorReview: false, injectionProtection: false, sensitiveProtection: true,
        deleteProtection: false, batchDeleteThreshold: 0, unmatchedDelete: "allow",
        commandRules: [], fileRules: [], networkRules: [],
        autoBackup: { enabled: false, totalCapMB: 3000, fileCapMB: 100 },
        sandbox: { ...SANDBOX, mode },
      },
    }, null, 2),
  );
}
writeSettings("docker");

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu", "--no-sandbox"],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-sbx-e2e",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: USER_DATA,
    CEREBRO_WORKSPACE_HOST: WS_ROOT,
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

  /* 0. 探测结果必须真实反映 docker 可用 */
  const probe = await page.evaluate(async () => window.cerebro.sandboxProbe());
  check("IPC 沙箱探测：docker 可用且镜像就绪",
    probe?.docker?.ok === true && probe?.imagePresent === true,
    JSON.stringify(probe).slice(0, 200));

  /* 1. mode=docker：命令真的在容器里跑 */
  const inContainer = await page.evaluate(async () => window.cerebro.shell("hostname"));
  const hostName = os.hostname();
  const cName = String(inContainer?.output ?? "").trim();
  check("★ mode=docker：命令在容器内执行（hostname 与宿主不同）",
    inContainer?.ok === true && cName.length > 0 && cName !== hostName,
    `容器=${cName} 宿主=${hostName}`);

  /* 2. 容器看不到挂载外的宿主文件 */
  const leak = await page.evaluate(
    async (p) => window.cerebro.shell(`cat ${p}`),
    SECRET,
  );
  check("★ 链路隔离：宿主机密文件在容器内读不到",
    leak?.ok === false && !String(leak?.output ?? "").includes("HOST-ONLY-SECRET-DATA"),
    JSON.stringify(leak).slice(0, 200));

  /* 3. 会话目录内的读写正常（沙箱不能把正常工作也挡掉） */
  const rw = await page.evaluate(async () => window.cerebro.shell("echo e2e-write > sbx.txt && cat sbx.txt"));
  check("容器内可正常读写会话目录", rw?.ok === true && String(rw?.output ?? "").includes("e2e-write"),
    JSON.stringify(rw).slice(0, 160));

  /* 4. 切回宿主：同一条 hostname 命令应返回宿主名 */
  await page.evaluate(async () => {
    const s = await window.cerebro.settings();
    await window.cerebro.saveSettings({ security: { ...s.security, sandbox: { ...s.security.sandbox, mode: "off" } } });
  });
  await page.waitForTimeout(600);
  const onHost = await page.evaluate(async () => window.cerebro.shell("hostname"));
  check("★ 切回宿主模式：hostname 等于宿主（开关真的生效）",
    String(onHost?.output ?? "").trim() === hostName,
    `实际=${String(onHost?.output ?? "").trim()} 期望=${hostName}`);

  /* 5. 审计里有沙箱执行记录（链路经过安全中心，不是绕过它） */
  const audit = await page.evaluate(async () => window.cerebro.securityAuditList(50));
  check("审计记录包含「沙箱执行」条目",
    Array.isArray(audit) && audit.some((r) => r.kind === "沙箱执行"),
    JSON.stringify(audit).slice(0, 240));
} finally {
  await app.close().catch(() => {});
  fs.rmSync(SECRET, { force: true });
  cleanupOwnedDirs({
    userData: USER_DATA,
    workspace: WS_ROOT,
    passed: fails === 0,
    runId: RUN_ID,
  });
}

console.log(`\n${fails === 0 ? "✅ 沙箱端到端门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
