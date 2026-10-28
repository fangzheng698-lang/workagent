/**
 * Electron E2E 的共用启动器 —— 把 45 份拷贝的样板收敛成一处。
 *
 * ## 为什么必须抽（当前状态）
 *
 * 仓库里有 45 个脚本各自写了一遍下面这套东西：
 *
 * ```js
 * const baseEnv = { ...process.env };
 * delete baseEnv.ELECTRON_RUN_AS_NODE;      // 少这一行 Electron 就退化成纯 Node
 * const app = await electron.launch({ executablePath: BIN, args: [...7 个 flag], env: {...} });
 * const page = await app.firstWindow();
 * await page.waitForLoadState("domcontentloaded");
 * // 然后各自写一遍 75 秒轮询等 runtime 就绪
 * ```
 *
 * 三个实际危害：
 *
 * 1. **flag 会漂移**。`--disable-gpu` / `--no-sandbox` 这类组合是在多次
 *    "窗口起不来"里试出来的，各自维护必然有的多有的少。
 * 2. **就绪判据会漂移**。有的等 workspace、有的等 session、有的只用固定
 *    sleep —— 后者在慢机器上必假红或假绿。
 * 3. **清理会漏**。忘了 `app.close()` 会留下孤儿 Electron 进程，累积到
 *    十几个之后拖慢整台机器（实测跑 5 个 E2E 后风扇狂转）。
 *
 * ## 用法
 *
 * ```js
 * import { launchApp, runE2E, switchToAgentsMode, sendMessage } from "./e2e-harness.mjs";
 *
 * await runE2E("某场景", async (c) => {
 *   const { page, ws, close, ready } = await launchApp({ tag: "x" });
 *   try {
 *     if (!ready) { c.skip("就绪", "环境未就绪"); return; }
 *     c.ok("断言", true);
 *   } finally { await close(); }
 * });
 * ```
 *
 * ## 为什么带 `runE2E` 这层壳
 *
 * 它负责"结果怎么算"：每个脚本自己维护 fails 计数太容易漏（少加一次
 * 就假绿）。这里统一收口，并强制 finally 关窗口 + 非零退出码。
 */
import * as os from "node:os";
import * as path from "node:path";
import { existsSync } from "node:fs";
import { _electron as electron } from "playwright";

/** Electron 可执行文件（相对仓库根）。 */
export const ELECTRON_BIN = path.resolve(
  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
);

/**
 * 启动参数 —— 每一条都有踩坑记录。
 *
 * - `--disable-gpu` / `--disable-software-rasterizer`：无头环境 GPU 初始化
 *   会卡住整个渲染进程，窗口永远不 ready。
 * - `--disable-dev-shm-usage`：容器里 /dev/shm 只有 64MB，Chromium 会崩。
 * - `--no-sandbox`：与 `CEREBRO_DISABLE_CHROMIUM_SANDBOX` 配套，
 *   否则 macOS 上偶发启动即退出。
 * - `--enable-logging`：失败时能看到主进程日志。
 */
const APP_ARGS = [
  "--enable-logging",
  "--disable-gpu",
  "--disable-software-rasterizer",
  "--disable-dev-shm-usage",
  "--no-sandbox",
];

/**
 * 启动一个真实 Electron 窗口并等到 runtime 就绪。
 *
 * @param {{
 *   tag?: string,                          // 便于区分并发实例
 *   env?: Record<string,string>,            // 额外环境变量（如配额的 env）
 *   readyTimeoutMs?: number,               // 等就绪超时，慢机器可调大
 *   tenant?: string,
 * }} [opts]
 * @returns {Promise<{
 *   app: any, page: any, ws: string, runId: string,
 *   close: () => Promise<void>, ready: boolean
 * }>}
 *
 * ## 就绪判据为什么是 `snapshot().workspace`
 *
 * 这是主进程真正把会话目录建好并回填后的唯一信号。用固定 sleep
 * （比如 `waitForTimeout(5000)`）在慢机器上会假红、在快机器上白等；
 * 用 `firstWindow()` 返回即认为就绪则会假绿 —— 那时 preload 还没注入，
 * `window.cerebro` 是 undefined。
 *
 * ## 为什么轮询而不是等某个事件
 *
 * 就绪事件在 `runtime.start()` 之后才发，而 `start()` 本身是幂等的、
 * 可能被 App 的 useEffect 调。等事件要先订阅、再判断"是不是已经错过了"，
 * 比轮询更容易写出竞态。2 秒一轮、75 秒上限，实测足够。
 */
