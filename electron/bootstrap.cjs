/**
 * Electron 主进程入口（CommonJS）。
 *
 * ## 为什么入口是 CJS 而业务代码是 ESM
 *
 * Pi SDK 是纯 ESM（`"type": "module"`，只有 `import` 导出），所以主进程业务
 * 必须按 ESM 写。但 Electron 33 内置 Node 20.18，它的 ESM loader 在处理
 * 「`type: module` 项目里的 .js 入口」时有已知缺陷：
 *
 *   TypeError: Cannot read properties of undefined (reading 'exports')
 *   at cjsPreparseModuleExports (node:internal/modules/esm/translators:379)
 *
 * 直接后果是窗口根本打不开（进程启动即崩，连报错窗口都没有）。
 *
 * 解法：入口用 `.cjs`（Node 一定按 CommonJS 解析），再在 `app.whenReady()`
 * 里 **动态 import** ESM 业务模块。这样两侧各用自己稳定的模块系统，
 * 不依赖 Electron 内部的 ESM 互操作实现。
 */
const { app, dialog } = require("electron");
const path = require("node:path");

/**
 * 单实例锁：多开会各自持有 Pi session，容易写坏同一会话目录。
 *
 * 但它依赖 Chromium 的 SingletonLock/Socket，在受限宿主（容器、CI、
 * 嵌套沙箱）里创建失败会直接导致进程退出 —— 表现为"窗口永远不出现"
 * 且只有一行 process_singleton 错误。
 *
 * 所以做成可关闭：真冲突很少见，而"起不来"是致命的。
 */
if (process.env.CEREBRO_ALLOW_MULTI_INSTANCE !== "1") {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    process.exit(0);
  }
}

process.on("uncaughtException", (err) => {
  // 主进程崩了必须让用户看见原因，不能静默退出
  const msg = `Cerebro 主进程异常：\n${err?.stack || err}`;
  console.error(msg);
  try {
    dialog.showErrorBox("Cerebro 启动失败", msg);
  } catch {
    /* 窗口系统还没就绪时忽略 */
  }
});

app.whenReady().then(async () => {
  try {
    /**
     * 编译产物在 dist-electron/，bootstrap.cjs 在 electron/。
     *
     * ⚠️ 打包后这个相对路径**依然正确**，不要"修"它：
     * electron-builder 按项目根保留目录结构，asar 内布局是
     *   app.asar/electron/bootstrap.cjs
     *   app.asar/dist-electron/main.js
     * 所以 __dirname (= app.asar/electron) + "../dist-electron/main.js"
     * 正好落在 app.asar/dist-electron/main.js。
     *
     * 曾经怀疑这里打包后会指到 asar 之外 —— 是错的。
     * 真正让打包版本起不来的是 build.files 漏了 config/models.json。
     */
    const entry = path.join(__dirname, "..", "dist-electron", "main.js");
    await import(entry);
  } catch (e) {
    const msg = `加载主进程模块失败：\n${e?.stack || e}`;
    console.error(msg);
    dialog.showErrorBox("Cerebro 启动失败", msg);
    app.quit();
  }
});
