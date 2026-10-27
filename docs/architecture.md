# Pi 底座 + Cerebro 能力：架构与实施记录

> 目标：**Pi agent 做底座，Cerebro 的能力补上**。
> 不是重写一个 agent，而是在 Pi 的执行边界上注入 Cerebro 的约束与治理。

## 一、架构

```
Renderer (React)          ──IPC──▶  主进程 PiRuntime  ──SDK──▶  Pi AgentSession
  · 发自然语言 prompt                    · createAgentSession()      · agent loop
  · 收已归一化事件                       · 注入 Cerebro 扩展          · 8 个内置工具
  · 看不到 session/SDK/fs                · 审批 + 路径守卫            · 上下文压缩
                                                                · 会话树
```

**边界不可让渡**：SDK 是 Node-only（fs、子进程、shell、凭据），放进 Renderer 等于
打开 `nodeIntegration`，所有隔离假设失效。Renderer 只通过 preload 的窄接口通信。

## 二、Cerebro 能力叠加在哪（全部走扩展，不替换工具）

Pi 的注入点是 `tool_call` 事件 —— **就地改写 `event.input`**。

```ts
pi.on("tool_call", (event) => {
  if (!PATH_TOOLS.has(event.toolName)) return;      // bash 不走路径归一
  const decision = decidePath(event.toolName, input, wctx);
  if (decision.kind === "block") return applyDecision(decision, input);
  if (decision.kind === "rewrite") emit("path-rewritten", {from, to});
  return applyDecision(decision, input);
});
```

| Cerebro 能力 | 注入方式 | 状态 |
|---|---|---|
| 会话工作区隔离（路径归一 + 越界拦截） | `tool_call` 改写 `input.path` | ✅ 已验证（**仅限 `PATH_TOOLS`，不含 bash**） |
| 启动 fail-closed（无租户/会话即拒绝） | `PiRuntime.start()` 前置检查 | ✅ |
| 工具级审批闸 | 主进程准入链 `decideGate` + `runPolicyHook` | ✅ 已搬进主进程（不再靠 UI 事后补答） |
| 会话自治度四档 | `SessionPolicy`（read/write/exec/external） | ✅ 主进程先于审批卡裁决 |
| 安全中心规则（命令/文件/网络） | 在 `gateShell` **之前**跑，不受 trust 短路 | ✅ |
| 命令语义判断（灾难删除/扫主目录/套壳提权） | `command-semantics.ts` | ✅ 见第五节 |
| bash 沙箱：Docker 容器 | `runInSandbox`（mode=docker） | ✅ 内核级隔离 |
| bash 沙箱：macOS seatbelt | `runInSandbox`（mode=seatbelt） | ⚠️ 见下方「环境前提」 |
| 上下文压缩 | Pi 原生（`getContextUsage` + `compact`） | ✅ 直通 |
| tool_search / MCP 扩展 | SDK 默认不加载，`extensionFactories` 显式挂上，`bindExtensions` 触发连接 | ✅ |
| `/thinking`、执行中 steer | 对话框执行这两项加 `/compact`；档位与 SDK 七档一致；不认识的行首 `/` 不发给模型；流式中普通文字走 steer | ✅ `scripts/verify-slash-ui.mjs` |
| codemode | 真实轮次已证明内层 write 进 `tool_call` 且可 block；`mode: on` | ✅ 2026-10-27，`scripts/probe-codemode-live.mjs` |
| 会话树 fork | Pi 原生（`getUserMessagesForForking` / `navigateTree`） | ✅ 接口已接 |
| trace 落 `tool_executions` | 需接 Cerebro 上报 | ❌ 未接 |

### ⚠️ 两条必须记住的边界（都曾导致错误结论）

**1. 路径守卫管不住 bash**

`path-guard.ts` 只处理 `PATH_TOOLS = read/write/edit/ls/grep/find`，bash 不在其中。
所以"会话工作区隔离"这一条**对 bash 不成立** —— bash 能读写任何路径。

这不靠路径改写补，而是靠 `command-semantics.ts` + 沙箱补。任何"路径守卫挡住了"
的说法，都只在文件类工具上成立。

**2. seatbelt 能否 apply 取决于父进程，不是代码**

`cortex-seatbelt` 直接调 `sandbox_init` 私有 API（不 spawn `/usr/bin/sandbox-exec`，
那玩意自己在系统沙箱里，从受限父进程调一律 71）。而 seatbelt **只能收紧不能放宽**：

