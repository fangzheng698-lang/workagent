/**
 * 真窗口端到端：SDK 诊断文案必须能在界面画成旁注，且不泄漏堆栈/全路径。
 *
 * 分两层共同构成端到端（另一层是 verify-sdk-diagnostics.mjs 的源码接线 +
 * verify-runtime-error-ui.mjs 的真窗口 emit）：
 *   1. 真跑 SDK：createAgentSession 加载一个坏扩展 → 真实 extensionsResult.errors；
 *   2. 真跑诊断模块：sdkStartupNotices 把真实诊断转成文案；
 *   3. 真窗口：起 Electron，把文案走 pi:event 发出 → 前端 notice 块画出。
 *
 * 这样"SDK 真产出诊断""诊断转文案""文案走到界面"三段都是真实代码，
 * 只有主进程自动 emit 那一段由源码门禁覆盖（真窗口无法从外部触发扩展加载）。
 *
 * 用独立 userData / workspace，不碰用户正在跑的 App；网关指向不可达端口，
 * 不发真实模型请求。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import { createAgentSession } from "@earendil-works/pi-coding-agent";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const RUN_ID = `sdk-diag-${Date.now()}`;
const agentDir = path.join(os.tmpdir(), `cortex-${RUN_ID}-agent`);
const wsRoot = path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`);
const extDir = path.join(agentDir, "extensions");
fs.mkdirSync(extDir, { recursive: true });
fs.mkdirSync(wsRoot, { recursive: true });

/* 真扩展：import 一个不存在的模块，SDK 加载时必然进 extensionsResult.errors。 */
const brokenPath = path.join(extDir, "broken-e2e.ts");
fs.writeFileSync(brokenPath, `import "__missing_module_e2e__";\nexport default function () {}\n`);
/* 钉住 SDK 的 agentDir，确保扫的就是上面这个目录。 */
process.env.PI_CODING_AGENT_DIR = agentDir;

/* 第 1、2 段：真 SDK + 真诊断模块。 */
const { sdkStartupNotices } = await import(
  pathToFileURL(path.resolve("dist-electron/core/sdk-diagnostics.js")).href
);
const built = await createAgentSession({ cwd: wsRoot, agentDir });
const notices = sdkStartupNotices({
  errors: built.extensionsResult?.errors,
  warnings: built.extensionsResult?.warnings,
  modelFallbackMessage: built.modelFallbackMessage,
});
check("真实坏扩展产生了 extensionsResult.errors", (built.extensionsResult?.errors?.length ?? 0) > 0);
check("诊断模块把真实诊断转成文案", notices.some((n) => n.includes("扩展加载失败")), JSON.stringify(notices).slice(0, 300));

/* 第 3 段：真窗口渲染。 */
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  args: [
    path.resolve("."),
    "--enable-logging", "--disable-gpu", "--disable-software-rasterizer",
    "--disable-dev-shm-usage", "--no-sandbox",
  ],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`),
    CEREBRO_WORKSPACE_HOST: wsRoot,
    CEREBRO_LLM_BASE_URL: "http://127.0.0.1:9/v1",
    CEREBRO_LLM_API_KEY: "e2e-invalid-key",
    CEREBRO_LLM_MODEL: "e2e-no-model",
    CEREBRO_LLM_PROVIDER_ID: "e2e",
  },
  timeout: 150_000,
});

const E2E_TEXT = notices.find((n) => n.includes("扩展加载失败")) ?? "扩展加载失败（e2e-fallback）";
try {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.waitForSelector(".composer textarea", { timeout: 60_000 });

  const send = (payload) => app.evaluate(({ BrowserWindow }, event) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send("pi:event", event);
  }, payload);

  const before = await page.locator("body").innerText();
  for (const text of notices.length ? notices : [E2E_TEXT]) {
    await send({ type: "notice", text });
  }
  await page.waitForTimeout(1_500);
  const after = await page.locator("body").innerText();

  check("诊断文案在真窗口画出", after.includes("扩展加载失败") && !before.includes("扩展加载失败"));
  check("旁注带扩展路径线索", after.includes("broken-e2e.ts") || after.includes("extensions"));
  check("旁注不含完整绝对路径", !after.includes(agentDir));
  /* 模块名（missing_module）是用户要看的原因，不能禁；堆栈与绝对路径才禁。 */
  const leak = after.split("\n").filter((l) => /Require stack:\s*$|^\s*-\s+\/|^\s*at\s+\S+\s+\(/.test(l)).join(" | ").slice(0, 300);
  check("旁注未把 SDK 堆栈/绝对路径塞进界面", !leak, leak);
} finally {
  await app.close();
}

process.exit(fails ? 1 : 0);
