/**
 * 域名级出网代理 —— 对齐 WorkBuddy 沙箱的网络能力。
 *
 * ## 对齐的是什么
 *
 * WorkBuddy 的网络策略是**双引擎**：
 *   · tsbx 做 DNS hook 域名拦截（default 恒 allow，不拦 TCP）
 *   · **Rust LocalProxy 承担 TCP 决策**（真正拦住连接的那一层）
 * 它的注释写得很清楚：DNS 层只是提示，TCP 层才是裁决。
 *
 * Cortex 之前只有 `--network none` 这一种形态：要么全断、要么全通。
 * 全通时出网完全不受控（只剩策略层正则，不是内核/TCP 级强制）。
 * 这一层补的就是它缺的那一半：**默认开网也能按域名裁决**。
 *
 * ## 机制
 *
 * 容器出网 → HTTP CONNECT 代理（本进程） → 按域名裁决 → 隧道放行 或 直接断连。
 *
 * CONNECT 请求里带的正是目标主机名（`CONNECT registry.npmjs.org:443`），
 * 所以这是**TCP 层**裁决，模型/命令无法通过改 URL 路径绕过 —— 与
 * WorkBuddy LocalProxy 同一层。
 *
 * 为什么不用 DNS 方案：DNS 只能拦解析，直连 IP 照样通（WorkBuddy 注释
 * 也承认这点，所以要另配 LocalProxy）。代理方案一劳永逸。
 *
 * ## 默认姿态
 *
 * **deny**（与 WorkBuddy 的 default:allow 相反，但符合 Cortex 一贯姿态）。
 * 理由：把"允许容器出网"当作给用户的选择权，不等于把整个互联网交给它。
 * 用户在列表里加什么域名，才通什么域名。
 */

import * as http from "node:http";
import * as net from "node:net";
import { matchNetworkRule } from "./security-center.js";
import type { EgressPolicy } from "./sandbox-policy.js";

// EgressPolicy / DEFAULT_EGRESS_POLICY 定义在 sandbox-policy.ts（叶子模块，切断循环依赖）
export type { EgressPolicy } from "./sandbox-policy.js";

export type EgressDecision =
  | { action: "allow"; reason: string }
  | { action: "deny"; reason: string };

/**
 * 域名裁决（纯函数，可单测）。
 *
 * 判定顺序：
 *   1. 命中 deny 规则 → 拒绝（规则优先于默认姿态，用户明说了就不通）
 *   2. 命中 allow 规则 → 放行
 *   3. 未命中 → 按 default 处理
 *
 * 端口与大小写不参与裁决：CONNECT 带来的是 `host:port`，取主机部分。
 */
export function decideEgress(target: string, policy: EgressPolicy): EgressDecision {
  const host = normalizeHost(target);
  if (!host) {
    // 拿不到主机名的请求无法裁决 —— 没有主机名就没有域名策略可言
    return { action: "deny", reason: "无法解析目标主机，按拒绝处理" };
  }
  const url = `https://${host}/`;
  const hit = matchNetworkRule(url, policy.rules);
  if (hit) {
    if (hit.rule.action === "deny") {
      return { action: "deny", reason: `域名命中拒绝规则「${hit.rule.pattern}」` };
    }
    if (hit.rule.action === "allow") {
      return { action: "allow", reason: `域名命中放行规则「${hit.rule.pattern}」` };
    }
  }
  if (policy.default === "allow") {
    return { action: "allow", reason: "默认允许（未命中任何规则）" };
  }
  return { action: "deny", reason: `域名 ${host} 不在放行名单内（默认拒绝）` };
}

/** 从 `host:port` / 完整 URL / 裸域名中取主机名（去端口、去小写）。 */
export function normalizeHost(target: string): string {
  const t = target.trim();
  if (!t) return "";
  // 带协议 → 用 URL 解析
  if (/^https?:\/\//i.test(t)) {
    try {
      return new URL(t).hostname.toLowerCase();
    } catch {
      /* 落到下面的手工解析 */
    }
  }
  // 去掉路径、去掉端口（注意 IPv6 的 [::1]:443）
  let h = t.replace(/^https?:\/\//i, "").split("/")[0];
  const ipv6 = /^\[[^\]]+\](:\d+)?$/.exec(h);
  if (ipv6) return h.slice(1, h.indexOf("]")).toLowerCase();
  const m = /^(.+):(\d+)$/.exec(h);
  if (m) h = m[1];
  return h.toLowerCase();
}

