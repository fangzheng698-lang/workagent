# ADR-0017：会话宿主进程 —— Pi SDK 不进渲染层

日期：2026-11-14
状态：已采纳；「每个活跃会话一个 utilityProcess」由 [ADR-0018](0018-shared-session-host.md) 修订（2026-11-15）

## 背景

> 本节描述 2026-11-14 的当时判断。其中「`createAgentSession` 会 abort 进程里别的脚本」已被 SDK 1.4.0 核对否定，进程数决策已被 ADR-0018 取代。不要按本节把 Cortex 改回「每会话一个 Node」。

用户目标：「100 个会话各跑各的，互不冲突」。改造前的现实是单进程多 runtime：

- Pi SDK 的 codemode worker 池按**进程**共享（`@earendil-works/pi-coding-agent`
  `dist/extensions/codemode/execute.js`：`DEFAULT_MAX_CODEMODE_WORKERS = 2`，
  注释原文 *"Shared across calls and sessions"*）。
- `createAgentSession`（每新建一个 runtime 都要走）会 **abort 掉进程里正在跑的
  codemode 脚本** —— 42e5d91 为此加过 `viewedOnly` 门禁：任何一条会话在执行的
  瞬间，新建另一条只以只读历史呈现，发送被拦。

门禁保护的是真实缺陷，但它把「多会话并行」永远锁死在「同一时刻只能启动一个」。
worker 池的进程级共享是 SDK 行为，在单进程内无法绕开。

## 决策

> **已被 ADR-0018 取代。** 现行决策是整份应用一个 utilityProcess，里面按会话挂多条 PiRuntime。下面保留当时写法，只作历史，不是现行契约。

**每个活跃会话的 PiRuntime 活在自己的 utilityProcess（Node 子进程）里。**

- worker 池随进程天然隔离：A 会话的 codemode 脚本活在 A 的进程里，B 会话
  `createAgentSession` abort 不到它。`viewedOnly` 门禁因此**整体移除**。
- 主进程持有代理（`RuntimeLike`/`RuntimeHost`），对外保持 PiRuntime 的调用形态：
  旧式直调（`runtime.prompt(x)`）由动态转发承载，等价 `runtime.call("prompt", x)`。
- 事件流：宿主 emit → MessagePort → 代理 eventSink → `pushFrom` → renderer。
  只有当前正在看的会话才推给界面（与改造前语义一致）。
- 停放（park）= 宿主进程继续跑、事件不转发；切回时接回同一代理，审批卡原样重放。
- 宿主上限：`MAX_SESSION_HOSTS = 12`（LRU 淘汰空闲宿主；被淘汰的会话下次打开
  重新 init，历史仍在磁盘）。

## 已验证的行为（门禁即契约）

- `verify-session-busy` 9/9：切会话不拆宿主、执行态判定不回退、僵死自救先行。
- `verify-session-isolation` 29/29（真 Electron 窗口）：pi:start 权威忙态、
  执行中会话切回第一帧就是中止按钮、召唤专家开干净新会话且不串历史。

## 取舍

### 得到

- 真并行：任意条会话同时执行，互不 abort、互不阻塞启动。
- 崩溃隔离：一条会话的宿主崩溃不影响其它会话与主进程（onClose 清场 + 界面提示）。
- `viewedOnly` 门禁删除，「等别人执行完才能用」的产品级限制消失。

### 付出

- **内存**：每宿主一个 Node 进程（~100MB 级）。LRU 上限 12 条兜底。
- **IPC 序列化**：所有 runtime 调用 JSON 过进程边界；大返回值（trajectory、
  snapshot）走一次结构化克隆。测量后可接受，未做优化。
- **同步状态读变成异步**：`anyRuntimeBusy/anyRuntimeExecuting` 改 async RPC。
  调用点（pi:start、pi:prompt）本来就是 async，无新增竞态。
- **沙箱通道受限**：seatbelt 只能从 Electron 主进程 apply（Chromium 沙箱内的
  utilityProcess 不行，见 `core/seatbelt-exec.ts` 头注）。宿主内 bash 走 docker /
  off 通道；seatbelt 请求需要回传主进程执行（当前按 mode=off/docker 路径运行，
  seatbelt 用户暂应单进程模式 —— 已知限制，不是本 ADR 的阻塞项）。

## 主进程 / 宿主职责切分

| 关注点 | 归属 | 理由 |
|---|---|---|
| BrowserHost（内嵌浏览器） | 主进程单例 | 需要 BrowserWindow；宿主经 RPC 使用（暂未迁移，浏览器工具 flag 关闭时可全量回退） |
| seatbelt / sandbox-exec | 主进程 | 父进程决定成败（头注） |
| PiRuntime / SDK / worker 池 | 宿主 | 隔离目标本体 |
| 审批卡 / 事件转发 / park 登记 | 主进程 | renderer 只信主进程 |

## 环境变量继承

宿主 `bootstrapPaths` 注入 `CEREBRO_USER_DATA` / `CEREBRO_APP_ROOT`；
`pi-runtime.ts` 对 `app.*` 的调用在 utilityProcess 内走 catch 回落
（`process.cwd()` / 环境变量），已验证 start() 在宿主内成功。

## 失败模式

- 宿主崩溃：代理 `proc.on("exit")` flush 未回包请求 + onClose 清场；
  正在看的会话收到一条 error 事件（「会话宿主进程异常退出」）。
- 宿主挂起：沿用 3 分钟无事件心跳的 `abortIfStale`（在宿主内判定），
  网关重建门禁先自救再判忙。
- 调用超时：12h 上限（长任务 prompt 无天然回包点，靠事件收尾）。
