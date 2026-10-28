/**
 * 多 Agent 模式端到端门禁 —— 从 UI 入口打到真实模型，验证整条链路。
 *
 * ## 为什么这条必须单独验
 *
 * 内核门禁（verify-agent-core / verify-agent-runner）用的是假 worker，
 * 它们能证明"调度逻辑对"，但**证明不了**：
 *   · `cerebro:multi-agent` IPC 真的注册了
 *   · worker session 真的能用主会话的网关凭据起来
 *   · systemPrompt 通过 extension 注入真的生效了
 *   · 结果真的落进了对话（notice 块）
 *
 * demo 脚本绕过了 IPC（直连 SDK），所以也证明不了前三条。
 *
 * ## 为什么用最小目标
 *
 * 这里验的是**管道**，不是模型质量。目标越简单越快，
 * 且失败时能立刻定位是链路问题还是模型问题。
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
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `ma-${Date.now()}`;
const userData = path.join(os.tmpdir(), `cortex-${run}-ud`);
const finish = async (code) => {
  await app.close().catch(() => {});
  /* 工作区指向用户真实 CerebroWorkspace，这里绝不能当临时目录删。 */
  cleanupOwnedDirs({ userData, passed: code === 0, runId: run });
  process.exit(code);
};
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: `ma-${Date.now()}`,
    CEREBRO_USER_DATA: userData,
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});
const page = await app.firstWindow();
/* 默认 30s 在跑批负载下会超时；加载态只作提示，不设为硬门槛。 */
await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});

/** 等 runtime 就绪（网关时段波动大）。 */
let ready = false;
{
  const rd = Date.now() + 75_000;
  let retried = 0;
  while (Date.now() < rd) {
    ready = await page.evaluate(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      /* workspace 说明目录建好，runtimeReady 说明模型真的能跑 —— 两个都要。 */
      return Boolean(snap?.workspace) && snap?.runtimeReady !== false;
    }).catch(() => false);
    if (ready) break;
    if (retried < 2 && (rd - Date.now()) < 60_000 - retried * 20_000) {
      retried += 1;
      await page.evaluate(() => void window.cerebro?.start?.({})).catch(() => {});
    }
    await page.waitForTimeout(2000);
  }
}
if (!ready) {
  /* 未就绪 = 未验证 = 失败。exit 2 让跑批能单独统计，不再混进 PASS。 */
  console.error("⏭️  runtime 75s 未就绪 —— 未验证（exit 2，不算通过）");
  await finish(2);
}

/** ① IPC 真的注册了 */
const hasIpc = await page.evaluate(() => typeof window.cerebro?.multiAgent === "function");
check("cerebro:multi-agent 已暴露到 window.cerebro", hasIpc);
if (!hasIpc) {
  await finish(1);
}

/** ② 真实跑一次（强制 pipeline，最快且必然用到 worker session） */
console.log("\n真实模型跑一次 pipeline（约 1-3 分钟）…");
const before = await page.evaluate(() => document.querySelectorAll(".conversation > *").length);

const t0 = Date.now();
const result = await page.evaluate(async () => {
  const r = await window.cerebro.multiAgent({
    goal: "用两句话说明：为什么单体应用在早期比微服务更合适？",
    topology: "pipeline",
    budgetMs: 180_000,
  });
  return r;
}).catch((e) => ({ error: String(e).slice(0, 200) }));
const elapsed = Date.now() - t0;

check("调用返回（没抛异常）", !result?.error, result?.error ?? "");
if (result?.error) {
  console.log(`   耗时 ${(elapsed / 1000).toFixed(1)}s`);
  await finish(1);
}

check("返回了拓扑标识", Boolean(result.topology), result.topology ?? "");
check("返回了 details（有真实产出）", Array.isArray(result.details) && result.details.length > 0, `${result.details?.length ?? 0} 项`);
check("至少一项成功", (result.details ?? []).some((d) => d.ok));
check(
  "协议消息有落（事件链可回溯）",
  (result.messageCount ?? 0) > 0,
  `${result.messageCount ?? 0} 条`,
);
check(
  "summary 说明完成情况",
  /完成|未执行|失败/.test(result.summary ?? ""),
  (result.summary ?? "").slice(0, 100),
);

/** ③ 结果真的落进对话 */
await page.waitForTimeout(2500);
const after = await page.evaluate(() => {
  const conv = document.querySelector(".conversation");
  const notices = [...document.querySelectorAll(".notice, .notice-block, .message.notice")];
  const text = conv?.innerText ?? "";
  return {
    children: conv ? conv.children.length : 0,
    hasMultiAgentText: /多 Agent/.test(text),
    tail: text.slice(-300),
  };
});
check(
  "结果落进了对话（块数增加）",
  after.children > before,
  `${before} → ${after.children}`,
);
check("对话里出现「多 Agent」结果段", after.hasMultiAgentText, after.tail.replace(/\n/g, " ").slice(0, 120));

/** ④ 失败/未完成必须显式说出来 */
if ((result.unfinished ?? []).length > 0) {
  check("有未完成项时 summary 明确提到", /未执行/.test(result.summary ?? ""), result.summary.slice(0, 120));
} else {
  console.log("⏭️  本次全部完成，无未完成项（该分支不适用）");
}

console.log(`\n耗时 ${(elapsed / 1000).toFixed(1)}s`);
console.log("");
console.log(fails === 0 ? "多 Agent 端到端门禁通过" : `${fails} 项失败`);
await finish(fails === 0 ? 0 : 1);
