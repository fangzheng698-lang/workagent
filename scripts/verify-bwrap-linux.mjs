/**
 * bwrap 真实执行验证 —— 在 Docker 里跑，不需要 Linux 主机。
 *
 * ## 为什么需要这个文件
 *
 * `verify-bwrap.mjs` 的参数翻译部分是纯函数，在 macOS 上能完整验证；
 * 但"bwrap 真的能起来、真的挡住了越界写入"只有 Linux 能验。此前那段
 * 一直 SKIP —— 而 SKIP 的断言等于没断言：参数拼得再对，也可能因为
 * `--unshare-all` 与 `--dev` 冲突之类的问题跑不起来。
 *
 * ## 为什么必须 `--privileged`
 *
 * 实测（2026-11-08）：
 *   · 普通容器 → `bwrap: No permissions to creating new namespace`
 *   · --privileged → `BWRAP_OK`
 *
 * 原因是 bwrap 要建 user/mount namespace，而 Docker 默认 seccomp 与
 * capability 集把它挡了。**这是测试环境的特权，不是生产要求** ——
 * 生产里 Cortex 跑在用户自己的 Linux 桌面上，不需要 Docker。
 *
 * ## 为什么镜像里装 node
 *
 * 被测对象是我们自己的 `dist-electron/cerebro/linux-sandbox.js`，
 * 它只依赖 node 内置模块。用 node 镜像 + apk 装 bubblewrap，
 * 就能直接 import 产物、走真实 `runInBwrap`，而不是在 shell 里
 * 手拼一遍参数（手拼等于把被测逻辑抄一遍，抄错了也测不出来）。
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const IMAGE = process.env.CORTEX_BWRAP_IMAGE ?? "node:22-alpine";
const REPO = process.cwd();

let fails = 0;
let skipped = 0;
const ok = (label, extra) => console.log(`✅ ${label}${extra ? `  ${extra}` : ""}`);
const bad = (label, why) => { console.log(`❌ ${label}  ${why}`); fails++; };
const skip = (label, why) => { console.log(`⏭  ${label}  （SKIP：${why}）`); skipped++; };

/* ── 前置：docker 可用？ ── */

let dockerOk = false;
let dockerWhy = "";
try {
  execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    stdio: ["ignore", "pipe", "pipe"], timeout: 10000,
  });
  dockerOk = true;
} catch (e) {
  dockerWhy = String(e.stderr ?? e.message ?? "").split("\n")[0].slice(0, 120);
}
if (!dockerOk) {
  skip("bwrap 真实执行断言", `docker 不可用：${dockerWhy}`);
  console.log(`\n✅ 跳过（环境不满足）`);
  process.exit(0);
}

/* ── 容器内跑的探针 ── */

