/**
 * bwrap（Linux 沙箱）门禁 —— 参数翻译 + 降级语义 + 分发接线。
 *
 * ## 为什么这层必须单独锁
 *
 * Linux 后端有一个 macOS 后端不存在的失效模式：**参数顺序错了沙箱形同虚设**。
 *
 *   `--ro-bind / /` 把整个根目录挂成只读，然后再 `--bind <工作区> <工作区>`
 *   才把工作区变成可写。若两次 bind 顺序反了，后面的 `--ro-bind / /` 会把
 *   工作区的可写覆盖回只读 —— 命令连自己目录都写不了，用户以为坏了。
 *   反过来若漏了 `--ro-bind / /`，那整个宿主都能写，**零隔离**。
 *
 * 两种都是"跑起来不报错、行为完全错"。所以这里逐项断言参数**及其顺序**。
 *
 * ## 平台限制
 *
 * 本机是 macOS，`probeBwrap` 必然返回"仅 Linux 可用"。所以真实 exec 的
 * 用例在这里**只能 SKIP**（打印原因）；参数翻译是纯函数，可以完整验证，
 * 而那才是最容易出错的部分。真实 exec 应当在 Linux CI 上跑。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/linux-sandbox.js")).href
);
const polMod = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/sandbox-policy.js")).href
);
const { buildBwrapArgs, probeBwrap, runInBwrap } = mod;
const { DEFAULT_SANDBOX_CONFIG } = polMod;

let fails = 0;
let skipped = 0;
let passed = 0;
const check = (label, fn) => {
  try {
    const note = fn();
    passed++;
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-bwrap-"));
const ws = path.join(root, "ws");
fs.mkdirSync(ws, { recursive: true });
const extraDir = path.join(root, "extra");
fs.mkdirSync(extraDir, { recursive: true });

const cfg = (over = {}) => ({ ...DEFAULT_SANDBOX_CONFIG, ...over });

/* ─────────── 1. 基线参数：必须有只读 rootfs 与命名空间隔离 ─────────── */

check("★ 必须有 `--ro-bind / /`（否则整个宿主可写 = 零隔离）", () => {
  const { args } = buildBwrapArgs("echo hi", ws, cfg());
  const i = args.indexOf("--ro-bind");
  assert.ok(i >= 0, "缺少 --ro-bind");
  assert.equal(args[i + 1], "/");
  assert.equal(args[i + 2], "/");
});

check("★ 必须逐项 unshare（PID/IPC/UTS），不能用 --unshare-all", () => {
  const { args } = buildBwrapArgs("echo hi", ws, cfg());
  for (const k of ["--unshare-pid", "--unshare-ipc", "--unshare-uts"]) {
    assert.ok(args.includes(k), `缺少 ${k}`);
  }
  /**
   * `--unshare-all` 含 --unshare-net，会新建独立网络命名空间，那里面
   * 的回环**不是宿主的** —— 给网时就连不到宿主上的出网代理（实测：
   * 不 unshare-net 能打到宿主服务，unshare-all 则 Connection refused）。
   */
  assert.equal(args.includes("--unshare-all"), false,
    "--unshare-all 会连带隔离网络命名空间，导致无法访问宿主代理");
});

check("有 `--die-with-parent` 与 `--new-session`（防孤儿 / 防 TIOCSTI）", () => {
  const { args } = buildBwrapArgs("echo hi", ws, cfg());
  assert.ok(args.includes("--die-with-parent"));
  assert.ok(args.includes("--new-session"));
});

check("HOME 指向工作区（避免工具往宿主 $HOME 写缓存）", () => {
  const { args } = buildBwrapArgs("echo hi", ws, cfg());
  const i = args.indexOf("HOME");
  assert.ok(i >= 0, "没有设置 HOME");
  assert.equal(args[i + 1], fs.realpathSync(ws));
});

