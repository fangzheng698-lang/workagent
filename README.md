# Cortex

[中文](README.md) | [English](README.en.md)

<p align="center">
  <img src="docs/social-preview.png" alt="Cortex — 本地优先的桌面 AI Agent" width="760">
</p>

<p align="center">
  <strong>本地优先的桌面 AI Agent</strong><br>
  读你的文件、跑你的命令、并行开多个会话 —— 每一步都有明确的边界、审批和痕迹。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Electron-40.10.6-47848F?logo=electron" alt="Electron 40.10.6">
  <img src="https://img.shields.io/badge/React-18.3-61DAFB?logo=react" alt="React 18.3">
  <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript" alt="TypeScript 5.7">
  <img src="https://img.shields.io/badge/%E5%8D%95%E6%B5%8B-318%20pass-brightgreen" alt="单元测试 318 条通过">
  <img src="https://img.shields.io/badge/%E9%AA%8C%E8%AF%81%E9%97%A8%E7%A6%81-271%20%E4%B8%AA-orange" alt="271 个验证门禁">
</p>

---

## Cortex 能做什么

不是聊天窗口套壳，而是一个**真的在你电脑上干活的智能体**：

- **写代码** —— 给它一个任务，它自己读项目、改文件、跑测试、看结果、迭代修复，直到通过
- **跑命令** —— 长任务放后台，任务面板全局可见；跑挂了可以一键续跑
- **多会话并行** —— 同时开多条会话各干各的，审批卡、任务进度、写冲突全都汇到一处，不用来回切
- **跨会话记得住** —— 事实萃取落盘、带时间戳、逐条确认过期，新会话能接上旧的约定
- **一切高危动作过审批** —— 命令、文件写、出网，先出审批卡再执行；可以一次授权，可以永远拒绝

一句话：**让 agent 敢在你本机干活，而且你随时知道它在干什么。**

## 为什么不是又一个 agent 壳

桌面 agent 通常要在两难里选一边：**能干活但不安全**（shell 随便跑、路径随便写），或者**安全但束手束脚**（只能聊天、碰不到本地文件）。Cortex 的答案是把**安全治理做成产品的一部分**，而不是事后补的弹窗：

| 常见 agent 壳 | Cortex |
|---|---|
| 命令跑没跑全靠猜 | 每次工具调用先裁决再执行，裁决理由可读 |
| 审批 = 发个通知然后照跑 | 同步钩子做不到真审批，就**按信任级别真阻断**——宁可拒绝也不假装有人在看 |
| 只有一个会话，切走就丢状态 | 一宿主多会话，停放会话的审批/任务/冲突**实时汇到主界面** |
| 出了事没有痕迹 | 路径决策、命令裁决、审批记录全部落盘可查 |
| 能力靠模型自称 | **271 个验证门禁 + 318 条单测**，每个能力点对应一个可单行复跑的断言脚本 |

## 实测踩出来的设计决策

这个项目的价值不只在功能，更在一批**真实运行后得出的工程结论**。每条都有 ADR 或门禁佐证。

### 1. 路径守卫管不住 bash —— 边界要按工具类型精确定义

路径归一 + 越界拦截只覆盖 `read / write / edit / ls / grep / find`。**bash 不在其中**，它能读写任何路径。

所以"会话工作区隔离"对 bash 不成立。补法不是给 bash 也做路径改写，而是承认这条边界，改用**命令语义判断 + 沙箱**来兜底。任何"路径守卫挡住了"的说法，都必须限定在文件类工具上。

> 启发：安全边界的文档必须写清**适用范围**，否则一句"已隔离"会让人误以为全域安全。

### 2. 假审批不如真阻断

工具调用的同步钩子**无法等待用户决定**，于是只有两条路：

- 发通知但不阻断 —— **这是假审批**，用户以为有人在看，命令其实已经执行
- 按信任级别真的阻断 —— 行为明确、不可绕过

选后者。partial 信任下 bash 被直接 block，并告诉模型"改用文件工具"或"切到完全信任"。真要放行高危命令，走的是**审批卡**：允许一次 / 会话内授权 / 拒绝，主进程裁决，deny 会结算掉所有挂起的卡。

> 启发：**做不到的交互就别做**。一个假装生效的审批，比明确的拒绝更危险。

### 3. 治理挂在运行时的事件边界上，不替换工具

所有治理能力都通过 agent 运行时的 `tool_call` 事件**就地改写输入参数**实现，不替换任何工具实现。上下文压缩、会话树 fork 这些运行时原生能力全部直通，治理层与运行时解耦。

> 启发：给系统加能力时，**优先找它的扩展点**，而不是 fork 或包装。

### 4. 压缩要算净收益，记忆要逐条确认过期

- 上下文压缩不盲目触发：阈值跟随模型窗口，并度量**压缩净收益**（省下的 token 是否值得丢失的信息）
- 记忆带时间戳，过期事实**逐条确认**而非批量清理；注入有字节预算，避免残句

