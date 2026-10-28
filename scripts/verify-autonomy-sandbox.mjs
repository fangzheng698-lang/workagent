/**
 * 「少问」档自动启用 seatbelt 的门禁。
 *
 * ## 守的是什么
 *
 * 「少问」档是最松的一档：会话内读、写、执行全放行，不弹卡。
 * 这时**唯一的保护只剩沙箱** —— 若命令还裸跑在宿主，这一档就等于
 * "完全不设防"，而用户以为自己只是"少被打扰"。
 *
 * 所以这一档必须自动补上 seatbelt。三条不可让的语义：
 *
 *   1. **少问档（exec=allow）→ 自动走 seatbelt**，即使全局设置是 off
 *   2. **apply 失败 → 拒绝执行**，绝不静默落回宿主
 *   3. **其他三档不受影响**（不该替用户打开 sandbox，它挡宿主工具链）
 *
 * ## 为什么第 2 条最重要
 *
 * 静默回落是最坏的安全态：用户以为"少问 + 沙箱"，实际"少问 + 零隔离"，
 * 日志里还看不出区别。这一条用 canary 文件验证 —— 只看返回值不够，
 * 返回值说"拒绝了"不代表命令真的没跑。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { _electron as electron } from "playwright";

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
const RUN_ID = `autosbx-${Date.now()}`;
const WORK = path.join(REAL_TMP, `cortex-autosbx-${RUN_ID}`);
const USER_DATA = path.join(REAL_TMP, `cortex-${RUN_ID}-ud`);
fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(USER_DATA, { recursive: true });

/**
 * 关键设置：沙箱全局 **off**，策略 **少问**。
 *
 * off 是刻意的 —— 要验"少问档会不会自己把 seatbelt 拉起来"，
 * 全局设成 seatbelt 就分不清是配置生效还是自动启用生效。
 */
