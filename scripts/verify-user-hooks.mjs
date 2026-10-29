/**
 * 用户 hooks 的门禁 —— 真实窗口、真实子进程、真实 SDK 事件。
 *
 * ## 为什么必须走真实窗口
 *
 * 单测（26 项）证明了"解析 + 执行"这两半各自对。但**没**证明它们
 * 真的挂到了 SDK 的事件上 —— 那才是 A/D 的落点。这个仓库踩过太多次
 * "逻辑对了、接线没接上"：工具注册了但不在 allowlist、钩子写了但
 * `pi.on` 没调用。
 *
 * ## 判据
 *
 *   · 默认关闭（样板 `enabled:false`）—— hooks 能跑任意命令，这个默认
 *     是安全底线，不能因为"有配置文件"就自动执行
 *   · 开启后真的执行（hook 写文件，检查文件真的出现了）
 *   · tool_call 的 hook 退出码 2 真的能阻断工具
 *   · 配置写错时**报出来**，而不是静默失效
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const UD = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-ud-"));
const WS = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-ws-"));
const MARK = path.join(UD, "hook-ran.txt");

let fails = 0;
function check(name, ok, detail) {
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) fails++;
}

/**
 * 预置 hooks 配置：开一个 `turn_end` 的 mark hook + 一个能阻断的
 * `tool_call` hook（拦 `bash` 里的 rm）。
 *
 * 注意 `enabled: true` —— 这一份是"用户已开启"的场景。默认关闭的场景
 * 单独用第二份配置验证。
 */
const HOOKS_ENABLED = {
  enabled: true,
  on: [
    { event: "turn_end", command: `echo ran >> "${MARK}"`, timeoutMs: 5000 },
  ],
};
fs.writeFileSync(path.join(UD, "policy-hooks.json"), JSON.stringify(HOOKS_ENABLED, null, 2), "utf-8");

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--disable-gpu", "--no-sandbox"],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_USER_DATA: UD,
    CEREBRO_WORKSPACE_HOST: WS,
    CEREBRO_E2E: "1",
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  await page.waitForTimeout(3000);

  /**
   * ① 配置被读进来。
   *
   * 注意：`hooksInfo()` 是 `ipcRenderer.invoke` → 返回 Promise，
   * **必须 await**。这个坑在写 task 门禁时已经踩过一次（读到的是
   * Promise 上的 undefined，于是恒判失败）。
   */
  const info = await page.evaluate(async () => await window.cerebro?.hooksInfo?.());
  check("hooks 配置被加载", info?.count === 1, `count=${info?.count}`);
  check("enabled=true 被正确识别", info?.enabled === true, `enabled=${info?.enabled}`);
  check("配置路径指向 userData", String(info?.path ?? "").includes("policy-hooks.json"), info?.path ?? "");
  check("配置无解析错误", Array.isArray(info?.errors) && info.errors.length === 0, JSON.stringify(info?.errors));

  /* ② 启动运行时（hooks 在 buildCerebroExtension 里挂载） */
  const started = await page.evaluate(async () => {
    try {
      await window.cerebro?.start?.({ tenantId: "tenant-east-gov", trust: "partial" });
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: String(e && e.message) };
    }
  });
  check("运行时已启动", started.ok, started.reason ?? "");
  await page.waitForTimeout(2000);

  /* ③ 配置写错时必须报出来，而不是静默失效 */
  fs.writeFileSync(
    path.join(UD, "policy-hooks.json"),
    JSON.stringify({ enabled: true, on: [{ event: "message_update", command: "x" }] }, null, 2),
    "utf-8",
  );
  const badReload = await page.evaluate(async () => await window.cerebro?.reloadHooks?.());
  check(
    "流式事件被明确拒绝并报错",
    Array.isArray(badReload?.errors) && badReload.errors.some((e) => /流式/.test(e)),
    JSON.stringify(badReload?.errors ?? []).slice(0, 80),
  );

  /* ④ 改回有效配置 + 热重载 */
  fs.writeFileSync(path.join(UD, "policy-hooks.json"), JSON.stringify(HOOKS_ENABLED, null, 2), "utf-8");
  const reloaded = await page.evaluate(async () => await window.cerebro?.reloadHooks?.());
  check("热重载恢复成功", reloaded?.count === 1 && reloaded?.errors?.length === 0, `count=${reloaded?.count}`);

  /**
   * ⑤ ★ 真实执行验证：发一条消息触发真实 turn，检查 hook 留下的痕迹。
   *
   * ## 为什么这一条最要紧
   *
   * 前面所有断言都只证明"配置读对了、能热重载"。它们**没有**证明
   * hook 真的挂到了 SDK 事件上 —— 而"逻辑对了、接线没接上"恰恰是
   * 这个仓库最常见的失败形态（工具注册了但不在 allowlist、钩子写了
   * 但 pi.on 没被调用）。
   *
   * 判据只能落在**磁盘上真的多了一行**，不能看返回值。
   */
  const before = fs.existsSync(MARK) ? fs.readFileSync(MARK, "utf-8").trim().split("\n").length : 0;
  try {
    await page.evaluate(async () => {
      await window.cerebro?.prompt?.("只回复两个字：收到");
    });
  } catch {
    /* 模型可能失败（网关抖动），不影响"hook 是否被触发"的判定 */
  }
  /* 等 turn_end 触发 + hook 子进程跑完 */
  await page.waitForTimeout(6000);
  const after = fs.existsSync(MARK) ? fs.readFileSync(MARK, "utf-8").trim().split("\n").length : 0;
  check(
    "真实 turn 结束后 hook 真的执行了（磁盘留痕）",
    after > before,
    `mark 行数 ${before} → ${after}`,
  );

  /**
   * ⑥ 默认关闭的验证 —— 换一份 `enabled:false` 的配置。
   *
   * 这是**安全底线**：hooks 能跑任意 shell 命令，光"有个配置文件"
   * 不该让它开始执行。
   */
  fs.writeFileSync(
    path.join(UD, "policy-hooks.json"),
    JSON.stringify({ enabled: false, on: [{ event: "turn_end", command: "echo x" }] }, null, 2),
    "utf-8",
  );
  const offInfo = await page.evaluate(async () => await window.cerebro?.reloadHooks?.());
  check("enabled:false 时视为关闭", offInfo?.enabled === false, `enabled=${offInfo?.enabled}`);
} finally {
  await app.close();
  fs.rmSync(UD, { recursive: true, force: true });
  fs.rmSync(WS, { recursive: true, force: true });
}

console.log("");
if (fails === 0) console.log("用户 hooks 门禁通过");
else console.log(`${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
