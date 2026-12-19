# Cortex

**Pi agent 做底座，Cortex 的能力补上。**

不是重写一个 agent，而是在 Pi 的执行边界上注入 Cortex 的会话隔离、准入控制与治理。
视觉沿用 `pi-agent-desktop` 的设计系统（Inter / Noto Sans SC、`#f4f7fc`、蓝色渐变、lucide 图标）。

> **命名说明**：本项目此前叫 `cerebro-desktop`，现更名为 **Cortex**。
> Cortex 是**独立的桌面 agent 应用**；它与 Cerebro 智能体平台是两个不同的东西，
> 只是早期复用了平台的会话隔离/治理思路。代码里的 `window.cerebro` 桥接名、
> `CEREBRO_*` 环境变量前缀、`electron/cerebro/` 目录名属于**内部契约**，
> 为保持向后兼容（旧配置、旧工作区、已有 e2e）本次刻意不改。

> **当前状态：已跑通真实对话。** 真实窗口 + preload + Pi Runtime + 工具集 +
> **deepseek-v4-flash 真实回复** 全部验证通过。Electron 40.10.6（内置 Node 24.15）。
> 模型走百智网关（`config/models.json` + `.env.local`），不碰用户自己的 `~/.pi`。
> 详见 [`docs/architecture.md`](docs/architecture.md)。

## 用途

Cortex 是一个**本地桌面 AI Agent 客户端**（Electron + React + TypeScript）。它让 agent
真正读写你本机的文件、执行命令，同时把安全边界做成硬约束而不是靠运气。

适合：

- **本地编码助手** —— agent 直接在你的工作区里干活，保留完整的 agent loop 与工具集
- **可控的治理实验场** —— 想给 agent 加规则（谁能读写什么、哪些命令能跑、能访问哪些域名），
  但不想改 agent 内核
- **桌面 agent 产品原型** —— 七页面 UI（对话 / 智能体 / 会话树 / 任务中心 / 工具箱 / 工作区 / 设置）
  可直接改造成自己的产品

不适合：纯云端托管 agent、不需要本地文件与命令执行、或只想要一个聊天壳的场景。

## 核心优势

| 优势 | 说明 |
|---|---|
| **站在 Pi 肩膀上，不重复造轮子** | agent loop、工具、上下文压缩、会话树由 Pi SDK 提供；Cortex 只叠加治理层，不重写 agent |
| **安全是硬约束，不是弹窗** | 启动 fail-closed；文件工具路径归一 + 越界拦截；bash 在 partial 信任下**真的阻断**而非"假审批"；命令语义识别灾难删除 / 扫主目录 / 套壳提权；Docker / seatbelt 沙箱隔离 |
| **进程边界不可让渡** | SDK 只在主进程，Renderer 拿不到 session / fs / 凭据，只能经 preload 窄桥通信 |
| **不改工具实现** | 全部走 Pi 的 `tool_call` 事件，就地改写 `event.input`，兼容 Pi 原生能力 |
| **会话自治可控** | 自治度四档（read / write / exec / external）+ 主进程准入链，先裁决再审批 |
| **上下文与记忆治理** | 压缩阈值跟随模型窗口、压缩净收益度量、过期事实逐条确认、注入字节预算 |
| **并发与恢复** | 多 Agent 并行编排、后台任务持久化、interrupted 一键续跑、会话树 fork |
| **可验证** | 全套 `verify:*` 门禁脚本（零测试框架），架构决策记在 `docs/adr/` |

> 一句话：**Pi 给你一个能干活的 agent，Cortex 让它敢在你本机干活。**

## 架构一句话

```
Renderer (React)  ──IPC──▶  主进程 PiRuntime  ──SDK──▶  Pi AgentSession
只发 prompt / 收事件         createAgentSession + Cerebro 扩展
拿不到 session/SDK/fs        真 agent loop + 8 个工具 + 上下文压缩 + 会话树
```

## 运行

```bash
npm install

# Electron 二进制单独装（国内镜像，缓存命中约 3 分钟）
bash scripts/install-electron.sh 40.10.6

# 关键：本机环境有 ELECTRON_RUN_AS_NODE=1，会让 Electron 退化成纯 Node（窗口不创建）
env -u ELECTRON_RUN_AS_NODE \
  CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 CEREBRO_ALLOW_MULTI_INSTANCE=1 \
  npm run electron:start
```

`.npmrc` 已配国内镜像（华为云实测 0.6 MB/s，GitHub 直连常卡死）。

