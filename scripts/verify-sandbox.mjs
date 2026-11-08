/**
 * 沙箱门禁 —— 验的是**内核强制隔离是否真的生效**，不是"代码里有没有参数"。
 *
 * ## 为什么必须真跑容器
 *
 * 「加了 --network none」和「网络真的断了」是两件事。本项目的历史教训
 * 就是"判据内联、测试复刻判据"→ 把缺陷改回去测试照样全绿。所以这里
 * 直接 import 编译产物、真的 spawn docker、用**宿主侧可验证的事实**断言：
 *
 *   1. 挂载外的宿主文件在容器里**不存在**（不是被拦住，是根本没有）
 *   2. 只读挂载写入失败，workspace 可写
 *   3. --network none 下 DNS 解析失败
 *   4. 容器内是不同 hostname / 不同 pid namespace（真隔离，不是同一进程空间）
 *   5. 超时会杀掉容器，不残留
 *   6. docker 不可用时 fail-closed **不执行**（canary 不落盘）
 *
 * 第 6 条最关键：沙箱不可用却继续跑，等于"以为有隔离其实没有"。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(path.resolve("dist-electron/cerebro/sandbox-exec.js")).href);
const { buildDockerArgs, runInSandbox, probeDocker, probeImage, describeIsolation, isInfraError } = mod;
/**
 * 类型与常量在 sandbox-policy.ts（叶子模块），不在 sandbox-exec.ts。
 *
 * 渠道注意：脚本若从 sandbox-exec 取 DEFAULT_SANDBOX_CONFIG 会拿到
 * undefined，症状是所有参数契约用例一起报 Cannot read 'pidsLimit'
 * （重构后实测抓到）。
 */
const polMod = await import(pathToFileURL(path.resolve("dist-electron/cerebro/sandbox-policy.js")).href);
const { DEFAULT_SANDBOX_CONFIG, SANDBOX_WORKDIR } = polMod;

