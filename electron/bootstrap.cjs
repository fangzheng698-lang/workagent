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
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

/**
 * stdout / stderr 的写失败守卫（EPIPE）。
 *
 * 症状（2026-10-27 实测）：被别的进程用**管道**拉起时 —— Playwright、
 * CI、父 shell 都算 —— 对方一退出，fd 1 的读端就关了。此后主进程任何
 * console.log 都会 EPIPE。
 *
 * ⚠️ 关键在于它**不是同步 throw**：Node 把写失败作为异步 'error' 事件
 * 发给 process.stdout 流对象，所以调用点的 try/catch 完全兜不住
 * （electron/main.ts 里 `pi:start` 的 try/catch 就是这么被穿透的），
 * 一路冒泡到下面的 uncaughtException，用户看到的是误导性的
 * 「Cerebro 启动失败」。
 *
 * 诊断日志写不出去顶多是看不到日志，不该让主进程崩。这里显式吃掉。
 * 注意要在最前面装：任何时候的写失败都可能先于业务代码到达。
 */
const swallowStdioError = (stream) => {
  stream?.on?.("error", () => {
    /* 管道断了/流已销毁都属预期内的宿主环境，不做处理 */
  });
};
swallowStdioError(process.stdout);
swallowStdioError(process.stderr);

/**
 * `CEREBRO_LOG_FILE`：把主进程日志同时写进一个文件。
 *
 * 为什么需要它：上面的守卫修好的是"不崩"，但管道断掉之后日志就是
 * **静默丢失** —— 排查问题时一个字都看不到。偏偏被 Playwright / CI /
 * 父 shell 拉起的实例都逃不开这个处境，而这些正是最需要留证件的场景。
 *
 * 做法是在 stdout/stderr 的 write 上做 tee，而不是改各处 console.log：
 * 主进程日志散在多个模块里，逐个改既漏又脆弱；tee 一次覆盖全部，
 * 连 Node 自己写的东西（deprecation warning 等）也留得住。
 *
 * tee 用**追加**语义：同一次运行的重复启动不会把上一次的日志截掉。
 * 写文件失败只警告一次并放弃 tee，绝不因为它挡住应用启动。
 */
const teeStdioToFile = (file) => {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    /* 目录建不出来时 createWriteStream 会再报一次，统一由 sink 的 error 兜 */
  }
  const sink = fs.createWriteStream(file, { flags: "a" });
  let broken = false;
  sink.on("error", () => {
    if (broken) return;
    broken = true;
    /* 磁盘满 / 目录只读：只提示一次，之后不再往这个文件写 */
    try {
      process.stderr.write(`[cerebro] 日志文件写入失败，已停止落盘：${file}\n`);
    } catch {
      /* 连 stderr 也写不出去，那就确实没有输出渠道了 */
    }
  });

  const tee = (stream) => {
    const orig = stream.write.bind(stream);
    stream.write = (chunk, encoding, cb) => {
      if (!broken) {
        try {
          sink.write(chunk);
        } catch {
          /* 交给 sink 的 error 处理器，这里只保证不往外抛 */
        }
      }
      return orig(chunk, encoding, cb);
    };
  };
  tee(process.stdout);
  tee(process.stderr);
  return sink;
};

/** 绝对化：Playwright / CI 常从别处拉起，相对路径会落到意料之外的位置。 */
const logFile = process.env.CEREBRO_LOG_FILE
  ? path.resolve(process.env.CEREBRO_LOG_FILE)
  : null;
const logSink = logFile ? teeStdioToFile(logFile) : null;
if (logSink) {
  try {
    process.stdout.write(
      `\n===== Cortex 主进程启动 ${new Date().toISOString()} · pid ${process.pid} =====\n` +
      `[cerebro] 日志落盘：${logFile}\n`,
    );
  } catch {
    /* 启动横幅写不出去不影响后续 */
  }
}

/**
 * Dock 图标必须在窗口出现之前设。
 *
 * 开发态跑的是 node_modules 里的 Electron.app，它自带原子图标。
 * 不调用 dock.setIcon 的话，Dock 永远显示那颗原子，build/icon.png
 * 换多少次都不会出现。打包版靠 icon.icns，这条开发路径不走打包。
 */
try {
  if (process.platform === "darwin" && app.dock) {
    app.dock.setIcon(path.join(__dirname, "..", "build", "icon.png"));
  }
  // 开发态二进制是 Electron.app，不改名的话 Dock 悬停永远写 Electron。
  // 工程名 cortex、界面品牌 cortex、运行时 Cortex 都不动。
  // 应用名（Dock / 菜单栏 / 打包 .app）才是「聆析」。
  // userData 必须钉回 cortex：setName 会把配置目录改成「聆析」，
  // 会话和设置会看起来像丢了。
  app.setPath(
    "userData",
    process.env.CEREBRO_USER_DATA
      ? path.resolve(process.env.CEREBRO_USER_DATA)
      : path.join(app.getPath("appData"), "cortex"),
  );
  app.setName("聆析");
} catch {
  /* 图标或显示名设不上不应挡住启动 */
}

