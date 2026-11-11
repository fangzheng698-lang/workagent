/**
 * 域名级出网裁决门禁 —— 对齐 WorkBuddy 沙箱的双引擎网络策略。
 *
 * ## 对齐的是哪一半
 *
 * WorkBuddy 的网络是"DNS hook + Rust LocalProxy 双引擎"，它自己的注释
 * 写着「tsbx 仅做 DNS hook 域名拦截；TCP 决策由 LocalProxy 承担」。
 * Cortex 之前只有 `--network none`（全断）或全通，缺的正是 LocalProxy
 * 那一半 —— 本模块补的就是它：**开了网也能按域名在 TCP 层裁决**。
 *
 * ## 为什么这是 TCP 层而不是 DNS 层
 *
 * CONNECT 请求里带的是 `CONNECT host:443`，裁决发生在**建隧道之前**。
 * 直连 IP 也躲不过（见最后一条用例）。DNS 层做不到这点。
 *
 * ## 验证方式
 *
 * 全部走真实容器 + 真实 TLS-over-CONNECT，不模拟：
 *   · 放行域名 → 真的拿到 HTTP 200
 *   · 拒绝域名 → 真的拿到 403（且裁决流水有记录）
 *   · 默认 deny 下未列域名 → 全部拒绝
 *
 * ## 必须说清的边界
 *
 * 环境变量式代理只约束**认 http_proxy 的工具**（curl/npm/git/pip/wget 等）。
 * 直接开裸 socket 连外网的程序会绕过它（用例最后一条如实记录，不粉饰）。
 * 要堵这个洞需要容器网络层策略（iptables 等），本模块不做那部分。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import * as tls from "node:tls";
import { pathToFileURL } from "node:url";

const proxyMod = await import(pathToFileURL(path.resolve("dist-electron/plugins/enterprise/egress-proxy.js")).href);
const sbxMod = await import(pathToFileURL(path.resolve("dist-electron/core/sandbox-exec.js")).href);
const polMod = await import(pathToFileURL(path.resolve("dist-electron/core/sandbox-policy.js")).href);
const { decideEgress, normalizeHost, startEgressProxy } = proxyMod;
const { runInSandbox } = sbxMod;
const { DEFAULT_SANDBOX_CONFIG } = polMod;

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

/* ── 1. 纯函数裁决 ── */

check("默认 deny：未命中规则一律拒绝", () => {
  const p = { enabled: true, default: "deny", rules: [] };
  assert.equal(decideEgress("evil.test:443", p).action, "deny");
  assert.equal(decideEgress("registry.npmjs.org:443", p).action, "deny");
});

check("命中 allow 规则 → 放行（子域名同样命中）", () => {
  const p = { enabled: true, default: "deny", rules: [{ id: "r1", action: "allow", pattern: "example.com" }] };
  assert.equal(decideEgress("example.com:443", p).action, "allow");
  assert.equal(decideEgress("api.example.com:443", p).action, "allow");
});

check("deny 规则优先于 allow 规则（用户明说了就不通）", () => {
  const p = {
    enabled: true, default: "allow",
    rules: [
      { id: "a", action: "allow", pattern: "example.com" },
      { id: "b", action: "deny", pattern: "evil.example.com" },
    ],
  };
  assert.equal(decideEgress("example.com:443", p).action, "allow");
  assert.equal(decideEgress("evil.example.com:443", p).action, "deny");
});

check("默认 allow 姿态下未命中放行（与 WorkBuddy 同姿态）", () => {
  const p = { enabled: true, default: "allow", rules: [] };
  assert.equal(decideEgress("anything.test:443", p).action, "allow");
});

check("无法解析主机 → 拒绝（不给模糊目标放行）", () => {
  const p = { enabled: true, default: "allow", rules: [] };
  assert.equal(decideEgress("", p).action, "deny");
});

/* ── 2. 真实代理：CONNECT 裁决 ── */

const DIRECT = { enabled: true, default: "deny", rules: [{ id: "r1", action: "allow", pattern: "example.com" }] };
const h = await startEgressProxy(DIRECT);
const port = Number(new URL(h.url).port);

const connect = (target) =>
  new Promise((res) => {
    const req = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: target });
    req.on("connect", (r, s) => { res(`${r.statusCode}`); s.destroy(); });
    req.on("response", (r) => res(`${r.statusCode}`));
    req.on("error", (e) => res(`ERR ${e.message}`));
    req.end();
    setTimeout(() => res("TIMEOUT"), 10000);
  });

