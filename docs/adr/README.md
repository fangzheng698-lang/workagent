# 架构决策记录（ADR）

> 本目录记录 Cortex 项目中**已采纳且具持久性**的架构决策。
> 与 `docs/project/BOARD.md`（记进度）互补：ADR 记「我们决定怎么做、为什么」，看板记「做到哪了」。

## 格式

每篇 ADR 一个文件，命名 `NNNN-<slug>.md`，含以下小节：

- **状态**：`Accepted` / `Proposed` / `Deprecated` / `Superseded by ADR-00XX`
- **日期**
- **背景**：是什么约束 / 痛点促使我们做决策
- **决策**：我们决定怎么做
- **后果**：正面收益 + 负面约束 / 取舍
- **佐证**：落地的提交哈希或源码路径（便于追溯）

## 索引

| ADR | 标题 | 状态 |
|---|---|---|
| [0001](./0001-process-boundary.md) | 进程边界：SDK 只在主进程，Renderer 经 preload 窄桥 | Accepted |
| [0002](./0002-build-dist2.md) | 构建产物输出到 `dist2` + 良性「失败」 | Accepted |
| [0003](./0003-verify-gates.md) | 门禁即契约：verify 脚本 + esbuild 实跑 + 源码级接线断言 | Accepted |
| [0004](./0004-commit-hygiene.md) | 提交卫生与多会话隔离 | Accepted |
| [0005](./0005-autonomy-policy.md) | 会话自治度策略层（Allow / Ask / Deny）+ fail-closed | Accepted |
| [0006](./0006-transcript-density.md) | 展示密度三档（默认 fully-folded） | Accepted |
| [0007](./0007-session-meta.md) | 会话整理：纯客户端元数据 + 归档非删除 | Accepted |
| [0008](./0008-answer-queue.md) | 回答队列：有界 + 三道闸 | Accepted |
| [0009](./0009-edit-resend.md) | 编辑重发复用 branchFromTurn（无独立导航） | Accepted |
| [0010](./0010-context-compaction.md) | 上下文压缩：跟随模型窗口 + 摘要带指令 + 自动重读 | Accepted |
| [0013](./0013-proof-carrying-agent.md) | Cortex 差异化路线：可交出的信任（Proof-carrying Agent） | Proposed |
| [0011](./0011-embedded-browser.md) | 内置浏览器：应用内 WebContentsView，进程内 CDP | Proposed |
| [0012](./0012-external-browser.md) | 外部浏览器：独立窗口 + 本机 CDP，与内置浏览器分开 | Accepted |
| [0014](./0014-inspect-route-not-implemented.md) | 出网 `inspect` 路由：明确不实现（保留结构，拒绝执行） | Accepted |
| [0015](./0015-plugin-api-p2.md) | 插件 API P2：进程内插件（受治理，治理链在插件之外） | Proposed |
| [0016](./0016-user-identity.md) | 用户身份：本机账户为主、云账号可选；BYOK 不上云 | Proposed |
| [0017](./0017-session-process-isolation.md) | 会话宿主：utilityProcess 隔离 Pi SDK（进程模型由 0018 修订） | Accepted |
| [0018](./0018-shared-session-host.md) | 一个宿主进程挂多条会话，切走不 fork Node | Accepted |

## 新增一篇 ADR

1. 取下一个 `NNNN`（当前最大 +1），文件名 `NNNN-<slug>.md`。
2. 复制本文件「格式」小节作为骨架，填状态 / 日期 / 背景 / 决策 / 后果 / 佐证。
3. 在上方「索引」表追加一行。
4. 提交时连同功能代码一起，或单独 `docs: 新增 ADR-00NN <标题>`。

> 原则：ADR 记录**可逆成本高**或**影响多个文件**的决策。纯局部实现细节不值得写 ADR —— 让它留在代码与模块门禁里。
| [0017](0017-session-process-isolation.md) | 会话级进程隔离：每活跃会话一个 utilityProcess，viewedOnly 门禁移除 | 2026-11-14 |
