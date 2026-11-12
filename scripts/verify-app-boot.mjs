/**
 * 启动门禁：应用必须**真的画出界面**，不能"进程活着但一片白"。
 *
 * ## 为什么单独一条（2026-11-12 白屏事故）
 *
 * 那天 App 首次渲染抛 `Cannot access 'dedupedConvs' before initialization`
 * —— const 暂时性死区，`tsc --noEmit` 完全看不出来（语法与类型都合法），
 * 只有真跑起来才炸。而现有门禁没有一条会在"页面白着"时变红：
 *
 *   · 业务 E2E 都先 `if (!ready) c.skip(...)`，就绪轮询超时被读成
 *     "环境未就绪"，报告里是**跳过**不是失败；
 *   · verify-ui 跑在浏览器里只断言文案，不关心 React 有没有挂载；
 *   · verify-layout 等 `.recent-scroll .recent-item`，等不到会超时抛错，
 *     但它验的是布局，不是"能不能打开"。
 *
 * 结论：白屏在这个仓库里是可重复交付的绿。这条门禁把它变成红。
 *
 * ## 断言（三条，缺一不可）
 *
 * 1. `#root` 有子元素 —— React 真的挂载了（白屏时这里是空的）
 * 2. 渲染进程零未捕获异常 / 零 console.error（白名单见 IGNORABLE）
 * 3. 画面有可读文本 —— 不是只挂了个空壳（防"挂载了但整体渲染为空"）
 *
 * ## 为什么用真实 Electron 而不是浏览器
 *
 * 无桥接的浏览器里登录门会停在"正在读取账户…"，App 本就不挂载 ——
 * 那样测的就是登录门而不是启动。必须走真实主进程 + preload。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `boot-${Date.now()}`;

/** ELECTRON_RUN_AS_NODE=1 会让 Electron 退化成纯 Node，窗口不创建。必须删。 */
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

/**
 * 已知且无害的报错，不能算失败。
 *
 * 每一条都要写清"为什么无害"—— 白名单是门禁的漏洞来源，
 * 没有理由的不许往里加。
 */
const IGNORABLE = [
  /* 打包态 CSP 提示，Electron 官方在无 CSP 时的常规警告 */
  "Electron Security Warning",
  /* 干净工作区里没有网关配置，运行时的**显式降级**提示，属设计行为 */
  "模型运行时未就绪",
  /* 干净工作区里没有历史会话，读列表返回空的路径会打这条 */
  "还没有会话目录",
];

const ignorable = (text) => IGNORABLE.some((kw) => String(text || "").includes(kw));

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [
    path.resolve("."),
    "--enable-logging",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-dev-shm-usage",
    "--no-sandbox",
  ],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    /** 独立 userData / 工作区：不污染真实设置与记忆 */
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`),
  },
  timeout: 120_000,
});

const errors = [];
try {
  const page = await app.firstWindow();
  /* 先挂监听再加载，否则首屏报错会漏掉（React 首渲染就在这一刻） */
  page.on("pageerror", (err) => {
    const text = err?.message || String(err);
    if (!ignorable(text)) errors.push(`[未捕获异常] ${text}`);
  });
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (ignorable(text)) return;
    const loc = msg.location?.() ?? {};
    const where = loc.url ? ` (${String(loc.url).split("/").pop()}:${loc.lineNumber ?? "?"})` : "";
    errors.push(`[console.error] ${text}${where}`);
  });

  await page.waitForLoadState("domcontentloaded");

  /**
   * ★ 先跳过「凭据向导」，否则干净环境永远停在"连接模型"页，主壳根本
   * 不会挂载 —— 第一版就是在这里假红/假绿的：只看 `#root` 有内容的话，
   * 向导页（独立于 App 主组件）能让带 bug 的版本照样通过。
   *
   * 用产品自己的跳过机制（sessionStorage 标记），与用户点"稍后配置"
   * 完全同一条路径，不碰任何测试专用分支。
   */
  await page.evaluate(() => {
    try {
      sessionStorage.setItem("cortex:setup-skipped", "1");
    } catch {
      /* ignore */
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });

  /* 给 React 首渲染 + 首个 effect 一点时间；报错通常在这一窗口内发生 */
  await page.waitForTimeout(6000);

  /**
   * ★ 关键补强：**先确认已经过了账户/凭据门，再断言主壳存在**。
   *
   * 第一版只断言 `#root` 有内容，结果带 TDZ 的版本照样通过 ——
   * 因为账户门/凭据门是**独立于 App 主组件**的更早一层渲染，
   * App 崩了它照样画得出来（实测显示的是"连接模型"向导页）。
   *
   * 今天的白屏正是 App（含侧栏、主区）整体挂载失败。所以必须断言
   * 主壳的锚点真的在：`.sidebar`（或 `.app-shell`）出现在 DOM 里，
   * 并且侧栏里能看到「新建任务」这一项。缺任何一个都说明主组件没挂上。
   */
  const shell = await page.evaluate(() => {
    const q = (sel) => document.querySelector(sel);
    const nav = q(".sidebar, .app-shell, nav");
    const newTask = Array.from(document.querySelectorAll("button, a, [data-nav]"))
      .some((el) => (el.textContent || "").includes("新建任务"));
    return {
      hasShell: Boolean(nav),
      hasNewTask: newTask,
      bodyText: (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60),
    };
  });

  check("应用主壳已渲染（侧栏/导航存在）", shell.hasShell, shell.hasShell ? "" : `当前页面："${shell.bodyText}"`);
  check("侧栏有「新建任务」入口", shell.hasNewTask, shell.hasNewTask ? "" : `当前页面："${shell.bodyText}"`);

  const state = await page.evaluate(() => {
    const root = document.getElementById("root");
    /* 可见文本：只看主区域，排除 <script> 内容 */
    const visible = (root?.innerText || "").replace(/\s+/g, " ").trim();
    return {
      rootExists: Boolean(root),
      childCount: root ? root.children.length : 0,
      htmlLength: root ? root.innerHTML.length : 0,
      visibleLength: visible.length,
      sample: visible.slice(0, 80),
    };
  });

  check("#root 存在", state.rootExists);
  check("React 已挂载（#root 有子元素）", state.childCount > 0, `children=${state.childCount}`);
  check(
    "画面有可读内容（不是空壳）",
    state.visibleLength > 20,
    `text=${state.visibleLength} 字 · "${state.sample}"`,
  );
  check(
    "渲染进程无未捕获异常 / console.error",
    errors.length === 0,
    errors.length ? `\n    - ${errors.join("\n    - ")}` : "",
  );
} finally {
  await app.close().catch(() => {});
}

console.log(fails === 0 ? "\n✅ 启动门禁通过" : `\n❌ 启动门禁失败：${fails} 项`);
process.exit(fails === 0 ? 0 : 1);
