/**
 * 出网代理「三条通道都接上了」门禁 —— 纯逻辑 + 源码接线断言，不需要容器。
 *
 * ## 它守的是什么
 *
 * 曾经的真实缺陷：出网代理只在 docker 分支内启动，而 seatbelt / bwrap
 * 在**分流 return 之后**才轮到那段代码 —— 于是这两种模式下
 * `allowNetwork: true` 就是直连全网，`egress` 里配的域名规则一条不生效。
 *
 * 为什么这个缺陷特别值得单独锁：
 *   · 它**不会报错**。命令照常跑通，网络照常可用，界面照常显示"网络：允许"。
 *   · 它只在"用户主动开启 egress 并相信有管控"时才有害 —— 恰是最信任的时候。
 *   · `egress.enabled` 默认 false，所以日常测试根本走不到这条路径。
 *
 * 因此断言必须覆盖**每一个管道**：docker 用 host.docker.internal，
 * seatbelt / bwrap 用 127.0.0.1，三者都不能漏。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const sbx = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/sandbox-exec.js")).href
);
const bwrapMod = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/linux-sandbox.js")).href
);
const seatbeltMod = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/seatbelt-exec.js")).href
);
const polMod = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/sandbox-policy.js")).href
);

let fails = 0;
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

/**
 * 读源码时先剥注释：注释里写了 `http_proxy` 等字样会让断言恒真。
 *
 * ⚠️ 行注释必须只匹配**行首或空白之后**的 `//`，不能匹配 URL 里的 `//`
 * —— 否则 `http://127.0.0.1:18080` 那一行会被从 `//` 处截断，
 * 后面的 `closeEgress(` 就被吞掉了（实测：本该数到 3 次调用，只数到 2）。
 * 这类"剥注释把代码一起剥了"的失效不会报错，只会让断言变松或变严。
 */
const strip = (s) =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|\s)\/\/[^\n]*/gm, "$1");

const SRC = {
  exec: strip(fs.readFileSync("electron/cerebro/sandbox-exec.ts", "utf8")),
  bwrap: strip(fs.readFileSync("electron/cerebro/linux-sandbox.ts", "utf8")),
  seatbelt: strip(fs.readFileSync("electron/cerebro/seatbelt-exec.ts", "utf8")),
};

/* ─────────── 1. bwrap：参数层真的带上了代理 ─────────── */

const cfg = (over = {}) => ({ ...polMod.DEFAULT_SANDBOX_CONFIG, ...over });

check("★ bwrap：给了 proxy 时参数里有 http_proxy/https_proxy（大小写两套）", () => {
  const { args } = bwrapMod.buildBwrapArgs(
    "echo hi", "/tmp",
    cfg({ allowNetwork: true }),
    { url: "http://127.0.0.1:18080" },
  );
  for (const k of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"]) {
    const i = args.indexOf(k);
    assert.ok(i >= 0, `缺少 ${k}`);
    assert.equal(args[i + 1], "http://127.0.0.1:18080", `${k} 的值不对`);
  }
  return "4 个变量";
});

check("★ bwrap：必须带 no_proxy（否则本地服务会被塞进代理）", () => {
  const { args } = bwrapMod.buildBwrapArgs(
    "echo hi", "/tmp",
    cfg({ allowNetwork: true }),
    { url: "http://127.0.0.1:18080" },
  );
  const i = args.indexOf("no_proxy");
  assert.ok(i >= 0, "缺少 no_proxy");
  assert.match(args[i + 1], /127\.0\.0\.1/, "no_proxy 没放本地回环");
  return args[i + 1];
});

check("bwrap：没给 proxy 时不注入任何代理变量（断网场景）", () => {
  const { args } = bwrapMod.buildBwrapArgs("echo hi", "/tmp", cfg({ allowNetwork: false }));
  assert.equal(args.includes("http_proxy"), false);
});

/* ─────────── 2. 接线：代理必须在分流**之前**起 ─────────── */

check("★ sandbox-exec 里有统一的 openEgress（而不是散在 docker 分支里）", () => {
  assert.ok(/async function openEgress/.test(SRC.exec), "没有 openEgress 函数");
  return "统一入口存在";
});

check("★ seatbelt 分支把 egress.url 传下去了（漏传 = 直连全网）", () => {
  assert.ok(
    /runInSeatbelt\([^)]*egress\.url/.test(SRC.exec),
    "seatbelt 分支没有传 egress.url —— allowNetwork 时会直连全网",
  );
  return "已传";
});

check("★ bwrap 分支把 egress.url 传下去了", () => {
  assert.ok(
    /runInBwrap\([^)]*egress\.url/.test(SRC.exec),
    "bwrap 分支没有传 egress.url —— allowNetwork 时会直连全网",
  );
  return "已传";
});