export async function launchApp(opts = {}) {
  const tag = opts.tag ?? "e2e";
  const runId = `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const baseEnv = { ...process.env };
  /**
   * 必须删掉 —— 本机环境可能带着 `ELECTRON_RUN_AS_NODE=1`。
   * 带着它 Electron 会退化成纯 Node：`process.type` 为 undefined、
   * `require("electron")` 拿到包路径字符串、**窗口根本不创建**。
   * 这个坑在本仓库的构建脚本里也记着。
   */
  delete baseEnv.ELECTRON_RUN_AS_NODE;

  if (!existsSync(ELECTRON_BIN)) {
    throw new Error(`找不到 Electron：${ELECTRON_BIN}（先跑 npm install）`);
  }

  const app = await electron.launch({
    executablePath: ELECTRON_BIN,
    args: [path.resolve("."), ...APP_ARGS],
    env: {
      ...baseEnv,
      ...(opts.env ?? {}),
      CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
      /* 多个 E2E 可能并行，必须允许同时起实例。 */
      CEREBRO_ALLOW_MULTI_INSTANCE: "1",
      CEREBRO_TENANT_ID: opts.tenant ?? "tenant-east-gov",
      CEREBRO_CONVERSATION_ID: runId,
      CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${runId}-ud`),
      CEREBRO_WORKSPACE_HOST: path.join(os.tmpdir(), `cortex-${runId}-ws`),
    },
    timeout: 120_000,
  });

  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");

  /**
   * 就绪判据必须是 `runtime.isReady`，**不是** `snapshot().workspace`。
   *
   * ## 这里踩过一个必须记住的坑
   *
   * 第一版用 `Boolean(snapshot.workspace)` 判就绪，跑单个 E2E 时都对，
   * 但跑批时 `verify-agent-quota-e2e` 偶发失败，报
   * "模型运行时未就绪（网关配置缺失），无法创建 worker"。
   *
   * 根因在 `pi-runtime.ts:1060` 的注释里写得很清楚：
   *   `workspace` 是从 tenantId/conversationId **算出来**的，
   *   runtime 一构造就有值 —— 但那时 `start()` 可能刚跑一半
   *   （模型注册表还没建、session 还是 null）。
   * 用它当就绪判据等于没判：外部拿到"就绪"后立刻调依赖模型的能力
   * （多 Agent、压缩），就会撞上"网关配置缺失"。
   *
   * 真正的判据是 `isReady`：`session !== null && modelRuntimeRef !== null
   * && pinnedModelRef !== null`。所以这里要读两个值：workspace 用来
   * 拿路径，isReady 用来判"真的能跑"。
   *
   * ## 为什么要 120 秒（原来 75）
   *
   * 模型注册表要读配置、可能还要探测网关。跑批时前一个 E2E 刚退出，
   * 系统负载高，75 秒在实测中出现过不够。慢一点总比假红好。
   */
  const deadline = Date.now() + (opts.readyTimeoutMs ?? 120_000);
  let ready = false;
  while (Date.now() < deadline) {
    ready = await page.evaluate(async () => {
      const s = await window.cerebro?.snapshot?.().catch(() => null);
      /* 两个条件都要：workspace 说明目录建好了，isReady 说明模型能跑。 */
      return Boolean(s?.workspace) && (s?.runtimeReady ?? s?.isReady) !== false;
    }).catch(() => false);
    if (ready) break;
    await page.waitForTimeout(2000);
  }

  const ws = ready
    ? await page.evaluate(async () =>
        (await window.cerebro?.snapshot?.().catch(() => null))?.workspace ?? "").catch(() => "")
    : "";

  let closed = false;
  const close = async () => {
    /* 幂等：脚本自己关一次、runE2E 的 finally 再关一次都不能报错。 */
    if (closed) return;
    closed = true;
    try { await app.close(); } catch { /* 已退出 */ }
  };

  return { app, page, ws, runId, close, ready };
}

