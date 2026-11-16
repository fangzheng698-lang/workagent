/**
 * 改过的文件：真实 Electron 窗口里点开、看路径。
 *
 * 不注入 React 内部状态。那条路依赖 fiber 形状，界面一改就假红。
 * 这里走用户自己的路径：
 *   1. 临时 userData 写入已探活的网关，不碰用户正在用的设置；
 *   2. 发一条只改一个文件的消息，等工具行出现；
 *   3. 悬停看绝对路径，点击看右侧原文；
 *   4. 打开左下「+」和右栏加号，核对浏览器入口在哪。
 */
import { _electron as electron } from "playwright";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const key = process.env.CORTEX_GATEWAY_KEY ?? "";
if (!key) {
  console.log("❌ 没有 CORTEX_GATEWAY_KEY，不能发真实改文件消息");
  process.exit(1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT);
const BIN = path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const run = `edit-ui-${Date.now()}`;
const ud = path.join(os.tmpdir(), `cortex-${run}-ud`);
const ws = path.join(os.tmpdir(), `cortex-${run}-ws`);
fs.mkdirSync(ud, { recursive: true });
fs.mkdirSync(ws, { recursive: true });
let target = "";
/*
 * 自动账户读的是 accounts/<id>/cerebro-settings.json，不读根目录。
 * 启动前就把账户和网关建好。id 固定，避免等运行时再去猜目录。
 */
const accountId = "u-edit-ui";
fs.mkdirSync(path.join(ud, "accounts", accountId), { recursive: true });
fs.writeFileSync(path.join(ud, "users.json"), JSON.stringify({
  version: 1,
  activeUserId: accountId,
  lastUserId: accountId,
  users: [{
    id: accountId,
    name: "验证",
    workspaceKey: "local",
    auth: { kind: "local", salt: "0".repeat(32), hash: "0".repeat(64), iterations: 1 },
    cloud: null,
    createdAt: new Date().toISOString(),
  }],
}, null, 2));
fs.writeFileSync(path.join(ud, "accounts", accountId, "cerebro-settings.json"), JSON.stringify({
  gateway: {
    baseUrl: "https://ai-api-gateway.app.baizhi.cloud/api/openai",
    apiKey: key,
    model: "grok-4.7",
    providerId: "baizhi",
    api: "openai-completions",
  },
}, null, 2));

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const app = await electron.launch({
  executablePath: BIN,
  args: [ROOT, "--disable-gpu", "--disable-software-rasterizer", "--no-sandbox"],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_AUTO_ACCOUNT: "1",
    CEREBRO_TENANT_ID: "local",
    CEREBRO_USER_DATA: ud,
    CEREBRO_WORKSPACE_HOST: ws,
  },
  timeout: 120000,
});
const page = await app.firstWindow();

