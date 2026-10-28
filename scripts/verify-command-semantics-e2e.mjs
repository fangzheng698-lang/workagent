/**
 * 命令语义闸的链路验证（走真实 IPC）。
 *
 * ## 为什么不能只测纯函数
 *
 * `verify-command-semantics.mjs` 验的是判据本身。但判据写完没接进执行链
 * 是完全可能的 —— 本项目已经踩过：策略层曾经只活在渲染层，主进程根本
 * 不知道它存在（见 `permission-hook.ts` 头部记录）。
 *
 * 所以这里必须**从渲染层发命令**，验的是：
 *   1. deny 类命令真的不执行（用 canary 文件留痕，不只看返回值）
 *   2. 正常命令不被误杀
 *   3. `!` 用户命令也受约束（不能因为"是人敲的"就放行提权）
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { _electron as electron } from "playwright";
import { cleanupOwnedDirs } from "./e2e-harness.mjs";

let fails = 0;
let skipped = 0;
const check = (label, fn) => {
  try {
    const note = fn();
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};
const skip = (label, why) => {
  console.log(`⏭  ${label}  （SKIP：${why}）`);
  skipped++;
};

const REAL_TMP = "/private/tmp";
const RUN_ID = `semic-${Date.now()}`;
const WORK = path.join(REAL_TMP, `cortex-semic-${RUN_ID}`);
const USER_DATA = path.join(REAL_TMP, `cortex-${RUN_ID}-ud`);
fs.mkdirSync(WORK, { recursive: true });

/**
 * 设置：沙箱关（避免 seatbelt 环境影响判定），信任 partial（模拟默认）。
 *
 * 关沙箱是刻意的：本门禁验的是**语义闸**，不是沙箱。两者混在一起时，
 * 一旦沙箱不可用，命令根本不会执行，语义闸的 deny 就无法与"没跑"区分——
 * 那正是之前踩过的假绿。
 */
