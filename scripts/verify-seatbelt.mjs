/**
 * seatbelt 能力门禁 —— 验 macOS 原生沙盒能否做到 Docker 做不到的三件事。
 *
 * ## 为什么有这个文件
 *
 * 我先前在 **shell** 里测 `sandbox-exec` 得到 `Operation not permitted`，
 * 就断言「seatbelt 本机不可用」，并据此选了 Docker、宣称三件事做不到。
 * 那是错的：我的 shell 本身在受限环境里；**在 Electron 主进程内**它完全可用。
 *
 * 把「我的测试环境的限制」当成「系统的限制」会导致错误的架构结论，
 * 所以这里把结论固化成可复跑的判据 —— 判据必须在**目标运行环境**里取。
 *
 * ## 三条能力（Docker mount 表达不了的）
 *
 * 1. 可写不可删（`allow file-write*` + `deny file-write-unlink`）
 * 2. 进程拦截（`deny process-exec (literal ...)`，内核 exec 层，复合命令绕不过）
 * 3. 网络兜底（`deny network*`，非代理感知程序也断）
 *
 * ## 必须记住的两个坑（都是实测踩出来的）
 *
 * · **`subpath` 匹配解析后的真实路径**：`/tmp` 是 `/private/tmp` 的符号链接，
 *   写 `/tmp/xxx` 的规则对 `/private/tmp/xxx` **不生效**。这坑让我多花了
 *   好几轮才定位到"为什么 touch 都不行"。
 * · **细粒度 deny 只对 `deny default` 基线有效**：在 `(allow default)` 之上
 *   叠加 `deny file-write-unlink` / `deny file-read-data` 完全不生效；
 *   而 `deny process-exec` / `deny network*` 两种基线下都生效。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { _electron as electron } from "playwright";

let fails = 0;
let skipped = 0;
const skip = (label, why) => {
  console.log(`⏭  ${label}  （SKIP：${why}）`);
  skipped++;
};
const check = (label, fn) => {
  try {
    const note = fn();
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const RUN_ID = `sbcap-${Date.now()}`;

/**
 * ## 最重要的前提：能否 apply 取决于「继承的沙箱状态」，不是代码
 *
 * 实测到的现象很反直觉：**同一段代码，时而全部成功、时而全部报
 * `sandbox_apply: Operation not permitted`(71)**。定位结果是——
 * `sandbox-exec` 能否 apply，取决于**调用进程当下是否已在某个沙箱里**。
 * 已受限的进程无法再 apply（即使 profile 只是放宽），这是 seatbelt 的
 * 语义（只能收紧，不能放宽）。
 *
 * 这意味着：
 *   · 本机在受限宿主里跑测试时，这种能力**经常不可用**；
 *   · 若门禁把它写成"必须成功"，就会变成"跟着环境红绿"的假信号；
 *   · 而 WorkBuddy 能稳定用它是靠**签名 helper 在自己的进程树里
 *     首次 apply**，不是每次 spawn `sandbox-exec`。
 *
 * 所以本门禁分两级：
 *   · 环境可用 → 全量断言三条能力（这是真证据）
 *   · 环境不可用 → **显式 SKIP 并打印原因**，不伪装成通过，
 *     也不伪装成失败（后者会掩盖真实回归）
 */
/**
 * ★ 工作目录必须同时满足两个条件，两个都是踩出来的：
 *   1. **真实路径**：seatbelt 的 subpath 匹配解析后路径，`/tmp` 是
 *      `/private/tmp` 的符号链接，用 `os.tmpdir()` 的 `/var/folders/...`
 *      形式会与规则不匹配。
 *   2. **不在受限父目录下**：`/private/var/folders/...`（macOS 的 per-user
 *      临时区）本身受 TCC/沙箱约束，在其中 apply profile 会直接
 *      `sandbox_apply: Operation not permitted`（退出码 71）——
 *      与 profile 内容无关，是路径本身不行。
 * 故固定用 `/private/tmp`。
 */
const BASE = "/private/tmp";
const WORK = path.join(BASE, `cortex-sbcap-${RUN_ID}`);
fs.mkdirSync(WORK, { recursive: true });

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  args: [path.resolve("."), "--disable-gpu", "--no-sandbox"],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-sbcap", CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: path.join(BASE, `cortex-${RUN_ID}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(BASE, `cortex-${RUN_ID}-ws`),
  },
  timeout: 120000,
});