- 从 Electron 主进程 spawn → 稳定可用（实测连跑 20 次全成功）
- 从已在沙箱内的 shell spawn → 一律 126

生产执行入口在主进程，所以可用；CI/受限 shell 里必然 126。门禁据此做成分级
（不可用时 SKIP，退出码 0），**不把 SKIP 当失败也不当通过**。


## 三、三个实测出来的硬约束（都曾导致方案失败）

### 1. Pi SDK 要求 Node ≥ 22.19

```
@earendil-works/pi-coding-agent  engines: { node: ">=22.19.0" }
```

它在 `core/package-manager.js` 里 `import { globSync } from "node:fs"`，
而 `globSync` 是 **Node 22+ 才有**的 API。

**后果**：Electron 33（内置 Node 20.18）里加载 SDK 直接抛
`SyntaxError: The requested module 'node:fs' does not provide an export named 'globSync'`
—— 主进程启动即失败，窗口都打不开。

**结论**：Electron 版本必须 ≥ 37（内置 Node 22）。这是硬性下限，不是建议。

### 2. Electron 的 preload 不支持 ESM

`package.json` 必须是 `type: module`（因为 SDK 是纯 ESM），但这会让 `.js`
被当 ESM 解析，而 **preload 只支持 CommonJS**。

**后果**：preload 静默加载失败 → `window.cerebro` 永远 undefined →
界面看起来正常但所有按钮无效。这个故障极难从报错里看出来。

**解法**：单独 `tsconfig.preload.json` 编译成 CJS，构建后改名为 `preload.cjs`。
改名用脚本强制（`scripts/fix-preload.mjs`），不依赖人记得。

### 3. 主进程入口用 `.cjs` + 动态 import

Electron 33 内置 Node 20 的 ESM loader 处理「`type: module` 项目里的 .js 入口」时有缺陷：

```
TypeError: Cannot read properties of undefined (reading 'exports')
at cjsPreparseModuleExports (node:internal/modules/esm/translators:379)
```

**解法**：`electron/bootstrap.cjs` 做入口（Node 必按 CJS 解析），
在 `app.whenReady()` 里动态 `import("../dist-electron/main.js")`。

### 4. 环境变量 `ELECTRON_RUN_AS_NODE=1` 会让 Electron 变成纯 Node

本机环境里有这个变量。它会：
- 让 `process.type` 变成 `undefined`
- 让 `require("electron")` 返回 **npm 包路径字符串**而不是内置 API
- 窗口根本不创建，`--version` 打印 Node 版本而不是 Electron 版本

**必须** 用 `env -u ELECTRON_RUN_AS_NODE` 启动。

### 5. ESM 里没有 `__dirname`

`package.json` 是 `type: module`，`main.ts` 编译成 ESM，而 **ESM 没有 `__dirname`**。

直接用会在 `whenReady` 里抛 `ReferenceError: __dirname is not defined`，
这个错误会被 Electron 吞掉 —— 表现为**窗口永远不出现、控制台没有任何有用信息**
（在这上面耗了很久）。

```ts
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
```

### 6. 单实例锁在受限宿主里会直接杀进程

`app.requestSingleInstanceLock()` 依赖 Chromium 的 `SingletonLock` / `SingletonSocket`，
在容器/CI/嵌套沙箱里创建失败（`Operation not permitted`），进程直接退出。
症状与"窗口没出现"完全一样，只有一行 `process_singleton_posix` 错误。

用 `CEREBRO_ALLOW_MULTI_INSTANCE=1` 关闭。

### 7. `!app.isPackaged` 不能用来判断是否连 dev server

`electron .` 跑未打包目录时 `isPackaged` 也是 false，但没有 vite dev server 在跑 →
白屏 + `ERR_CONNECTION_REFUSED`。

改用显式开关 `CEREBRO_DEV_SERVER=1`，默认加载 `dist2` 构建产物。

## 四、验证

```bash
# 1. 类型检查（app + electron + preload 三个 tsconfig）
bash verify.sh type

# 2. Pi Runtime 真实性：真建 session、工具集、路径守卫、真实 ExtensionRunner
bash verify.sh runtime

# 3. UI 结构（Playwright + 进程内路由，不需要 HTTP 服务）
bash verify.sh ui

# 4. Electron 冒烟（preload 格式、main 引用、ESM 依赖链）
node scripts/electron-smoke.mjs

# 5. Electron 端到端（需先 unset ELECTRON_RUN_AS_NODE）
env -u ELECTRON_RUN_AS_NODE CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 \
  node scripts/electron-e2e.mjs
```