const PROBE = `
import { runInBwrap, probeBwrap, buildBwrapArgs } from "/app/dist-electron/cerebro/linux-sandbox.js";

const ws = "/tmp/ws";
const results = [];
const t = async (name, fn) => {
  try { const note = await fn(); results.push({ name, ok: true, note }); }
  catch (e) { results.push({ name, ok: false, note: String(e && e.message || e) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };

const cfg = {
  mode: "bwrap", image: "x", shell: "sh", allowNetwork: false,
  egress: { enabled: false, default: "deny", rules: [] },
  mounts: [], process: { enabled: false, allowed: [], denied: [] },
  memoryMB: 256, cpus: 1, pidsLimit: 64, timeoutSec: 20, failClosed: true,
};

await t("probeBwrap 在 Linux 容器内可用", async () => {
  const p = probeBwrap();
  assert(p.ok, "probe 失败：" + (p.error || ""));
  return p.bin;
});

await t("能执行命令并拿到输出", async () => {
  const r = await runInBwrap("echo HELLO_FROM_BWRAP", ws, cfg);
  assert(r.sandboxed === true, "sandboxed=false，reason=" + (r.reason || ""));
  assert(r.output.includes("HELLO_FROM_BWRAP"), "输出里没有标记：" + r.output.slice(0,150));
  return "exit=" + r.exitCode;
});

await t("★ 工作区内可写", async () => {
  const r = await runInBwrap("echo data > inside.txt && cat inside.txt", ws, cfg);
  assert(r.ok, "失败：" + r.output.slice(0,150));
  assert(r.output.includes("data"), "读不回刚写的内容");
  return "inside.txt";
});

await t("★ 工作区外不可写（只读 rootfs 生效）", async () => {
  const r = await runInBwrap("echo x > /etc/should-fail.txt", ws, cfg);
  assert(r.ok === false, "竟然写成功了 —— 隔离没生效！");
  return "exit=" + r.exitCode;
});

await t("★ /tmp 是私有的（不映射宿主 /tmp）", async () => {
  const r = await runInBwrap("echo private > /tmp/probe.txt && cat /tmp/probe.txt", ws, cfg);
  assert(r.ok, "私有 /tmp 里写不了：" + r.output.slice(0,150));
  return "tmpfs 可写";
});

await t("★ 断网：DNS 解析失败", async () => {
  const r = await runInBwrap("getent hosts registry.npmjs.org || echo NO_DNS", ws, cfg);
  assert(r.output.includes("NO_DNS"), "断网下竟然解析成功了：" + r.output.slice(0,150));
  return "unshare-net 生效";
});

await t("HOME 指向工作区（没有继承宿主 HOME）", async () => {
  const r = await runInBwrap("echo $HOME", ws, cfg);
  /**
   * 只取**第一行**：runInBwrap 现在会在输出尾部追加"策略说明"
   * （例如资源上限在 bwrap 下不生效的提示）。整串 trim 比较会把它
   * 算进去而假失败 —— 断言要盯住 HOME 这一个事实，不该被附加说明干扰。
   */
  const home = r.output.split("\\n")[0].trim();
  assert(home === ws, "HOME=" + JSON.stringify(home) + " 期望 " + JSON.stringify(ws));
  return ws;
});

/**
 * ★ 结构断言：断网必须**显式**写出 --unshare-net，不能只靠 --unshare-all。
 *
 * ## 为什么行为断言不够
 *
 * 实测：--unshare-all 当前已含 net，所以「删掉 --unshare-net」在行为上
 * 不可观测 —— 断网照旧生效，行为用例全绿。但这是一个**真隐患**：
 * --unshare-all 是聚合开关，它的组成一旦变化，只写聚合开关的代码就会
 * 静默变成能上网，而容器里看不出来。
 *
 * 注意：本块在 PROBE 模板字符串内部，**不能出现反引号**，否则会提前
 * 截断模板串（踩过一次，报错是 "Invalid left-hand side expression"）。
 *
 * 行为不可观测的东西，只能靠结构断言锁住 —— 断言参数表里确实有这一项。
 */
await t("★ 断网是显式声明的（不靠 --unshare-all 聚合）", async () => {
  const { args } = buildBwrapArgs("echo hi", ws, { ...cfg, allowNetwork: false });
  assert(args.includes("--unshare-net"), "--unshare-net 未显式出现，断网意图依赖聚合开关");
  return "--unshare-net";
});

await t("allowNetwork=true 时不断网（但仍隔离其他命名空间）", async () => {
  const { args } = buildBwrapArgs("echo hi", ws, { ...cfg, allowNetwork: true });
  assert(args.includes("--unshare-net") === false, "给了网还断网");
  assert(args.includes("--unshare-pid"), "给网不该放弃 PID 隔离");
  return "仅放开网络";
});

/**
 * ★ 端到端：给网时命令**真的**经代理出网，而不是直连。
 *
 * ## 为什么这条必须真跑
 *
 * 参数层断言只能证明"http_proxy 写进了 argv"。但真正决定是否走代理的
 * 是**跑起来的那个进程**有没有认这个变量 —— 而 bwrap 会清空继承的环境，
 * 只有 --setenv 写进去的才存在。这两件事之间隔着一整条链路，
 * 任何一处断了都是"以为走代理、实际直连"。
 *
 * 做法：容器内起一个真 HTTP 代理（记录 CONNECT 次数），让 bwrap 里的
 * wget 走它（node:22-alpine **没有 curl**，只有 wget —— 用 curl 会静默
 * 变成 "command not found"，测不出任何东西）。断言"代理记录到了这次请求"—— 直连的话代理一次记录都没有。
 */
await t("★ 端到端：命令真的经代理出网（不是直连）", async () => {
  const http = await import("node:http");
  const seen = [];
  const proxy = http.createServer((req, res) => {
    seen.push("HTTP " + req.url);
    res.writeHead(403); res.end();
  });
  proxy.on("connect", (req, sock) => {
    seen.push("CONNECT " + req.url);
    sock.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n");
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const port = proxy.address().port;
  try {
    /**
     * 目标用一个**必然解析失败**的域名：容器通常没有外网/DNS，
     * 而我们要证明的是"流量交给代理了"，不是"外网通"。
     * 代理先拒绝（403），所以 wget 拿到的是代理的拒绝 —— 那正是证据。
     *
     * 用 http 而不是 https：https 会走 CONNECT，也支持，但 http 的
     * 明文请求更容易在代理侧观察到完整 URL。
     */
    const r = await runInBwrap(
      "wget -q -T 5 -O /dev/null http://probe.invalid/ ; echo FETCH_DONE",
      ws, { ...cfg, allowNetwork: true, timeoutSec: 20 },
      false, "http://127.0.0.1:" + port,
    );
    assert(seen.length > 0,
      "代理一次请求都没收到 —— bwrap 内的命令是直连的！（args 里有 http_proxy 但进程没认）");
    return "代理收到：" + seen[0];
  } finally {
    await new Promise((r) => proxy.close(r));
  }
});

await t("★ /dev/null 可写（缺 --dev 时构建工具会莫名失败）", async () => {
  /**
   * 为什么这条必须单独测：
   *
   * 缺 --dev /dev 时，--ro-bind / / 会把宿主 /dev 挂成**只读**，
   * 于是 echo x > /dev/null 报 "Permission denied"。绝大多数构建/测试
   * 工具都会往 /dev/null 重定向，症状是"工具莫名失败、报错看不懂"，
   * 而根因在沙箱参数少了一个。
   *
   * 实测确认（2026-11-08）：有 --dev → null-ok；无 --dev → Permission denied。
   */
  const r = await runInBwrap("echo probe > /dev/null && echo NULL_OK", ws, cfg);
  assert(r.ok, "写 /dev/null 失败：" + r.output.slice(0, 200));
  assert(r.output.includes("NULL_OK"), "没有 NULL_OK 标记");
  return "/dev/null 可写";
});

await t("★ bwrap 自身失败被识别为 sandboxed:false（不冒充命令失败）", async () => {
  const r = await runInBwrap("echo hi", "/nonexistent-workspace", cfg);
  assert(r.sandboxed === false, "沙箱没起来却报 sandboxed=true");
  assert(r.ok === false, "不存在的 workspace 竟然成功了");
  return r.reason;
});

console.log("__RESULTS__" + JSON.stringify(results));
`;

