# ADR-0018：一个宿主进程挂多条会话

日期：2026-11-15
状态：已采纳（修订 ADR-0017 的「每活跃会话一个 utilityProcess」）

## 背景

ADR-0017 用「一条活跃会话一个 Node」换并行。对照 Pi SDK 1.4.0 和四家最新版之后，这个做法不该继续：

- Pi 的 `createAgentSession()` 可以在同一进程创建独立 `AgentSession`。共享的是 codemode worker 池容量（默认 2，满了排队），不是「建一条就 abort 别人」。
- OpenCode 2.3.0（2026-11-13）：一台机器一个后台服务，会话归服务。
- Codex App Server（官方文 2026-02-04，CLI 0.167.0）：一个长期进程，thread manager 为每条 thread 拉起 core session。
- Claude Code 当前文档：worker 都是 session；subagent 在同一 session 内，后台会话由 agent view 管理。
- WorkBuddy / CodeBuddy Code CLI v2.184.0（2026-11-13）：一个 ACP/`--serve` 进程按 `sessionId` 服务多条会话；Agent Teams 默认 in-process。

「每个会话一个 Node」把列表条数和进程数绑在一起。12 条上限只是把这个模型的成本封顶，没有改模型。

## 决策

**整份应用一个 utilityProcess。会话是宿主里的 `PiRuntime`，不是进程。**

- 第一条会话 fork 宿主；之后的 `init` 复用同一进程，按 conversationKey 路由。
- 切走只停这条的事件转发（park → `eventSinkOff`），不 `dispose()`，不 fork 新 Node。后台事件留在这条自己的缓冲里，不进当前画面。
- 超过 64 条活会话时，只 drop 已切走、且 `sessionBusy()===false` 的会话对象。正在看、正在跑、等审批的不拆。RPC 失败当忙。12 会把还在跑的并行会话拆掉，所以不再用它当上限。
- 关应用、换账户、网关配置变更：杀这一个宿主。这是换配置，不是日常发消息。进程自己崩了则按崩溃前的活会话清单重开，历史从磁盘接回，不把每条都标成终止。
- worker 池是进程级共享，和 OpenCode / Codex / WorkBuddy 的服务进程一样。宿主启动时设 `PI_CODEMODE_MAX_WORKERS`，按核数放开、至少 8、至多 32。不再用 SDK 默认 2。满了排队，不把别的会话 abort 掉。
- 两条会话同时改同一个外部目录时，批准只表示允许碰这个目录。git 仓库写进本会话 worktree；不是仓库就写进 `.cortex-overlays/session-<id>`。不写进用户正在看的那棵树。
- 内嵌浏览器按会话分区。切会话只换可见 view，不关别人的标签，cookie 也不共用。
- `pi:prompt` 可以带会话 id，打到停放中的那条。那条还在跑时排队，不抛 `already processing`，也不要求先切过去。
- 一条会话自己的未捕获异常只拆这一条。整份宿主崩溃仍按崩溃前清单重开。
- seatbelt 从宿主回主进程套。宿主进程不自己 apply。

## 取舍

### 得到

- 几十上百条侧栏记录不再对应几十上百个 Node。
- 切会话不再支付一次进程启动。
- 与 OpenCode / Codex / WorkBuddy 的「会话是进程内对象」对齐。

### 付出

- 崩溃域仍是这份宿主。恢复是重开活会话，不是一条会话一个 Node。
- codemode 脚本仍共享一个池。池子按核数放开后，并行会话不再被默认 2 个槽位卡住。这和四家的服务进程模型一致，不靠再拆 Node 假装每条会话一个池。
- seatbelt 仍只能从主进程 apply。宿主经回程把命令交回主进程，不再在 utilityProcess 里静默套不上。

## 落地

- `electron/session-host.ts`：`sessions` Map，`drop` 只拆一条。
- `electron/session-spawn.ts` / `electron/runtime-proxy.ts`：共享进程，回包按 id 过滤。
- `electron/main.ts`：`sharedSessionProc`，`createRuntime` 复用。`pi:prompt` 不再用别的会话的忙态拒绝发送。