### 已验证通过的证据

**A. Node 侧（`bash verify.sh runtime`）**

```
Cerebro 扩展已被 Pi 加载              4 个扩展
扩展注册了 tool_call handler
工具集: ["read","bash","edit","write","grep","find","ls"]
路径决策 卷外绝对路径 → block
路径决策 卷根语义 → rewrite
路径决策 借 .. 逃逸 → block
真实 runner：/workspace/inside.txt 被改写为会话内路径
真实 runner：/etc/passwd 被 block，理由可读
```

**B. Electron 侧（`node scripts/electron-e2e.mjs`，真实窗口）**

```
✅ preload 注入了 window.cerebro
✅ 桥接接口齐全  getAppVersion,chooseDirectory,openPath,identity,start,
                prompt,abort,compact,setTrust,forkPoints,navigate,filetree,onEvent
✅ 读到租户身份  tenant-east-gov
✅ Pi Runtime 启动成功  ~/CerebroWorkspace/tenant-east-gov/_conversations/e2e-run
✅ 工作区落在 CerebroWorkspace 下
✅ 顶栏显示已连接  ... Pi 已连接 文件工具已隔离 bash 已阻断
✅ 能读会话目录文件树
Electron 端到端通过
```

**环境要求（实测）**

| 项 | 版本 | 说明 |
|---|---|---|
| Electron | **40.10.6** | 内置 Node **24.15.0** ≥ 22.19，`globSync` 可用 |
| Node（开发机） | 22.22.2 | 跑验证脚本用 |
| Pi SDK | 1.3.0 | `@earendil-works/pi-coding-agent` |

### 安装 Electron（国内网络）

Electron 安装时会额外拉 120MB+ 的 Chromium 二进制，默认走 GitHub Release，
国内直连实测会卡 20 分钟以上。仓库内已配 `.npmrc` 镜像：

```bash
bash scripts/install-electron.sh 40.10.6
```

脚本做三件事：复用 `~/Library/Caches/electron` 里已下载的 zip（离线可装）、
走镜像、装完校验内置 Node 是否满足 Pi SDK 的 `>= 22.19`。

镜像实测速度（本机 2026-10-20）：

| 源 | 速度 |
|---|---|
| 华为云 `mirrors.huaweicloud.com/electron/` | ~0.6 MB/s ← 用它 |
| npmmirror `npmmirror.com/mirrors/electron/` | ~0.27 MB/s |
| GitHub Release | 经常卡住 |

缓存命中时安装只需 **3 分钟**（对比首次下载 20+ 分钟）。

## 五、为什么 `ls / grep / find` 需要显式补

实测：`createAgentSession` 默认只激活 `read / bash / edit / write` 四个工具，
`ls / grep / find` 虽然 Pi 有实现但默认不挂。

**这是隔离漏洞，不是功能缺失**：模型想列目录时手上没工具，就会用 bash 拼 `ls`，
而 **bash 不受路径归一约束** —— 等于绕过刚建好的隔离。

所以 `PiRuntime` 用 `createReadOnlyTools()` 把这三个补上（滤掉已激活的 read）。

## 六、环境限制（非代码问题）

| 现象 | 原因 | 对策 |
|---|---|---|
| Chromium 子进程反复崩溃 `sandbox initialization failed` | 受限宿主不允许 Chromium 嵌套沙箱 | `CEREBRO_DISABLE_CHROMIUM_SANDBOX=1` |
| 连续启动多个 import SDK 的进程被 SIGTERM | 本机沙箱资源限制 | 验证脚本分段 |
| `npm install` 卡在 `"*"` 版本依赖 | 版本解析需要查询 registry | 锁定具体版本 |
| 窗口永远不出现，无任何错误 | `__dirname` 在 ESM 里未定义，异常被吞 | `fileURLToPath(import.meta.url)` |
| 同上，只有 `process_singleton_posix` 一行错 | 单实例锁在受限宿主创建失败 | `CEREBRO_ALLOW_MULTI_INSTANCE=1` |
| 白屏 + `ERR_CONNECTION_REFUSED :5173` | `!isPackaged` 误判为 dev 模式 | `CEREBRO_DEV_SERVER=1` 显式开关 |