/* ── 在容器里跑 ── */

let raw = "";
try {
  raw = execFileSync(
    "docker",
    [
      "run", "--rm", "--privileged",
      /* 产物只读挂进去：被测的就是它，不能让容器改 */
      "-v", `${path.join(REPO, "dist-electron")}:/app/dist-electron:ro`,
      "-v", `${path.join(REPO, "scripts")}:/app/scripts:ro`,
      IMAGE,
      "sh", "-c",
      /*
       * 先装 bubblewrap，再把探针写到 /tmp 跑。
       *
       * 为什么探针不挂载而是 heredoc：挂载需要额外文件；heredoc 把探针
       * 内容与调用放在一起，读的人一眼能看到"测的到底是什么代码"。
       */
      `apk add -q bubblewrap >/dev/null 2>&1 && mkdir -p /tmp/ws && cat > /tmp/probe.mjs <<'PROBE_EOF'\n${PROBE}\nPROBE_EOF\nnode /tmp/probe.mjs`,
    ],
    { encoding: "utf8", timeout: 300000, stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  const out = String(e.stdout ?? "");
  const err = String(e.stderr ?? e.message ?? "");
  bad("容器内执行 bwrap 探针", (err || out).slice(0, 400));
}

const line = raw.split("\n").find((l) => l.startsWith("__RESULTS__"));
if (!line) {
  if (fails === 0) bad("拿到探针输出", `没找到结果标记：${raw.slice(0, 300)}`);
} else {
  const results = JSON.parse(line.slice("__RESULTS__".length));
  for (const r of results) {
    if (r.ok) ok(r.name, r.note);
    else bad(r.name, r.note);
  }
}

console.log(
  fails > 0
    ? `\n❌ ${fails} 项失败`
    : `\n✅ bwrap 真实执行全部通过（${IMAGE}${skipped ? `，跳过 ${skipped}` : ""}）`,
);
process.exit(fails === 0 ? 0 : 1);