> 启发：上下文管理不是"压缩得越狠越好"，而是要有**收益度量**和**可追溯的清理**。

### 5. 多会话治理：停放会话不能"眼不见为净"

窗口里只显示当前会话，但**审批卡、后台任务、写冲突发生在看不见的停放会话里**。早期实现把治理观察口挂在渲染层事件槽上——切走会话事件槽一停，观察口跟着断流，"人在 B 会话、A 弹审批卡"这个核心场景直接失效。

修复后的结构是**治理事件与渲染转发彻底解耦**：

- 宿主侧：治理事件绕过停放缓冲实时直发
- 主进程侧：独立治理观察口统一登记（审批收件箱、任务面板、写冲突检测共用），渲染槽回归纯转发
- 收件箱登记在可见性过滤**之前**——后台会话的卡正是要被捞起来的那批

在此之上叠了三件套：**审批收件箱**（跨会话聚合待确认卡，只提供拒绝、决策仍走单一路径）、**任务面板**（全会话后台任务聚合，推送只当信号、快照是唯一状态源）、**写路径隔离**（检测共持仓库 → 黄条提示 → `/worktree` 一条命令派生 → 可选的强制隔离开关，默认关）。

> 启发：治理数据的登记点必须在"可见性过滤"上游。**任何挂在视图层的能力，视图一收窄能力就跟着消失。**

### 6. 三条不可让渡的进程 / 构建边界

| 边界 | 为什么 |
|---|---|
| 运行时只在主进程 | fs / 子进程 / shell / 凭据都在主进程，渲染层拿不到，隔离假设才成立 |
| preload 必须是 CJS | 项目是 `type: module`，但 preload 只支持 CommonJS；构建后由脚本强制改名为 `.cjs`，漏跑则桥接永远 undefined |
| 入口用 `.cjs` + 动态 import | 绕开旧版 Electron 的 ESM loader 缺陷 |

> 启发：这些坑的共同点是**静默失效** —— 不报错、界面正常、功能全废。所以都用脚本强制，不靠人记得。

完整推理见 [`docs/adr/`](docs/adr/)（19 篇架构决策记录）和 [`docs/architecture.md`](docs/architecture.md)。

## 架构

```mermaid
flowchart LR
    subgraph R["渲染层 · React"]
        UI["对话 / 收件箱 / 任务面板 / 安全中心<br/>只发 prompt · 收事件"]
    end
    subgraph M["主进程 · 治理中枢"]
        BR["安全窄桥<br/>contextBridge"]
        GOV["治理层<br/>审批裁决 · 路径守卫 · 沙箱 · 收件箱 · 任务聚合"]
        PROXY["会话代理"]
    end
    subgraph H["会话宿主 · 独立进程"]
        RT["多个 Agent 会话<br/>一宿主多会话，互不阻塞"]
    end
    UI -->|IPC| BR --> PROXY
    BR <--> GOV
    PROXY <-->|治理事件实时直发| GOV
    PROXY --> RT
    RT <-->|工具调用先裁决再执行| GOV
```

