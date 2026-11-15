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
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { _electron as electron } from "playwright";

/** Electron 可执行文件（相对仓库根）。 */
export const ELECTRON_BIN = path.resolve(
  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
);

/**
 * 清掉**这一次**自建 launch 留下的临时目录。
 *
 * ## 为什么单独导出，而不是要求所有脚本改走 launchApp
 *
 * 仓库里有一批脚本自建 `electron.launch`（各自还要写 settings、桩网关、
 * 探针文件）。整段迁到 harness 会把那些断言一起搅动，收益是清理，
 * 风险是把已经绿的门禁改红。所以清理抽出来，启动逻辑先不动。
 *
 * ## 为什么只接受"自己生成的路径"，不接受目录名模式
 *
 * 调用方必须把 launch 时用的那两个绝对路径原样传回来。函数再核对：
 * 路径必须落在 `os.tmpdir()` 下，且 basename 带本次 runId。
 * 这样写错变量（比如传了用户主目录、或者忘了带 runId）会抛错，
 * 而不是静默删掉不该删的东西。
 *
 * 失败时保留 workspace：断言失败最需要看的就是产物在不在。
 * userData 是纯缓存，成败都删。
 *
 * @param {{ userData: string, workspace?: string, passed: boolean, runId: string }} spec
 */
