/**
 * 出网**路由**门禁 —— 纯逻辑 + 真实代理，不需要容器。
 *
 * ## 这层验的是什么（与 verify-egress.mjs 的分工）
 *
 * `verify-egress.mjs` 验"该拦的拦住了吗"（域名裁决 + 真实容器 + 真 TLS）。
 * 这里验**另一件事**：同一条放行规则，落地时走的是哪条路 ——
 * `tunnel`（只知主机名）还是 `inspect`（要解密）。
 *
 * 之所以必须单独锁死，是因为 `inspect` 目前**没有实现**。这时最容易
 * 出的错不是崩溃，而是**静默降级**：用户给某域名选了解密检查，
 * 实际走了隧道 —— 于是"以为在检查，其实什么都没看"。那比直接拒绝
 * 危险得多，而且界面上一切正常、日志里也没有报错。
 *
 * 所以核心断言只有一条，但必须用真实 socket 验：
 *
 *   选了 inspect 的域名 → **必须**收到 501，而不是 200 Connection Established
 *
 * ## 为什么还要验"tunnel 仍能用"
 *
 * 否则"所有请求都被拒"也能让上一条通过 —— 那是把功能做没了冒充安全。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(
  pathToFileURL(path.resolve("dist-electron/plugins/enterprise/egress-proxy.js")).href
);
const { decideEgress, startEgressProxy, normalizeHost } = mod;

let fails = 0;
let passed = 0;
const expect = (label, fn) => {
  try {
    const note = fn();
    passed++;
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const rule = (pattern, action, route) => ({ id: pattern, pattern, action, route });
const policy = (rules, extra = {}) => ({
  enabled: true, default: "deny", defaultRoute: "tunnel", rules, ...extra,
});

/* ───────────── 1. 裁决层：路由跟着规则走 ───────────── */

expect("allow + tunnel → 放行且路由 tunnel", () => {
  const d = decideEgress("registry.npmjs.org:443", policy([rule("npmjs.org", "allow", "tunnel")]));
  assert.equal(d.action, "allow");
  assert.equal(d.route, "tunnel");
  return d.reason;
});

expect("allow + inspect → 放行且路由 inspect", () => {
  const d = decideEgress("api.example.com:443", policy([rule("example.com", "allow", "inspect")]));
  assert.equal(d.action, "allow");
  assert.equal(d.route, "inspect");
});

expect("规则未写 route → 落到 defaultRoute（保守隧道）", () => {
  const d = decideEgress("x.example.com:443", policy([rule("example.com", "allow")]));
  assert.equal(d.route, "tunnel");
  return "未配置即不解密";
});

expect("deny 规则不产生路由（拒绝没有「怎么放行」可言）", () => {
  const d = decideEgress("evil.com:443", policy([rule("evil.com", "deny", "inspect")]));
  assert.equal(d.action, "deny");
  assert.equal(d.route, undefined);
});

expect("默认放行时路由取 defaultRoute，不是硬编码 tunnel", () => {
  const d = decideEgress("any.example", policy([], { default: "allow", defaultRoute: "inspect" }));
  assert.equal(d.action, "allow");
  assert.equal(d.route, "inspect");
  return "defaultRoute 真的生效";
});

expect("deny 优先于 allow（后缀匹配下宽 allow 不得遮蔽 deny）", () => {
  const d = decideEgress("evil.example.com:443", policy([
    rule("example.com", "allow", "inspect"),
    rule("evil.example.com", "deny"),
  ]));
  assert.equal(d.action, "deny");
});

/* ───────────── 2. 真实代理：inspect 必须被拒，不能静默降级 ───────────── */

/** 真发一次 CONNECT，读第一行状态码。 */
const connectStatus = (port, target) =>
  new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    let buf = "";
    const done = (v) => { try { s.destroy(); } catch { /* 已关 */ } resolve(v); };
    s.on("connect", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.on("data", (d) => {
      buf += String(d);
      const m = /^HTTP\/1\.1 (\d{3})/.exec(buf);
      if (m) done({ code: Number(m[1]), text: buf });
    });
    s.on("error", () => done({ code: 0, text: "socket error" }));
    s.on("close", () => { if (!buf) done({ code: 0, text: "closed without response" }); });
    setTimeout(() => done({ code: 0, text: "timeout" }), 5000);
  });