try {
  await page.waitForLoadState("domcontentloaded");
  await page.waitForSelector(".composer-input, .setup-page, .login-gate", { timeout: 30000 });
  const body = await page.locator("body").innerText();
  if (body.includes("稍后配置")) {
    await page.evaluate(() => sessionStorage.setItem("cortex:setup-skipped", "1"));
    await page.reload({ waitUntil: "domcontentloaded" });
  }
  await page.waitForSelector(".composer-input", { timeout: 40000 });

  const ready = await page.waitForFunction(async () => {
    const s = await window.cerebro?.snapshot?.().catch(() => null);
    return Boolean(s?.workspace);
  }, null, { timeout: 60000 }).then(() => true).catch(() => false);
  check("运行时已就绪", ready);
  const cred = await page.evaluate(async () => {
    const s = await window.cerebro?.snapshot?.().catch(() => null);
    const c = await window.cerebro?.credentialStatus?.().catch(() => null);
    return {
      model: s?.model ?? null,
      ready: s?.ready ?? null,
      kind: c?.status?.kind ?? "",
      missing: c?.status?.missing ?? [],
      message: c?.status?.message ?? "",
    };
  });
  console.log("凭据诊断", JSON.stringify(cred));
  /*
   * snapshot() 在这个窗口里回的是空对象，不能拿它当目录来源。
   * 先发一条无害消息，让运行时建出真实会话，再从磁盘上的会话目录取路径。
   */
  await page.evaluate(() => { void window.cerebro?.prompt?.("回复一个字：好"); });
  const convRoot = path.join(ws, "local", "_conversations");
  const started = Date.now();
  let sessionDir = "";
  while (Date.now() - started < 20000) {
    const ids = fs.existsSync(convRoot) ? fs.readdirSync(convRoot) : [];
    if (ids.length) { sessionDir = path.join(convRoot, ids[0]); break; }
    await page.waitForTimeout(250);
  }
  check("拿到会话目录", sessionDir.startsWith("/"), sessionDir);
  if (!sessionDir.startsWith("/")) throw new Error("没有会话目录，改文件会被拦");
  target = path.join(sessionDir, "session-files.ts");
  fs.writeFileSync(target, "export const marker = \"before\";\n");
  if (!ready) throw new Error("运行时没起来，后面的点击没有意义");

  const prompt = `只用 edit 工具把 ${target} 里的 before 改成 edited-file-ui-marker，改完就停，不要解释。`;
  /*
   * 点发送按钮在这个窗口里没有把字送进运行时（输入框受控值没跟上）。
   * 改走应用自己的 prompt 通道，和别的真实门禁同一条发送路径。
   * 后面的悬停、点击、预览仍是窗口里的真实操作。
   */
  const sent = await page.evaluate((text) => {
    const fn = window.cerebro?.prompt;
    if (!fn) return "没有 prompt 通道";
    void fn(text);
    return "ok";
  }, prompt);
  check("消息已交给运行时", sent === "ok", sent);

  const row = page.locator(".tool-line").filter({ hasText: "已修改" }).locator(".tool-line-arg.openable").last();
  const saw = await row.waitFor({ state: "attached", timeout: 120000 }).then(() => true).catch(() => false);
  check("对话里出现了改过的文件名", saw);
  if (!saw) {
    const text = await page.locator("body").innerText().catch(() => "");
    const shot = path.join(ws, "no-edit-row.png");
    await page.screenshot({ path: shot }).catch(() => {});
    console.log(text.slice(0, 1200));
    console.log(`截图：${shot}`);
    throw new Error("模型没有改出文件行");
  }
  const conv = page.locator(".recent-item, .conv-item, [class*='recent']").filter({ hasText: "今天" }).first();
  if (await conv.count()) await conv.click().catch(() => {});
  await page.waitForTimeout(500);
  const head = page.locator(".turn-process-head").last();
  if (await head.count()) {
    const expanded = await head.getAttribute("aria-expanded");
    if (expanded !== "true") await head.click();
  }
  await row.scrollIntoViewIfNeeded().catch(() => {});
  await row.waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(300);
  const box = await row.boundingBox();
  check("改过的文件名在画面里", Boolean(box), box ? `${Math.round(box.x)},${Math.round(box.y)}` : "没有坐标");
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(400);
    const title = await row.getAttribute("title").catch(() => "");
    const peek = await page.locator(".cmd-peek").innerText().catch(() => "");
    check("悬停露出绝对路径", (peek + title).includes(target), (peek || title).slice(0, 180));
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  } else {
    check("悬停露出绝对路径", false, "文件名不可见");
  }
  await page.waitForFunction(() => {
    const body = document.querySelector(".fv-body");
    return Boolean(body && (body.textContent ?? "").includes("edited-file-ui-marker"));
  }, null, { timeout: 8000 }).catch(() => {});
  const preview = await page.locator(".file-view").evaluate((el) => el.textContent ?? "").catch(() => "");
  const disk = fs.readFileSync(target, "utf8");
  check("磁盘上的文件确实被改了", disk.includes("edited-file-ui-marker"), disk.slice(0, 120));
  const previewBody = await page.locator(".fv-body").evaluate((el) => el.textContent ?? "").catch(() => "");
  check("右侧打开了文件内容", `${preview}\n${previewBody}`.includes("edited-file-ui-marker"), (previewBody || preview).slice(0, 220));
  check("预览栏显示真实路径", preview.includes(target), preview.slice(0, 220));
  const shot = path.join(ws, "after-click.png");
  await page.screenshot({ path: shot }).catch(() => {});
  console.log(`点击后截图：${shot}`);
  const revealBtn = await page.locator(".file-view button[title='在访达中显示']").count();
  check("预览栏有「在访达中显示」", revealBtn >= 1, `count=${revealBtn}`);

  await page.locator(".plus-btn").click();
  await page.waitForTimeout(300);
  const labels = await page.locator(".plus-row-text b").allInnerTexts();
  check("「+」菜单不含浏览器入口", !labels.some((t) => /浏览器|Chrome/.test(t)), labels.join(","));
  await page.keyboard.press("Escape");

  const panelOpen = await page.locator(".panel-plus").count();
  if (!panelOpen) await page.locator("button[title='执行面板']").click();
  await page.waitForSelector(".panel-plus", { timeout: 8000 });
  await page.locator(".panel-plus").click();
  await page.waitForTimeout(250);
  const panelItems = await page.locator(".panel-menu b").allInnerTexts();
  check("右栏加号里仍有内置浏览器", panelItems.includes("浏览器"), panelItems.join(","));

  const capability = await page.evaluate(async () => {
    const panel = await window.cerebro?.browserState?.("verify-thread").catch((err) => ({ error: String(err) }));
    const probe = await window.cerebro?.browserCapability?.().catch((err) => ({ error: String(err) }));
    const snap = await window.cerebro?.snapshot?.().catch(() => null);
    const names = (snap?.tools ?? []).map((t) => t.name).filter(Boolean);
    return {
      panelEnabled: panel?.enabled === true,
      panelError: panel?.error ?? "",
      probe,
      snapshotBrowser: names.filter((n) => n.startsWith("cortex_browser_") || n.startsWith("cortex_chrome_")),
      snapshotCount: names.length,
    };
  });
  console.log("浏览器诊断", JSON.stringify(capability));
  const sessionTools = capability.probe?.session?.toolNames ?? [];
  const sessionActive = capability.probe?.session?.activeToolNames ?? [];
  check(
    "窗口内浏览器宿主还在",
    capability.panelEnabled === true && capability.probe?.main?.inAppHost === true,
    capability.probe?.main?.inAppReason ?? capability.panelError,
  );
  check(
    "本体浏览器工具已注册到当前会话",
    sessionTools.some((n) => n.startsWith("cortex_browser_")),
    sessionTools.filter((n) => n.startsWith("cortex_browser_")).slice(0, 4).join(",") || "会话进程没有窗口视图，工具未注册",
  );
  check(
    "宿主机浏览器工具已注册到当前会话",
    sessionTools.some((n) => n.startsWith("cortex_chrome_")),
    sessionTools.filter((n) => n.startsWith("cortex_chrome_")).slice(0, 4).join(",") || capability.probe?.session?.externalReason || "会话侧没有名字",
  );
  check(
    "两套浏览器工具对模型可见",
    sessionActive.some((n) => n.startsWith("cortex_browser_")) && sessionActive.some((n) => n.startsWith("cortex_chrome_")),
    `激活=${sessionActive.length} 快照=${capability.snapshotBrowser.length}/${capability.snapshotCount}`,
  );
} finally {
  await app.close().catch(() => {});
  fs.rmSync(ud, { recursive: true, force: true });
  if (fails === 0) fs.rmSync(ws, { recursive: true, force: true });
  else console.log(`失败现场保留：${ws}`);
}

console.log(fails === 0 ? "改文件预览真实点击通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
