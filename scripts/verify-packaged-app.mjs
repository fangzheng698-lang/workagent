/**
 * 已打包 .app 的启动验证。
 *
 * ## 为什么必须单独测这个
 *
 * "dmg 生成了" / "asar 里有文件"都不等于"装上去能跑"。打包环境的失败模式
 * 和开发环境完全不同：
 *
 *   · app.getAppPath() 变成 asar 内部，模型配置可能找不到
 *   · 分发包不带 .env.local。网关应保持未配置，不能从 Resources 读到开发机密钥
 *   · preload 若没被正确识别为 CJS，window.cerebro 会是 undefined
 *   · 单实例锁、Chromium 沙箱在非开发路径下行为不同
 *
 * 这些在 `npm run dev` 里一个都暴露不出来。所以直接启动产物、连上
 * Playwright，断言"窗口开了、桥接在、能读到模型"。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

/** 产物名从 package.json 派生：写死旧名字会在改名后误报"找不到可执行文件"。 */
const _pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf-8"));
const PRODUCT = _pkg.build?.productName ?? "Cortex";
const APP = path.resolve(`release/mac-arm64/${PRODUCT}.app`);
const BIN = path.join(APP, "Contents", "MacOS", PRODUCT);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

if (!fs.existsSync(BIN)) {
  console.error(`找不到可执行文件：${BIN}`);
  process.exit(1);
}
check(`${PRODUCT} 可执行文件存在`, true, fs.statSync(BIN).size + " B");

/**
 * 独立 userData：不要污染用户真实配置（开发版和打包版的 userData 目录名
 * 都来自 productName，跑一次就会改掉用户的 conversationId）。
 */
const UD = path.join(os.tmpdir(), `cerebro-pkg-${Date.now()}`);
fs.mkdirSync(UD, { recursive: true });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
// 打包产物自己带 Electron，不需要 shim；清掉避免命中宿主注入
delete env.NODE_OPTIONS;
delete env.CODEBUDDY_BROKERED_FS_HOOK_ENABLED;
delete env.BASH_ENV;
// 开发机密钥不能从父进程漏进打包版验证
delete env.CEREBRO_LLM_API_KEY;
delete env.CEREBRO_LLM_BASE_URL;

const app = await electron.launch({
  executablePath: BIN,
  cwd: UD,
  args: [
    "--enable-logging",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-dev-shm-usage",
    "--no-sandbox",
  ],
  env: {
    ...env,
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_USER_DATA: UD,
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: "pkg-verify",
  },
  timeout: 180_000,
});

const win = await app.firstWindow({ timeout: 120_000 });
const pageErrors = [];
win.on("pageerror", (e) => pageErrors.push(e.message));

await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(3500);

check("打包版窗口成功打开", true, await win.title());

// ── 桥接是否注入（preload 在打包后是 .cjs，最容易在这里翻车）──
const bridgeInfo = await win.evaluate(() => {
  const c = window.cerebro;
  if (!c) return { present: false };
  return { present: true, methods: Object.keys(c).length };
});
check("preload 注入了 window.cerebro", bridgeInfo.present === true);
check("桥接方法数量合理（>20）", (bridgeInfo.methods ?? 0) > 20, `${bridgeInfo.methods} 个方法`);

// ── 界面是否真的渲染出来（白屏也说明"窗口开了"，但那不是能跑）──
const dom = await win.evaluate(() => ({
  rootChildren: document.getElementById("root")?.children.length ?? 0,
  textLen: document.body.innerText.length,
  hasNav: document.querySelectorAll("[data-nav]").length,
}));
check("React 挂载并渲染出内容", dom.rootChildren > 0 && dom.textLen > 100, `${dom.textLen} 字符`);
check("侧边栏导航渲染", dom.hasNav >= 7, `${dom.hasNav} 个导航项`);

// ── 打包独有的失败点：能否读到 config/models.json ──
const models = await win.evaluate(() => window.cerebro.models());
check("能读到模型列表（config/models.json 在 asar 里可读）", Array.isArray(models) && models.length > 0,
  `${models?.length ?? 0} 个模型`);

// ── 分发包不带密钥：能启动，但网关必须保持未配置 ──
const envInResources = path.join(APP, "Contents", "Resources", ".env.local");
check("安装包 Resources 里没有 .env.local", !fs.existsSync(envInResources));
const snap = await win.evaluate(async () => {
  try {
    await window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: "pkg-verify" });
    return await window.cerebro.snapshot();
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
});
check("Pi Runtime 在打包版里能启动", !snap?.error, snap?.error ?? "");
check("网关未从安装包解析出密钥（对方须在设置里自填）",
  !snap?.gateway, snap?.gateway ? `泄漏：${snap.gateway.providerId}/${snap.gateway.model}` : "未配置");
check("运行时读到了真实会话", Boolean(snap?.session?.id), snap?.session?.id ?? "");

// ── 静态资源完整性（file:// 下 404 会白屏，但 DOM 可能还在）──
const assetErr = await win.evaluate(() => {
  const s = [...document.querySelectorAll("script[src]")].map((x) => x.getAttribute("src"));
  const l = [...document.querySelectorAll("link[rel=stylesheet]")].map((x) => x.getAttribute("href"));
  return { scripts: s, styles: l };
});
check("脚本以相对路径引用（file:// 必备）",
  assetErr.scripts.every((s) => s?.startsWith("./")), assetErr.scripts.join(","));
check("样式表以相对路径引用",
  assetErr.styles.every((s) => s?.startsWith("./")), assetErr.styles.join(","));

check("渲染进程无未捕获错误", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));

await app.close();

// 清理测试 userData（不删用户真实目录）
try {
  fs.rmSync(UD, { recursive: true, force: true });
} catch {
  /* 删不掉就留着，不影响结论 */
}

console.log(fails === 0 ? "\n打包产物可运行" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
