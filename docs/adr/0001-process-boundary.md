# ADR-0001 进程边界：SDK 只在主进程，Renderer 经 preload 窄桥

- 状态：Accepted
- 日期：2026-10（项目立项同期）
- 决策人：Cerebro 平台团队

## 背景

Pi AgentSession SDK 是 Node-only，依赖 `fs`、子进程、`shell`、凭据。若把它放进 Renderer（开 `nodeIntegration`），所有进程隔离假设失效——凭据与文件系统直接暴露给网页上下文，Cerebro 治理层等于白做。

## 决策

- 渲染层 `src/`（React）只通过 `electron/preload.ts` 编译出的 `window.cerebro` **窄接口**与主进程通信，看不到 session / SDK / fs。
- 主进程 `electron/`（Node）持有 Pi SDK、注入 Cerebro 扩展、做审批与路径守卫。
- 事件流方向：Pi `onEvent` → 主进程归一化 → Renderer 收「已归一化事件」。

## 后果

- 正面：隔离边界清晰，凭据不出主进程，治理层（路径守卫 / 审批 / 自治度）有单一落点。
- 负面 / 约束：
  - preload 必须是 CJS（`type: module` 下 `.js` 被当 ESM，preload 只支持 CJS）。构建后须 `fix-preload.mjs` 改名为 `preload.cjs`，漏跑会**静默失效**（窗口能开但 bridge 停在上版本）。
  - `tsconfig.electron.json` 的 `rootDir: "electron"`，主进程代码**不能从 `src/` import**。

## 佐证

- `docs/architecture.md` §一 / §二
- `electron/preload.ts`、`electron/main.ts`、`src/bridge.ts`
