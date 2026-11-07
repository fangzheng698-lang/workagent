/**
 * 沙箱提权的端到端门禁 —— 真窗口 + 真 IPC + 真 seatbelt + 真审批卡。
 *
 * ## 它验的是哪条链
 *
 *   命令被 seatbelt 拒绝 → 主进程识别为"被拒" → 弹审批卡
 *     → 用户批准 → 同一条命令在宿主重跑 → 结果标注"未经过隔离"
 *
 * 前面 `verify-denial.mjs` 只验判定函数的真值表；这一层验**接线**：
 * 判定出来了但没人用，等于没做。三段任何一段断了，表现都是
 * "模型还是那个死循环"。
 *
 * ## 为什么必须用真窗口
 *
 * seatbelt 的 apply 能力取决于**父进程是否已在沙箱里**（见
 * seatbelt-exec.ts 文件头）。从 WorkBuddy/CI 的受限 shell 里 spawn
 * 一律 126，只有 Electron 主进程那条链能 apply。所以在 node 里
 * 直接调运行时是验不到的，必须起真应用。
 *
 * ## 环境不具备时的行为
 *
 * 若主进程里也 apply 不了（例如整机运行在别的沙箱里），**必须 SKIP
 * 而不是 FAIL** —— 那是环境事实，不是代码缺陷。但 SKIP 要打印原因，
 * 不能静默通过（否则"永远跳过"会和"永远通过"长得一样）。
 */
import { _electron as electron } from "playwright";
import { cleanupOwnedDirs } from "./e2e-harness.mjs";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

let fails = 0;
let skipped = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};
const skip = (label, why) => {
  console.log(`⏭  ${label}  （SKIP：${why}）`);
  skipped++;
};

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `esc-${Date.now()}`;
const USER_DATA = path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`);
const WS_ROOT = path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`);
fs.mkdirSync(WS_ROOT, { recursive: true });

/**
 * 造一个"**必定**被 seatbelt 挡住、但在宿主一定能成功"的目标。
 *
 * 为什么在会话工作区**之外**：工作区是可写根，在里面写文件不会被拒。
 * 为什么在 /tmp 之外也不行 —— /tmp 在基础策略里整体可读写，所以必须
 * 落在两者之外，取 HOME 下的一个临时目录。
 * 命令本身用 `touch`：宿主上必然成功（目录存在且用户拥有），
 * 沙箱里必然 EPERM（不在可写根内）。
 */
const OUTSIDE_DIR = path.join(os.homedir(), `.cortex-esc-${RUN_ID}`);
fs.mkdirSync(OUTSIDE_DIR, { recursive: true });
const TARGET = path.join(OUTSIDE_DIR, "escalated.txt");
const COMMAND = `touch ${TARGET} && echo ESCALATED-OK`;

