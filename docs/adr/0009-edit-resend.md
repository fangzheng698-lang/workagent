# ADR-0009 编辑重发复用 branchFromTurn（无独立导航）

- 状态：Accepted
- 日期：2026-10
- 决策人：Cerebro 平台团队

## 背景

消息级操作（复制 / 重新生成 / 分支）已有，缺「编辑用户消息并重发」。若另写一套「编辑 → 新导航」，会与既有的会话树 fork 机制重复，且易破坏 turn tree。

## 决策

- 用户消息 hover 出现「编辑」按钮：`TurnActions` 新增 `onEditResend(turn, entryId)`。
- 点击 → 复用既有 `branchFromTurn(entryId)` 从这一轮 user 块**分叉**（后续轮次折叠成摘要）→ 把原始提问 `setPrompt` 预填进输入框并 `focus()`。
- 用户改写后发送，即「从这一轮重新回答」。
- **护栏**：仅当 `entryIdOf(turn)` 为真才渲染按钮——历史回填块没有 Pi 入口 id，不显示假按钮。

## 后果

- 正面：不另造导航，复用已验证的 fork 机制；turn tree 不被破坏；历史回填块不暴露无效操作。
- 负面 / 约束：依赖 `branchFromTurn` 的语义（分叉后后续轮次成摘要）；若某轮本就没有真实入口 id，编辑不可用（符合预期）。

## 佐证

- 提交 `273d750`（`feat(chat): ② 编辑并重发`）
- `src/TurnView.tsx`（按钮 + 护栏）、`src/pages/ChatPage.tsx`（接线）、`scripts/verify-edit-resend.mjs`（5 项门禁）