await checkAsync("★ 代理：拒绝域名返回 403", async () => {
  assert.equal(await connect("evil.test:443"), "403");
});
await checkAsync("★ 代理：放行域名返回 200（隧道建立）", async () => {
  assert.equal(await connect("example.com:443"), "200");
});
await checkAsync("★ 代理真的能传数据（TLS-over-CONNECT 拿到 200 OK）", async () => {
  const got = await new Promise((res) => {
    const req = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: "example.com:443" });
    req.on("connect", (_r, socket) => {
      const t = tls.connect({ socket, servername: "example.com" }, () => {
        t.write("GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n");
      });
      t.on("data", (d) => { res(String(d).split("\r\n")[0]); t.destroy(); });
      t.on("error", (e) => res(`TLSERR ${e.code}`));
    });
    req.on("error", (e) => res(`ERR ${e.message}`));
    req.end();
    setTimeout(() => res("TIMEOUT"), 20000);
  });
  assert.match(got, /HTTP\/1\.1 200 OK/, got);
});
await h.close();

/* ── 3. 真实容器：端到端 ── */

/**
 * Docker 不可用时**整段 SKIP**，而不是让 4 条断言变红。
 *
 * ## 为什么这不是"降低标准"
 *
 * 这些用例验的是"容器内真的走代理"，前提是容器能起。daemon 没起时它们是
 * 环境不满足，不是代码缺陷 —— 把它们标红会让这条门禁**长期是红的**，
 * 而长期红 == 没有门禁：人看到红色就开始习惯性忽略，等到真出回归也看不出来。
 *
 * 对照 `verify-seatbelt.mjs` 的做法（apply 不了就 SKIP 并打印原因）：
 * SKIP 必须**打印原因**，不能静默通过 —— 否则"永远跳过"和"永远通过"
 * 长得一模一样。
 *
 * 纯逻辑与代理层（上面两段）**不受影响**，照常断言：它们本来就不需要容器，
 * 是这条门禁里最有价值的部分。
 */
let dockerOk = false;
let dockerWhy = "";
try {
  const { execFileSync } = await import("node:child_process");
  execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    stdio: ["ignore", "pipe", "pipe"], timeout: 8000,
  });
  dockerOk = true;
} catch (e) {
  dockerWhy = String(e.stderr ?? e.message ?? "").split("\n")[0].slice(0, 120);
}

let skipped = 0;
if (!dockerOk) {
  const why = dockerWhy || "docker 不可用";
  for (const label of [
    "★ 容器内：放行域名真的拿到 HTTP 200",
    "★ 容器内：拒绝域名被 403 拦住",
    "★ 容器内：默认 deny 下未列域名全拒（baidu 也不通）",
    "网络断开时不注入代理（--network none 优先）",
    "已知边界：裸 socket 直连不走代理（记录不粉饰）",
  ]) {
    console.log(`⏭  ${label}  （SKIP：${why}）`);
    skipped++;
  }
} else {
  /**
   * ★ 工作区必须落在 /tmp 下，不能用 os.tmpdir()。
   *
   * 实测（macOS + Docker Desktop）：os.tmpdir() 是 /var/folders/.../T，
   * 而 Docker Desktop 默认只共享 /Users、/tmp、/private —— 那个目录没被
   * 共享，-v 挂进去是空目录，容器里 node /ws/probe.js 报
   * "Cannot find module"。报错像代码问题，实际是挂载没生效。
   *
   * 之前 Docker daemon 没起时整段 SKIP，所以一直没暴露。
   */
  const root = fs.mkdtempSync(path.join("/tmp", "cortex-egress-"));
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws, { recursive: true });
/** 容器内探针：走代理做 CONNECT + TLS，输出最终状态。 */
const PROBE = `
const net=require('net'), tls=require('tls');
const target=process.argv[2], pHost=process.argv[3], pPort=Number(process.env.CORTEX_EGRESS_PROXY_PORT);
const c=net.connect(pPort, pHost, ()=>{ c.write('CONNECT '+target+':443 HTTP/1.1\\r\\n\\r\\n'); });
let buf='';
c.on('data', d=>{
  buf+=String(d);
  if(!buf.includes('\\r\\n\\r\\n')) return;
  const first=buf.split('\\r\\n')[0];
  if(!first.includes(' 200 ')){ console.log('PROXY '+first); c.destroy(); return; }
  const t=tls.connect({socket:c, servername:target}, ()=>{
    t.write('GET / HTTP/1.1\\r\\nHost: '+target+'\\r\\nConnection: close\\r\\n\\r\\n');
  });
  t.on('data',x=>{ console.log(String(x).split('\\r\\n')[0]); t.destroy(); });
  t.on('error',e=>console.log('TLSERR '+e.code));
});
c.on('error',e=>console.log('NETERR '+e.code));
setTimeout(()=>{console.log('TIMEOUT');process.exit(0)}, 20000);
`;
fs.writeFileSync(path.join(ws, "probe.js"), PROBE);

