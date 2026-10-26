# ADR-0006 展示密度三档（默认 fully-folded）

- 状态：Accepted
- 日期：2026-10
- 决策人：Cerebro 平台团队

## 背景

长对话里，工具调用、命令、推理过程会淹没真正的人话。pi-desktop 用 `transcriptDisplayMode` 三档让用户按需收窄信息密度。Cortex 缺这个，默认把所有过程平铺。

## 决策

- `TranscriptDensity` 三档：`flat`（不聚合）/ `command-first`（命令脱离外层、置顶）/ `fully-folded`（聚合 `edit`+`write` 等编辑类工具，过程折叠）。
- **默认 `DEFAULT_DENSITY = "fully-folded"`**（长任务下最易扫读）。
- `normalizeDensity` 对脏值 / 旧版本遗留值回退默认，**不崩**。
- `planDensityGroups` 保证各档输出顺序 == 输入顺序（聚合不改变先后）。
- `showThinking` 独立开关（默认开）：关掉连「已完成推理行」都不渲染。
- 落盘 `settings.ui.density`，`usePiRuntime` 持久化 + 脏值归一；`SettingsPage` 有切换 UI。

## 后果

- 正面：默认清爽；按需展开；旧值不崩。
- 负面 / 约束：三档行为要在 `TurnView` 渲染路径里真实消费（不能只存不用）；模式门禁曾因新增第 4 种 WorkMode（goal）没同步而红——模式枚举变更要同步所有相关门禁。

## 佐证

- 提交 `5a2af84`（`消息级操作 + 展示密度三档`）、门禁 `afee360`
- `src/density.ts`（三档逻辑 + `DENSITY_META`）、`src/TurnView.tsx`（消费）、`src/pages/SettingsPage.tsx`（切换 UI）