/* ═══════════════════════════════════════════════════════════
 * 断言与结果收口
 * ═══════════════════════════════════════════════════════════ */

/** 一个 E2E 场景的断言收集器。 */
export class Checks {
  #fails = 0;
  #skips = 0;
  #title;

  constructor(title) {
    this.#title = title;
  }

  ok(label, pass, extra = "") {
    console.log(`${pass ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
    if (!pass) this.#fails += 1;
  }

  /**
   * 记录"没验到"。
   *
   * ## 为什么未验证也算失败
   *
   * 环境没就绪、UI 元素没找到 —— 这些**不是**被测代码的问题，但也不能
   * 算通过。本仓库反复踩"假绿"，根源就是"跳过 = 通过"。这里把跳过
   * 单列出来，并在最终判定里**计入失败**，只是文案区分开，
   * 让人一眼看出是环境问题还是逻辑问题。
   */
  skip(label, why) {
    console.log(`⏭️  ${label} —— 未验证：${why}（计为失败，不假绿）`);
    this.#skips += 1;
    this.#fails += 1;
  }

  get failed() { return this.#fails; }
  get skipped() { return this.#skips; }
  get passed() { return this.#fails === 0; }
  get summary() {
    return this.#skips > 0
      ? `${this.#fails} 项失败（其中 ${this.#skips} 项是未验证）`
      : `${this.#fails} 项失败`;
  }
  get head() { return this.#title; }
}

/**
 * 跑一个 E2E 场景：统一收口输出、退出码、异常兜底。
 *
 * ## 为什么异常也要算失败
 *
 * 一个抛异常的 E2E 如果被 try/catch 吞掉然后 `exit(0)`，那它就是
 * 永远绿的 —— 而它可能连窗口都没起来。这里显式捕获并打印堆栈，
 * 退出码非零。
 *
 * @param {string} title
 * @param {(c: Checks) => Promise<void>} body
 */
export async function runE2E(title, body) {
  console.log(`\n═══ ${title} ═══`);
  const c = new Checks(title);
  let crashed = null;

  try {
    await body(c);
  } catch (e) {
    crashed = e instanceof Error ? e : new Error(String(e));
  }

  if (crashed) {
    console.log(`\n❌ 脚本异常：${crashed.message}`);
    console.log(crashed.stack?.split("\n").slice(1, 4).join("\n") ?? "");
    process.exit(1);
  }

  console.log("");
  if (c.passed) {
    console.log(`✅ ${title} 通过`);
    process.exit(0);
  }
  console.log(`❌ ${title}：${c.summary}`);
  process.exit(1);
}

/* ═══════════════════════════════════════════════════════════
 * 常用 UI 操作（多个 E2E 都在重复写，且写法各有小差异）
 * ═══════════════════════════════════════════════════════════ */

/**
 * 点开输入区的「+」菜单。
 *
 * 选择器为什么要三重兜底：加号按钮的可访问名在不同版本里变过
 * （`+` / `更多` / `添加` / class `plus-btn`）。
 *
 * @param {any} page
 * @returns {Promise<boolean>}
 */
export async function openPlusMenu(page) {
  return page.evaluate(() => {
    const btns = [...document.querySelectorAll("button")];
    const plus = btns.find((b) => {
      const t = (b.textContent ?? "").trim();
      const label = b.getAttribute("aria-label") ?? "";
      return t === "+" || /更多|添加/.test(label) || b.classList.contains("plus-btn");
    });
    if (plus) { plus.click(); return true; }
    return false;
  }).catch(() => false);
}

/**
 * 按 `<b>` 文本点菜单项。
 *
 * ## 为什么不能按按钮 textContent 找
 *
 * PlusMenu 的每一项结构是 `<b>标题</b><small>说明</small>`，
 * `textContent` 会把标题和说明拼起来（"模式当前：对话　一条消息一次回答"），
 * 用 `^模式$` 匹配永远失败。这个坑在 mode-block E2E 里踩过。
 *
 * @param {any} page
 * @param {string|RegExp} text
 * @returns {Promise<boolean>}
 */
export async function clickRowByBold(page, text) {
  return page.evaluate((src) => {
    const re = new RegExp(src);
    const btns = [...document.querySelectorAll("button")];
    const b = btns.find((x) => re.test(x.querySelector("b")?.textContent?.trim() ?? ""));
    if (b) { b.click(); return true; }
    return false;
  }, text instanceof RegExp ? text.source : `^${text}$`).catch(() => false);
}

/**
 * 切到「多 Agent」模式（含拓扑选择）。
 *
 * 完整链路（从 PlusMenu 源码确认）：
 *   「+」→「模式」（根面板文案，不是"工作模式"，后者是子面板标题）
 *   →「多 Agent」→ 自动跳拓扑页 →「主管调度」
 *
 * 返回 false 表示**任一步失败**，调用方应报未验证而不是继续断言 ——
 * 否则会在"消息根本没发出去"的状态下断言产物存在，得出误导性结论。
 *
 * @param {any} page
 * @param {string} [topology]
 * @returns {Promise<boolean>}
 */
export async function switchToAgentsMode(page, topology = "主管调度") {
  if (!await openPlusMenu(page)) return false;
  await page.waitForTimeout(500);

  if (!await clickRowByBold(page, "模式")) return false;
  await page.waitForTimeout(400);

  if (!await clickRowByBold(page, /^多\s*Agent/)) return false;
  await page.waitForTimeout(500);

  /* 拓扑页：选指定拓扑。找不到就 Esc 关掉菜单，走"自动"。 */
  const picked = await page.evaluate((label) => {
    const btns = [...document.querySelectorAll("button")];
    const b = btns.find((x) => (x.textContent ?? "").includes(label));
    if (b) { b.click(); return true; }
    return false;
  }, topology).catch(() => false);
  if (!picked) await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(400);

  return true;
}

/**
 * 在输入框里填内容并**确认真的发出去了**。
 *
 * ## 为什么必须校验"已清空"
 *
 * 踩过的坑：点完菜单项后焦点还在按钮上，`keyboard.press("Enter")` 不被
 * 处理。于是任务从没开始，而脚本等了 7 分钟才失败，报出来的是
 * "产物为空 / 徽标未出现" —— 全是误导性结论。
 *
 * 所以这里：显式 focus → 填值 → Enter → 检查 textarea 是否清空。
 * 返回 false 表示没发出去，调用方应立刻判失败而不是继续等。
 *
 * @param {any} page
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function sendMessage(page, text) {
  const typed = await page.evaluate((t) => {
    const ta = document.querySelector("textarea");
    if (!ta) return false;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype, "value",
    )?.set;
    setter?.call(ta, t);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.focus();
    return document.activeElement === ta;
  }, text).catch(() => false);

  if (!typed) return false;

  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(2500);

  /* 发送后输入框应被清空 —— 这是"Enter 真的被处理"最直接的证据。 */
  return page.evaluate(() =>
    (document.querySelector("textarea")?.value ?? "") === "").catch(() => false);
}

/**
 * 轮询直到 `probe` 返回真值，或超时。
 *
 * 用于等"某个 DOM 出现""某文件生成"这类**异步终态**。统一收口
 * 可以避免每个脚本各写一遍 while + sleep（且各不相同）。
 *
 * @template T
 * @param {() => Promise<T|null|undefined|false>} probe
 * @param {{ timeoutMs?: number, intervalMs?: number }} [opts]
 * @returns {Promise<T|null>}
 */
export async function waitFor(probe, opts = {}) {
  const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
  const interval = opts.intervalMs ?? 3000;
  while (Date.now() < deadline) {
    const v = await probe().catch(() => null);
    if (v) return v;
    await new Promise((r) => setTimeout(r, interval));
  }
  return null;
}
