# ADR-0011 内置浏览器：参照 OpenBot 设计自研，主进程原生承载

- 状态：Proposed
- 日期：2026-10-30
- 决策人：Cerebro 平台团队
- 参照项目：`~/Desktop/openbot`（仅作设计学习参照，实现全部自写，见 §7）

## 背景

Cortex 现有"浏览器能力"是 agent 经 bash 绕行调 playwright MCP：~30 秒固定开销、无登录态持久化、BOSS code 37 / EdgeOne 反爬频繁失败。OpenBot 展示了另一条路线：浏览器是应用的一部分（右侧面板），agent 工具直达进程内 CDP，用户看到和 agent 操作的是同一个页面。

**用户决策**：不全量从零摸索，参照 OpenBot 的成熟设计实现，规格照搬、代码自写。本文档给出参照点评估与实现方案。

## 参照点评估（先说结果）

| 模块 | OpenBot 规模 | 实现方式 | 理由 |
|---|---|---|---|
| `browser-policy.ts`（URL/权限/下载策略） | 103 行 | 自写，规格照搬 | 零 Effect 依赖，只 import electron + 2 个本地模块；替换 `sourceText` 为硬编码中文即可 |
| `browser-identity.ts`（UA 剥离 + client hints） | 26 行 | ✅ **原样** | 纯函数 |
| `browser-cdp-values.ts`（CDP 结果解析工具） | 100 行 | 自写 | 仅 9 个 helper 触点，shim 掉即可 |
| `browser-tools.ts`（**工具 schema，28 个 zod 定义**） | 462 行 | 自写，schema 规格照搬 | 零 Effect 依赖；`@openbot/contracts` → Cortex 类型，zod 已在 Cortex 依赖里 |
| `browser-state.ts`（持久化 state 文件） | 394 行 | 自写 | 仅 8 个触点（`readFile` 包了一层 Effect.tryPromise） |
| `browser-cdp-snapshot.ts`（**语义快照收集器**） | 891 行 | 自写，行为对齐 | 68 个触点但全是 `Effect.fn/yield*/browserSync/browserFailure` 四种模式，按 §3 规格用 async/await 重写；页面内扫描表达式、预算上限、AX 补语义的设计照搬 |
| `browser-cdp.ts`（CDP 引擎，lease/快照/screencast） | 3079 行 | 按需实现 | 272 个 Effect 触点，不整体照搬：第一期只实现 snapshot/act/wait_for/screencast 四条路径（约 1/3），其余（fill_fields 的 16 字段事务、secret 保护事务）二期再做 |
| `browser-host.ts`（tab 状态机 + 队列 + 事件绑定） | 3143 行 | ❌ 照设计重写 | Effect 编织最深（207 触点）且与 OpenBot 的 AgentService/Team 会话耦合；Cortex 用自己的 PiRuntime 事件模型重写，但这部分有 `browser.md` 生命周期表 + `browser-tab-operations.ts`（491 行，Deferred 链队列可改 Promise 链）做详细参照 |
| UI（BrowserFullView/TabStrip/LiveView，SolidJS） | ~2000 行 | ❌ React 重写 | SolidJS 2.0-RC + @openbot/ui 组件库，与 Cortex React 栈不兼容；照其端口模式（renderer 只发布状态+回传动作）用 React 重写面板壳 |

**总账**：policy/identity/values/tools/state 约 **1500 行**按规格重写（逻辑简单），snapshot 891 行按规格重写，CDP 引擎按需实现，tab 状态机与 React 面板壳照设计重写。对比零参照从零摸索（估算 8k–12k 行 + 大量试错）大幅省力，且工具 schema、预算上限、安全策略这些**踩坑沉淀直接继承**。

## 架构决策

1. **WebContentsView 原生承载**：用户右侧面板与 agent 操作同一个 `WebContents`，零帧流成本。页面 `webPreferences` 硬隔离（sandbox/contextIsolation，照 OpenBot `BROWSER_WEB_PREFERENCES`）。
2. **工具面**：`cortex_browser` 命名空间，第一期 12 个工具（open/list_tabs/close_tab/snapshot/navigate/click/type/press/scroll/wait_for/screenshot/evaluate + request_takeover）。schema 按 `browser-tools.ts` 的规格自写（zod），砍掉 Vault/secret/录制/上传系列。
3. **语义快照**：revision 递增 + ref 定位（`${revision}:${frame}:${backendNodeId}`）+ 预算上限（元素 200/文本 20k/节点 10k/总量 128KB）+ viewport 优先收集 + `hasVisualSurface` 提示。stale revision 的 act 直接报错。
4. **状态机**：每 tab 串行操作队列（Deferred 链改 Promise 链）；tab 生命周期照 OpenBot 表（轮次结束不关 tab、重启恢复、空闲 30 分钟卸载页面、接管中一票否决、会话删除清扫）。
5. **安全策略**：主框架导航只许 http/https；权限白名单只开 `clipboard-sanitized-write`（剪贴板读永拒）；popup 收编为受管 tab 且保存 URL 剥 OAuth 凭据；下载并发/大小上限；UA 剥 Electron 标记（accounts.google.com 例外）。
6. **分区**：`persist:cortex-browser`（共享）+ 每 agent 独立分区（SHA-256 前 32 位）。tab 分区终身固定，malformed key 的 tab 丢弃不回退。一期登录全走 `request_takeover`（secret 双通道二期）。

## 分期

- **P1（可用）**：policy/identity/tools/state/snapshot 重写 + tab 状态机 + 12 工具接入 PiRuntime + 右侧 React 面板壳（地址栏+tab 条+视图占位）。验收：agent 能打开需登录的站点、用户在面板里登录、下一轮 agent 在登录态下操作、快照 ref 点击准确。
- **P2**：screencast 帧流（远程/移动查看）、fill_fields 事务、set_environment、录制。
- **P3**：Vault + submit_secret 双通道（secret 走 Cortex 审批卡）。

## §7 实现口径（重要）

OpenBot 的代码与设计仅作为**学习参照**：阅读其架构文档与源码后，由 Cortex 按自己的架构（React 栈、PiRuntime 事件模型、ADR-0001 进程边界）**重新实现**，不复制其源码文件。本 ADR 记录的接口签名、预算常量、状态机与生命周期规则是**设计知识**——工具 schema 的字段、预算上限（200 元素/20k 文本/128KB）、生命周期事件表属于功能规格，按本文档自写实现，不携带任何外部代码或归属标注。

各模块的实现口径统一为**按参照设计重写**：

- policy/identity/tools-schema/state：逻辑简单、规格明确，重写成本低（合计约 1500 行量级）；
- 语义快照收集器：页面内扫描表达式与预算截断按 §3 规格自写；
- CDP 引擎按需实现四条路径（snapshot/act/wait_for/screencast）；
- tab 状态机与 React 面板壳本来就计划重写。

这样 Cortex 不携带任何非自源代码，无许可约束，可自由商用。

## 风险

- Effect 降级改写是机械劳动但有漏网风险（异常路径语义差异）——门禁照 ADR-0003 每模块配 `verify-browser-<x>.mjs`，快照预算/策略白名单必须有单测。
- Electron 40 的 `WebContentsView` 与 OpenBot 用的版本可能有 API 差异，实现时逐个核对 `attach`/`setBounds` 行为。
- 与外部浏览器（ADR-0012，`cortex_chrome_*`）并存。两套工具名、窗口、登录态都分开：本 ADR 只覆盖应用内侧栏。外部窗口不走 `webContents.debugger`。
