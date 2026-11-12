# 项目看板（Project Board）

> 跟踪 Cortex 已落地 / 进行中 / 待办的工作。与 `docs/adr/` 互补：ADR 记「决策」，本看板记「进度」。
> **更新规则**：功能合并到 `main` 即移到「已落地（未发布）」；发布打 tag 后移「已发布」。
> 差距分析基准见 `docs/对话前端差距分析-2026-10-25.md`。

## 已落地（main，未发布）

> 当前 `package.json` 版本 `0.1.0`，**无 release tag**，故所有 main 上的功能都尚未发布。见 `unreleased.md`。

### 对话前端（对标 pi-desktop）

| 功能 | 提交 | 门禁 |
|---|---|---|
| 目标模式 Goal（定验收标准，路径自选） | `e8e63e9` | — |
| 会话自治度策略层 Allow/Ask/Deny | `1bf6d64` | `verify-permission` |
| 会话整理 固定/归档（纯客户端元数据） | `283435c` | `verify-session-meta` |
| 展示密度三档 + thinking 开关 | `5a2af84` | `verify-density` |
| 流式标记 calm 状态点（去旋转 + reduced-motion） | `f4c1adc` | `verify-streaming-marker` |
| 内容宽度可拖拽 + 最小宽度预留 | `096d254` | `verify-content-width` |
| 会话内搜索 + 定位 | `src/search.ts` | `verify-search` |
| 计划 → 可勾选清单 dock | `src/plan-steps.ts` | `verify-plan-steps` |
| 编辑重发（补全消息级操作最后一项） | `273d750` | `verify-edit-resend` |
| 回答队列（有界 + 三道闸） | `be07182` | `verify-queue` |
| 草稿持久化（按会话） | `src/draft.ts` | `verify-draft` |
| 输入历史 ↑/↓ | `src/input-history.ts` | `verify-input-history` |
| 改动视图 diff + Markdown URL 白名单 | `f00e0e8` | — |
| 计划清单 + 粘贴图片落盘 + 输入历史 | `374669c` | — |

### 上下文与记忆

| 功能 | 提交 | 门禁 |
|---|---|---|
| 压缩阈值 / 重读预算跟随模型窗口 | `53f3497` | `verify-ctxbudget` / `verify-ctxpayoff` |
| 压缩摘要带指令 | `d1e28b0` | `verify-compactinstr` / `verify-compactrecall` |
| 压缩后自动重读关键文件 | `a6c4a0c` | — |
| 压缩净收益度量 | `1ae60a5` | — |
| 记忆带时间戳（断言可能过期） | `f5f3f0d` | `verify-memfreshness` |
| 过期事实逐条确认（不批量清理） | `48f4878` | `verify-memcuration` |
| 记忆注入字节预算（修残句注入） | `8c719a0` | `verify-membudget` |
| 记忆域名 / 技能域名治理 | — | `verify-memdomains` / `verify-skilldomains` |

### 安全与沙箱

| 功能 | 提交 | 门禁 |
|---|---|---|
| 域名级出网裁决（LocalProxy 那一半） | `88ebe9b` | `verify-egress` |
| per-op 文件授权 + 进程策略（环境裁剪） | `3cf90b5` | `verify-sandbox` / `verify-sandbox-mounts` |
| 安全中心 UI / 审批结果不占屏 | `d99d7d4` | `verify-security-center` / `verify-security-ui` / `verify-security-e2e` |

### 其它能力

| 功能 | 提交 | 门禁 |
|---|---|---|
| 多 Agent（agent-core / runner / progress） | — | `verify-agents` / `verify-agent-runner` / `verify-agent-progress` / `verify-multi-agent-e2e` |
| 技能标准 / 技能域名 / 技能用量 | — | `verify-skill-standard` / `verify-skill-domains` / `verify-skill-usage` / `verify-skill-usage-agg` |
| 轨迹 / 事件链（含 live） | — | `verify-trajectory` / `verify-event-chain` / `verify-live-chain` |
| 连续对话 / 改名 / 布局 | — | `verify-continuity` / `verify-rename` / `verify-layout` |
| 后台任务 | — | `verify-background-tasks` / `verify-bg-ui` |
| 路径审批 / 外部路径 | — | `verify-path-approval` / `verify-external-path` |
| 外部浏览器（独立窗口 + 本机 CDP，与内置浏览器分开） | — | `verify-external-browser` |

### 产品化下限（2026-11-12 补齐）

| 功能 | 说明 | 门禁 |
|---|---|---|
| 首次运行凭据向导 | 无可用模型时整页引导，先测后存，缺项点名；账户门→凭据门串联 | `verify-credsetup` |
| 暗色模式三档 | auto/light/dark；令牌化 1273 处色值（541 色 → 13 令牌） | `verify-theme` / `verify-themevisual` |
| 压缩阈值可配置 | 四档 0/70/80/90；同一值下发 SDK 层与 L2，消除隐形第二触发点 | `verify-compact-pct` |
| 动效降级总闸 | 全局 `animation/transition-duration` 压制 + spinner 白名单放慢 | `verify-reducedmotion` |

## 进行中 / 待办

- **国际化（i18n）**
- **长对话虚拟化**（渲染性能）
- **数学公式渲染**
- **模型凭据可用**：`~/.pi/agent/auth.json` 为空 `{}` —— `docs/architecture.md` §七 标注为「当前唯一硬阻塞」，其余都能跑，只有发消息会失败
- **bash 接入 sandbox gRPC + 统一宿主 / 容器挂载**（跨租户隔离最后一块）
- **工具级审批异步 hook**（目前仅 UI 预审批）
- **trace 上报到 Cerebro `tool_executions`**
- **项目管理侧（本批新增）**：ADR 体系、AGENTS.md、看板 —— 已落地，待持续维护

## 已搁置

- （暂无明确搁置项；如某方向长期无进展，移到此处并注明原因）

## 看板维护约定

- 每合并一个功能：更新对应行 + 提交哈希（7 位）+ 门禁名。
- 门禁名取自 `package.json` 的 `verify:*` / `gate`，便于 `npm run gate` 一键复跑。
- 「未发布」是常态（无 release tag）；发布打 tag 后，把 `unreleased.md` 内容迁到发布说明并清空。
- 决策变更：若某 ADR 被推翻，在 ADR 文件标 `Superseded by ADR-00XX`，并在本看板对应行注明。