Agent 运行时基于 [Pi Coding Agent SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 构建——Cortex 负责安全治理、多会话与产品化，运行时负责 agent loop 的可靠性。

## 能力矩阵

| 维度 | 已落地 |
|---|---|
| **安全** | 工作区隔离 · fail-closed 启动 · 真拒绝非假审批 · 命令语义判断 · 会话自治四档 · Docker/seatbelt 沙箱（macOS 默认开启）· 域名级出网裁决 |
| **上下文 / 记忆** | 压缩阈值跟随窗口 · 压缩净收益度量 · 压缩后重读关键文件 · 记忆时间戳 · 过期事实逐条确认 · 注入字节预算 |
| **多会话治理** | 跨会话审批收件箱 · 全会话任务面板 · 会话热切换优雅退役 · 写冲突提示 · `/worktree` 一条命令派生 · 并行写强制隔离开关（默认关） |
| **多 Agent / 任务** | 多代理并行编排 · 后台任务持久化 · interrupted 一键续跑 · 会话树 fork · 技能域名治理 |
| **对话体验** | 流式输出 · 执行中 steer · `/compact` · 编辑重发 · diff 视图 · 会话内搜索 · 回答队列 · 草稿持久化 |
| **产品化** | 首次运行凭据向导 · 暗色模式三档 · 动效降级总闸 · 内容宽度可拖拽 |

## 界面

**对话** —— 流式输出、工具调用、执行面板与上下文用量同屏。

<p align="center">
  <img src="docs/screenshot-cortex-conversation.png" alt="对话界面" width="85%">
</p>

**安全中心** —— 命令 / 文件 / 网络三级规则按优先级逐条裁决，自动备份可配置。

<p align="center">
  <img src="docs/screenshot-security-center-crop.png" alt="安全中心" width="55%">
</p>

**智能体形象** —— 可切换的助手形象，对话首页一眼可见。

<p align="center">
  <img src="docs/screenshot-cortex-avatar.png" alt="智能体形象" width="85%">
</p>

## 快速开始

**前置要求**：Node.js ≥ 22.19、macOS 或 Linux、npm。

```bash
git clone https://github.com/fangzheng698-lang/workagent.git
cd workagent
npm install

# Electron 二进制单独安装（脚本已配国内镜像）
bash scripts/install-electron.sh 40.10.6
```

**配置模型凭据**：首次启动有引导向导；也可以手动编辑 `~/.pi/agent/auth.json` 填入 provider 凭据。

**启动**：

```bash
env -u ELECTRON_RUN_AS_NODE \
  CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 CEREBRO_ALLOW_MULTI_INSTANCE=1 \
  npm run electron:start
```

> `env -u ELECTRON_RUN_AS_NODE` 不能省：该变量会让 Electron 退化成纯 Node，窗口根本不会创建。

模型网关配置见 [`config/models.json`](config/models.json) 与 [`docs/architecture.md`](docs/architecture.md)。

## 验证与门禁：不看模型自称

项目有零测试框架的验证体系：**271 个 `scripts/verify-*.mjs`**（212 项登记进 gate），每项断言一个能力点，配合 318 条单元测试。能力验证的判据落在**文件与工具调用记录**上，不看模型自述。可单行复跑：

```bash
bash verify.sh type       # 三个 tsconfig 全过
bash verify.sh runtime    # 真建 session + 工具集 + 路径守卫 + 真实 ExtensionRunner
bash verify.sh ui         # UI 结构（Playwright + 进程内路由）
node scripts/electron-smoke.mjs   # preload 格式 / main 引用 / ESM 依赖链
```

<details>
<summary><code>verify.sh runtime</code> 实测输出</summary>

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

</details>

<details>
<summary>端到端实测报告（2026-10-23，两轮独立复跑）</summary>

33 项检查全部通过，判据全部是**落盘文件与工具调用记录**：

| 维度 | 结果 | 关键证据 |
|---|---|---|
| 持续编码 | ✅ | 3 文件真实落盘，12 个测试用例，代码质量高 |
| 自我验证 | ✅ | 模型主动跑 `npm test`；独立复跑也通过 |
| 增量修改 | ✅ | 在原文件加功能、补测试，未改坏 |
| 多层记忆 | ✅ | 自动萃取 0/0 → 6/1 条，两层文件均落盘 |
| 跨轮召回 | ✅ | 新开一轮能答出先前约定 |
| 上下文管理 | ✅ | 25638/128000 tokens（20%），45 条历史完整 |

第一轮 32/33，唯一失败是测试脚本把 Electron 开发态的 CSP 警告误当成 error（断言写错，非产品缺陷），修正后复跑 33/33。详见 [`docs/能力实测报告_2026-10-23.md`](docs/能力实测报告_2026-10-23.md)。

</details>

## 文档

| 文档 | 内容 |
|---|---|
| [架构与硬约束](docs/architecture.md) | 架构图、实测硬约束、实施记录 |
| [架构决策记录 ADR](docs/adr/) | 19 篇决策，解释"为什么这么做" |
| [项目看板](docs/project/BOARD.md) | 已落地 / 进行中 / 待办，附提交与门禁 |
| [上下文压缩对比](docs/context-compaction-comparison.md) | 压缩方案对比 |
| [能力实测报告](docs/能力实测报告_2026-10-23.md) | 两轮可复现的实测证据 |
| [开发须知 AGENTS.md](AGENTS.md) | 多会话提交卫生、构建产物规则 |

## 路线图

- [x] 工具级审批真阻断：HIT 审批卡（允许一次 / 会话内授权 / 拒绝），主进程裁决、deny 结算挂起卡
- [x] 多会话治理三阶段：审批收件箱 → 任务面板 → 写路径隔离（提示 / 派生 / 强制隔离开关）
- [ ] bash 沙箱统一宿主：Docker gRPC 接入，统一容器挂载
- [ ] 执行轨迹上报：把 tool 执行结果落到 `tool_executions`
- [ ] 国际化（i18n）、长对话虚拟化、数学公式渲染
- [ ] Windows 平台支持

## 关于名字

Cortex 此前叫 `cerebro-desktop`，是**独立的桌面 agent 应用**，与 Cerebro 智能体平台是两个项目 —— 只是早期复用了平台的会话隔离 / 治理思路。代码里的 `window.cerebro` 桥接名、`CEREBRO_*` 环境变量前缀、`electron/cerebro/` 目录名属于历史内部契约，为兼容旧配置与工作区刻意保留。

## License 与贡献

[MIT](LICENSE) —— 可自由使用、修改、分发。欢迎 issue 与 PR；提交前请跑一遍验证命令，并阅读 [`AGENTS.md`](AGENTS.md)。

## 致谢

- [Pi Coding Agent SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) —— agent 运行时内核
