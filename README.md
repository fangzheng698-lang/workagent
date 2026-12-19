# Cortex

<p align="center">
  <img src="docs/screenshot-cortex-home.png" alt="Cortex 主界面" width="760">
</p>

<p align="center">
  <strong>安全可控的本地桌面 AI Agent</strong><br>
  让 agent 真正读写你的文件、执行你的命令 —— 同时把每一步都关在明确的边界里。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Electron-40.10.6-47848F?logo=electron" alt="Electron 40.10.6">
  <img src="https://img.shields.io/badge/React-18.3-61DAFB?logo=react" alt="React 18.3">
  <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript" alt="TypeScript 5.7">
  <img src="https://img.shields.io/badge/Pi%20SDK-1.9.1-blue" alt="Pi SDK 1.9.1">
</p>

---

## 为什么是 Cortex

市面上的桌面 agent 通常两选一：**能干活但不安全**（shell 随便跑、路径随便写），或者**安全但束手束脚**（只能聊天、碰不到本地文件）。

Cortex 想同时要两样：

- **真执行** —— agent 在你的工作区里读写文件、跑命令、用工具，不是只能对话的壳
- **真边界** —— 路径越界被拦截、危险命令被识别、权限按会话分级，且都是在主进程**先裁决再执行**，不是事后弹窗

它不重写 agent 内核，而是基于 [Pi Coding Agent SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)，在其事件边界上注入一层治理能力。

> 一句话：**Pi 给你一个能干活的 agent，Cortex 让它敢在你本机干活。**

## 界面

<p align="center">
  <img src="docs/screenshot-cortex-conversation.png" alt="对话界面" width="48%">
  <img src="docs/screenshot-security-center.png" alt="安全中心" width="48%">
</p>

<p align="center">
  <em>左：对话 / 流式 / 工具调用　·　右：安全中心（命令、文件、网络规则与审批）</em>
</p>

## 核心能力

| 能力 | 它解决什么 |
|---|---|
| **会话工作区隔离** | 路径归一 + 越界拦截，agent 只在你的会话工作区内读写文件 |
| **启动 fail-closed** | 没有租户 / 会话上下文就直接拒绝启动，不带病运行 |
| **真拒绝，非假审批** | Pi 的 hook 是同步的，所以 partial 信任下 bash 被**真的阻断**，而不是弹个窗假装有人在看 |
| **命令语义判断** | 识别灾难性删除、扫主目录、套壳提权等危险命令，在 `gateShell` 之前裁决 |
| **会话自治四档** | `read / write / exec / external` 分级授权，主进程先于审批卡裁决 |
| **Docker / seatbelt 沙箱** | bash 跑在内核级隔离里；macOS 下用 `sandbox_init`，容器里用 Docker |
| **上下文与记忆治理** | 压缩阈值跟随模型窗口、压缩净收益度量、过期事实逐条确认、注入字节预算 |
| **多 Agent 与后台任务** | 多代理并行编排、后台任务持久化、interrupted 一键续跑、会话树 fork |
| **完整对话体验** | 流式输出、执行中 steer、`/compact`、编辑重发、diff 视图、上下文用量可视 |

## 快速开始

**前置要求**

- Node.js ≥ 22.19（Pi SDK 依赖 `node:fs.globSync`）
- macOS 或 Linux（macOS 用 seatbelt，Docker 沙箱跨平台）
- npm

```bash
git clone https://github.com/fangzheng698-lang/workagent.git
cd workagent

npm install

# Electron 二进制单独安装（脚本已配国内镜像）
bash scripts/install-electron.sh 40.10.6
```

**配置模型凭据**（二选一）

```bash
pi auth                       # 方式一：Pi CLI 登录
# 或编辑 ~/.pi/agent/auth.json 方式二：直接填写 provider 凭据
```

**启动**

```bash
env -u ELECTRON_RUN_AS_NODE \
  CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 CEREBRO_ALLOW_MULTI_INSTANCE=1 \
  npm run electron:start
```

> `env -u ELECTRON_RUN_AS_NODE` 不能省：该环境变量会让 Electron 退化成纯 Node，窗口根本不会创建。

模型网关配置见 [`config/models.json`](config/models.json) 与 [`docs/architecture.md`](docs/architecture.md)。

## 架构

```
Renderer (React)  ──IPC──▶  主进程 PiRuntime  ──SDK──▶  Pi AgentSession
  只发 prompt / 收事件       createAgentSession + 治理扩展    agent loop + 工具 + 压缩 + 会话树
  拿不到 session/SDK/fs      审批 / 路径守卫 / 命令语义
```

**三条不可让渡的边界：**

1. **SDK 只在主进程** —— fs / 子进程 / shell / 凭据都在主进程，Renderer 拿不到，隔离假设才成立
2. **preload 必须是 CJS** —— 项目是 `type: module`，但 preload 只支持 CommonJS，构建后由脚本强制改名为 `.cjs`
3. **入口用 `.cjs` + 动态 import** —— 绕开旧版 Electron 的 ESM loader 缺陷

所有治理能力都通过 Pi 的 `tool_call` 事件**就地改写 `event.input`**实现，不替换任何工具。完整设计与踩坑记录见 [`docs/architecture.md`](docs/architecture.md)，架构决策见 [`docs/adr/`](docs/adr/)。

## 验证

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

## 路线图

- [ ] bash 沙箱统一宿主：Docker gRPC 接入，统一容器挂载
- [ ] 执行轨迹上报：把 tool 执行结果落到 `tool_executions`
- [ ] 更多 provider 与模型网关适配
- [ ] Windows 平台支持

## 文档

- [架构与硬约束](docs/architecture.md)
- [架构决策记录 ADR](docs/adr/)
- [项目看板](docs/project/BOARD.md)
- [上下文压缩对比](docs/context-compaction-comparison.md)
- [能力实测报告](docs/能力实测报告_2026-10-23.md)

## 关于名字

Cortex 此前叫 `cerebro-desktop`，是**独立的桌面 agent 应用**，与 Cerebro 智能体平台是两个项目 —— 只是早期复用了平台的会话隔离 / 治理思路。代码里的 `window.cerebro` 桥接名、`CEREBRO_*` 环境变量前缀、`electron/cerebro/` 目录名属于历史内部契约，为兼容旧配置与工作区刻意保留。

## License

[MIT](LICENSE) —— 可自由使用、修改、分发，只需保留版权声明。

## 贡献

欢迎 issue 与 PR。提交前请跑一遍上面的验证命令，并阅读 [`AGENTS.md`](AGENTS.md) 里的开发须知（尤其是构建产物与提交卫生规则）。