check("★ 代理启动在分流 return 之前（顺序错了就永远走不到）", () => {
  const iOpen = SRC.exec.indexOf("await openEgress(");
  const iSeatbelt = SRC.exec.indexOf('cfg.mode === "seatbelt"');
  const iBwrapReturn = SRC.exec.indexOf("runInBwrap(");
  assert.ok(iOpen > 0, "找不到 openEgress 调用");
  assert.ok(iOpen < iSeatbelt, `openEgress(${iOpen}) 必须在 seatbelt 分流(${iSeatbelt}) 之前`);
  assert.ok(iOpen < iBwrapReturn, `openEgress(${iOpen}) 必须在 bwrap 调用(${iBwrapReturn}) 之前`);
  return `openEgress@${iOpen} < seatbelt@${iSeatbelt}`;
});

check("★ 三条通道都有关代理（泄漏端口/句柄）", () => {
  /**
   * 数法：剥注释后统计**每一行**里出现 `closeEgress(` 的次数减去定义行。
   *
   * 不用全文 `match(/closeEgress\s*\(/g)`：那会把 `return closeEgress(` 里
   * 的空白吃掉，导致相邻匹配互相吞掉、数目偏少（实测 3 处只数到 2）。
   * 按行统计没有这个偏移问题。
   */
  const lines = SRC.exec.split("\n");
  const defLine = (l) => /const\s+closeEgress\s*=/.test(l);
  const callLines = lines.filter((l) => /closeEgress\s*\(/.test(l) && !defLine(l));
  assert.ok(
    callLines.length >= 3,
    `closeEgress 调用行数不足：${callLines.length}（期望 3：seatbelt / bwrap / docker 各一次）`,
  );
  return `${callLines.length} 处调用`;
});

/* ─────────── 3. seatbelt：注入的是 env 而不是放开 network ─────────── */

check("★ seatbelt 注入了代理环境变量（不是靠放开 network* 假装有管控）", () => {
  assert.ok(/http_proxy:\s*proxyUrl/.test(SRC.seatbelt), "seatbelt 没有注入 http_proxy");
  return "env 注入";
});

check("★ seatbelt 传参签名接受 proxyUrl", () => {
  const i = SRC.seatbelt.indexOf("export async function runInSeatbelt(");
  const j = SRC.seatbelt.indexOf("Promise<", i);
  const sig = SRC.seatbelt.slice(i, j);
  assert.match(sig, /proxyUrl/, "runInSeatbelt 签名里没有 proxyUrl");
  return "已接收";
});

check("★ bwrap 传参签名接受 proxyUrl", () => {
  const i = SRC.bwrap.indexOf("export async function runInBwrap(");
  const j = SRC.bwrap.indexOf("Promise<", i);
  const sig = SRC.bwrap.slice(i, j);
  assert.match(sig, /proxyUrl/, "runInBwrap 签名里没有 proxyUrl");
  return "已接收";
});

/**
 * ★ 中间那一跳：runInBwrap 收到 proxyUrl 后必须**真的传给** buildBwrapArgs。
 *
 * 只测"buildBwrapArgs 收到 url 会拼参数"和"runInSandbox 会传真 url"
 * 是不够的 —— 中间这段断了，两头都绿，行为却是直连全网。
 * 变异实测过：把这一跳改成 undefined，前两条断言全部通过。
 */
check("★ runInBwrap 把 proxyUrl 传给 buildBwrapArgs（中间这一跳不能断）", () => {
  assert.ok(
    /buildBwrapArgs\([^)]*proxyUrl/.test(SRC.bwrap)
      || /buildBwrapArgs\([^)]*\{\s*url:\s*proxyUrl/.test(SRC.bwrap),
    "runInBwrap 里 buildBwrapArgs 调用没有带 proxyUrl —— 参数层收不到代理",
  );
  return "已传";
});

/**
 * 同理：seatbelt 那条中间跳。签名收了 proxyUrl，但要在 spawn 的 env 里用上。
 * 上面已有"注入了代理环境变量"那条，这里再加一条更强的：两处必须在同一函数体内
 * （避免"签名收了、env 里用的是别的变量"）。
 */
check("★ seatbelt 的 env 注入用的是形参 proxyUrl（不是硬编码或别的变量）", () => {
  const i = SRC.seatbelt.indexOf("export async function runInSeatbelt(");
  const body = SRC.seatbelt.slice(i);
  const envIdx = body.indexOf("http_proxy: proxyUrl");
  assert.ok(envIdx > 0, "env 里没有 `http_proxy: proxyUrl`");
  /** 注入必须发生在 spawn 的配置里，而不是别的地方 */
  assert.ok(/spawn\(/.test(body.slice(0, envIdx)), "env 注入位置不在 spawn 之前");
  return "形参直用";
});

/* ─────────── 4. 容器内网络兜底（堵裸 socket） ─────────── */

/**
 * ★ 裸 socket 绕过的真实缺口（实测确认 2026-11-08）：
 * 设了 http_proxy 之后，`net.connect()` 直连 IP 仍然成功，代理一条记录都没有。
 *
 * 堵法：启用出网管控时容器以 root 起来，先架 iptables 只放行代理端口，
 * 再 `su node` 降权执行。这需要三个 capability，且**只在启用管控时才加** ——
 * 断网或未启用 egress 时不该多给权限。
 */
const dockerCfg = (over = {}) => ({
  ...polMod.DEFAULT_SANDBOX_CONFIG,
  mode: "docker",
  allowNetwork: true,
  egress: { enabled: true, default: "deny", rules: [] },
  ...over,
});

check("★ 启用出网管控 → 加三个必要 capability", () => {
  const args = sbx.buildDockerArgs("x", "/tmp", dockerCfg(), "n", "http://host.docker.internal:1");
  for (const cap of ["NET_ADMIN", "SETUID", "SETGID"]) {
    assert.ok(args.includes(cap), `缺少 ${cap}`);
  }
  return "NET_ADMIN/SETUID/SETGID";
});

check("★ 启用出网管控 → 去掉 --user（需 root 架规则，降权交给 su）", () => {
  const args = sbx.buildDockerArgs("x", "/tmp", dockerCfg(), "n", "http://host.docker.internal:1");
  assert.equal(args.includes("--user"), false,
    "同时设 --user 会让容器以 uid 1000 启动，iptables 必然失败且只打印告警 → 缺口静默回来");
});

check("★ 未启用 egress → 不加任何额外 capability、保留 --user（默认姿态不变）", () => {
  const args = sbx.buildDockerArgs("x", "/tmp",
    dockerCfg({ egress: { enabled: false, default: "deny", rules: [] } }), "n", undefined);
  assert.equal(args.includes("NET_ADMIN"), false, "没启用管控却给了 NET_ADMIN");
  assert.ok(args.includes("--user"), "默认姿态应保留非 root 运行");
  return "保持 --cap-drop ALL + --user";
});

check("★ 断网 → 不加 capability（没有理由多给权限）", () => {
  const args = sbx.buildDockerArgs("x", "/tmp", dockerCfg({ allowNetwork: false }), "n", undefined);
  assert.equal(args.includes("NET_ADMIN"), false);
  /** --network 与 none 是两个独立元素，别写成 includes("network") —— 那样永远为假 */
  const iNet = args.indexOf("--network");
  assert.ok(iNet >= 0 && args[iNet + 1] === "none", "断网时应当 --network none");
  return "--network none";
});

check("★ 规则脚本：只放行代理端口，其余 TCP 与 DNS 全拒", () => {
  const s = sbx.buildNetGuardScript("echo hi", "18080", false);
  assert.match(s, /-o lo -j ACCEPT/, "没放行 lo");
  assert.match(s, /dport 18080 -j ACCEPT/, "没放行代理端口");
  assert.match(s, /-p tcp -j REJECT/, "没拒其他 TCP");
  assert.match(s, /udp --dport 53 -j REJECT/, "没拒 DNS（否则 DNS 成了信息通道）");
  return "lo + 代理端口 + 其余全拒";
});

check("★ 规则脚本失败时**不阻断**命令，但要打印原因", () => {
  const s = sbx.buildNetGuardScript("echo hi", "1", false);
  assert.match(s, /未生效/, "失败路径没有提示");
  /** 末尾必须是 exec（既执行用户命令，也把退出码传出去） */
  assert.match(s, /exec su node/, "末尾没有降权 exec");
});

check("★ 规则用单行 if（跨行 && 在 busybox sh 上会语法错误）", () => {
  const s = sbx.buildNetGuardScript("echo hi", "1", false);
  /**
   * 实测踩过：`if a && \n b` 在容器里报 `syntax error: unexpected "&&"`，
   * 命令根本不执行。所以规则链必须在同一行。
   */
  const ruleLines = s.split("\n").filter((l) => l.includes("iptables"));
  for (const l of ruleLines) {
    assert.ok(!l.trim().startsWith("&&"), `规则被拆到多行：${l.trim().slice(0, 40)}`);
  }
  return `${ruleLines.length} 行内联`;
});

check("★ 用户命令用 base64 传递（避免多层 shell 二次解析）", () => {
  const cmd = 'echo "a b" && echo $HOME';
  const s = sbx.buildNetGuardScript(cmd, "1", false);
  const b64 = Buffer.from(cmd, "utf8").toString("base64");
  assert.ok(s.includes(b64), "命令没有 base64 编码");
  assert.equal(s.includes('echo "a b"'), false, "原始命令直接出现了，会被二次解析");
  return "base64";
});

console.log(
  fails === 0
    ? `\n✅ 出网接线门禁通过（${passed} 项）`
    : `\n❌ ${fails} 项失败`,
);
process.exit(fails === 0 ? 0 : 1);