模型凭据：需要 `pi auth` 登录，或配 `~/.pi/agent/auth.json`。
**当前该文件是 `{}`（空）**，所以 session 能建、工具能挂，但发消息会因缺 provider 失败——
界面会明确显示这个原因，不假装能用。

## Cortex 能力叠加了什么

全部通过 Pi 的 `tool_call` 事件注入（**修改 `event.input`，不替换任何工具**）：

| 能力 | 实现 | 状态 |
|---|---|---|
| 会话工作区隔离 | 路径归一 + 越界拦截 | ✅ 已验证 |
| 启动 fail-closed | 无租户/会话即拒绝启动 | ✅ |
| bash 准入控制 | partial 信任下**真的阻断**（不是弹窗） | ✅ |
| 上下文压缩 | Pi 原生（`getContextUsage` / `compact`） | ✅ 直通 |
| 会话树 fork | Pi 原生（`getUserMessagesForForking` / `navigateTree`） | ✅ 接口已接 |
| 补齐 ls/grep/find | 默认没挂，显式注册 | ✅ |
| bash sandbox gRPC | 需统一宿主/容器挂载 | ❌ 未接 |
| trace 落 tool_executions | 需接平台上报 | ❌ 未接 |

### 为什么 ls/grep/find 要显式补

实测 `createAgentSession` 默认只激活 `read / bash / edit / write`。
`ls / grep / find` 有实现但默认不挂 —— 模型想列目录时手上没工具，就会用 bash 拼 `ls`，
而 **bash 不受路径归一约束**，等于绕过隔离。所以必须补上。

### 为什么 bash 在 partial 下直接阻断

Pi 的 `tool_call` hook 是**同步返回**，无法 await 用户决定。所以只有两条路：

- 发通知但不阻断 —— **这是假审批**，用户以为有人在看，命令其实已执行
- 按信任级别真的阻断 —— 行为明确、不可绕过

选后者。partial 下 bash 被 block，理由告诉模型"改用文件工具"或"切到完全信任"。

## 验证

```bash
bash verify.sh type       # 三个 tsconfig 全过
bash verify.sh runtime    # 真建 session + 工具集 + 路径守卫 + 真实 ExtensionRunner
bash verify.sh ui         # UI 结构（Playwright + 进程内路由）
node scripts/electron-smoke.mjs   # preload 格式 / main 引用 / ESM 依赖链
```

已验证通过的证据（`bash verify.sh runtime`）：

```
Cortex 扩展已被 Pi 加载              4 个扩展
扩展注册了 tool_call handler
工具集: ["read","bash","edit","write","grep","find","ls"]
路径决策 卷外绝对路径 → block
路径决策 卷根路径 → rewrite
路径决策 借 .. 逃逸 → block
真实 runner：/workspace/inside.txt → 会话内绝对路径，未阻断
真实 runner：/etc/passwd → block，理由可读
```

## 已知环境坑（都踩过，都记在 docs 里）

| 现象 | 原因 |
|---|---|
| 窗口打不开，`--version` 打印 node 版本 | `ELECTRON_RUN_AS_NODE=1` |
| `Cannot read properties of undefined (reading 'exports')` | Electron 33 内置 Node 20 的 ESM loader 缺陷 |
| `node:fs does not provide an export named 'globSync'` | Pi SDK 要求 Node ≥ 22.19，Electron 33 只有 20 |
| `window.cerebro` 永远 undefined | preload 被当 ESM 解析（必须 `.cjs`） |

## 结构

```
electron/bootstrap.cjs     主进程入口（CJS，动态 import ESM 业务）
electron/main.ts           窗口 + IPC + 文件树
electron/pi-runtime.ts     PiRuntime：createAgentSession + Cortex 扩展 + 事件归一
electron/cerebro/          内部目录（历史命名，未随产品改名；见上方命名说明）
electron/preload.ts        contextBridge 窄接口
src/usePiRuntime.ts        Renderer 侧状态（不做乐观更新）
src/App.tsx                七页面
src/data.ts                类型与真实能力登记表
docs/architecture.md       架构、硬约束、实施记录
```

## 页面

对话（首页/会话页）· 智能体 · 会话树 · 任务中心 · 工具箱 · 工作区 · 设置

演示数据 vs 真实数据在 UI 上有区分：任务中心的历史任务为演示，当前会话的
用户/助手/工具调用计数、上下文用量来自真实 Runtime。