/**
 * 单实例锁：多开会各自持有 Pi session，容易写坏同一会话目录。
 *
 * 但它依赖 Chromium 的 SingletonLock/Socket，在受限宿主（容器、CI、
 * 嵌套沙箱）里创建失败会直接导致进程退出 —— 表现为"窗口永远不出现"
 * 且只有一行 process_singleton 错误。
 *
 * 所以做成可关闭：真冲突很少见，而"起不来"是致命的。
 */
if (process.env.CEREBRO_ALLOW_MULTI_INSTANCE !== "1" && !app.requestSingleInstanceLock()) {
  /**
   * ★ 不能静默退出（2026-11-12 实测代价：排查白屏多花两小时）。
   *
   * 原来是 `app.quit(); process.exit(0)` —— 双击图标毫无反应、终端零输出，
   * 用户以为"应用坏了"，而真实原因是**上一个实例僵死但仍持有
   * SingletonLock**（用户看到的白窗口就是它）。没有任何线索指向这一点。
   *
   * 现在两条线索都留：
   *   · stderr 一行（从终端启动时直接可见）
   *   · 系统弹窗（双击启动时报出锁的持有者，含路径与建议）
   * 弹窗是异步的，必须先等它再做退出动作，否则窗口来不及显示。
   */
  const lockDir = app.getPath("userData");
  const msg =
    "聆析已经在运行了。\n\n" +
    `如果屏幕上没有窗口，说明上一个实例卡住了 —— 它占着单实例锁：\n${lockDir}/SingletonLock\n\n` +
    "解决办法：在「活动监视器」里结束名为 Electron / 聆析 的进程，然后重新打开。";
  console.error(`[cerebro] 单实例锁被占用（${lockDir}/SingletonLock），本次启动放弃。`);
  try {
    dialog.showErrorBox("聆析已在运行", msg);
  } catch {
    /* 无窗口系统时忽略，stderr 已经输出过 */
  }
  app.quit();
  /* 给错误框一点显示时间；直接 exit 用户什么都看不到 */
  setTimeout(() => process.exit(0), 300);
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

/**
 * 桌面「聆析 App」启动时对齐源码目录的产物。
 *
 * 这个 .app 的 Resources/app 是仓库产物的拷贝，不是链接。
 * 只在仓库里 build，双击打开的仍是上次拷进去的旧代码。
 * 这里在加载主进程之前，把仓库的 dist2 / dist-electron 换进来。
 *
 * 只对桌面这份开发包生效：正式包的代码在 app.asar 里，
 * __dirname 含 app.asar，写不进去，直接跳过。
 * 仓库不在、或产物还没编出来，也跳过，继续用包里现有的。
 */
function syncFromRepo() {
  if (__dirname.includes("app.asar")) return;
  const repo = process.env.CORTEX_REPO || path.join(require("os").homedir(), "Desktop", "cortex");
  const appRoot = path.join(__dirname, "..");
  for (const name of ["dist2", "dist-electron"]) {
    const src = path.join(repo, name);
    const dst = path.join(appRoot, name);
    if (!fs.existsSync(path.join(src, name === "dist2" ? "index.html" : "main.js"))) continue;
    if (path.resolve(src) === path.resolve(dst)) continue;
    const staging = `${dst}.incoming`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.cpSync(src, staging, { recursive: true });
    fs.rmSync(dst, { recursive: true, force: true });
    fs.renameSync(staging, dst);
    console.log(`[cerebro] 已从源码目录换入 ${name}`);
  }
}

app.whenReady().then(async () => {
  try {
    try {
      syncFromRepo();
    } catch (e) {
      /* 对齐失败不该让窗口打不开。包里还有上一份能跑的产物。 */
      console.error(`[cerebro] 对齐源码目录失败，继续用包里的产物：${e?.message || e}`);
    }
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
     *
     * Windows 不能把绝对路径直接交给 import()。
     * `C:\...\main.js` 会被 ESM loader 当成协议 `c:`，报
     * ERR_UNSUPPORTED_ESM_URL_SCHEME。必须先转成 file:// URL。
     * macOS 的 `/` 开头路径碰巧能过，所以开发机上看不到这个错。
     */
    const entry = path.join(__dirname, "..", "dist-electron", "main.js");
    await import(pathToFileURL(entry).href);
  } catch (e) {
    const msg = `加载主进程模块失败：\n${e?.stack || e}`;
    console.error(msg);
    dialog.showErrorBox("Cerebro 启动失败", msg);
    app.quit();
  }
});
