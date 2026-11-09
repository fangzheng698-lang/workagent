/**
 * 验证「改名 + 旧设置迁移」链路 —— 隔离版（不碰用户真实目录）。
 *
 * ## 为什么不能直接测真实目录
 *
 * 真实 `~/Library/Application Support/cortex` 已经被正常启动创建过一次
 * （只有 DevToolsActivePort），而迁移的设计是"新目录非空就跳过"。
 * 要在**不删用户目录**的前提下验证迁移，只能把 HOME 指到一个临时根，
 * 在那里造出 `cerebro-desktop`（旧）+ 空（新）的结构，让真实启动逻辑跑一遍。
 *
 * ## 验证什么
 *
 *   · package.json 的 name/appId 是否为 cortex、productName 是否为品牌名「聆析」
 *   · 运行时 userData 是否解析到 `<HOME>/cortex`
 *   · 旧目录的 cerebro-settings.json 是否被**复制**到新目录（数据不丢）
 *   · 旧目录是否仍存在（复制而非搬移 → 可回滚）
 *   · 窗口/页面标题是否为品牌名「聆析」
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

/* ── 先验 package.json：这是 userData 路径与产物名的唯一来源 ── */
const pkg = JSON.parse(fs.readFileSync("package.json", "utf-8"));
check("package.json name 已改为 cortex", pkg.name === "cortex", `name=${pkg.name}`);
/**
 * 品牌名是**聆析**（2026-11-09 用户确认）。
 *
 * 这个门禁最初诞生于"cortex 改名工程"，当时假设产品名也要改成 Cortex；
 * 用户后来明确品牌名保持「聆析」，而 name/appId 用 cortex 做技术标识。
 * 两者是不同层面的东西：name/appId 进磁盘路径与签名（要稳、要窄），
 * productName/窗口标题是给人看的（用品牌名）。
 * 断言跟着改成品牌名，否则永久假红。
 */
check("productName 是品牌名「聆析」", pkg.build?.productName === "聆析", `productName=${pkg.build?.productName}`);
check("appId 已改为 dev.cortex.desktop", pkg.build?.appId === "dev.cortex.desktop", `appId=${pkg.build?.appId}`);

/**
 * 隔离根：走 `CEREBRO_USER_DATA` 环境变量。
 *
 * ⚠️ 不要用 `--user-data-dir`，也不要改 HOME。
 *
 *   · 改 HOME 无效：Chromium 走系统真实的 ~/Library/Application Support，
 *     不认 HOME，结果测试写进用户真实目录。
 *   · **`--user-data-dir` 也无效**（2026-11-09 实测）：`main.ts` 启动时若
 *     拿到 CEREBRO_USER_DATA 就 `app.setPath("userData", ...)`，而
 *     bootstrap 的"迁移到 cortex 目录"逻辑走的是 app.getPath("userData")
 *     —— 命令行参数会被 setPath 之后的解析覆盖，最终仍落到真实目录，
 *     迁移断言全部失败（4 项红），且顺带污染了用户的 cerebro-settings.json。
 *
 * 所以唯一可靠的口子是 `CEREBRO_USER_DATA` 指向隔离根。
 * 旧目录放在它**同级**（`path.dirname(target)/cerebro-desktop`），
 * 迁移逻辑才找得到。
 */
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-rename-"));
const UD_ROOT = path.join(FAKE_HOME, "ud");
/** 迁移逻辑找的是 `path.dirname(target)/cerebro-desktop` */
const OLD_DIR = path.join(FAKE_HOME, "cerebro-desktop");
const NEW_DIR = UD_ROOT;
fs.mkdirSync(OLD_DIR, { recursive: true });
/**
 * ⚠️ 刻意**不**预先创建 UD_ROOT：让 Electron 自己去建。
 * 迁移的判据是"目标目录为空才迁移"，若这里先建好目录，等于替它
 * 制造了一个"已存在"的假象，测出来的行为和用户首次升级不一致。
 */