### 完整启动命令

```bash
# 开发（vite dev server + 热更新）
env -u ELECTRON_RUN_AS_NODE CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 \
  CEREBRO_ALLOW_MULTI_INSTANCE=1 npm run electron:dev

# 直接跑构建产物
env -u ELECTRON_RUN_AS_NODE CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 \
  CEREBRO_ALLOW_MULTI_INSTANCE=1 npm run electron:start
```

## 七、下一步（按依赖顺序）

> ⚠️ **本节 2026-10-26 重写过**。原文写着「凭据是现在唯一的硬阻塞」「bash 只能
> 整档拦」，两条都已过时。留着旧结论的害处是：下一个改权限的人会按旧结论
> 把刚收紧的准入链再短路掉。

- [x] **升级 Electron ≥ 37** —— 已升到 39.8.10，内置 Node 22.22.1
- [x] **验证整条链路** —— 真实窗口 + preload + Pi Runtime + 工具集全通
- [x] **模型凭据** —— 已走 `config/models.json` + `.env.local` + 内存凭据仓，
      不写 `~/.pi`。**不再是阻塞项**
- [x] **工具级审批闸** —— 已搬到主进程准入链（`decideGate` → `runPolicyHook`），
      不再是"仅 UI 预审批"
- [x] **命令语义判断** —— `command-semantics.ts` 挡住灾难删除/扫主目录/套壳提权
- [x] **bash 沙箱** —— Docker 与 macOS seatbelt 两条通道都已接（seatbelt 有环境前提，见第二节）
- [ ] **对外四档归一**：把「工作模式 / 信任 / 自治度」三套词收成一套对外的四档
- [ ] **trace 上报到 Cerebro `tool_executions`**
- [ ] 跨租户隔离（gRPC 沙箱）—— **排在权限链之后**，单机桌面版当前的风险不是缺租户

### 为什么把"跨租户"排到后面

单机桌面版现在真实的风险是：**bash 能绕过文件守卫、三套开关互相矛盾**。
这两条不收紧，加租户只是把同一个洞复制到更多租户上。

## 八、准入链（唯一权威顺序）

每一步只做一件事，理由写进同一条 trace。**顺序不可颠倒**：

```
1. 路径守卫        越界改写或直接拒绝（仅文件类工具）
2. 安全中心        sudo / 关机 / 管道执行远程脚本 —— 拒绝不受信任档影响
3. 命令语义        写出工作区 / 扫主目录 / 灾难删除 / 套壳提权 —— 拒绝或询问
4. 四档策略        只决定"要不要问"，不能推翻前三步的拒绝
5. 人工审批        只有询问才到这一步；超时仍是拒绝
```

**第 4 步的边界**（最容易做错的一处）：

- 策略只能把 `是否打扰用户` 往下调，**不能**把前 3 步的 `deny` 改回 `allow`
- `trust=full` 不再是并列开关，它只是「少问」档的实现细节：
  **不弹卡，但不等于跳过守卫**
- 会话外路径恒 `ask`，任何档位都不能放行（`sanitizePolicy` 会强制写回 `ask`）
- 策略 `allow` 不写 `alwaysAllow` —— 那是用户亲手点的「本会话总是允许」才有的语义

**为什么不做 MonkeyAI 那种 `bypassPermissions`**：一个能掀掉全部守卫的开关，
一旦被打开或被误写进配置，隔离就变成叙事而不是事实。宁可能力弱一点，
也要保证"拒绝"这件事谁都不能推翻。



## 九、模型接入：百智网关（deepseek-v4-flash）

### 为什么不用 `pi auth` 写全局凭据

`~/.pi/agent/auth.json` 是**用户自己的** Pi 配置。Cerebro 往里写会污染 `pi` CLI
（而且 SDK 的凭据锁是 `mkdir` 实现，进程异常退出会留空目录，下一次启动直接
`EEXIST` —— 本机已被这个坑咬过，`pi` 也跟着坏）。

所以走项目内配置：

```
config/models.json      provider 描述（含 compat）
.env.local              凭据（已 gitignore）
.agentdir/              Cerebro 自己的 agentDir（不碰 ~/.pi）
```

`electron/cerebro/memory-credential-store.ts` 用内存兜住凭据，进程退出即消失 ——
key 不落盘，也绕开文件锁。

### 三个必须知道的实测结论

**1. 网关不接受 `role: "developer"`**