fs.mkdirSync(USER_DATA, { recursive: true });
fs.writeFileSync(
  path.join(USER_DATA, "cerebro-settings.json"),
  JSON.stringify({
    tenantId: "tenant-esc-e2e",
    conversationId: RUN_ID,
    trust: "full",
    activeAgentId: "coding",
    agents: [{
      id: "coding", name: "Cortex 编码", desc: "",
      tools: ["read", "write", "bash"], trust: "full",
      persona: "", builtIn: true, tone: "blue",
    }],
    ui: { navOpen: false, inspectorOpen: false, compact: true },
    security: {
      enabled: true,
      behaviorReview: false, injectionProtection: false, sensitiveProtection: true,
      deleteProtection: false, batchDeleteThreshold: 0, unmatchedDelete: "allow",
      commandRules: [], fileRules: [], networkRules: [],
      autoBackup: { enabled: false, totalCapMB: 3000, fileCapMB: 100 },
      sandbox: {
        mode: "seatbelt",
        image: "node:22-alpine",
        shell: "sh",
        allowNetwork: false,
        mounts: [],
        memoryMB: 512,
        cpus: 1,
        pidsLimit: 128,
        timeoutSec: 60,
        failClosed: true,
      },
    },
  }, null, 2),
);

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu", "--no-sandbox"],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-esc-e2e",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: USER_DATA,
    CEREBRO_WORKSPACE_HOST: WS_ROOT,
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  await page.waitForFunction(
    () => (document.getElementById("root")?.childElementCount ?? 0) > 0,
    { timeout: 60000 },
  );
  await page.waitForTimeout(6000);

  /* ── 0. 前置：seatbelt 必须真的可用，否则后面全是空转 ── */
  const probe = await page.evaluate(async () => window.cerebro.sandboxProbe());
  const seatbeltOk = probe?.seatbelt?.ok === true;
  if (!seatbeltOk) {
    skip("提权链路全量断言", `主进程内 seatbelt 不可用：${probe?.seatbelt?.error ?? "未知"}`);
  } else {
    /* ── 1. 先证明"确实被挡"：同一条命令在沙箱里失败，且目标未生成 ── */
    const sandboxed = await page.evaluate((c) => window.cerebro.shell(c, { noEscalate: true }), COMMAND);
    const createdAfterSandbox = fs.existsSync(TARGET);
    check(
      "★ 前置：命令在 seatbelt 内被拒且目标未生成",
      sandboxed?.ok === false && !createdAfterSandbox,
      `ok=${sandboxed?.ok} 目标存在=${createdAfterSandbox}（若这里为 true，说明该路径在可写根内，用例前提不成立）`,
    );

    /* ── 2. 正常路径：被拒 → 弹卡 → 批准 → 宿主重跑成功 ── */
    const shellPromise = page.evaluate((c) => window.cerebro.shell(c), COMMAND);

    /* 等审批卡出现（渲染层收到 approval-request） */
    const cardAppeared = await page
      .waitForFunction(
        () => document.body.innerText.includes("沙箱提权"),
        { timeout: 30000 },
      )
      .then(() => true)
      .catch(() => false);
    check("★ 被拒后弹出「沙箱提权」审批卡", cardAppeared);

    if (cardAppeared) {
      /* 点"允许"（不是"总是允许"）—— 本次语义 */
      const clicked = await page.evaluate(async () => {
        const list = await window.cerebro.pendingApprovals();
        const hit = Array.isArray(list) ? list[0] : null;
        if (!hit) return { ok: false, reason: "无待审批项" };
        await window.cerebro.approve(hit.id, "allow");
        return { ok: true, id: hit.id };
      });
      check("审批卡可经 IPC 批准", clicked?.ok === true, JSON.stringify(clicked).slice(0, 160));

      const result = await shellPromise;
      check(
        "★ 批准后在宿主重跑成功（目标文件真的生成）",
        result?.ok === true && fs.existsSync(TARGET),
        `ok=${result?.ok} 目标存在=${fs.existsSync(TARGET)}`,
      );
      check(
        "★ 结果明确标注「未经过隔离」（不能让用户误以为有隔离）",
        String(result?.output ?? "").includes("未经过"),
        String(result?.output ?? "").slice(0, 120),
      );
    } else {
      /* 卡没出现就别等那个 promise 了，等它只会把整轮拖到超时 */
      void shellPromise.catch(() => {});
    }

    /* ── 3. 拒绝路径：不得重跑 ── */
    fs.rmSync(TARGET, { force: true });
    const deniedShell = page.evaluate((c) => window.cerebro.shell(c), COMMAND);
    const card2 = await page
      .waitForFunction(() => document.body.innerText.includes("沙箱提权"), { timeout: 20000 })
      .then(() => true)
      .catch(() => false);
    if (card2) {
      await page.evaluate(async () => {
        const list = await window.cerebro.pendingApprovals();
        const hit = Array.isArray(list) ? list[0] : null;
        if (hit) await window.cerebro.approve(hit.id, "deny");
      });
      const deniedResult = await deniedShell;
      check(
        "★ 拒绝提权后命令不得在宿主执行（目标仍不存在）",
        !fs.existsSync(TARGET),
        `ok=${deniedResult?.ok} 目标存在=${fs.existsSync(TARGET)}`,
      );
      check(
        "拒绝后输出说明「只在沙箱内尝试过」",
        String(deniedResult?.output ?? "").includes("只在沙箱内"),
        String(deniedResult?.output ?? "").slice(-120),
      );
    } else {
      void deniedShell.catch(() => {});
      check("拒绝路径：提权卡应当再次出现", false);
    }
  }

  /* ── 4. 审计必须分成两类，不能混成"沙箱执行：allowed" ── */
  const audit = await page.evaluate(async () => window.cerebro.securityAuditList(80));
  if (seatbeltOk) {
    check(
      "★ 审计里「沙箱提权」与「沙箱执行」分开记录",
      Array.isArray(audit) && audit.some((r) => r.kind === "沙箱提权"),
      JSON.stringify((audit ?? []).map((r) => r.kind)).slice(0, 200),
    );
  }
} finally {
  await app.close().catch(() => {});
  fs.rmSync(OUTSIDE_DIR, { recursive: true, force: true });
  cleanupOwnedDirs({
    userData: USER_DATA,
    workspace: WS_ROOT,
    passed: fails === 0,
    runId: RUN_ID,
  });
}

console.log(
  fails > 0
    ? `\n❌ ${fails} 项失败`
    : `\n✅ 提权链路门禁通过${skipped > 0 ? `（跳过 ${skipped} 项）` : ""}`,
);
process.exit(fails === 0 ? 0 : 1);
