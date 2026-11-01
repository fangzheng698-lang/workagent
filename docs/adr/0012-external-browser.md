# ADR-0012 外部浏览器：独立窗口 + 本机 CDP，与内置浏览器分开

- 状态：Accepted
- 日期：2026-11-01
- 决策人：Cerebro 平台团队

## 背景

ADR-0011 的内置浏览器已经能在应用内侧栏里导航、点击、输入、截图。它走的是 `webContents.debugger`，不是外部 Chrome 的调试端口。

用户要的是另一件事：操作应用外面的浏览器。那条路必须用 CDP 连独立进程。Cortex 之前没有这条通道，模型也分不清「侧栏里那个页」和「外面那个窗口」。

## 决策

两套浏览器，两套工具，不共享状态。

| | 内置 `cortex_browser_*` | 外部 `cortex_chrome_*` |
|---|---|---|
| 窗口 | 应用右侧面板，`WebContentsView` | 独立 Chrome/Edge 窗口 |
| 通道 | `webContents.debugger` | `127.0.0.1` DevTools HTTP + WebSocket |
| 登录态 | `persist:cortex-browser` | 专用 profile，或用户自己开的调试端口 |
| 何时用 | 要给用户看操作过程、要面板登录态 | 要真实浏览器指纹、要用户在可见窗口里扫码/过验证码 |
| 密码 | `submit_secret` 审批卡 | 拒绝自动填，用户自己在窗口里输入 |

外部浏览器默认 `launch`：专用 `--user-data-dir`，不挂用户日常 Chrome（抢单例锁，也会污染日常登录态）。`attach` 只连接用户已经用 `--remote-debugging-port` 打开的本机实例，不替用户改启动参数，退出时也不杀那个进程。

安全底线：只连回环地址；导航只许 http/https；`evaluate` 只读；截图有体积上限；`launch` / `attach` / 导航 / 点击 / 输入走审批卡。`CEREBRO_CHROME_TOOLS=0` 整组不注册。

## 后果

- 正面：模型能操作应用外的可见浏览器，且工具名不会和侧栏面板撞车。
- 约束：外部窗口没有语义 ref，定位用 CSS 选择器，比内置浏览器粗。不提供密码填充。不附着未开调试端口的日常 Chrome。
- 退出应用时只关闭 Cortex 自己拉起的窗口。

## 佐证

- `electron/cerebro/browser/external-browser.ts`
- `electron/cerebro/browser/external-browser-schema.ts`
- `electron/cerebro/browser/external-browser-tools.ts`
- `scripts/verify-external-browser.mjs`（`npm run verify:chrome`）