一发就是 `502` + 内部 `400001`：

```
The request is invalid: the request was rejected by an internal MaaS component.
```

字段级对照（`scripts/probe-size.mjs`）确认触发条件只有一个：

| 变更 | 结果 |
|---|---|
| 基线 `role: system` | ✅ 200 |
| 仅把 system 改成 developer | ❌ 502 |
| 39k 字 system | ✅ 200 |
| 7 个 tools | ✅ 200 |
| `stream_options` / `store` / `reasoning_effort` / `max_completion_tokens` | ✅ 200 |

**但 `compat.supportsDeveloperRole: false` 不够用。** 已确认 `ModelRegistry`
解析出的 `model.compat` 就是 `false`（`/tmp/cerebro-provider-diag.json`），
可 `createAgentSession` 发请求时用的 model 与 registry 里那个**不是同一个实例**，
compat 在传递链路上丢了，Pi 照旧发 `developer`。

所以在协议边界上做归一（`before_provider_request` 里把 developer 改回 system）。
这是最后一道关口，拿到的是即将发出去的 payload，改它一定生效，也不随 SDK 版本漂移。

**2. `.env.local` 必须写回 `process.env`**

`config/models.json` 里写的是 `"apiKey": "$CEREBRO_LLM_API_KEY"` —— 这个引用由
SDK 自己从 `process.env` 解析，它不认识我们的 `.env.local`。

不写回去的后果非常隐蔽：provider 照样注册、请求照样发出去，但凭据为空，
而且 **compat 一并失效**（走"缺凭据"的降级路径）。表现就是一堆 502，
看日志完全看不出跟凭据有关。

**3. 流式文本在 `assistantMessageEvent`，不在 `event.delta`**

```ts
// 错：不报错、类型也过，但 UI 永远空白
const delta = e.delta;
// 对
const ame = e.assistantMessageEvent;  // { type: "text_delta", delta: "收到" }
```

这个写法最容易误判成"网关没通"，其实模型早回了。

### 验证

```bash
node scripts/probe-gateway.mjs       # 网关可达 + 30 个模型
node scripts/probe-protocol.mjs      # 裸 HTTP：对话 / tool_calls / SSE
node scripts/probe-compat.mjs        # 字段级定位（找 developer 角色）
node scripts/probe-size.mjs          # 体积/工具数排除
node scripts/e2e-gateway.mjs         # 真实窗口 + 真实回复进 UI
```

`scripts/e2e-gateway.mjs` 必须走**真实 UI 路径**（填 textarea + 点发送）。
用 `window.cerebro.prompt()` 直调会绕过 `ChatPage.send()`，`isHome` 不翻转，
界面停在首页推荐卡，回复渲染进不可见分支 —— 会被误判成"模型没回"。

### 本轮验证结果

```
✅ Pi Runtime 启动
✅ 模型钉死为 deepseek-v4-flash        baizhi/deepseek-v4-flash
✅ 模型真实回复，文本出现在界面
   界面片段: "对话 / deepseek-v4-flash / Pi 已连接 / 文件工具已隔离 / 只回两个字：收到"
✅ 会话目录可读
端到端通过（真实模型回复）
```

---

## 二级功能做实：假数据全部拆除（2026-10-21）

此前七个二级页面里，有四个是拿 `src/data.ts` 里的常量假数据渲染的：
`TASKS` / `SESSION_TREE` / `RECENTS` / `FILE_TREE`。页面看着很满，
实际一条真的都没有 —— 这比"页面是空的"更危险，因为它给用户一个**错误的心智模型**：
以为任务在跑、以为有分叉历史、以为工作区里有文件。

现在的规则：

> 每个数字、每个列表项，都必须能追到一次真实的 SDK 查询或一次真实的文件读取。
> 追不到的，就渲染空态 + 说明为什么空。

### 能力层（主进程）

`PiRuntime` 对外只暴露序列化 DTO，不泄露 SDK 对象：

| 方法 | 真实来源 |
|---|---|
| `snapshot()` | session id / model / 工具表 / stats / context / forkPoints / trace / persona |
| `listModels()` | `ModelRegistry` 全量 provider × model |
| `listConversations()` | 扫租户 `_conversations/` 真实目录 |
| `setActiveTools()` | `setActiveToolsByName()`，回读生效名单 |
| `applyPreset()` | 工具集 + 信任级别 + `before_agent_start` 注入 persona，三项同时生效 |
| `readFile()` | 走 `decidePath` 守卫，越界即拒 |
| `guardProbe()` | **真跑**路径判定，返回 pass / rewrite / block 三类实证 |
| `traceTail()` | 读 `.cerebro/trace.jsonl` |
| `navigateTree()` | `navigateTree(entryId, { summarize: true })` |