/**
 * 本地起一个"假上游"，让 tunnel 分支能被验证**而不依赖外网**。
 *
 * ## 为什么不能直接连 example.com
 *
 * 试过：`CONNECT tunnel.example.com:443` 返回 502，因为该域名只存在于
 * 我们的规则表里，DNS 解析不到。若改成连真实域名，门禁就依赖网络 ——
 * 断网环境下 tunnel 断言会失败，而代码其实没问题。**门禁依赖外网 =
 * 假红**，比不测更糟（会训练人忽略红色）。
 *
 * 解法：让规则指向 `127.0.0.1:<临时端口>`，上游就是本进程起的空 TCP
 * 服务。这样 tunnel 分支的"200 + 双向管道"可以完全离线验。
 */
const upstream = net.createServer((sock) => sock.on("data", (d) => sock.write(d)));
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const upstreamPort = upstream.address().port;

const proxy = await startEgressProxy(
  policy([
    rule("inspect.example.com", "allow", "inspect"),
    /* 域名只是标签，真正连哪里由 CONNECT 里的 host:port 决定 */
    rule("127.0.0.1", "allow", "tunnel"),
  ]),
);

try {
  const insp = await connectStatus(proxy.port, "inspect.example.com:443");
  expect("★ inspect 路由：真实 CONNECT 收到 501（明确拒绝）", () => {
    assert.equal(insp.code, 501, `实际 ${insp.code}：${insp.text.slice(0, 80)}`);
    assert.ok(/TLS 终结/.test(insp.text), "拒绝理由应说明缺什么能力");
    assert.ok(!/200 Connection Established/.test(insp.text), "绝不能返回 200（那就是静默降级）");
    return "501 + 原因";
  });

  const tun = await connectStatus(proxy.port, `127.0.0.1:${upstreamPort}`);
  expect("★ tunnel 路由：仍建立 200 隧道（功能没被一并做没）", () => {
    assert.equal(tun.code, 200, `实际 ${tun.code}：${tun.text.slice(0, 80)}`);
    return "200 Connection Established";
  });

  const denied = await connectStatus(proxy.port, "notlisted.example.com:443");
  expect("未列域名在默认拒绝下拿到 403", () => {
    assert.equal(denied.code, 403, `实际 ${denied.code}`);
  });

  /* 裁决流水里 inspect 必须有记录（否则事后无法回答"为什么这个域名不通"） */
  const recs = proxy.decisions ?? [];
  expect("★ 裁决流水记录了 inspect 的拒绝，且带 route=inspect", () => {
    const hit = recs.find((r) => r.target.startsWith("inspect.example.com"));
    assert.ok(hit, "没有 inspect.example.com 的记录");
    assert.equal(hit.action, "deny");
    assert.equal(hit.route, "inspect");
    return JSON.stringify(hit).slice(0, 120);
  });
} finally {
  await proxy.close();
}

/* ───────────── 3. 主机名归一化（路由判定依赖它） ───────────── */

expect("IPv6 方括号形式正确取主机名", () => {
  assert.equal(normalizeHost("[::1]:443"), "::1");
});

expect("host:port 去端口且小写", () => {
  assert.equal(normalizeHost("Example.COM:8443"), "example.com");
});

/* ───────────── 4. 源码级：inspect 分支的存在与位置（ADR-0014） ───────────── */

/**
 * 上面几条是**行为**断言，它们能抓住"被降级成隧道"。这里再补一条
 * **结构**断言，锁住"必须有这条显式拒绝分支"。
 *
 * 为什么行为断言不够：如果有人把 `if (d.route === "inspect")` 整段删掉，
 * 请求会落进后面的 tunnel 放行路径 —— 行为断言确实会红（拿到 200 而非
 * 501）。但如果同时把 inspect 的测试用例也删了（或改了域名），门禁就
 * 静默变绿。结构断言让"这条分支存在"本身成为可检查的事实。
 *
 * 这条对应 ADR-0014：`inspect` 明确不实现，且**绝不静默降级**。
 */
expect("★ 源码里保留 inspect 的显式拒绝分支（ADR-0014 不可回退）", () => {
  const src = fs.readFileSync(
    path.resolve("electron/plugins/enterprise/egress-proxy.ts"),
    "utf8",
  );
  assert.match(
    src,
    /if\s*\(\s*d\.route\s*===\s*"inspect"\s*\)/,
    "egress-proxy.ts 里找不到 inspect 的显式分支 —— 是不是被删掉/降级了？见 ADR-0014",
  );
  /* 501 而不是 403：403 会被读成"域名不在白名单"，掩盖真正原因（缺能力） */
  assert.match(src, /501 Not Implemented/, "inspect 分支必须回 501 而不是 403");
  return "分支在，且回 501";
});

console.log(
  fails === 0
    ? `\n全部通过（出网路由 · ${passed} 项）`
    : `\n${fails} 项失败`,
);
process.exit(fails === 0 ? 0 : 1);