function writeSettings(policyId) {
  const presets = {
    autonomous: { read: "allow", write: "allow", exec: "allow", external: "ask" },
    cautious: { read: "allow", write: "ask", exec: "ask", external: "ask" },
    "plan-only": { read: "allow", write: "deny", exec: "deny", external: "ask" },
  };
  fs.writeFileSync(
    path.join(USER_DATA, "cerebro-settings.json"),
    JSON.stringify({
      tenantId: "tenant-autosbx", conversationId: RUN_ID, trust: "partial", activeAgentId: "coding",
      agents: [{ id: "coding", name: "Cortex", desc: "", tools: ["bash"], trust: "partial", persona: "", builtIn: true, tone: "blue" }],
      ui: { navOpen: true, inspectorOpen: true, compact: false },
      policy: presets[policyId],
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
}
writeSettings("autonomous");

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  args: [path.resolve("."), "--disable-gpu", "--no-sandbox"],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-autosbx", CEREBRO_CONVERSATION_ID: RUN_ID,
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

  const started = await page.evaluate(async () => window.cerebro.start({}));
  if (!started?.ok) console.log(`\n⏭  会话启动失败：${String(started?.error ?? "").slice(0, 160)}`);

  const shell = (cmd) => page.evaluate(async (c) => window.cerebro.shell(c), cmd);

  /* ── 1. 少问档下正常命令是否执行（区分"沙箱可用"与"被拒绝"） ── */

  const probe = await shell("echo AUTOSBX_PROBE");
  const out = String(probe?.output ?? "");
  const executed = out.includes("AUTOSBX_PROBE");
  const refused = /未执行/.test(out) && /seatbelt/.test(out);

  console.log(
    executed ? "\n✅ 少问档下命令在 seatbelt 内执行"
      : refused ? "\n⏭  少问档下 seatbelt 不可用，命令被拒绝（这是 fail-closed 的正确行为）"
        : `\n⏭  其他状态：${out.slice(0, 160)}`,
  );

  if (executed) {
    /* ── seatbelt 真的生效：核心能力抽查 ── */

    const key = await shell(`cat ${path.join(process.env.HOME ?? "/Users", ".ssh", "id_rsa")} 2>&1`);
    check("★ 少问档自动 seatbelt：宿主私钥读不到", () => {
      assert.ok(!String(key?.output ?? "").includes("PRIVATE KEY"), "读到了私钥");
    });

    const net = await shell(`curl -s -m 4 https://example.com >/dev/null 2>&1; echo "curlExit=$?"`);
    check("★ 少问档自动 seatbelt：断网生效", () => {
      assert.match(String(net?.output ?? ""), /curlExit=[1-9]/, `curl 竟然成功：${String(net?.output).slice(0, 140)}`);
    });

    /* ── 语义闸在沙箱之上仍然生效 ── */

    const canarySudo = path.join(WORK, "canary-autosudo.txt");
    fs.rmSync(canarySudo, { force: true });
    const rSudo = await shell(`sudo touch ${canarySudo}`);
    check("★ 少问档下提权仍被语义闸拒绝（沙箱之上还有一层）", () => {
      assert.equal(fs.existsSync(canarySudo), false, "canary 落盘了");
      assert.match(String(rSudo?.output ?? ""), /命令语义闸已拒绝|不受信任档影响/, String(rSudo?.output ?? "").slice(0, 150));
    });
  } else if (refused) {
    /* ── fail-closed：seatbelt 不可用时必须拒绝，且不落盘 ── */

    const canary = path.join(WORK, "canary-fallback.txt");
    fs.rmSync(canary, { force: true });
    const r = await shell(`printf LEAK > ${canary}`);
    check("★★ fail-closed：seatbelt 不可用时命令未执行（canary 不落盘）", () => {
      assert.equal(fs.existsSync(canary), false, "canary 落盘了 —— 静默落回了宿主执行");
      assert.match(String(r?.output ?? ""), /未执行|无法应用沙盒/, String(r?.output ?? "").slice(0, 160));
    });

    check("★ 拒绝理由可操作（给出切换档位或设置的建议）", () => {
      const msg = String(r?.output ?? "");
      assert.match(msg, /工作区自主|沙箱执行|docker/, `拒绝信息缺少可操作指引：${msg.slice(0, 200)}`);
    });

    skip("seatbelt 生效后的核心能力抽查", "当前环境无法 apply seatbelt");
  } else {
    skip("少问档 seatbelt 行为", `非预期状态：${out.slice(0, 100)}`);
  }

  /* ── 2. 其他档位不受影响（不该替用户打开 sandbox） ── */

  await page.evaluate(async () => {
    await window.cerebro.setPolicy({ read: "allow", write: "ask", exec: "ask", external: "ask" });
  }).catch(() => {});
  await page.waitForTimeout(600);

  const cautious = await shell("echo CAUTIOUS_OK");
  check("★「逐项确认」档不自动启用 seatbelt（普通命令正常执行）", () => {
    assert.match(String(cautious?.output ?? ""), /CAUTIOUS_OK/,
      `该档不该被沙箱拦住：${String(cautious?.output ?? "").slice(0, 140)}`);
  });

  /* ── 3. 仅规划档：执行被策略拒绝 ── */

  await page.evaluate(async () => {
    await window.cerebro.setPolicy({ read: "allow", write: "deny", exec: "deny", external: "ask" });
  }).catch(() => {});
  await page.waitForTimeout(600);

  const canaryPlan = path.join(WORK, "canary-planonly.txt");
  fs.rmSync(canaryPlan, { force: true });
  const planOnly = await shell(`printf X > ${canaryPlan}`);
  check("★「仅规划」档下执行确实被拦住", () => {
    const msg = String(planOnly?.output ?? "");
    assert.equal(fs.existsSync(canaryPlan), false,
      `仅规划档下命令仍执行了：${msg.slice(0, 120)}`);
  });
} finally {
  await app.close().catch(() => {});
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.rmSync(USER_DATA, { recursive: true, force: true });
}

if (fails > 0) {
  console.log(`\n❌ ${fails} 项失败`);
  process.exit(1);
}
if (skipped > 0) {
  console.log(`\n⏭  跳过 ${skipped} 项（环境受限，非能力缺失）`);
  /**
 * 跳过 = 未验证，不能算通过。
 *
 * 这里原本是 process.exit(0)（"不假红"）。后果是：跑批与 CI 会把
 * "窗口没起来、一项都没真验"记成 ✅ PASS，与"全部断言通过"完全无法区分。
 * 这正是本仓库反复出现的假绿。改用 exit 2（与断言失败的 1 区分），
 * 跑批会单独统计为"未验证"，且仍然算不通过。
 */
process.exit(2);
}
console.log("\n✅ 少问档自动 seatbelt 门禁全部通过");