`persona` 走 Pi 的扩展钩子 `before_agent_start` 返回值注入，不是拼在用户消息里 ——
所以它不影响会话历史，也不会被后续消息稀释。

### 两个必须记住的坑

**1. `fix-preload.mjs` 的"幂等"曾经把新产物吃掉**

旧逻辑：`.cjs` 已存在 → 删掉新编译出的 `.js`。
后果：改了 `preload.ts` 之后新方法永远不生效，`preload.cjs` 停在上一个版本。
症状是**类型检查全绿、构建全绿、窗口正常打开**，只有 `window.cerebro` 少了新方法，
UI 表现为"某块永远没数据"。

判据：`.js` 是本次编译的新产物，必须覆盖 `.cjs`；只有内容完全一致才跳过。

**2. Playwright 的 env 清理写法有个静默陷阱**

```js
// 错：字面量先展开 process.env（此时键还在），再求值 delete，结果键依然存在
env: { ...process.env, ...(delete process.env.ELECTRON_RUN_AS_NODE, {}) }

// 对
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
```

本机 `ELECTRON_RUN_AS_NODE=1` 会让 Electron 退化成纯 Node（窗口根本不创建），
而上面那行"修复"从来没生效过 —— 症状是 `Process failed to launch!`。

### 门禁

```bash
bash verify.sh type     # tsc -b + fix-preload
bash verify.sh ui       # vite build + 28 项结构断言（含"无伪造条目"）
bash verify.sh e2e      # 真实窗口 55 项断言
```

`e2e` 里刻意避免"恒真断言"：

- 文件树不能只在空目录上断言 `ok === true` —— 先写一个真实文件进去，再验证它出现在树里、能读回内容。
- trace 不能只在空文件上断言 `Array.isArray` —— 先发一次 `prompt()`（它第一件事就是 appendTrace），再验证记录带租户/会话归属、文件是合法 JSONL。
- 工具页渲染条数必须等于 `snapshot.tools.length`，否则说明 UI 在自己编数据。

### 结果

```
55 项 e2e 通过 / 0 失败
28 项 UI 结构通过
typecheck 0 error（app + electron + preload）
```

---

## 从"能跑"到"能用"：补齐七项能力（2026-10-21 下午）

上午把假数据清掉了，但盘点后发现真正的缺口在别处。这一轮补的是
"编程代理日常必需、但之前完全没有或只有半截"的东西。

### 1. 会话历史恢复（最严重的一个）

之前 `SessionManager.create(ws)` 每次都建新会话，切走再切回历史全丢。
**实测证据**：切回后 session id 从 `...4b55` 变成 `...cc75`，消息清零。

两处一起改：

```ts
// 会话文件放进会话工作区，不放 ~/.pi/agent/sessions
const sessionDir = path.join(ws, ".cerebro", "sessions");
// continueRecent：有就续，没有才新建
const sessionManager = SessionManager.continueRecent(ws, sessionDir);
```

顺带修掉一个隔离漏洞：原路径是 `~/.pi/agent/sessions/<encoded-cwd>/`，
而 encoded-cwd 只是把 `/` 换成 `-`，跨租户高度相似 —— 靠路径编码做隔离太脆。
现在"会话数据不出会话目录"和"文件不出会话目录"是同一条边界。

界面侧新增 `history()` IPC：恢复出来的会话**不会重放事件**，
所以必须单独读一次并回填 blocks。用"界面是否为空"作为回填判据，
避免和实时事件流重复。

### 2. Markdown 渲染 + 代码高亮 + 复制

之前助手消息是 `{b.text}` 纯文本。对一个**编程**代理来说这等于不能用：
代码块没有边界、没法复制、表格变成一堆竖线。

新增 `src/Markdown.tsx`，两条渲染路径：

- 装了 `react-markdown` + `remark-gfm` → 完整渲染（表格/列表/引用/链接）
- 没装 → 轻量回退（只切代码块 + 行内格式），**代码块边界和复制按钮依然在**

