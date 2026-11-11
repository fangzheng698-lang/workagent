/**
 * 从**挂载的 dmg** 里启动 app，验证"用户拖出去就能用"。
 *
 * ## 为什么不能只验 release/mac-arm64/<Product>.app
 *
 * 那个目录是构建中间产物。真正到用户手里的是 dmg 里的那份：
 *   · 经过 HFS 打包/压缩，**可执行权限可能丢**（chmod 位在镜像里不一定保留）
 *   · 符号链接可能变成实体文件或断链
 *   · 只读挂载下，任何"运行时要写自身目录"的逻辑都会炸
 *
 * 这三点都不会在构建目录里暴露。所以必须从挂载点启动。
 *
 * 用法：node scripts/verify-dmg-app.mjs <挂载点>
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const mount = process.argv[2];
if (!mount) {
  console.error("用法: node scripts/verify-dmg-app.mjs <dm​g 挂载点>");
  process.exit(2);
}

/** 产物名从 package.json 派生：写死旧名字会在改名后误报"找不到 app"。 */
const PRODUCT = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf-8")).build?.productName ?? "Cortex";
const APP = path.join(mount, `${PRODUCT}.app`);
const BIN = path.join(APP, "Contents", "MacOS", PRODUCT);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

if (!fs.existsSync(APP)) {
  console.error(`挂载点里没有 ${PRODUCT}.app：${APP}`);
  process.exit(1);
}

/* ── 镜像层面的检查（不启动就能发现的问题）── */
const st = fs.statSync(BIN);
check("可执行文件在镜像里存在", true, `${st.size} B`);
/**
 * 权限位是最容易在镜像打包里丢的东西。
 * 丢了的表现：双击 app 完全没反应（Finder 不报错，只是不启动）。
 * 所以这里必须显式断言 0o111。
 */
check("可执行权限未丢失（含 x 位）", (st.mode & 0o111) !== 0, "mode=" + (st.mode & 0o777).toString(8));

const resDir = path.join(APP, "Contents", "Resources");
check("app.asar 在镜像里存在", fs.existsSync(path.join(resDir, "app.asar")),
  `${(fs.statSync(path.join(resDir, "app.asar")).size / 1024 / 1024).toFixed(0)} MB`);
check("镜像里没有 .env.local（密钥不随包分发）", !fs.existsSync(path.join(resDir, ".env.local")));
check("框架目录完整（Electron Framework）",
  fs.existsSync(path.join(APP, "Contents", "Frameworks", "Electron Framework.framework")));

const UD = path.join(os.tmpdir(), `cerebro-dmg-${Date.now()}`);
fs.mkdirSync(UD, { recursive: true });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;
delete env.CODEBUDDY_BROKERED_FS_HOOK_ENABLED;
delete env.BASH_ENV;
delete env.CEREBRO_LLM_API_KEY;
delete env.CEREBRO_LLM_BASE_URL;

let app;
try {
  app = await electron.launch({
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
      CEREBRO_CONVERSATION_ID: "dmg-verify",
    },
    timeout: 180_000,
  });
} catch (e) {
  check("从 dmg 启动 app", false, String(e?.message ?? e).slice(0, 200));
  console.log(`\n启动失败 —— 这通常意味着权限位或架构不匹配`);
  process.exit(1);
}

check("从 dmg（只读卷）启动成功", true);

const win = await app.firstWindow({ timeout: 120_000 });
const errs = [];
win.on("pageerror", (e) => errs.push(e.message));
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(3500);

const info = await win.evaluate(() => ({
  bridge: Boolean(window.cerebro),
  methods: window.cerebro ? Object.keys(window.cerebro).length : 0,
  textLen: document.body.innerText.length,
  nav: document.querySelectorAll("[data-nav]").length,
}));
check("窗口渲染出界面（非白屏）", info.textLen > 100, `${info.textLen} 字符`);
check("preload 桥接注入", info.bridge === true, `${info.methods} 个方法`);
check("导航完整", info.nav >= 7, `${info.nav} 项`);

const models = await win.evaluate(() => window.cerebro.models());
check("能读模型配置（asar 内路径在只读卷上可读）", Array.isArray(models) && models.length > 0,
  `${models?.length ?? 0} 个`);

const snap = await win.evaluate(async () => {
  try {
    await window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: "dmg-verify" });
    return await window.cerebro.snapshot();
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
});
check("Runtime 能从只读卷启动（会写会话到工作区）", !snap?.error, snap?.error ?? "");
check("网关未从镜像解析出密钥", !snap?.gateway,
  snap?.gateway ? `泄漏：${snap.gateway.providerId}/${snap.gateway.model}` : "未配置");

check("渲染进程无未捕获错误", errs.length === 0, errs.slice(0, 2).join(" | "));

await app.close();
try { fs.rmSync(UD, { recursive: true, force: true }); } catch { /* 忽略 */ }

console.log(fails === 0 ? "\ndmg 里的 app 可直接运行" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