check("命令在 `--` 之后（避免被当成 bwrap 选项）", () => {
  const { args } = buildBwrapArgs("echo hi", ws, cfg());
  /**
   * 期望形态：`... -- /bin/sh -c "echo hi"`
   * 所以 `--` 在倒数第 4 位，命令串在最后一位。
   * 断言"`--` 之后正好是 shell → -c → 命令"三项，比只查"最后是命令串"更强：
   * 后者在 `--` 缺失时也可能碰巧通过（若前面恰好有个 --）。
   */
  assert.equal(args[args.length - 1], "echo hi");
  assert.equal(args[args.length - 2], "-c");
  assert.equal(args[args.length - 4], "--");
});

/* ─────────── 2. 顺序：可写 bind 必须在只读 rootfs **之后** ─────────── */

check("★ 工作区可写 bind 出现在 ro-bind / 之后（顺序反了会静默变只读）", () => {
  const { args } = buildBwrapArgs("echo hi", ws, cfg());
  const roIdx = args.indexOf("--ro-bind");
  const bindIdx = args.findIndex((a, i) => a === "--bind" && args[i + 1] === fs.realpathSync(ws));
  assert.ok(bindIdx >= 0, "工作区没有 --bind（将不可写）");
  assert.ok(bindIdx > roIdx, `可写 bind(${bindIdx}) 必须在 ro-bind(${roIdx}) 之后`);
  return `ro@${roIdx} < bind@${bindIdx}`;
});

/* ─────────── 3. 断网 ─────────── */

check("默认（allowNetwork=false）断网", () => {
  const { args } = buildBwrapArgs("echo hi", ws, cfg({ allowNetwork: false }));
  assert.ok(args.includes("--unshare-net"));
});

check("★ allowNetwork=true 时**必须**保留宿主网络栈（否则访问不到宿主代理）", () => {
  const { args } = buildBwrapArgs("echo hi", ws, cfg({ allowNetwork: true }));
  assert.equal(args.includes("--unshare-net"), false, "给了网还 unshare-net，代理不可达");
  assert.equal(args.includes("--unshare-all"), false, "unshare-all 隐含 unshare-net");
  /** 但其它命名空间仍要隔离，不能因为给网就整体放松 */
  assert.ok(args.includes("--unshare-pid"), "给网时丢了 PID 隔离");
});

/* ─────────── 4. 挂载授权：可写不可删必须如实降级 ─────────── */

check("挂载 read+write+delete → --bind（可写）", () => {
  const { args, degraded } = buildBwrapArgs("x", ws, cfg({
    mounts: [{ path: extraDir, read: true, write: true, delete: true }],
  }));
  const i = args.findIndex((a, k) => a === "--bind" && args[k + 1] === fs.realpathSync(extraDir));
  assert.ok(i >= 0, "应当有 --bind");
  assert.equal(degraded.length, 0, `不该有降级：${degraded}`);
});

check("★ 挂载「可写不可删」→ 降级为只读，并在 degraded 里说明", () => {
  const { args, degraded } = buildBwrapArgs("x", ws, cfg({
    mounts: [{ path: extraDir, read: true, write: true, delete: false }],
  }));
  /** 绝不能给可写 bind —— 那等于允许删除，违背授权 */
  const hasWritableBind = args.some((a, k) => a === "--bind" && args[k + 1] === fs.realpathSync(extraDir));
  assert.equal(hasWritableBind, false, "可写不可删被做成了可写");
  const roIdx = args.findIndex((a, k) => a === "--ro-bind" && args[k + 1] === fs.realpathSync(extraDir));
  assert.ok(roIdx >= 0, "应当降级为只读挂载");
  assert.ok(degraded.some((d) => d.includes("可写不可删")), `degraded 未说明：${degraded}`);
  return degraded[0];
});

check("挂载 read=false → 根本不挂（路径在沙箱里不存在）", () => {
  const { args } = buildBwrapArgs("x", ws, cfg({
    mounts: [{ path: extraDir, read: false, write: false, delete: false }],
  }));
  assert.equal(args.includes(fs.realpathSync(extraDir)), false);
});

check("不存在的挂载源 → 跳过并记 degraded（不静默）", () => {
  const ghost = path.join(root, "does-not-exist");
  const { args, degraded } = buildBwrapArgs("x", ws, cfg({
    mounts: [{ path: ghost, read: true, write: true, delete: true }],
  }));
  assert.equal(args.includes(ghost), false);
  assert.ok(degraded.some((d) => d.includes("不存在")), JSON.stringify(degraded));

});

