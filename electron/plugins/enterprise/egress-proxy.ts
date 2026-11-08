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
import { matchNetworkRule } from "../../core/security-center.js";
import type { EgressPolicy } from "../../core/sandbox-policy.js";
import type { EgressRoute } from "../../core/security-center.js";

// EgressPolicy / DEFAULT_EGRESS_POLICY 定义在 sandbox-policy.ts（叶子模块，切断循环依赖）
export type { EgressPolicy } from "../../core/sandbox-policy.js";
export type { EgressRoute } from "../../core/security-center.js";

export type EgressDecision =
  /** `route` 只在 allow 时有意义：deny 的请求没有"走哪条路"可言。 */
  | { action: "allow"; route: EgressRoute; reason: string }
  | { action: "deny"; route?: never; reason: string };

/**
 * 域名裁决（纯函数，可单测）。
 *
 * 判定顺序：
 *   1. 拿不到主机名 → 拒绝（没有主机名就没有域名策略可言）
 *   2. 命中 deny 规则 → 拒绝（规则优先于默认姿态，用户明说了就不通）
 *   3. 命中 allow 规则 → 放行，并给出**该规则要求的路由**
 *   4. 未命中 → 按 default 处理，路由取 defaultRoute
 *
 * ## 为什么路由要跟着一起返回
 *
 * "放不放行"和"走哪条路"是同一个决策的两半：放行但走错路，要么
 * 该检查的没检查（tunnel 冒充 inspect），要么白白解密了不该碰的流量。
 * 拆成两次判定就会出现"放行规则说 inspect、实际走了 tunnel"的漂移，
 * 所以必须在一次判定里出结论。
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
      const route = hit.rule.route ?? policy.defaultRoute ?? "tunnel";
      return {
        action: "allow",
        route,
        reason: `域名命中放行规则「${hit.rule.pattern}」（路由 ${route}）`,
      };
    }
  }
  const route = policy.defaultRoute ?? "tunnel";
  if (policy.default === "allow") {
    return { action: "allow", route, reason: `默认允许（未命中任何规则，路由 ${route}）` };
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
  /** 已裁决记录（供审计/验证读取）。`route` 只在放行时有值。 */
  decisions: Array<{
    target: string;
    action: "allow" | "deny";
    route?: EgressRoute;
    reason: string;
    at: number;
  }>;
}

/**
 * 启动出网代理。
 *
 * 只监听 127.0.0.1：代理是给本机容器用的，不该暴露到局域网 ——
 * 那样等于给同网段任何人开了一个出网跳板。
 */
export function startEgressProxy(
  policy: EgressPolicy,
  onDecision?: (d: { target: string; action: "allow" | "deny"; route?: EgressRoute; reason: string }) => void,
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
    /**
     * ★ 先判路由，再决定记什么。
     *
     * 早先的实现是"先 record(allow) 再补一条 record(deny)"，结果同一个
     * 请求在裁决流水里出现两条**互相矛盾**的记录 —— 事后排查"这个域名
     * 为什么不通"会看到一条 allow，把真正的原因（inspect 未实现）盖住。
     * 一次请求只能有一个结论。
     */
    const d = decideEgress(target, policy);

    if (d.action === "deny") {
      record(target, d);
      clientSocket.write(
        "HTTP/1.1 403 Forbidden\r\n" +
          "Content-Type: text/plain; charset=utf-8\r\n" +
          "Connection: close\r\n\r\n" +
          `Cortex 出网拦截：${d.reason}\n`,
      );
      clientSocket.end();
      return;
    }

    /**
     * ★ `inspect` 路由**必须拒绝**，不能降级成隧道。
     *
     * 用户给某个域名选了 inspect，意思是"这个域名我要看到内容再放行"。
     * 若因为没有 TLS 终结能力就悄悄走 tunnel，结果就是：**用户以为在
     * 检查，实际什么都没看** —— 比明确报错危险得多（`degraded` 那条
     * 不变量的同一逻辑：宁可说做不到）。
     *
     * 拒绝理由要写清"怎么改回来"，否则用户会以为是他配错了域名。
     */
    if (d.route === "inspect") {
      /**
       * 记录的 **action 是 deny** —— 因为实际发生的就是拒绝。
       * 但要保留 `route: "inspect"`，让流水能回答"为什么拒"（缺能力），
       * 而不是让人误以为是域名不在白名单里。
       */
      const refused: EgressDecision = {
        action: "deny",
        reason: "inspect 路由未实现（无 TLS 终结能力），已拒绝，未降级成隧道",
      };
      record(target, refused, "inspect");
      clientSocket.write(
        "HTTP/1.1 501 Not Implemented\r\n" +
          "Content-Type: text/plain; charset=utf-8\r\n" +
          "Connection: close\r\n\r\n" +
          `Cortex 出网拦截：域名 ${normalizeHost(target)} 配置为「解密检查」，` +
          `但当前版本还没有 TLS 终结能力，因此**不放行**（绝不静默降级成隧道路由）。\n` +
          `如需放行，请把该规则的出网路由改回「隧道直穿」。\n`,
      );
      clientSocket.end();
      return;
    }

    /** 到这里才是真正放行：记一条 allow（含路由），后面只补建链失败的事实。 */
    record(target, d);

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

  /**
   * 记账。
   *
   * `routeOverride` 用于"结论与决策的 route 不一致"的唯一场景：
   * inspect 未实现 → 决策是 allow+inspect，实际结论是 deny，
   * 但流水里必须留下 `route: inspect` 才能解释清楚拒绝原因。
   */
  function record(target: string, d: EgressDecision, routeOverride?: EgressRoute) {
    const route = routeOverride ?? d.route;
    decisions.push({ target, action: d.action, route, reason: d.reason, at: Date.now() });
    onDecision?.({ target, action: d.action, route, reason: d.reason });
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