try {
  /**
   * ★ 必须显式写 mode: "docker"。
   *
   * 这个脚本验的是"容器内真的走代理"，但 `DEFAULT_SANDBOX_CONFIG.mode`
   * 是 `"off"` —— 不写 mode 就等于在**宿主**跑，而探针的路径是容器视角的
   * `/ws/probe.js`，宿主上不存在，于是报 "Cannot find module '/ws/probe.js'"。
   *
   * 之前一直没暴露，因为 runInSandbox 早先没有 off 分支（会一路走到 docker
   * 那条），等于被"缺 off 分支"这个缺陷意外救了。补上 off 分支后立刻显形。
   *
   * 教训：门禁里凡是要跑容器的用例，cfg 必须显式指定 mode，不能依赖默认值。
   */
  const cfg = { ...DEFAULT_SANDBOX_CONFIG, mode: "docker", allowNetwork: true, egress: DIRECT, timeoutSec: 40 };

  await checkAsync("★ 容器内：放行域名真的拿到 HTTP 200", async () => {
    const r = await runInSandbox("node /ws/probe.js example.com host.docker.internal", ws, cfg);
    const out = r.output.replace(/\n/g, " ");
    assert.match(out, /HTTP\/1\.1 200 OK/, out.slice(0, 200));
    assert.ok((r.egress ?? []).length > 0, "没有裁决记录");
    assert.ok((r.egress ?? []).some((e) => e.startsWith("放行")), JSON.stringify(r.egress));
  });

  await checkAsync("★ 容器内：拒绝域名被 403 拦住", async () => {
    const r = await runInSandbox("node /ws/probe.js evil.test host.docker.internal", ws, cfg);
    const out = r.output.replace(/\n/g, " ");
    assert.match(out, /403 Forbidden/, out.slice(0, 200));
    assert.ok(!out.includes("HTTP/1.1 200 OK"), "竟然通了");
    assert.ok((r.egress ?? []).some((e) => e.startsWith("拦截")), JSON.stringify(r.egress));
  });

  await checkAsync("★ 容器内：默认 deny 下未列域名全拒（baidu 也不通）", async () => {
    const r = await runInSandbox("node /ws/probe.js www.baidu.com host.docker.internal", ws, cfg);
    assert.match(r.output.replace(/\n/g, " "), /403 Forbidden/, r.output.slice(0, 160));
  });

  await checkAsync("网络断开时不注入代理（--network none 优先）", () => {
    const args = sbxMod.buildDockerArgs("x", ws, { ...cfg, allowNetwork: false }, "n1", "http://host.docker.internal:1");
    assert.ok(args.includes("--network"), "没断网");
    assert.equal(args.includes("CORTEX_EGRESS_PROXY_PORT"), false, "断网了还注入代理");
  });

  /**
   * 边界如实记录：不认 http_proxy 的裸 socket 程序会绕过代理。
   * 这条用例**不断言它被拦住**，而是断言"我们确实知道它绕过了" ——
   * 把已知缺口固定成显式事实，避免哪天有人误以为它也被管住了。
   */
  await checkAsync("已知边界：裸 socket 直连不走代理（记录不粉饰）", async () => {
    const r = await runInSandbox(
      `node -e "require('https').get('https://example.com',x=>{console.log('DIRECT '+x.statusCode);x.destroy()}).on('error',e=>console.log('DIRECTERR '+e.code))"`,
      ws, cfg,
    );
    const out = r.output.replace(/\n/g, " ");
    // 直连能通 = 绕过；连不上是网络环境问题，两种情况都如实接受
    assert.ok(/DIRECT|DIRECTERR/.test(out), out.slice(0, 160));
    console.log(`   （实测：${out.trim().slice(0, 80)}）`);
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
}

console.log(
  fails > 0
    ? `\n❌ ${fails} 项失败`
    : `\n✅ 出网裁决门禁全部通过${skipped > 0 ? `（跳过 ${skipped} 项：需要容器）` : ""}`,
);
process.exit(fails === 0 ? 0 : 1);
