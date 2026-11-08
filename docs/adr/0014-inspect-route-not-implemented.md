# ADR-0014 出网 `inspect` 路由：明确不实现（保留结构，拒绝执行）

- 状态：Accepted
- 日期：2026-11-08
- 决策人：Cortex 团队

## 背景

出网规则里每条可以选出网路由（`SecurityRule.route`）：

- `tunnel`：加密隧道直穿，只按 SNI/主机名裁决，**不解密**。绝大多数域名应当用它。
- `inspect`：解密后按请求的 method/path/body 裁决，需要 TLS 终结能力。

第二条**当前没有实现**（没有 TLS 终结、没有根证书注入链路）。代码里的现状是：选了 `inspect` 的分支一律回 `501 Not Implemented` 并明确拒绝，**绝不静默降级成隧道**。

> 特别说明：这不是"没写完"。这个 501 是**刻意的终态行为**，不是待补的 TODO。写这份 ADR 的唯一目的，是防止后来者看到 501 就当成缺陷、重新实现一遍。

## 决策

**保留 `route` 字段与 `inspect` 取值，不实现内容裁决能力。**

具体行为（不可更改）：

1. `route: "inspect"` → 在 CONNECT 阶段直接拒绝，返回 501，文案写明"当前版本还没有 TLS 终结能力，因此不放行"，并提示"如需放行请把路由改回隧道直穿"。
2. 裁决流水记为 `action: deny` + `route: inspect`。**一次请求只能有一个结论** —— 不允许"先记 allow 再补 deny"，那会让事后排查看到互相矛盾的记录。
3. 解析规则时认不出/拼错的 route 一律落回 `tunnel`（保守方向：拼错 `inspect` 不会让整个网络卡死）。这是**解析期**的宽松，与运行期的拒绝不冲突。

## 理由

### ① 它解决的不是当前的问题

`inspect` 相比 `tunnel` 只多提供一件事：看见 HTTPS 的路径和请求体。而真正影响隔离成立与否的问题——Linux 无沙箱、模型调 bash 裸跑宿主、出网代理没接上少数通道、裸 socket 绕过代理——都已修完。那些是"有没有"的问题，`inspect` 是"更细"的问题。

在"有没有"还没解决完的时候做"更细"，会让机制复杂度先于能力增长。

### ② 成本结构会变差

`inspect` 要落地必须同时具备：

- 进程内 TLS 终结（伪造证书签发）
- 根证书装进宿主信任库
- 各生态信任注入：Node（`NODE_EXTRA_CA_CERTS`）、JVM（`cacerts`）、NSS（Firefox/Chrome）、`pip`/`conda`、`aws`、`bazel`、`gsutil`……

对比刚做完的 net-guard：堵住裸 socket 只用了 3 个 capability（`NET_ADMIN`/`SETUID`/`SETGID`）。而 TLS 终结是"清单式"工作量，漏一个生态就是静默失败——症状和断网一模一样，排查成本极高。且每个工具链升级都可能改变信任机制，这是**持续维护成本**，不是一次性成本。

### ③ 有直接的反面证据

BOSS `code 37` 与 Tencent EdgeOne CAPTCHA 的失败，根因是服务端识别了非人类流量。TLS 终结必然改变握手指纹与证书链特征，很可能让这类反爬**更敏感**。为了多看见一点请求内容，换来更频繁地撞验证码，账算不平。

## 后果

- 正面：结构已预留（`route` 是规则属性、代理里已有分支判断、流水能记录 `route`），将来真要做时不用推翻设计。用户在 UI 上选了 `inspect` 会立刻得到明确失败原因，不会产生"以为被检查了"的错觉。
- 负面：HTTPS 流量的内容不可见，只有主机名可裁决。这意味着**域名合法但内容恶意的场景**目前无法拦截。这是被接受的已知边界。
- 约束：不得为了"让 inspect 能用"而引入静默降级。宁可 501，不可假装。

## 重新评估的触发条件

只有下面两种情形成立时才考虑重启这个议题：

1. 出现真实事故：**域名在白名单内，但通过它传出了敏感数据**，且仅靠主机名无法拦截。
2. 明确的合规要求：企业采购方要求出网流量内容可审计，且接受根证书注入的运维代价。

两者都不成立时，本 ADR 不重开。

## 佐证

- `electron/cerebro/egress-proxy.ts`：`connect` 事件里 `d.route === "inspect"` 分支返回 501，注释说明"绝不静默降级成隧道"。
- `electron/cerebro/security-center.ts`：`EgressRoute` 类型注释，与 Codex `mitm_hooks` / Claude `RELAY_MODE=selective` 的对照。
- `electron/cerebro/settings-store.ts`：解析期认不出 route 落回 `tunnel` 的保守方向说明。
- 已知边界记录：`docs/adr/0003-verify-gates.md`（门禁纪律）中 net-guard 的降级提示机制，与本 ADR "宁可说做不到"同一条不变量。
