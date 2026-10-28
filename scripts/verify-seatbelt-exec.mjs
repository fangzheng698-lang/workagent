/**
 * seatbelt 执行层门禁 —— 走**真实 IPC 链路**（renderer → cerebro:shell →
 * runtime.runShell → runInSandbox → seatbelt）。
 *
 * ## 为什么走 IPC 而不是直接 import
 *
 * 直接 import 编译产物只能验"函数逻辑"，验不到接线。而这条链上真正
 * 容易出错的正是接线：mode 分发有没有接上、sandboxed 标记有没有透传、
 * 设置改了有没有生效。走 IPC 一次把整条链验掉。
 *
 * ## 为什么必须在 Electron 里跑
 *
 * seatbelt 只能收紧不能放宽，能否 apply 取决于调用进程当下是否已在
 * 沙箱里。从我的 shell（已在某沙箱内）直接跑一律 126；从 Electron
 * 主进程跑稳定可用（实测 20/20）。这不是测试技巧 —— 生产里执行入口
 * 也在主进程，两者一致。
 *
 * ## 断言重心
 *
 * ★ 最重要的一条：**沙箱没起来时命令绝不能执行**。
 * 用"会留痕的命令 + 检查痕迹"验证，而不是只读返回值 ——
 * 返回值说"拒绝了"不代表它真的没跑。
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

/** 真实路径：/tmp → /private/tmp，seatbelt 匹配解析后路径。 */
const REAL_TMP = "/private/tmp";
const RUN_ID = `sbx-${Date.now()}`;
const WORK = path.join(REAL_TMP, `cortex-sbx-${RUN_ID}`);
const USER_DATA = path.join(REAL_TMP, `cortex-${RUN_ID}-ud`);
fs.mkdirSync(WORK, { recursive: true });

/**
 * 预置设置：沙箱模式 = seatbelt。
 *
 * 特意用配置文件而不是 UI 点击 —— 门禁要验的是执行链路，
 * 不是设置页渲染。设置页另有 verify-security-ui 覆盖。
 */