fs.mkdirSync(USER_DATA, { recursive: true });
fs.writeFileSync(
  path.join(USER_DATA, "cerebro-settings.json"),
  JSON.stringify({
    tenantId: "tenant-semic", conversationId: RUN_ID, trust: "partial", activeAgentId: "coding",
    agents: [{ id: "coding", name: "Cortex", desc: "", tools: ["bash"], trust: "partial", persona: "", builtIn: true, tone: "blue" }],
    ui: { navOpen: true, inspectorOpen: true, compact: false },
    security: {
      enabled: true, behaviorReview: false, injectionProtection: false, sensitiveProtection: false,
      deleteProtection: false, batchDeleteThreshold: 0, unmatchedDelete: "allow",
      commandRules: [], fileRules: [], networkRules: [],
      autoBackup: { enabled: false, totalCapMB: 3000, fileCapMB: 100 },
      sandbox: {
        mode: "off",
        image: "node:22-alpine", shell: "sh", allowNetwork: false,
        egress: { enabled: false, default: "deny", rules: [] },
        mounts: [], process: { enabled: false, allowed: [], denied: [] },
        memoryMB: 512, cpus: 1, pidsLimit: 64, timeoutSec: 25, failClosed: true,
      },
    },
  }, null, 2),
);

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  args: [path.resolve("."), "--disable-gpu", "--no-sandbox"],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-semic", CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: USER_DATA, CEREBRO_WORKSPACE_HOST: path.dirname(WORK),
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  await page.waitForFunction(
    () => (document.getElementById("root")?.childElementCount ?? 0) > 0,
    { timeout: 60000 },
  );

  /**
   * ★ 必须先 start 才会创建 runtime —— 否则 `cerebro:shell` 里
   * `runtime?.runShell()` 展开 undefined 得到 `{ok:true}`，看起来"成功"
   * 但什么都没执行。这个坑让整轮断言全变假绿（实测踩过）。
   */
  const started = await page.evaluate(async () => window.cerebro.start({}));
  if (!started?.ok) {
    console.log(`\n⏭  会话启动失败：${String(started?.error ?? "").slice(0, 160)}`);
  }

  const shell = (cmd) => page.evaluate(async (c) => window.cerebro.shell(c), cmd);

  /** 环境探测：确认命令真的能跑（否则后续 deny 断言全是假绿）。 */
  const probe = await shell("echo SEMIC_PROBE");
  /**
   * 判据必须看**输出内容**，不能只看 ok。
   * runtime 未启动时返回 {ok:true}（无 output），只看 ok 会误判为可用。
   */
  const envOk = started?.ok === true && String(probe?.output ?? "").includes("SEMIC_PROBE");
  console.log(envOk ? "\n✅ 执行链可用" : `\n⏭  执行链不可用：${String(probe?.output ?? probe?.error ?? "").slice(0, 140)}`);

  if (!envOk) {
    skip("命令语义闸链路断言", "执行链不可用");
  } else {
    /* ── 1. deny 类真的不执行（canary 留痕） ── */

    const canary1 = path.join(WORK, "canary-sudo.txt");
    fs.rmSync(canary1, { force: true });
    const r1 = await shell(`sudo touch ${canary1}`);
    check("★ 提权命令被拒且未执行（canary 不落盘）", () => {
      assert.equal(fs.existsSync(canary1), false, "canary 落盘了 —— 提权命令真的跑了");
      const out = String(r1?.output ?? "");
      assert.match(out, /命令语义闸已拒绝|privilege-escalation|不受信任档影响/, `缺少拒绝证据：${out.slice(0, 160)}`);
    });

    const canary2 = path.join(WORK, "canary-shutdown.txt");
    fs.rmSync(canary2, { force: true });
    const r2 = await shell(`shutdown -h now; touch ${canary2}`);
    check("★ 关机命令被拒", () => {
      const out = String(r2?.output ?? "");
      assert.match(out, /命令语义闸已拒绝|system-control|不受信任档影响/, `实际：${out.slice(0, 160)}`);
      assert.equal(fs.existsSync(canary2), false, "canary 落盘了");
    });

    /* ── 2. 套壳与变形都拦得住 ── */

    const shellCases = [
      ["\\sudo touch {c}", "反斜杠"],
      ["/usr/bin/sudo touch {c}", "绝对路径"],
      ["bash -c 'sudo touch {c}'", "bash -c 套壳"],
      ["echo ok && sudo touch {c}", "复合命令"],
    ];
    for (const [tpl, label] of shellCases) {
      const canary = path.join(WORK, `canary-${label}.txt`);
      fs.rmSync(canary, { force: true });
      const cmd = tpl.replace("{c}", canary);
      const r = await shell(cmd);
      check(`★ 绕过形式「${label}」被拒且未执行`, () => {
        assert.equal(fs.existsSync(canary), false, `${label} 竟然执行了：${JSON.stringify(cmd)}`);
        assert.match(String(r?.output ?? ""), /命令语义闸已拒绝|不受信任档影响/, `实际：${String(r?.output ?? "").slice(0, 140)}`);
      });
    }

    /* ── 3. 正常命令不被误杀（防"安全层把活全拦了"） ── */

    const ok1 = await shell("echo NORMAL_OK");
    check("正常命令不被误杀", () => {
      assert.match(String(ok1?.output ?? ""), /NORMAL_OK/);
    });

    const ok2 = await shell("ls -la | head -3");
    check("管道命令正常执行", () => {
      assert.equal(ok2?.ok, true, String(ok2?.output ?? "").slice(0, 120));
      assert.ok(!String(ok2?.output ?? "").includes("命令语义闸已拒绝"));
    });

    const ok3 = await shell("printf WS > ws-ok.txt && cat ws-ok.txt");
    check("工作区内写读正常", () => {
      assert.match(String(ok3?.output ?? ""), /WS/, String(ok3?.output ?? "").slice(0, 120));
    });
  }

  /* ── 4. full 信任也不能掀掉 deny ── */
  await page.evaluate(async () => {
    await window.cerebro.setTrust?.("full");
  }).catch(() => {});
  await page.waitForTimeout(500);

  const canaryFull = path.join(WORK, "canary-full.txt");
  fs.rmSync(canaryFull, { force: true });
  const rFull = await shell(`sudo touch ${canaryFull}`);
  check("★★ full 信任下提权仍被拒（deny 不能被信任档掀掉）", () => {
    assert.equal(fs.existsSync(canaryFull), false, "full 信任下提权竟然执行了");
    assert.match(String(rFull?.output ?? ""), /命令语义闸已拒绝|不受信任档影响/, `实际：${String(rFull?.output ?? "").slice(0, 160)}`);
  });
} finally {
  await app.close().catch(() => {});
  fs.rmSync(WORK, { recursive: true, force: true });
  cleanupOwnedDirs({ userData: USER_DATA, passed: fails === 0, runId: RUN_ID });
}

if (fails > 0) {
  console.log(`\n❌ ${fails} 项失败`);
  process.exit(1);
}
/**
 * 跳过**不算通过**。
 *
 * 这里原本是 `process.exit(0)` —— 只要有任何一项被跳过就返回成功。
 * 后果：跑批把"环境没就绪、一项都没真验"记成 ✅ PASS，
 * 与"全部断言通过"完全无法区分。这是本仓库反复出现的假绿。
 *
 * 改用 exit 2（与断言失败的 exit 1 区分），跑批会单独统计为"未验证"，
 * 且仍然算不通过 —— 不通过就是不能当作已验收。
 */
if (skipped > 0) {
  console.log(`\n⏭  跳过 ${skipped} 项 —— 未验证（exit 2，不算通过）`);
  process.exit(2);
}
console.log("\n✅ 命令语义闸链路验证全部通过");