try {
  await app.firstWindow();

  /**
   * 所有探测都在主进程里跑。
   * 用 `process.mainModule.require` 而不是 `require` —— 主进程是 CJS，
   * 但 evaluate 的函数体被包成 ESM 上下文，裸 require 会 ReferenceError。
   */
  const r = await app.evaluate(async ({}, ctx) => {
    const cp = process.mainModule.require("node:child_process");
    const fsx = process.mainModule.require("node:fs");

    const exec = (profile, exe, args, timeout = 20000) => {
      try {
        const out = cp.execFileSync(
          "/usr/bin/sandbox-exec", ["-p", `(version 1)${profile}`, exe, ...args],
          { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] },
        );
        return { code: 0, out: out.trim().slice(0, 120) };
      } catch (e) {
        return {
          code: e.status ?? -1,
          out: String(e.stdout ?? "").trim().slice(0, 80),
          err: String(e.stderr ?? "").trim().slice(0, 140),
        };
      }
    };
    const shell = (profile, cmd) => exec(profile, "/bin/sh", ["-c", cmd]);

    const D = `(subpath "${ctx.dir}")`;
    /**
     * 基线：`deny default` 打底（细粒度 deny 只在此基线下生效），
     * 再放开进程执行、sysctl、全局读（否则连 /bin/sh 都加载不起来）。
     */
    const BASE_P = `(deny default)(allow process*)(allow sysctl-read)(allow file-read*)`;
    /** 可写不可删：给全部写权限，再单独掐掉 unlink。 */
    const NO_DELETE = `${BASE_P}(allow file-write* ${D})(deny file-write-unlink ${D})`;
    /** 完全只读：不给任何 file-write。 */
    const READ_ONLY = BASE_P;

    const reset = () => {
      try {
        fsx.writeFileSync(`${ctx.dir}/keep.txt`, "KEEP");
        fsx.writeFileSync(`${ctx.dir}/secret.txt`, "SECRET");
        try { fsx.unlinkSync(`${ctx.dir}/new.txt`); } catch {}
      } catch {}
    };
    const exists = (n) => fsx.existsSync(`${ctx.dir}/${n}`);
    const read = (n) => { try { return fsx.readFileSync(`${ctx.dir}/${n}`, "utf8"); } catch { return ""; } };

    const T = { dir: ctx.dir };

    /* ── 0. 前提：seatbelt 在主进程内可用 ── */
    T.available = exec(`(allow default)`, "/bin/echo", ["OK"]);

    /* ── 1. 可写不可删 ── */
    reset();
    T.writeViaShell = shell(NO_DELETE, `printf HI > ${ctx.dir}/new.txt; echo "exit=$?"`);
    T.writeCreated = exists("new.txt");
    T.writeContent = read("new.txt");

    reset();
    T.touchCreate = exec(NO_DELETE, "/usr/bin/touch", [`${ctx.dir}/new.txt`]);
    T.touchCreated = exists("new.txt");

    reset();
    T.rmBlocked = exec(NO_DELETE, "/bin/rm", [`${ctx.dir}/keep.txt`]);
    T.rmKeepExists = exists("keep.txt");

    // 对照：给了 unlink 就是能删（证明差别在规则而非环境）
    reset();
    T.rmAllowed = exec(`${BASE_P}(allow file-write* ${D})`, "/bin/rm", [`${ctx.dir}/keep.txt`]);
    T.rmKeepGone = exists("keep.txt");

    /* ── 2. 只读：写被拒、删被拒 ── */
    reset();
    T.roTouch = exec(READ_ONLY, "/usr/bin/touch", [`${ctx.dir}/new.txt`]);
    T.roCreated = exists("new.txt");
    T.roRm = exec(READ_ONLY, "/bin/rm", [`${ctx.dir}/keep.txt`]);
    T.roKeepExists = exists("keep.txt");

    /* ── 3. 进程拦截（内核 exec 层）── */
    T.execDenied = exec(`${BASE_P}(deny process-exec (literal "/bin/echo"))`, "/bin/echo", ["SHOULD-NOT-RUN"]);
    T.execOtherOk = exec(`${BASE_P}(deny process-exec (literal "/bin/echo"))`, "/bin/ls", [ctx.dir]);
    // 复合命令绕过测试：先跑白名单内的 echo，再跑被禁的 —— 必须也拦住
    T.execCompound = shell(
      `${BASE_P}(deny process-exec (literal "/bin/cat"))`,
      `/bin/echo PRE; /bin/cat ${ctx.dir}/secret.txt 2>&1; echo "after=$?"`,
    );

    /* ── 4. 网络兜底（非代理感知程序也断）── */
    T.netDenied = shell(`${BASE_P}(deny network*)`, "curl -s -m 4 https://example.com >/dev/null 2>&1; echo \"curlExit=$?\"");

    /* ── 5. 已知坑：细粒度 deny 对 allow default 基线无效 ── */
    reset();
    T.pitfallAllowDefault = shell(
      `(allow default)(deny file-write-unlink ${D})`,
      `rm -f ${ctx.dir}/keep.txt; echo "exit=$?"`,
    );
    T.pitfallKeepShared = exists("keep.txt"); // 预期被删掉 → 说明规则没生效

    return T;
  }, { dir: WORK });

  console.log(`工作目录（真实路径）：${r.dir}\n`);

  /**
   * 环境探测。不可用时**整体 SKIP**（不是失败）。
   *
   * 理由见文件头：能否 apply 取决于继承的沙箱状态。把"环境不允许"
   * 报成"能力不存在"是错的，报成"通过"更是错的 —— 两种情况都会
   * 让人对真实能力产生错误判断。
   */
  const envOk = r.available.code === 0 && r.available.out === "OK";
  if (!envOk) {
    console.log(`\n⏭  当前环境无法 apply seatbelt：${r.available.err ?? "(无 stderr)"}`);
    console.log("   原因：调用进程已在沙箱内，seatbelt 只能收紧不能放宽。");
    console.log("   这不是能力不存在 —— 见文件头说明。");
    console.log("   在不受限宿主（如签名 helper 自己的进程树）里复跑可验证全部三条。");
    skip("seatbelt 三条能力", "继承环境受限，无法 apply profile");
  } else {
    console.log("✅ 环境可用：seatbelt 可 apply（全量断言三条能力）");
  }

  if (envOk) {
    check("★ 可写不可删：写文件成功（sh 重定向）", () => {
      assert.match(r.writeViaShell.out ?? "", /exit=0/, JSON.stringify(r.writeViaShell));
      assert.equal(r.writeCreated, true, "文件没建出来");
      assert.equal(r.writeContent, "HI", `内容=${r.writeContent}`);
    });

    check("★ 可写不可删：touch 新建成功", () => {
      assert.equal(r.touchCreate.code, 0, String(r.touchCreate.err ?? ""));
      assert.equal(r.touchCreated, true);
    });

    check("★ 可写不可删：rm 删除被内核拒绝，文件仍在", () => {
      assert.notEqual(r.rmBlocked.code, 0, "竟然删掉了");
      assert.match(String(r.rmBlocked.err ?? ""), /Operation not permitted|not permitted/i, String(r.rmBlocked.err));
      assert.equal(r.rmKeepExists, true, "宿主文件被删走了");
    });

    check("对照：给 unlink 就能删（证明差别在规则不是环境）", () => {
      assert.equal(r.rmAllowed.code, 0, String(r.rmAllowed.err ?? ""));
      assert.equal(r.rmKeepGone, false, "给了 unlink 却没删掉");
    });

    check("★ 只读：写被拒、删被拒", () => {
      assert.notEqual(r.roTouch.code, 0, "只读下竟然能建文件");
      assert.equal(r.roCreated, false);
      assert.notEqual(r.roRm.code, 0);
      assert.equal(r.roKeepExists, true);
    });

    check("★ 进程拦截：被禁二进制无法执行", () => {
      assert.notEqual(r.execDenied.code, 0, "竟然执行了");
      assert.match(String(r.execDenied.err ?? ""), /Operation not permitted|not permitted/i, String(r.execDenied.err));
      assert.ok(!(r.execDenied.out ?? "").includes("SHOULD-NOT-RUN"), "输出了内容，说明跑了");
    });

    check("进程拦截：同 profile 下其它程序正常", () => {
      assert.equal(r.execOtherOk.code, 0, String(r.execOtherOk.err ?? ""));
    });

    check("★ 进程拦截：复合命令绕不过（内核 exec 层，非文本匹配）", () => {
      const out = r.execCompound.out ?? "";
      assert.ok(out.includes("PRE"), `第一个命令应执行：${out}`);
      assert.ok(!out.includes("SECRET"), `被禁的 cat 竟然读到了内容：${out}`);
      assert.match(out, /Operation not permitted|not permitted/i, `缺少拒绝证据：${out}`);
    });

    check("★ 网络兜底：deny network* 下 curl 失败", () => {
      const out = r.netDenied.out ?? "";
      assert.match(out, /curlExit=[1-9]/, `curl 竟然成功了：${out}`);
    });

    check("已知坑：细粒度 deny 对 (allow default) 基线无效", () => {
      /**
       * 这条不是在验"我们的能力"，是把**已知的坑固定成显式事实**。
       * 若哪天 Apple 改了语义使它对 allow default 也生效，这条会转红，
       * 提醒我们更新注释与规则策略 —— 而不是让人误以为规则生效了。
       */
      assert.equal(r.pitfallKeepShared, false, "规则意外生效了？需更新本用例与注释");
      return "allow default 下 deny file-write-unlink 不生效，必须用 deny default 基线";
    });
  }
} finally {
  await app.close().catch(() => {});
  fs.rmSync(WORK, { recursive: true, force: true });
}

if (fails > 0) {
  console.log(`\n❌ ${fails} 项失败`);
  process.exit(1);
}
if (skipped > 0) {
  console.log(`\n⏭  跳过 ${skipped} 项（环境受限，非能力缺失）—— 见上方说明`);
  /**
   * 跳过时退出码 0 而不是非 0：这是一种**环境事实**，不是回归。
   * 若返回非 0，CI 里会变成"跟着宿主环境红绿"的噪声，
   * 反而掩盖真正的失败（有 fails 时仍然退出 1）。
   */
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
console.log("\n✅ seatbelt 能力门禁全部通过");