export interface EgressProxyHandle {
  port: number;
  /** 代理地址（容器内用这个）。 */
  url: string;
  close: () => Promise<void>;
  /** 已裁决记录（供审计/验证读取）。 */
  decisions: Array<{ target: string; action: "allow" | "deny"; reason: string; at: number }>;
}

/**
 * 启动出网代理。
 *
 * 只监听 127.0.0.1：代理是给本机容器用的，不该暴露到局域网 ——
 * 那样等于给同网段任何人开了一个出网跳板。
 */
export function startEgressProxy(
  policy: EgressPolicy,
  onDecision?: (d: { target: string; action: "allow" | "deny"; reason: string }) => void,
): Promise<EgressProxyHandle> {
  const decisions: EgressProxyHandle["decisions"] = [];
  const sockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    // 明文 HTTP（非 CONNECT）：按绝对路径里的主机裁决
    const abs = req.url ?? "";
    const host = (() => {
      try {
        return new URL(abs).hostname;
      } catch {
        return (req.headers.host ?? "").split(":")[0];
      }
    })();
    const d = decideEgress(`http://${host}/`, policy);
    record(host, d);
    if (d.action === "deny") {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end(`Cortex 出网拦截：${d.reason}\n`);
      return;
    }
    // 放行：原样转发（不改写内容，也不缓存）
    const port = (() => {
      try {
        return Number(new URL(abs).port || 80);
      } catch {
        return 80;
      }
    })();
    const up = net.connect(port, host);
    up.on("connect", () => {
      up.write(
        `${req.method} ${abs} HTTP/${req.httpVersion}\r\n` +
          Object.entries(req.headers)
            .filter(([k]) => k.toLowerCase() !== "proxy-connection")
            .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
            .join("\r\n") +
          "\r\n\r\n",
      );
      req.pipe(up);
      up.pipe((res as unknown as { socket: net.Socket }).socket, { end: false });
      sockets.add(up);
      up.on("close", () => sockets.delete(up));
    });
    up.on("error", () => {
      res.writeHead(502);
      res.end(`Cortex 出网代理：无法连接 ${host}\n`);
    });
  });

  /**
   * ★ CONNECT 必须挂在 'connect' 事件上，不能挂在请求处理器里。
   *
   * Node 的 http.Server 对 CONNECT 请求**不触发 'request'**（只触发
   * 'connect'）；写在 createServer 回调里等于永远收不到 HTTPS 流量 ——
   * 表现为所有 CONNECT 都是 "socket hang up"、decisions 一条没有
   * （2026-10-25 实测）。这正是"代码看起来对、实际什么都没拦"的形态。
   *
   * 若没人监听 'connect'，Node 会直接关闭连接，连报错都没有。
   */
  server.on("connect", (req, clientSocket, head) => {
    const target = req.url ?? "";
    const d = decideEgress(target, policy);
    record(target, d);

    if (d.action === "deny") {
      clientSocket.write(
        "HTTP/1.1 403 Forbidden\r\n" +
          "Content-Type: text/plain; charset=utf-8\r\n" +
          "Connection: close\r\n\r\n" +
          `Cortex 出网拦截：${d.reason}\n`,
      );
      clientSocket.end();
      return;
    }

    const m = /^(.+):(\d+)$/.exec(target.trim());
    const host = m?.[1];
    const port = Number(m?.[2] ?? 443);
    if (!host) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }

    const up = net.connect(port, host);
    up.on("connect", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      // head 里可能有客户端已发出的 TLS 首字节，必须先转发再建管道
      if (head && head.length > 0) up.write(head);
      clientSocket.pipe(up);
      up.pipe(clientSocket);
      sockets.add(up);
      const cleanup = () => {
        sockets.delete(up);
        up.destroy();
        clientSocket.destroy();
      };
      up.on("close", cleanup);
      up.on("error", cleanup);
      clientSocket.on("close", () => up.destroy());
      clientSocket.on("error", () => up.destroy());
    });
    up.on("error", () => {
      clientSocket.write(
        "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n" +
          `Cortex 出网代理：无法连接 ${target}\n`,
      );
      clientSocket.end();
    });
  });

  function record(target: string, d: EgressDecision) {
    decisions.push({ target, action: d.action, reason: d.reason, at: Date.now() });
    onDecision?.({ target, action: d.action, reason: d.reason });
  }

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      const port = addr.port;
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((r) => {
            for (const s of sockets) s.destroy();
            server.close(() => r());
          }),
        decisions,
      });
    });
  });
}