export function cleanupOwnedDirs(spec) {
  const tmp = path.resolve(os.tmpdir());
  const owned = (dir) => {
    if (!dir) return;
    const abs = path.resolve(dir);
    const base = path.basename(abs);
    const parent = path.dirname(abs);
    if (parent !== tmp) {
      throw new Error(`cleanupOwnedDirs 拒绝非临时目录：${abs}`);
    }
    if (!base.includes(spec.runId)) {
      throw new Error(`cleanupOwnedDirs 拒绝不含本次 runId 的路径：${abs}`);
    }
    return abs;
  };
  const ud = owned(spec.userData);
  const ws = spec.workspace ? owned(spec.workspace) : undefined;
  if (ud) {
    try { rmSync(ud, { recursive: true, force: true }); } catch { /* 无害 */ }
  }
  if (!ws) return;
  if (spec.passed && !spec.keepWorkspace) {
    try { rmSync(ws, { recursive: true, force: true }); } catch { /* 无害 */ }
  } else {
    console.log(`   ↪ 失败现场已保留：${ws}`);
  }
}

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

  /**
   * 两份临时目录，路径带 runId 保证唯一 —— close 时据此精确删除
   * （详见 close 里的说明：不清会累积到 1.2GB 并拖垮后续跑批）。
   */
  const udDir = path.join(os.tmpdir(), `cortex-${runId}-ud`);
  const wsDir = opts.workspaceHost ?? path.join(os.tmpdir(), `cortex-${runId}-ws`);

  /**
   * 真实模型网关（可选）。
   *
   * 门禁默认跑在「未配置模型」状态（skip 配置页即可进主界面），但需要
   * 真跑一轮模型的门禁（会话并行、插话、压缩）必须给出可用凭据。
   * 用环境变量传入，**不写死在仓库里**：
   *   CEREBRO_E2E_GATEWAY_BASE_URL / _API_KEY / _MODEL
   * 给了就在启动前落一份 cerebro-settings.json（userData 是本次 run 的临时目录）。
   */
  const gwUrl = process.env.CEREBRO_E2E_GATEWAY_BASE_URL;
  const gwKey = process.env.CEREBRO_E2E_GATEWAY_API_KEY;
  const gwModel = process.env.CEREBRO_E2E_GATEWAY_MODEL;
  if (gwUrl && gwKey && gwModel) {
    try {
      mkdirSync(udDir, { recursive: true });
      writeFileSync(
        path.join(udDir, "cerebro-settings.json"),
        JSON.stringify(
          {
            gateway: {
              baseUrl: gwUrl,
              apiKey: gwKey,
              model: gwModel,
              providerId: "baizhi",
              api: "openai-completions",
            },
          },
          null,
          2,
        ),
        "utf8",
      );
    } catch (e) {
      console.warn(`[e2e] 写网关设置失败（继续以无模型状态跑）：${e?.message ?? e}`);
    }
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
      CEREBRO_USER_DATA: udDir,
      CEREBRO_WORKSPACE_HOST: wsDir,
    },
    timeout: 120_000,
  });

  const page = await app.firstWindow();

  /**
   * ★ 页面报错必须**当场收集**，而且不能让门禁变绿。
   *
   * ## 为什么加（2026-11-12 白屏事故）
   *
   * 那天 App 首次渲染抛 `Cannot access 'dedupedConvs' before initialization`
   * （const 暂时性死区，tsc 检查不出来），React 挂载失败 → 整页白。
   * 而 harness 的就绪判据只问 `snapshot()`：页面崩了，这个调用永远等不到，
   * 轮询跑满 120 秒后 `ready=false`，调用方统一 `c.skip("运行时未就绪")`
   * —— **门禁报告里显示"跳过"，而不是"失败"**。
   *
   * 于是"白屏"在这个仓库里是可重复交付的绿。这条把页面异常抬成硬失败：
   * 只要渲染进程抛过错，`launchApp` 直接抛异常，调用方的 skip 分支走不到。
   *
   * ## 只收集、不立即抛
   *
   * 报错可能发生在 `firstWindow()` 之前，也可能在 ready 之后由某个交互触发；
   * 统一在 `launchApp` 末尾与轮询循环里检查，报错信息带 `sourceId:line`，
   * 使用者不用再靠猜（那天没有这行日志，排查绕了四小时）。
   */
  const pageErrors = [];
  const isIgnorable = (text) => {
    const t = String(text || "");
    return (
      /* 空 window.cerebro 时登录门自己会处理，不属缺陷 */
      t.includes("Error invoking remote method") ||
      /* CSP 提示是打包态已知项，不是崩溃 */
      t.includes("Electron Security Warning") ||
      /* 无网关时的显式降级提示 */
      t.includes("模型运行时未就绪")
    );
  };
  page.on("pageerror", (err) => {
    const text = err?.message || String(err);
    if (!isIgnorable(text)) pageErrors.push(`[pageerror] ${text}`);
  });
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (isIgnorable(text)) return;
    const loc = msg.location?.() ?? {};
    const where = loc.url ? ` (${loc.url.split("/").pop()}:${loc.lineNumber ?? "?"})` : "";
    pageErrors.push(`[console.error] ${text}${where}`);
  });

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
    /**
     * 轮询里也要看：页面已经报错就立刻停，不用陪着等满 120 秒。
     * 抛出去比"超时后 skip"有价值得多 —— 后者会被读成环境问题。
     */
    if (pageErrors.length > 0) {
      await app.close().catch(() => {});
      throw new Error(
        `渲染进程报错，应用不可能正常使用（不是环境问题，是代码缺陷）：\n  - ${pageErrors.join("\n  - ")}`,
      );
    }
    if (ready) break;
    await page.waitForTimeout(2000);
  }
  /* ready 也可能在报错同时成立：先判报错，硬失败优先于"能用" */
  if (pageErrors.length > 0) {
    await app.close().catch(() => {});
    throw new Error(
      `渲染进程报错，应用不可能正常使用（不是环境问题，是代码缺陷）：\n  - ${pageErrors.join("\n  - ")}`,
    );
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

    /**
     * 关窗口后**清掉本次的临时目录**。
     *
     * ## 为什么必须清（这是跑批越跑越慢的真实原因）
     *
     * 每个实例会留下两份东西在 $TMPDIR：
     *   · `cortex-<runId>-ud`  —— Electron 的 userData（缓存/GPU/IndexedDB）
     *   · `cortex-<runId>-ws`  —— 会话工作区（含 agent-outputs 与产物）
     *
     * 实测累积到 **440 个 userData，共 1.2GB**。后果不是"占点磁盘"，
     * 而是串行跑批**后段开始超时**：同一批里的 cost 从 50 秒涨到 810 秒
     * 然后失败，而单独重跑只要 49 秒，一次就通过。
     *
     * 当时我差点把这当成"代码回归"去查断言 —— 实际上跑批结果被自己的
     * 垃圾拖垮了。这类"跑批自己造成假红"比"漏跑"更隐蔽：数字看起来
     * 是可信的，只是越来越差。
     *
     * ## 为什么删得掉的前提是"命名带 runId"
     *
     * 路径由 runId 生成且**唯一**，所以删的必然是自己这次的，不会碰到
     * 别的进程（用户正在用的 Cortex 窗口用的是它自己的路径）。
     *
     * ## 但**失败现场必须保留**
     *
     * 无脑删会把失败证据一起删掉 —— 断言失败时最需要看的就是
     * "产物到底生成了没有""会话文件里有什么"。所以：
     *   · 成功 → 全删
     *   · 失败 → 保留 ws（产物与 agent-outputs 在里面），只删 ud
     *            （ud 是纯缓存，占空间大且没有诊断价值）
     * 调用方通过 `keepOnFailure` 表明本次是否失败；默认按"成功"删。
     */
    /**
     * 只关窗口，**删除延后到 runE2E 收尾**。
     *
     * 因为此刻还不知道整场成败：断言可能稍后才汇总。早删会让失败现场
     * 消失（断言失败时最需要看"产物到底生成了没有"）。
     */
    const cleanup = (passed) => {
      /* userData 是纯缓存（占空间大、无诊断价值），无论如何都删。 */
      try { rmSync(udDir, { recursive: true, force: true }); } catch { /* 无害 */ }
      if (passed) {
        try { rmSync(wsDir, { recursive: true, force: true }); } catch { /* 无害 */ }
      } else {
        console.log(`   ↪ 失败现场已保留：${wsDir}`);
      }
    };

    if (_activeCleanupRegistry) {
      _activeCleanupRegistry.push(cleanup);
    } else {
      /**
       * 没有 runE2E 壳（脚本自己写 main 流程）时退化成立即清理 ——
       * 宁可少一份现场，也不要留垃圾拖垮后续跑批。
       */
      cleanup(true);
    }
  };

  return { app, page, ws, userData: udDir, runId, close, ready };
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
/**
 * 当前场景的清理钩子注册表（由 runE2E 设置）。
 *
 * 声明在 runE2E 之前：虽然函数体内的引用要到调用时才求值，
 * 但把声明放在使用处之前能避免读代码时的困惑。
 */