关键细节：富渲染器默认输出 `<pre><code>` 且**不带复制按钮**。
装了库反而丢掉手写的复制能力，是"引入依赖"最常见的陷阱 ——
所以用自己的 `pre` 组件覆盖掉默认行为。

### 3. 输入框三前缀：@ 文件 / 技能 / ! shell

之前 placeholder 写着这三个前缀，**一行实现都没有**。
那是最坏的一种假功能：用户照着敲，什么都不发生，还以为是敲错了。

现在都真接了：

| 前缀 | 行为 | 数据源 |
|---|---|---|
| `@` | 弹文件候选，选中插入相对路径 | `filetree` 真实目录 |
| `/` | 弹技能候选 | `getSkills()` 真实扫描结果 |
| `!` | 直接执行命令，输出作为工具块入对话 | 真子进程（cwd=会话目录，120s 超时） |

`!` 刻意**不受信任级别阻断**：信任级别管的是"模型自主决定执行什么"，
用户自己敲的命令是知情操作。边界仍由 cwd + 超时保证。

### 4. 逐次审批（替换"一刀切"）

之前部分信任下 bash 一律阻断，注释里还写着"`tool_call` hook 同步返回，无法 await"。
**那个判断是错的**：

```ts
export type ExtensionHandler<E, R> = (event: E, ctx: ExtensionContext) => Promise<R | void> | R | void;
```

handler 本身可以是 async。所以"弹审批 → 等用户点 → 按结果放行"完全可行。

现在三级策略：`full` 直接放行 / `partial` 挂起等审批 / 已授权工具直接放行。
超时 60s 按**拒绝**处理（fail-closed）—— 审批的意义是"没人确认就不动"，
超时放行只是延迟，不是控制。

并发用 `Map<id, resolve>` 而不是队列：一个 batch 里可能连发多条命令，
用队列会让第二个请求等的 resolve 错位，症状是"点了允许但放行的是另一条命令"。

### 5. 附件与图片

拖拽 / 粘贴 / 点选文件都能进附件条，路径附在消息末尾让模型自己 `read`。
不直接注入文件内容 —— 每步留痕，且受路径守卫约束。

### 6. MCP 与技能管理

之前 MCP "能用但不可见"（靠 `noExtensions:false` 保留的 ~/.pi 配置）。
现在应用内可列、可增、可删，写回 `agentDir/mcp.json`。

两个保守设计：
- 只改 `mcpServers` 这一个键，其余字段原样保留（用户可能有新版本新增的键）
- 逐项校验而非整体 try：一个 server 写坏不该让整张表消失
- 文件解析失败**拒绝写入**，不静默覆盖用户手写内容

### 7. 打包

`build.files` 之前漏了 `config/models.json` —— 出包会成功，
但装上去一启动就报"找不到 provider 描述"。这种问题只有验产物能发现。

同时修了路径双根问题：`.env.local` 走 `extraResources`（asar 外，可替换凭据），
`config/models.json` 走 `files`（asar 内，随包只读）。
之前两者共用 `app.getAppPath()`，打包后必有一个找不到。

`scripts/verify-package.mjs` 逐项断言运行必需条目在产物里，
而不是只看 dmg 文件存在。

### 8. 自动重试可见化 + 测试

`auto_retry_start/end` 之前只发一条 error 文案。现在有独立 `retry` 事件，
UI 显示"第 N 次重试（X 秒后）+ 原因"。注意 end 事件只有 `{success, attempt, finalError?}`，
**没有 maxAttempts** —— 照抄 start 的字段会显示 "3/undefined"。

新增 `scripts/unit.test.mjs`（node --test，零依赖，17 个用例），
只测"容易写错又不报错"的纯逻辑：前缀识别 / 路径守卫 / 设置深层合并。
不写渲染快照测试（改个 class 就红，噪音大于收益）。

### 9. e2e 自身的两个缺陷

- **污染真实配置**：e2e 会写 settings，用默认 userData 会把用户的
  `conversationId` 改成测试值（实测变成 `resume-test-A`）。
  现在用 `CEREBRO_USER_DATA` 指到临时目录。
- **断言跑错页面**：启动停在首页（`isHome=true`），首页 composer 结构不同，
  直接查 `.composer-input` 必然失败。必须先切到对话页。

### 结果

```
typecheck   0 error（app + electron + preload）
unit        17/17
UI 结构      39 项通过
e2e         历史恢复 ✅ / @ 弹层 ✅ / ! 执行 ✅ / MCP 增删 ✅
```