/** 哨兵：迁移后必须能在新目录里找到它 */
const SENTINEL = `migrate-probe-${Date.now()}`;
fs.writeFileSync(
  path.join(OLD_DIR, "cerebro-settings.json"),
  JSON.stringify({ tenantId: SENTINEL, trust: "partial", conversationId: "legacy-conv-1" }, null, 2),
);
/** 同时放一个缓存目录：迁移应当跳过它（体积大、跨版本无意义） */
fs.mkdirSync(path.join(OLD_DIR, "Cache"), { recursive: true });
fs.writeFileSync(path.join(OLD_DIR, "Cache", "big.bin"), "x".repeat(1024));

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [
    path.resolve("."),
    "--enable-logging", "--disable-gpu", "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox",
  ],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    /**
     * ★ 隔离根必须走这个环境变量（bootstrap.cjs 里 app.setPath("userData")）。
     * `--user-data-dir` 完全无效：bootstrap 会无条件把 userData 钉成
     * `{appData}/cortex` 或 CEREBRO_USER_DATA，命令行参数被覆盖。
     *
     * 但设了 CEREBRO_USER_DATA 后 migrateLegacyUserData 默认直接跳过，
     * 迁移就测不到了 —— 而迁移恰恰不能在真实目录上验（会改用户配置）。
     * 所以用 FORCE_MIGRATE 明确要求「隔离目录也照常跑迁移」。
     */
    CEREBRO_USER_DATA: UD_ROOT,
    CEREBRO_USER_DATA_FORCE_MIGRATE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: `rename-${Date.now()}`,
    CEREBRO_WORKSPACE_HOST: path.join(FAKE_HOME, "ws"),
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(7000);

const info = await page.evaluate(async () => {
  const env = await window.cerebro?.env?.();
  return { userData: env?.userData ?? null, title: document.title };
});
const winTitle = await app.evaluate(async ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle());

console.log("");
check("窗口标题是品牌名「聆析」", winTitle === "聆析", `title=${winTitle}`);
check("页面 title 是品牌名「聆析」", info.title === "聆析", `document.title=${info.title}`);
/** macOS 上 /var 实际是 /private/var 的软链：比较路径前必须归一化，否则误报。 */
const realpath = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
check(
  "运行时 userData 落在隔离根内",
  realpath(String(info.userData)) === realpath(NEW_DIR),
  `实际=${info.userData}\n              期望=${NEW_DIR}`,
);

/** 核心断言：旧设置被带过来了 */
let migrated = null;
try {
  migrated = JSON.parse(fs.readFileSync(path.join(NEW_DIR, "cerebro-settings.json"), "utf-8"));
} catch (e) {
  migrated = { error: e.message };
}
check(
  "旧 cerebro-settings.json 已迁移到新目录",
  migrated?.tenantId === SENTINEL,
  JSON.stringify(migrated).slice(0, 140),
);
check("迁移保留了 trust 字段", migrated?.trust === "partial", `trust=${migrated?.trust}`);
check("迁移保留了 conversationId", migrated?.conversationId === "legacy-conv-1", `conversationId=${migrated?.conversationId}`);

/**
 * 缓存不应被复制过去。
 *
 * ⚠️ 不能断言「新目录没有 Cache 目录」—— Electron 启动时**自己**会建
 * Cache/GPUCache 等。要验的是「旧目录里那份缓存内容没被搬过来」，
 * 用我们在旧 Cache 里放的那个特征文件来判定。
 */
check(
  "跳过了 Chromium 缓存（旧 Cache 里的文件没被复制）",
  !fs.existsSync(path.join(NEW_DIR, "Cache", "big.bin")),
);

/** 旧目录仍在 → 可回滚 */
check("旧目录仍存在（复制而非搬移，可回滚）", fs.existsSync(OLD_DIR));

await app.close();

/** 清理隔离根 */
try {
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
} catch { /* 沙箱可能不许删，残留无害 */ }

console.log(fails === 0 ? "\n改名 + 迁移验证通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