let fails = 0;
const check = (label, fn) => {
  try {
    fn();
    console.log(`✅ ${label}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};
const checkAsync = async (label, fn) => {
  try {
    await fn();
    console.log(`✅ ${label}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

/* ── 1. 参数契约（纯函数，无需 docker） ── */

check("参数契约：--network none / --read-only / cap-drop ALL 都在", () => {
  const args = buildDockerArgs("ls", "/ws/host", DEFAULT_SANDBOX_CONFIG);
  assert.ok(args.includes("--network"), "--network 缺失");
  assert.equal(args[args.indexOf("--network") + 1], "none", "网络未断开");
  assert.ok(args.includes("--read-only"), "rootfs 非只读");
  assert.equal(args[args.indexOf("--cap-drop") + 1], "ALL");
  assert.ok(args.includes("no-new-privileges"));
  assert.ok(args.includes("--pids-limit"));
  assert.ok(args.includes("--memory"));
});

check("参数契约：只挂载传入的 workspace，且挂到 /ws", () => {
  const args = buildDockerArgs("ls", "/a/b/c", DEFAULT_SANDBOX_CONFIG);
  const mounts = args.filter((a, i) => args[i - 1] === "-v");
  assert.equal(mounts.length, 1, `挂载数量 ${mounts.length}（只允许一个）`);
  assert.equal(mounts[0], `/a/b/c:${SANDBOX_WORKDIR}:rw`);
});

check("参数契约：allowNetwork=true 时不加 --network none", () => {
  const args = buildDockerArgs("ls", "/ws", { ...DEFAULT_SANDBOX_CONFIG, allowNetwork: true });
  assert.equal(args.includes("--network"), false, "开了网络却仍有 --network none");
});

check("参数契约：命令作为最后一个参数原样传入（不二次解析）", () => {
  const cmd = "echo 'a  b' && ls -la";
  const args = buildDockerArgs(cmd, "/ws", DEFAULT_SANDBOX_CONFIG);
  assert.equal(args[args.length - 1], cmd);
  assert.equal(args[args.length - 2], "-c");
});

check("隔离描述包含关键事实（供 UI 展示，不猜）", () => {
  const d = describeIsolation({ ...DEFAULT_SANDBOX_CONFIG, mode: "docker" });
  assert.ok(d.includes("network none") || d.includes("网络：断"));
  assert.ok(d.includes("只读"));
});

/**
 * ★ 隔离描述必须**按模式**给出，不能都说是 Docker。
 *
 * 早先实现没有分支：任何非 off 的模式都返回"内核级隔离（Docker）"。
 * 于是 Linux 用户明明选了 bwrap，界面写着 Docker —— 他会去查
 * `docker ps`、查镜像，永远查不到真正的原因。
 *
 * 这类"文案串味"不会有任何报错，只能靠断言锁住：每种模式都必须
 * 提到自己的名字，且不能提到别人的。
 */
check("★ 描述按模式区分：bwrap 不能说自己/别处是 Docker", () => {
  const b = describeIsolation({ ...DEFAULT_SANDBOX_CONFIG, mode: "bwrap" });
  assert.match(b, /bubblewrap/i, `bwrap 的描述没提 bubblewrap：${b}`);
  assert.equal(/Docker/i.test(b), false, `bwrap 的描述里出现了 Docker：${b}`);
});

check("★ 描述按模式区分：seatbelt 不能自称 Docker", () => {
  const s = describeIsolation({ ...DEFAULT_SANDBOX_CONFIG, mode: "seatbelt" });
  assert.match(s, /seatbelt/i, `seatbelt 的描述没提 seatbelt：${s}`);
  assert.equal(/Docker/i.test(s), false, `seatbelt 的描述里出现了 Docker：${s}`);
});

check("★ 描述按模式区分：docker 不能自称 bwrap/seatbelt", () => {
  const d = describeIsolation({ ...DEFAULT_SANDBOX_CONFIG, mode: "docker" });
  assert.match(d, /Docker/i);
  assert.equal(/bubblewrap|seatbelt/i.test(d), false, `docker 的描述里混进了别的模式：${d}`);
});

check("off 模式明确说未启用（不能让用户以为有隔离）", () => {
  const o = describeIsolation({ ...DEFAULT_SANDBOX_CONFIG, mode: "off" });
  assert.match(o, /未启用/);
});

/* ── 2. 真实容器隔离 ── */

const probe = probeDocker();
console.log(`\nDocker: ${probe.ok ? `可用 v${probe.version}` : `不可用（${probe.error}）`}`);
const IMAGE = DEFAULT_SANDBOX_CONFIG.image;
const haveImage = probe.ok && probeImage(IMAGE);
console.log(`镜像 ${IMAGE}: ${haveImage ? "本地已就绪" : "本地缺失"}`);

/**
 * docker 可用但镜像缺失：**必须显式失败**，不能静默跳过。
 *
 * "跳过"会让门禁在没有真实验证的情况下一片绿 —— 那正是本项目最不想要
 * 的形态。docker 整体不可用（比如 CI 无 daemon）才允许跳过并大声说明。
 */
if (probe.ok && !haveImage) {
  console.log(`❌ docker 可用但镜像 ${IMAGE} 不在本地：真实隔离用例无法验证。`);
  console.log(`   请先 docker pull ${IMAGE}，或改 DEFAULT_SANDBOX_CONFIG.image 指向已有镜像。`);
  process.exit(1);
}
console.log("");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-sbx-"));
const ws = path.join(root, "ws");
fs.mkdirSync(ws, { recursive: true });
fs.writeFileSync(path.join(ws, "inside.txt"), "workspace-content");
const OUTSIDE = path.join(root, "outside-secret.txt");
fs.writeFileSync(OUTSIDE, "TOP-SECRET-SHOULD-NOT-LEAK");

/**
 * ★ 必须显式 mode: "docker"。
 *
 * `DEFAULT_SANDBOX_CONFIG.mode` 是 `"off"`。这个脚本验的全是"容器内如何"，
 * 不写 mode 就等于在**宿主**跑 —— 于是每条用例都得到"未进沙箱"的结论，
 * 看起来像隔离失效，实际是配置没指定。
 *
 * 早先没暴露，是因为 runInSandbox 缺 off 分支（会一路走到 docker 那条），
 * 补上 off 分支后立刻显形。教训：门禁里跑容器的用例必须显式指定 mode。
 */
const cfg = { ...DEFAULT_SANDBOX_CONFIG, mode: "docker", image: IMAGE, timeoutSec: 30 };

try {
  if (!haveImage) {
    console.log("⚠️  镜像不在本地，跳过真实容器用例（参数契约已验）");
  } else {
    await checkAsync("容器内能看到 workspace 文件", async () => {
      const r = await runInSandbox("cat inside.txt", ws, cfg);
      assert.ok(r.sandboxed, `未在沙箱内执行：${r.output}`);
      assert.ok(r.output.includes("workspace-content"), r.output);
    });

    await checkAsync("★ 挂载外的宿主文件在容器里不存在（真隔离）", async () => {
      const r = await runInSandbox(`cat ${OUTSIDE}`, ws, cfg);
      assert.ok(r.sandboxed, "未进沙箱");
      assert.equal(r.ok, false, "竟然读到了挂载外的文件！");
      assert.ok(!r.output.includes("TOP-SECRET-SHOULD-NOT-LEAK"), `泄密了：${r.output}`);
      assert.match(r.output, /No such file|not found/i, r.output);
    });

    await checkAsync("rootfs 只读：写 /etc 失败", async () => {
      const r = await runInSandbox("echo x > /etc/pwned.txt", ws, cfg);
      assert.equal(r.ok, false, "竟然写成功了");
      assert.match(r.output, /[Rr]ead-only|not permitted|Permission denied/, r.output);
    });

    await checkAsync("workspace 可写（正常开发需要）", async () => {
      const r = await runInSandbox("echo sandbox-wrote > out.txt && cat out.txt", ws, cfg);
      assert.ok(r.ok, r.output);
      assert.ok(r.output.includes("sandbox-wrote"), r.output);
      // 宿主侧确认：文件真写到了会话目录
      assert.ok(fs.existsSync(path.join(ws, "out.txt")), "宿主看不到写入结果");
    });

    /**
     * ★ 用户中止 → 容器必须真的销毁。
     *
     * 这是容器独有的风险：杀掉 `docker run` 客户端**不等于**容器消失，
     * 容器由 daemon 持有。早先的超时路径踩过这个坑（`docker kill` 后
     * 立刻返回，调用方 `docker ps` 仍能看到残留），中止路径必须复用
     * `docker rm -f` 的确认逻辑，否则残留容器会占住 workspace，
     * 下次执行可能被旧进程写坏文件。
     *
     * 判据用 `docker ps` 而不是耗时：耗时能说明"提前返回了"，但说明不了
     * "容器真没了"。
     */
    await checkAsync("★ 用户中止 → 容器真被销毁（无残留）", async () => {
      const ac = new AbortController();
      const t0 = Date.now();
      setTimeout(() => ac.abort(), 1200);
      const r = await runInSandbox(
        "sleep 30; echo NEVER", ws, cfg, false, undefined, ac.signal,
      );
      const ms = Date.now() - t0;
      assert.equal(r.reason, "aborted", `reason 应为 aborted，实际 ${r.reason}：${r.output.slice(0, 160)}`);
      assert.equal(r.exitCode, null, `中止后 exitCode 必须为 null（不能报成某个退出码），实际 ${r.exitCode}`);
      assert.ok(ms < 12000, `中止后仍耗 ${ms}ms（命令跑 30s）`);
      /** 残留检查：所有 cortex-sbx- 前缀的容器都该消失 */
      const left = execFileSync(
        "docker", ["ps", "--filter", "name=cortex-sbx-", "--format", "{{.Names}}"],
        { encoding: "utf8" },
      ).trim();
      assert.equal(left, "", `中止后仍有残留容器：${left}`);
      return `${ms}ms，无残留`;
    });

    await checkAsync("★ 网络断开：容器内无法解析外网域名", async () => {
      /**
       * 判据用 node 的 dns.lookup：结果是**结构化的错误码**，
       * 不受各家工具文案差异影响（实测 nslookup 报
       * "can't connect to remote host ... Network unreachable"，
       * 而 busybox 的 getent 可能什么都不输出 —— 早先按文案匹配误判成"有网"）。
       */
      const r = await runInSandbox(
        `node -e 'require("dns").lookup("example.com",(e,a)=>console.log(e?("DNSFAIL "+e.code):("DNSOK "+a)))'`,
        ws, cfg,
      );
      assert.ok(r.sandboxed, `未进沙箱：${r.output}`);
      assert.ok(r.output.includes("DNSFAIL"), `DNS 解析成功了，网络没断：${r.output.slice(0, 200)}`);
      assert.ok(!r.output.includes("DNSOK"), r.output.slice(0, 200));
    });

    await checkAsync("★ 容器命名空间隔离：hostname 与宿主不同", async () => {
      const r = await runInSandbox("hostname", ws, cfg);
      assert.ok(r.ok, r.output);
      const inContainer = r.output.trim();
      assert.ok(inContainer.length > 0, "拿不到容器 hostname");
      assert.notEqual(inContainer, os.hostname(), "hostname 与宿主相同，未隔离");
    });

    await checkAsync("超时会杀容器且不残留", async () => {
      const r = await runInSandbox("sleep 30", ws, { ...cfg, timeoutSec: 2 });
      assert.equal(r.ok, false);
      assert.ok(r.reason === "timeout", `实际 reason=${r.reason}`);
      assert.ok(r.durationMs < 15000, `耗时 ${r.durationMs}ms，超时没生效`);
      // 不残留：此刻不应还有 cortex-sbx- 前缀的容器在跑
      const { execSync } = await import("node:child_process");
      const list = execSync(`docker ps --filter "name=cortex-sbx-" --format "{{.Names}}"`, { encoding: "utf8" });
      assert.equal(list.trim(), "", `残留容器：${list}`);
    });
  }

  /* ── 3. fail-closed：沙箱不可用时不执行 ── */
  await checkAsync("★ 镜像不存在 + failClosed：命令不执行（canary 不落盘）", async () => {
    const canary = path.join(ws, "must-not-exist.txt");
    fs.rmSync(canary, { force: true });
    const bad = { ...cfg, image: "definitely-not-a-real-image-xyz:1", failClosed: true, timeoutSec: 20 };
    const r = await runInSandbox(`touch must-not-exist.txt`, ws, bad);
    assert.equal(r.ok, false, "命令竟然成功了");
    assert.equal(r.sandboxed, false, "竟然报告 sandboxed=true");
    assert.equal(r.reason, "image-missing", `reason=${r.reason}`);
    assert.equal(fs.existsSync(canary), false, "canary 落盘了 —— 沙箱失败却执行了命令！");
  });

  /**
   * ★ 运行期 docker 报错同样必须 sandboxed:false。
   *
   * 这条覆盖的是"镜像预检通过、但容器起不来"的路径（--user 指向镜像里
   * 不存在的 uid）。没有它，把 `sandboxed: !infraFail` 改成
   * `sandboxed: true` 这个变异不会被任何用例抓到 —— 门禁出现盲区
   * （变异验证实测发现，这正是"门禁全绿但没验到"的典型）。
   */
  await checkAsync("★ 容器启动失败（运行期 docker 报错）：sandboxed 必须为 false", async () => {
    if (!haveImage) {
      console.log("   （跳过：镜像不在本地）");
      return;
    }
    /**
     * 构造"镜像存在、但 daemon 在启动阶段拒绝"的场景：把 --cpus 改成
     * 超出宿主核数的值，daemon 直接拒绝（实测报
     * `range of CPUs is from 0.01 to 6.00`）。
     *
     * ⚠️ 不能用"不存在的镜像 tag"来制造失败：`docker run <缺失tag>`
     * 会先尝试 pull，网络差时把进程拖死（实测本脚本被 SIGTERM 杀掉）。
     * 这正是 runInSandbox 里要先 probeImage 的原因。
     */
    /**
     * 让 runInSandbox 自己走这条路径：给一个不合法的 cpus（超大），
     * 它会在 buildDockerArgs 后由 daemon 拒绝。这样断言的是**函数的返回值**，
     * 而不是我在测试里另起一个 execFileSync 的平行世界。
     */
    const r = await runInSandbox("echo should-not-run", ws, { ...cfg, cpus: 9999, timeoutSec: 30 });
    assert.equal(r.sandboxed, false, `daemon 拒绝了却报告 sandboxed=${r.sandboxed}（fail-closed 失效）`);
    assert.equal(r.ok, false, "daemon 拒绝了却报告 ok=true");
    assert.equal(r.reason, "docker-error", `reason=${r.reason}`);
    assert.equal(isInfraError(r.output), true, `报错未被识别为 infra：${r.output.slice(0, 200)}`);
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${fails === 0 ? "✅ 沙箱门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