let _activeCleanupRegistry = null;

export async function runE2E(title, body) {
  console.log(`\n═══ ${title} ═══`);
  const c = new Checks(title);
  let crashed = null;

  /**
   * 场景执行期间记下"有哪些实例被起过"。
   *
   * ## 为什么要这个注册表
   *
   * `launchApp` 的 `close` 在脚本的 `finally` 里执行，那时还不知道
   * 整场是成是败（断言可能之后才汇总）。但"清理临时目录"必须在 close
   * 时决定 —— 早删了失败现场就没了，晚删了垃圾就留下了。
   *
   * 解法：close 时先**只关窗口、不删目录**，把删除动作挂到这个注册表；
   * runE2E 拿到最终结论后再统一执行（失败则保留工作区）。
   */
  const pending = [];
  _activeCleanupRegistry = pending;

  try {
    await body(c);
  } catch (e) {
    crashed = e instanceof Error ? e : new Error(String(e));
  }

  const passed = !crashed && c.passed;
  for (const fn of pending) {
    try { fn(passed); } catch { /* 清理失败不影响结论 */ }
  }
  _activeCleanupRegistry = null;

  if (crashed) {
    console.log(`\n❌ 脚本异常：${crashed.message}`);
    console.log(crashed.stack?.split("\n").slice(1, 4).join("\n") ?? "");
    process.exit(1);
  }

  console.log("");
  if (passed) {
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
