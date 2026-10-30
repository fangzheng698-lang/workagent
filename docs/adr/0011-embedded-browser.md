# ADR-0011 内置浏览器：部分移植 OpenBot 设计，主进程原生承载

- 状态：Proposed
- 日期：2026-10-30
- 决策人：Cerebro 平台团队
- 参照项目：`~/Desktop/openbot`（**PolyForm Noncommercial 1.0.0**，见 §7 许可结论）

## 背景

Cortex 现有"浏览器能力"是 agent 经 bash 绕行调 playwright MCP：~30 秒固定开销、无登录态持久化、BOSS code 37 / EdgeOne 反爬频繁失败。OpenBot 展示了另一条路线：浏览器是应用的一部分（右侧面板），agent 工具直达进程内 CDP，用户看到和 agent 操作的是同一个页面。

**用户决策**：不全量自研，能移植/复用的直接移植。本文档给出可移植性评估结论与移植方案。

## 可移植性结论（先说结果）

| 模块 | OpenBot 规模 | 可直接移植？ | 理由 |
|---|---|---|---|
| `browser-policy.ts`（URL/权限/下载策略） | 103 行 | ✅ **几乎原样** | 零 Effect 依赖，只 import electron + 2 个本地模块；替换 `sourceText` 为硬编码中文即可 |
| `browser-identity.ts`（UA 剥离 + client hints） | 26 行 | ✅ **原样** | 纯函数 |
| `browser-cdp-values.ts`（CDP 结果解析工具） | 100 行 | ✅ 微调 | 仅 9 个 helper 触点，shim 掉即可 |
| `browser-tools.ts`（**工具 schema，28 个 zod 定义**） | 462 行 | ✅ **原样**（换名字） | 零 Effect 依赖；`@openbot/contracts` → Cortex 类型，zod 已在 Cortex 依赖里 |
| `browser-state.ts`（持久化 state 文件） | 394 行 | ✅ 微调 | 仅 8 个触点（`readFile` 包了一层 Effect.tryPromise） |
| `browser-cdp-snapshot.ts`（**语义快照收集器**） | 891 行 | ⚠️ **降 Effect 后移植** | 68 个触点但全是 `Effect.fn/yield*/browserSync/browserFailure` 四种模式，机械替换为 async/await + try/catch；核心收集逻辑（页面内扫描表达式、预算上限、AX 补语义）原样保留 |
| `browser-cdp.ts`（CDP 引擎，lease/快照/screencast） | 3079 行 | ⚠️ 按需抽取 | 272 个 Effect 触点。**不整体移植**：第一期只抽 snapshot/act/wait_for/screencast 四条路径（约 1/3），其余（fill_fields 的 16 字段事务、secret 保护事务）二期再抽 |
| `browser-host.ts`（tab 状态机 + 队列 + 事件绑定） | 3143 行 | ❌ **不移植，照设计重写** | Effect 编织最深（207 触点）且与 OpenBot 的 AgentService/Team 会话耦合；Cortex 用自己的 PiRuntime 事件模型重写，但这部分有 `browser.md` 生命周期表 + `browser-tab-operations.ts`（491 行，Deferred 链队列可改 Promise 链）做详细参照 |
| UI（BrowserFullView/TabStrip/LiveView，SolidJS） | ~2000 行 | ❌ **不移植** | SolidJS 2.0-RC + @openbot/ui 组件库，与 Cortex React 栈不兼容；照 `BrowserDockSurface` 的端口模式（renderer 只发布状态+回传动作）用 React 重写面板壳 |

**总账**：可直接/微调移植约 **1500 行**（policy+identity+values+tools+state），降 Effect 后移植 891 行（snapshot），按需抽取 CDP 引擎若干，重写的只有 tab 状态机与 React 面板壳。对比全量自研（估算 8k–12k 行）省一半以上，且工具 schema、预算上限、安全策略这些**试错沉淀**原样继承。

## 架构决策

1. **WebContentsView 原生承载**：用户右侧面板与 agent 操作同一个 `WebContents`，零帧流成本。页面 `webPreferences` 硬隔离（sandbox/contextIsolation，照 OpenBot `BROWSER_WEB_PREFERENCES`）。
2. **工具面**：`cortex_browser` 命名空间，第一期 12 个工具（open/list_tabs/close_tab/snapshot/navigate/click/type/press/scroll/wait_for/screenshot/evaluate + request_takeover）。schema 从 `browser-tools.ts` 原样移植（zod），砍掉 Vault/secret/录制/上传系列。
3. **语义快照**：revision 递增 + ref 定位（`${revision}:${frame}:${backendNodeId}`）+ 预算上限（元素 200/文本 20k/节点 10k/总量 128KB）+ viewport 优先收集 + `hasVisualSurface` 提示。stale revision 的 act 直接报错。
4. **状态机**：每 tab 串行操作队列（Deferred 链改 Promise 链）；tab 生命周期照 OpenBot 表（轮次结束不关 tab、重启恢复、空闲 30 分钟卸载页面、接管中一票否决、会话删除清扫）。
5. **安全策略**：主框架导航只许 http/https；权限白名单只开 `clipboard-sanitized-write`（剪贴板读永拒）；popup 收编为受管 tab 且保存 URL 剥 OAuth 凭据；下载并发/大小上限；UA 剥 Electron 标记（accounts.google.com 例外）。
6. **分区**：`persist:cortex-browser`（共享）+ 每 agent 独立分区（SHA-256 前 32 位）。tab 分区终身固定，malformed key 的 tab 丢弃不回退。一期登录全走 `request_takeover`（secret 双通道二期）。

## 分期

- **P1（可用）**：policy/identity/tools/state/snapshot 移植 + tab 状态机重写 + 12 工具接入 PiRuntime + 右侧 React 面板壳（地址栏+tab 条+视图占位）。验收：agent 能打开需登录的站点、用户在面板里登录、下一轮 agent 在登录态下操作、快照 ref 点击准确。
- **P2**：screencast 帧流（远程/移动查看）、fill_fields 事务、set_environment、录制。
- **P3**：Vault + submit_secret 双通道（secret 走 Cortex 审批卡）。

## §7 许可结论（重要）

OpenBot 是 **PolyForm Noncommercial 1.0.0**：非商业用途/个人研究免费；**商业使用需要另行许可**。因此：

- Cortex 当前为个人/研究项目，直接移植代码并保留归属注释是允许的；
- **每个移植文件头标注** `// Adapted from OpenBot (github.com/nightly-labs/openbot), PolyForm Noncommercial 1.0.0`；
- 若 Cortex 未来商业化，需向 licensor 取得商业许可，或届时把已移植文件替换为自己实现（工具 schema/状态机/生命周期等**设计**不受版权保护，接口签名自写即可）；
- 文档、表格、流程图的设计思想可以自由借鉴，不构成移植。

## 风险

- Effect 降级改写是机械劳动但有漏网风险（异常路径语义差异）——门禁照 ADR-0003 每模块配 `verify-browser-<x>.mjs`，快照预算/策略白名单必须有单测。
- Electron 40 的 `WebContentsView` 与 OpenBot 用的版本可能有 API 差异，移植时逐个核对 `attach`/`setBounds` 行为。
- 与现有 playwright MCP 路线并存期间，agent 工具清单里会出现两套浏览器工具，需在能力通知里明确"内置浏览器优先，MCP 为 fallback"。
