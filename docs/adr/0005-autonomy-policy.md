# ADR-0005 会话自治度策略层（Allow / Ask / Deny）+ fail-closed

- 状态：Accepted
- 日期：2026-10
- 决策人：Cerebro 平台团队

## 背景

模型自主执行工具存在风险分级：读文件相对安全，写 / 执行 / 出网风险递增。需要一套**可配置、默认安全**的自治度策略，且后端必须「无人确认就不动」。

## 决策

- 风险分类 `RiskClass`：`read` / `write` / `exec` / `external` / `unknown`。
- 权限级别 `PermissionLevel`：`allow` / `ask` / `deny`。
- 后端 `classifyTool` + `decideGate` **fail-closed**（无租户 / 会话即拒绝；超时按拒绝）。
- 前端加策略层 `src/permission.ts`：`AUTONOMY_PRESETS`（full / partial / none）+ `SessionPolicy`，`policyLevel` 求最终级别。
- 关键规则：**`unknown` 永远 `ask`**；**`external` 永不自动 `allow`**（即便存储被篡改，出网标记优先级高于工具名）。

## 后果

- 正面：自治度可逐会话配置；默认安全；外部出网永不静默放行。
- 负面 / 约束：策略与后端分类必须保持一致，分类错配会要么过严要么过松；preset 与自定义策略的相等判断要小心（测试里 tweaked 策略若恰好等于某 preset 会误判）。

## 佐证

- 提交 `1bf6d64`（`feat(chat): 会话自治度策略层`）
- `src/permission.ts` + `scripts/verify-permission.mjs`（23 项门禁）