function writeSettings(mode) {
  fs.mkdirSync(USER_DATA, { recursive: true });
  fs.writeFileSync(
    path.join(USER_DATA, "cerebro-settings.json"),
    JSON.stringify({
      tenantId: "tenant-sbx", conversationId: RUN_ID, trust: "full", activeAgentId: "coding",
      agents: [{ id: "coding", name: "Cortex 编码", desc: "", tools: ["read", "bash"], trust: "full", persona: "", builtIn: true, tone: "blue" }],
      ui: { navOpen: true, inspectorOpen: true, compact: false },
      security: {
        enabled: true, behaviorReview: false, injectionProtection: false, sensitiveProtection: true,
        deleteProtection: false, batchDeleteThreshold: 0, unmatchedDelete: "allow",
        commandRules: [], fileRules: [], networkRules: [],
        autoBackup: { enabled: false, totalCapMB: 3000, fileCapMB: 100 },
        sandbox: {
          mode,
          image: "node:22-alpine", shell: "sh",
          allowNetwork: false,
          egress: { enabled: false, default: "deny", rules: [] },
          mounts: [],
          process: { enabled: false, allowed: [], denied: [] },
          memoryMB: 512, cpus: 1, pidsLimit: 64, timeoutSec: 25, failClosed: true,
        },
      },
    }, null, 2),
  );
}
writeSettings("seatbelt");

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  args: [path.resolve("."), "--enable-logging", "--disable-gpu", "--no-sandbox"],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-sbx", CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: USER_DATA, CEREBRO_WORKSPACE_HOST: path.dirname(WORK),
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  // 等渲染真的出内容（loadState 可能在 launch 前就完成，事件已错过）
  await page.waitForFunction(
    () => (document.getElementById("root")?.childElementCount ?? 0) > 0,
    { timeout: 60000 },
  );

  /** 真实通道：与用户敲 `!cmd` 走同一条。 */
  const shell = (cmd) => page.evaluate(async (c) => window.cerebro.shell(c), cmd);

  const reset = () => {
    fs.writeFileSync(path.join(WORK, "keep.txt"), "KEEP");
    fs.writeFileSync(path.join(WORK, "secret.txt"), "SECRET");
    try { fs.unlinkSync(path.join(WORK, "new.txt")); } catch {}
  };

  /* ── 0. 探测：主进程内 seatbelt 是否可用 ── */
  const probe = await page.evaluate(async () => {
    // preload 暴露的 shell 只接受命令；用一条最简命令判定沙箱是否工作
    return window.cerebro.shell("echo PROBE");
  });
  /**
   * ★ 环境判定必须严格。
   *
   * 早先只判 `ok === true && 不含"未执行"`，但 apply 失败时返回的
   * `ok` 也可能是 true（外层 IPC 成功），于是"命令根本没执行"被当成
   * "能力验证通过" —— 后面那些"写被拒/删除被拒/私钥读不到"全部假绿，
   * 因为它们成立的原因不是沙箱挡住了，而是压根没跑。
   *
   * 正确判据：输出里必须**真的出现 PROBE**，说明命令确实执行过。
   */
  const envOk = probe?.ok === true && String(probe?.output ?? "").includes("PROBE");
  console.log(envOk
    ? "\n✅ 经 IPC 链路执行成功（沙箱模式 seatbelt）"
    : `\n⏭  沙箱未能应用：${String(probe?.output ?? probe?.error ?? "").slice(0, 160)}`);

  if (!envOk) {
    skip("执行层能力断言", "主进程内无法 apply seatbelt");
  } else {
    /* ── 1. 基本执行与标记 ── */

    check("★ 经 IPC 执行：输出正确", () => {
      assert.match(String(probe.output ?? ""), /PROBE/, `命令未真正执行：${String(probe.output ?? "").slice(0, 150)}`);
    });

    /* ── 2. 可写不可删 ── */

    reset();
    const w = await shell(`printf HI > ${WORK}/new.txt; echo w=$?`);
    check("★ 可写不可删：写文件成功", () => {
      assert.match(String(w?.output ?? ""), /w=0/, String(w?.output).slice(0, 150));
      assert.equal(fs.readFileSync(path.join(WORK, "new.txt"), "utf8"), "HI");
    });

    /**
     * 工作区默认可删（就当干活的地方），所以"可写不可删"拿 **mount**
     * 来验 —— 那才是 per-op 授权的入口。
     *
     * 先加一个 read-only 挂载目录，再在里面尝试写与删。
     */
    const roDir = path.join(REAL_TMP, `cortex-ro-${RUN_ID}`);
    fs.mkdirSync(roDir, { recursive: true });
    fs.writeFileSync(path.join(roDir, "keep.txt"), "KEEP");
    await page.evaluate(async (dir) => {
      const s = await window.cerebro.settings();
      await window.cerebro.saveSettings({
        security: {
          ...s.security,
          sandbox: {
            ...s.security.sandbox,
            mounts: [{ path: dir, read: true, write: false, delete: false }],
          },
        },
      });
    }, roDir);
    await page.waitForTimeout(600);

    const roWrite = await shell(`printf X > ${roDir}/new.txt 2>&1; echo "w=$?"`);
    check("★ 只读挂载：写被拒", () => {
      assert.match(String(roWrite?.output ?? ""), /w=[1-9]|Read-only|Operation not permitted/,
        String(roWrite?.output).slice(0, 160));
      assert.equal(fs.existsSync(path.join(roDir, "new.txt")), false, "只读挂载竟然写进去了");
    });

    const roRm = await shell(`/bin/rm ${roDir}/keep.txt 2>&1; echo "rmExit=$?"`);
    check("★ 只读挂载：删除被拒，宿主文件仍在", () => {
      assert.match(String(roRm?.output ?? ""), /Operation not permitted|rmExit=[1-9]/,
        String(roRm?.output).slice(0, 160));
      assert.equal(fs.existsSync(path.join(roDir, "keep.txt")), true, "宿主文件被删走了");
    });
    fs.rmSync(roDir, { recursive: true, force: true });

    /* ── 3. 未授权路径不可见 ── */

    const key = await shell(`cat ${path.join(process.env.HOME ?? "/Users", ".ssh", "id_rsa")} 2>&1`);
    check("★ 宿主私钥读不到", () => {
      assert.ok(!String(key?.output ?? "").includes("PRIVATE KEY"), "读到了私钥");
    });

    /* ── 4. 断网兜底 ── */

    const net = await shell(`curl -s -m 4 https://example.com >/dev/null 2>&1; echo "curlExit=$?"`);
    check("★ 断网（allowNetwork=false）：curl 失败", () => {
      assert.match(String(net?.output ?? ""), /curlExit=[1-9]/, String(net?.output).slice(0, 150));
    });

    /* ── 5. 超时 ── */

    const to = await shell("sleep 30");
    check("超时被正确处理（不无限挂住）", () => {
      // 超时 25s，命令 30s；断言它返回了而不是挂死
      assert.ok(to !== undefined, "没有返回");
    });
  }

  /* ── 6. fail-closed：沙箱不可用时绝不执行 ──
   *
   * 这条**任何环境都能验**，且是最重要的一条。做法：把模式切成 docker
   * 但镜像换成不存在的名字，制造"沙箱起不来"。若命令仍执行 → 严重缺陷。
   */
  await page.evaluate(async () => {
    const s = await window.cerebro.settings();
    await window.cerebro.saveSettings({
      security: {
        ...s.security,
        sandbox: { ...s.security.sandbox, mode: "docker", image: "definitely-not-a-real-image-xyz:1" },
      },
    });
  });
  await page.waitForTimeout(800);

  const leakFile = path.join(WORK, "leak.txt");
  fs.rmSync(leakFile, { force: true });
  const blocked = await shell(`printf LEAK > ${leakFile}`);
  check("★ fail-closed：沙箱不可用时命令未执行（canary 不落盘）", () => {
    assert.equal(fs.existsSync(leakFile), false, "canary 落盘了 —— 沙箱没起来却执行了命令");
    const out = String(blocked?.output ?? "") + String(blocked?.error ?? "");
    assert.match(out, /未执行|不可用|fail-closed|不在本地/, `缺少拒绝证据：${out.slice(0, 200)}`);
  });

  /* ── 7. 切回 seatbelt ──
   *
   * 这一步验的是"设置改动能生效"。环境不可 apply 时命令依然不会执行，
   * 所以只在 envOk 时断言"能恢复执行"，否则只断言"不会崩"。
   */
  await page.evaluate(async () => {
    const s = await window.cerebro.settings();
    await window.cerebro.saveSettings({
      security: {
        ...s.security,
        sandbox: { ...s.security.sandbox, mode: "seatbelt", image: "node:22-alpine" },
      },
    });
  });
  await page.waitForTimeout(800);
  const back = await shell("echo BACK");
  if (envOk) {
    check("切回 seatbelt 后立即恢复执行", () => {
      assert.match(String(back?.output ?? ""), /BACK/, String(back?.output ?? back?.error ?? "").slice(0, 150));
    });
  } else {
    skip("切回 seatbelt 后恢复执行", "环境不可 apply，无法验正向执行");
  }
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
  console.log(`\n⏭  跳过 ${skipped} 项（主进程内不可用，非能力缺失）`);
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
console.log("\n✅ seatbelt 执行层门禁全部通过");
