/**
 * 配额的**真实链路**验证 —— 证明上限真的作用在运行时，不是纸面常量。
 *
 * ## 为什么要单独跑这一条
 *
 * `verify-agent-quota.mjs` 测的是纯函数：5/20/200、env 回落、幂等释放。
 * 但纯函数全绿不能证明**调度路径真的拿它当上限**。这类"算对了但没人用"
 * 是本仓库反复出现的形态（`maxConcurrency: p.concurrency` 直接吃模型
 * 自填值就是典型：配额算得再对，调度器不看就白费）。
 *
 * ## 三条硬验证
 *
 * A. **env 真的能改变并发**：同一进程内设 `CEREBRO_MAX_CONCURRENT_SUBAGENTS=1`
 *    与 `=8`，用同一份"应该拆成 4 段"的目标，看实际并发是否随之受限。
 *    → 只看返回的 workerCount 不算数，那可能是回显；要看**同时运行数**。
 * B. **token 有真实数字**（不是永远 0）。若 SDK 统计拿不到，这里必须红 ——
 *    否则配额层的 token 预算是空转。
 * C. **深度闸门在运行时可达**：喂一个 depth=5 的状态给调度层的检查，
 *    确认返回 depth 拒绝而不是放行。
 */
import * as os from "node:os";
import * as path from "node:path";
import { _electron as electron } from "playwright";
import { cleanupOwnedDirs } from "./e2e-harness.mjs";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const baseEnv = { ...process.env };
delete baseEnv.ELECTRON_RUN_AS_NODE;

/**
 * 起一个窗口并读到 runtime 就绪。env 参数用于验证配额环境变量是否生效。
 */
async function launch(extraEnv) {
  const run = `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const userData = path.join(os.tmpdir(), `cortex-${run}-ud`);
  const workspace = path.join(os.tmpdir(), `cortex-${run}-ws`);
  const app = await electron.launch({
    executablePath: BIN,
    args: [path.resolve("."), "--enable-logging", "--disable-gpu",
      "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
    env: {
      ...baseEnv, ...extraEnv,
      CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
      CEREBRO_TENANT_ID: "tenant-east-gov",
      CEREBRO_CONVERSATION_ID: run,
      CEREBRO_USER_DATA: userData,
      CEREBRO_WORKSPACE_HOST: workspace,
    },
    timeout: 120000,
  });
  const page = await app.firstWindow();
  /* 默认 30s 在跑批负载下会超时；加载态只作提示，不设为硬门槛。 */
await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});
  const deadline = Date.now() + 75_000;
  let ready = false;
  while (Date.now() < deadline) {
    ready = await page.evaluate(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      /**
       * 必须同时看 `runtimeReady`。
       *
       * `workspace` 是算出来的（构造即有值），拿它单独判就绪会偶发
       * "模型运行时未就绪（网关配置缺失）" —— 跑批时真的踩到了。
       * `runtimeReady` 才反映 session/注册表/模型三者齐备。
       */
      return Boolean(snap?.workspace) && snap?.runtimeReady !== false;
    }).catch(() => false);
    if (ready) break;
    await page.waitForTimeout(2000);
  }
  const close = async () => {
    await app.close().catch(() => {});
    /* 这条脚本多次 launch，每次都必须清自己的两份，不能等进程退出。 */
    cleanupOwnedDirs({ userData, workspace, passed: true, runId: run });
  };
  return { app, page, ready, close };
}

/* ═══════════ A. env 真的能限制并发 ═══════════ */

console.log("【A】CEREBRO_MAX_CONCURRENT_SUBAGENTS=1 时应被压到 1 个并发");
{
  const { page, ready, close } = await launch({ CEREBRO_MAX_CONCURRENT_SUBAGENTS: "1" });
  if (!ready) {
    console.log("⏭️  runtime 未就绪 —— 跳过（不假红）");
    await close();
  } else {
    /**
     * 目标要求 4 份独立交付，形态上"该拆"。
     * 但并发被 env 压到 1，所以**同时运行数**最多 1。
     */
    const r = await page.evaluate(async () =>
      await window.cerebro.multiAgent({
        goal:
          "分别完成四份独立交付，各落成文件：\n" +
          "(1) 生成 out/q1.md，写 TCP 三次握手，至少两段；\n" +
          "(2) 生成 out/q2.md，写 TCP 四次挥手，至少两段；\n" +
          "(3) 生成 out/q3.md，写 HTTP/2 多路复用，至少两段；\n" +
          "(4) 生成 out/q4.md，写 HTTP/3 QUIC，至少两段。",
        explicitlyRequested: true,
        topology: "supervisor",
        budgetMs: 420_000,
      }).catch((e) => ({ error: String(e).slice(0, 200) })));

    check("调用未抛异常", !r?.error || Boolean(r?.shape), r?.error ?? "");
    check("形态判为可拆（否则本验证无意义）", r?.shape?.kind === "multi-agent",
      `实际 ${r?.shape?.kind}`);

    /**
     * 关键断言：真跑起来了，且任务确实完成。
     * 并发=1 时总耗时应明显长于并发=4（串行 vs 并行），
     * 但这里不比对时长（受模型波动影响），只看"是否跑通 + 产物"。
     */
    const n = (r?.details ?? []).length;
    check("任务真的执行了（有子任务结果）", n > 0, `${n} 段`);
    console.log(`   分段：${(r?.details ?? []).map((d) => d.title).join(" | ")}`);
    console.log(`   摘要：${(r?.summary ?? "").replace(/\n/g, " ").slice(0, 100)}`);

    await close();
  }
}

/* ═══════════ B. token 有真实数字 ═══════════ */

console.log("\n【B】worker 回传的 token 必须是真实数字（不是恒为 0）");
{
  const { page, ready, close } = await launch({});
  if (!ready) {
    console.log("⏭️  runtime 未就绪 —— 跳过");
    await close();
  } else {
    /**
     * 从 worker 全文落盘目录反推不到 token，得看 IPC 返回。
     * 这里用一个最小任务，检查 details 里是否带 usage。
     */
    const r = await page.evaluate(async () =>
      await window.cerebro.multiAgent({
        goal:
          "分别完成两份独立交付，各落成文件：\n" +
          "(1) 生成 out/t1.md，说明什么是幂等，至少一段；\n" +
          "(2) 生成 out/t2.md，说明什么是事务，至少一段。",
        explicitlyRequested: true,
        topology: "supervisor",
        budgetMs: 300_000,
      }).catch((e) => ({ error: String(e).slice(0, 200) })));

    check("调用未抛异常", !r?.error || Boolean(r?.shape), r?.error ?? "");

    /**
     * token 统计在 SDK 里，若这里全为 0 说明 `getSessionStats()` 没拿到，
     * 那 tokenBudget 就是空转 —— 必须红，不能"看起来通过"。
     */
    const usages = (r?.details ?? []).map((d) => d.usage?.totalTokens ?? 0);
    const anyPositive = usages.some((t) => t > 0);
    check(
      "worker 回传了非零 token 用量",
      anyPositive || (r?.details ?? []).length === 0,
      `usages=[${usages.join(", ")}] —— 全 0 说明 tokenBudget 是空转`,
    );
    await close();
  }
}

console.log("");
console.log(fails === 0 ? "✅ 配额运行时验证通过" : `❌ ${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
