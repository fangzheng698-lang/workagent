/**
 * per-op 文件授权 + 进程策略门禁。
 *
 * ## 对齐的是什么，不对齐的是什么
 *
 * WorkBuddy `tsbx_rules.json` 的每条文件规则是
 * `read=deny|write=deny|delete=deny` —— 三个操作**分别授权**。
 * 本门禁验证 Docker 挂载能表达其中多少、不能表达的如何如实降级。
 *
 * 进程侧刻意**不**对齐 `white_process`：容器里"不许运行某个已存在的
 * 程序"无法可靠强制（wrapper 会被 `a; b` 绕过，seccomp 比不了字符串，
 * noexec 管不到 rootfs —— 均实测）。因此只做环境裁剪，并且门禁必须
 * 证明"降级/告警对用户可见"，而不是假装管住了。
 *
 * ## 断言重心
 *
 * 1. 语义映射正确：ro → 读是写否删否；rw → 全放行
 * 2. **不可表达的组合必须降级并报告**（可写不可删 → ro + degraded 条目）
 * 3. 宿主路径不存在时**不挂载**（docker 会自动创建目录，是隐患）
 * 4. 真实容器里验证 ro 内核拒绝写/删
 * 5. 进程策略：denied 命中则拒绝执行；allowed 缺失只告警
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const sbx = await import(pathToFileURL(path.resolve("dist-electron/cerebro/sandbox-exec.js")).href);
const pol = await import(pathToFileURL(path.resolve("dist-electron/cerebro/sandbox-policy.js")).href);
const { buildMountArgs, buildDockerArgs, runInSandbox, checkProcessPolicy, probeBinaries, probeDocker, probeImage } = sbx;
const { DEFAULT_SANDBOX_CONFIG } = pol;

let fails = 0;
const check = (label, fn) => {
  try { fn(); console.log(`✅ ${label}`); }
  catch (e) { console.log(`❌ ${label}  ${e.message}`); fails++; }
};
const checkAsync = async (label, fn) => {
  try { await fn(); console.log(`✅ ${label}`); }
  catch (e) { console.log(`❌ ${label}  ${e.message}`); fails++; }
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-mnt-"));
const DIR_RO = path.join(root, "ro-src");
const DIR_RW = path.join(root, "rw-src");
fs.mkdirSync(DIR_RO, { recursive: true });
fs.mkdirSync(DIR_RW, { recursive: true });
fs.writeFileSync(path.join(DIR_RO, "secret.txt"), "READ-ONLY-CONTENT");
fs.writeFileSync(path.join(DIR_RW, "work.txt"), "READ-WRITE-CONTENT");

const EXPAND = () => "/home/tester";

try {
  /* ── 1. 语义映射 ── */

  check("ro（只读）：读是、写否、删否", () => {
    const r = buildMountArgs([{ path: DIR_RO, target: "/d", read: true, write: false, delete: false }], EXPAND());
    assert.equal(r.args.join(" "), `-v ${DIR_RO}:/d:ro`);
    assert.equal(r.degraded.length, 0, JSON.stringify(r.degraded));
  });

  check("rw（全授权）：读写删全放行", () => {
    const r = buildMountArgs([{ path: DIR_RW, target: "/w", read: true, write: true, delete: true }], EXPAND());
    assert.equal(r.args.join(" "), `-v ${DIR_RW}:/w:rw`);
    assert.equal(r.degraded.length, 0);
  });

  check("★ 可写不可删：无法表达 → 降级为 ro 并如实报告", () => {
    const r = buildMountArgs([{ path: DIR_RW, target: "/w", read: true, write: true, delete: false }], EXPAND());
    assert.equal(r.args.join(" "), `-v ${DIR_RW}:/w:ro`, "应降级为只读（更严的一侧）");
    assert.equal(r.degraded.length, 1, "降级必须有说明，不能静默");
    assert.match(r.degraded[0], /无法分开表达/);
  });

  check("★ 要删不要写：同样降级为 ro（取更严一侧）", () => {
    const r = buildMountArgs([{ path: DIR_RW, target: "/w", read: true, write: false, delete: true }], EXPAND());
    assert.equal(r.args.join(" "), `-v ${DIR_RW}:/w:ro`);
    assert.equal(r.degraded.length, 1);
  });

  check("连读都不给：不挂载（挂进去就必然可读）", () => {
    const r = buildMountArgs([{ path: DIR_RO, target: "/d", read: false, write: false, delete: false }], EXPAND());
    assert.equal(r.args.length, 0, "不该产生任何挂载参数");
    assert.match(r.degraded[0], /未授予读权限/);
  });

  check("★ 宿主路径不存在：不挂载（防 docker 自动创建目录）", () => {
    const ghost = path.join(root, "does-not-exist");
    const r = buildMountArgs([{ path: ghost, target: "/g", read: true, write: false, delete: false }], EXPAND());
    assert.equal(r.args.length, 0, "不该挂载不存在的路径");
    assert.match(r.degraded[0], /不存在/);
    assert.equal(fs.existsSync(ghost), false, "不该被创建");
  });

  check("~/ 前缀能展开", () => {
    const r = buildMountArgs([{ path: "~/mydir", target: "/m", read: true, write: false, delete: false }], "/h");
    // 路径不存在 → 跳过，但说明里应是展开后的绝对路径
    assert.match(r.degraded[0], /^\/h\/mydir/);
  });

  check("未指定 target 时自动分配 /mnt/<序号>", () => {
    const r = buildMountArgs([{ path: DIR_RO, read: true, write: false, delete: false }], EXPAND());
    assert.match(r.args.join(" "), /:\/mnt\/m0:/);
  });

  check("挂载参数进入最终 docker 命令行", () => {
    const cfg = { ...DEFAULT_SANDBOX_CONFIG, mounts: [{ path: DIR_RO, target: "/dep", read: true, write: false, delete: false }] };
    const args = buildDockerArgs("ls", root, cfg);
    assert.ok(args.join(" ").includes(`-v ${DIR_RO}:/dep:ro`), args.join(" "));
  });

  /* ── 2. 真实容器：ro 的内核强制 ── */

  const probe = probeDocker();
  const IMAGE = DEFAULT_SANDBOX_CONFIG.image;
  const haveImage = probe.ok && probeImage(IMAGE);
  console.log(`\nDocker: ${probe.ok ? "可用" : "不可用"}｜镜像 ${IMAGE}: ${haveImage ? "就绪" : "缺失"}`);
  if (probe.ok && !haveImage) {
    console.log(`❌ docker 可用但镜像缺失，真实用例无法验证`);
    process.exit(1);
  }

  if (haveImage) {
    const cfg = {
      ...DEFAULT_SANDBOX_CONFIG, image: IMAGE, timeoutSec: 40,
      mounts: [{ path: DIR_RO, target: "/dep", read: true, write: false, delete: false }],
    };

    await checkAsync("★ 容器内：ro 挂载可读", async () => {
      const r = await runInSandbox("cat /dep/secret.txt", root, cfg);
      assert.match(r.output, /READ-ONLY-CONTENT/, r.output);
    });

    await checkAsync("★ 容器内：ro 挂载写被内核拒绝（EROFS）", async () => {
      const r = await runInSandbox("echo x > /dep/new.txt", root, cfg);
      assert.equal(r.ok, false, "竟然写成功了");
      assert.match(r.output, /[Rr]ead-only file system|Read-only/, r.output);
    });

    await checkAsync("★ 容器内：ro 挂载删被内核拒绝", async () => {
      const r = await runInSandbox("rm /dep/secret.txt", root, cfg);
      assert.equal(r.ok, false, "竟然删成功了");
      assert.match(r.output, /[Rr]ead-only/, r.output);
      assert.ok(fs.existsSync(path.join(DIR_RO, "secret.txt")), "宿主上的文件被删了！");
    });

    await checkAsync("★ 未挂载的宿主路径不可见", async () => {
      const r = await runInSandbox(`cat ${path.join(DIR_RW, "work.txt")}`, root, cfg);
      assert.equal(r.ok, false);
      assert.ok(!r.output.includes("READ-WRITE-CONTENT"), `泄密：${r.output}`);
    });

    await checkAsync("降级说明出现在执行输出里（用户看得见）", async () => {
      const cfg2 = {
        ...cfg,
        mounts: [{ path: DIR_RW, target: "/w", read: true, write: true, delete: false }],
      };
      const r = await runInSandbox("true", root, cfg2);
      assert.match(r.output, /策略说明/, r.output.slice(0, 300));
      assert.match(r.output, /无法分开表达/, r.output.slice(0, 300));
      assert.ok((r.degraded ?? []).length > 0, "degraded 字段为空");
    });
  }

  /* ── 3. 进程策略 ── */

  check("未启用时直接放行（不打扰）", () => {
    const r = checkProcessPolicy(IMAGE, { enabled: false, allowed: [], denied: [] });
    assert.equal(r.ok, true);
  });

  if (haveImage) {
    await checkAsync("★ denied 命中镜像真的存在的程序 → 拒绝执行", async () => {
      const r = checkProcessPolicy(IMAGE, { enabled: true, allowed: [], denied: ["node"] });
      assert.equal(r.ok, false, "镜像里明明有 node，却没拒绝");
      assert.match(r.reason, /拒绝执行/);
      assert.match(r.reason, /环境裁剪/);
    });

    await checkAsync("denied 写了镜像里没有的程序 → 不拦（无处发力）", async () => {
      const r = checkProcessPolicy(IMAGE, { enabled: true, allowed: [], denied: ["definitely_no_such_binary_xyz"] });
      assert.equal(r.ok, true);
    });

    await checkAsync("allowed 缺失只告警不阻断", async () => {
      const r = checkProcessPolicy(IMAGE, { enabled: true, allowed: ["definitely_no_such_binary_xyz", "node"], denied: [] });
      assert.equal(r.ok, true, "不应阻断");
      assert.equal(r.warnings.length, 1, JSON.stringify(r.warnings));
      assert.match(r.warnings[0], /镜像里没有/);
    });

    await checkAsync("probeBinaries 在容器内探测（宿主有 curl 不代表容器有）", async () => {
      const r = probeBinaries(IMAGE, ["node", "sh", "curl", "git"]);
      assert.ok(r.present.includes("node"), JSON.stringify(r));
      assert.ok(r.present.includes("sh"), JSON.stringify(r));
      // node:22-alpine 无 curl / git —— 这正是"宿主有、容器没有"的证据
      assert.ok(r.absent.includes("curl") || r.absent.includes("git"), JSON.stringify(r));
    });

    await checkAsync("★ 进程策略拒绝时命令不执行（canary 不落盘）", async () => {
      const canary = path.join(root, "proc-blocked.txt");
      fs.rmSync(canary, { force: true });
      const r = await runInSandbox("touch proc-blocked.txt", root, {
        ...DEFAULT_SANDBOX_CONFIG, image: IMAGE, timeoutSec: 40,
        process: { enabled: true, allowed: [], denied: ["node"] },
      });
      assert.equal(r.ok, false);
      assert.equal(r.sandboxed, false, "拒绝了却报告 sandboxed=true");
      assert.equal(r.reason, "process-policy");
      assert.equal(fs.existsSync(canary), false, "canary 落盘了 —— 策略拒绝后仍执行了命令");
    });
  } else {
    console.log("⚠️  镜像不在本地，跳过真实容器用例");
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${fails === 0 ? "✅ per-op 与进程策略门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