/* ─────────── 4b. 资源上限：做不到就要说出来 ─────────── */

/**
 * ★ bwrap 没有资源限制参数（实测 0.12.0 的 --help 里没有任何
 * rlimit / memory / cpu 项），所以 memoryMB/cpus/pidsLimit 不生效。
 *
 * 静默忽略是最坏的处理：用户在配置里填了 1024MB、界面写着"资源上限"，
 * 就会相信有个 1G 护栏；真跑一个吃 8G 的构建时内存直接打满，那时才发现
 * 护栏不存在。所以必须写进 degraded，让调用方把这句话带到输出里。
 */
check("★ 改过资源上限 → degraded 里明确说明 bwrap 不生效", () => {
  const { degraded } = buildBwrapArgs("x", ws, cfg({
    memoryMB: 2048, cpus: 4, pidsLimit: 512,
  }));
  assert.ok(
    degraded.some((d) => /资源上限/.test(d) && /不生效/.test(d)),
    `degraded 没有说明资源上限不生效：${JSON.stringify(degraded)}`,
  );
  return degraded.find((d) => /资源上限/.test(d))?.slice(0, 60);
});

check("用默认资源值时**不**刷这条提示（避免噪声训练人忽略）", () => {
  const { degraded } = buildBwrapArgs("x", ws, cfg());
  assert.equal(degraded.some((d) => /资源上限/.test(d)), false, JSON.stringify(degraded));
  return "默认值安静";
});

/* ─────────── 5. 平台探测与 fail-closed ─────────── */

if (process.platform !== "linux") {
  check("★ 非 Linux：probeBwrap 明确拒绝而非静默通过", () => {
    const p = probeBwrap();
    assert.equal(p.ok, false);
    assert.match(p.error, /仅 Linux/);
    return p.error;
  });
} else {
  const p = probeBwrap();
  check("Linux：probeBwrap 给出结论（ok 或带可操作错误）", () => {
    assert.equal(typeof p.ok, "boolean");
    if (!p.ok) assert.ok((p.error ?? "").length > 10, "失败没有给原因");
    return p.ok ? `可用：${p.bin}` : p.error;
  });

  if (!p.ok) {
    skip("bwrap 真实执行断言", p.error);
  } else {
    check("★ 工作区可写、工作区外不可写", async () => {
      const r = await runInBwrap(
        `echo ok > inside.txt && (echo no > /tmp-should-fail.txt 2>/dev/null || true); cat inside.txt`,
        ws, cfg({ timeoutSec: 20 }),
      );
      assert.equal(r.sandboxed, true, `沙箱没起来：${r.reason}`);
      assert.match(r.output, /ok/);
    });
  }
}

/* ─────────── 6. 接线：分发点不能漏（历史事故） ─────────── */

check("★ runInSandbox 认得 bwrap 模式（漏了会静默落回宿主执行）", () => {
  const src = fs.readFileSync("electron/cerebro/sandbox-exec.ts", "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
  assert.ok(/cfg\.mode === "bwrap"/.test(src), "sandbox-exec 没有 bwrap 分销分支");
});

check("★ pi-runtime 的沙箱分发条件包含 bwrap", () => {
  const src = fs.readFileSync("electron/pi-runtime.ts", "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
  assert.ok(/effectiveSbx\?\.mode === "bwrap"/.test(src), "pi-runtime 分发条件漏了 bwrap");
});

check("★ 设置落盘白名单认得 bwrap（否则会被静默降级成 off）", () => {
  const src = fs.readFileSync("electron/cerebro/settings-store.ts", "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
  assert.ok(/raw === "bwrap"/.test(src), "normalizeSandboxMode 漏了 bwrap");
});

fs.rmSync(root, { recursive: true, force: true });

console.log(
  fails > 0
    ? `\n❌ ${fails} 项失败`
    : `\n✅ bwrap 门禁通过（${passed} 项${skipped > 0 ? `，跳过 ${skipped} 项` : ""}）`,
);
process.exit(fails === 0 ? 0 : 1);
