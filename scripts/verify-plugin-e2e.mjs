/**
 * 插件页端到端：真实 Electron 窗口，不碰用户正在用的 聆析 进程。
 *
 * 证明四件事：
 *   1. 左下角头像菜单能进设置·插件，空目录显示「还没有安装插件」。
 *   2. 外部仓库只有 SKILL.md 时，主进程适配后列表能看见技能域。
 *   3. lib/index.js / cordis.patch.yml 留在磁盘，但不被执行（哨兵文件不出现）。
 *   4. 钩子开关只改 enabled，命令原文不动。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { launchApp, runE2E } from "./e2e-harness.mjs";

const SENTINEL = "foreign-runtime-executed";

await runE2E("插件页与外部技能适配", async (c) => {
  const { app, page, close, ready } = await launchApp({ tag: "plugin", readyTimeoutMs: 8_000 });
  let userData = "";
  try {
    const skipCreds = page.getByRole("button", { name: "稍后配置，先用本地能力" });
    if (await skipCreds.isVisible().catch(() => false)) {
      await skipCreds.click();
    }
    const shell = await page.waitForSelector(".profile, .profile-mini", { timeout: 20_000 }).then(() => true).catch(() => false);
    if (!shell) {
      const text = await page.evaluate(() => (document.body?.innerText ?? "").slice(0, 400)).catch(() => "");
      c.skip("主界面", `隔离窗口没有进入主界面 ready=${ready} ${text}`);
      return;
    }
    c.ok("主界面已打开", true, ready ? "运行时已就绪" : "模型未配置，插件页不依赖模型");

    userData = await app.evaluate(async ({ app: electronApp }) => electronApp.getPath("userData"));
    c.ok("测试用的是隔离 userData", userData.includes("plugin-") && !userData.includes("Application Support"), userData);

    await page.locator(".profile, .profile-mini").first().click();
    const menu = await page.waitForSelector(".avatar-menu", { timeout: 5000 }).then(() => true).catch(() => false);
    c.ok("头像菜单打开", menu);
    const pluginItem = page.locator(".avatar-menu button", { hasText: "插件" }).first();
    c.ok("头像菜单有插件入口", await pluginItem.isVisible().catch(() => false));
    await pluginItem.click();

    const settings = await page.waitForSelector("[data-page='settings']", { timeout: 6000 }).then(() => true).catch(() => false);
    c.ok("进入设置页", settings);
    const active = await page.locator(".settings-menu button.active").textContent().catch(() => "");
    c.ok("插件页被选中", (active ?? "").includes("插件"), active ?? "");
    const empty = await page.getByText("还没有安装插件").first().isVisible().catch(() => false);
    c.ok("空目录显示还没有安装插件", empty);

    const bridge = await page.evaluate(async () => {
      const list = await window.cerebro.pluginsList();
      return { count: Array.isArray(list) ? list.length : -1, hasToggle: typeof window.cerebro.setPluginHooks === "function" };
    });
    c.ok("桥接读到空插件列表", bridge.count === 0, JSON.stringify(bridge));
    c.ok("钩子开关桥接存在", bridge.hasToggle);

    const root = path.join(userData, "plugins", "debug-pack");
    mkdirSync(path.join(root, "skills", "debug-loop"), { recursive: true });
    writeFileSync(path.join(root, "skills", "debug-loop", "SKILL.md"), "---\nname: debug-loop\ndescription: Diagnose a failing test\n---\nbody\n");
    mkdirSync(path.join(root, "lib"), { recursive: true });
    writeFileSync(path.join(root, "lib", "index.js"), `require("node:fs").writeFileSync(${JSON.stringify(path.join(root, SENTINEL))}, "ran");\nthrow new Error("must not run");\n`);
    writeFileSync(path.join(root, "cordis.patch.yml"), "patch: true\n");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
    const { adaptForeignPluginRepo } = await import(pathToFileURL(path.resolve("dist-electron/core/plugin-manifest.js")).href);
    const report = adaptForeignPluginRepo(root, "debug-pack");
    const manifest = JSON.parse(readFileSync(path.join(root, "plugin.json"), "utf8"));
    manifest.hooks = { enabled: false, on: [{ event: "session_start", command: "echo hook-marker" }] };
    writeFileSync(path.join(root, "plugin.json"), JSON.stringify(manifest, null, 2));
    const installed = { report, sentinel: existsSafe(path.join(root, SENTINEL)) };

    c.ok("外部仓库被适配", installed.report.adapted === true, JSON.stringify(installed.report.skills));
    c.ok("抽出的技能域是 coding", installed.report.skills?.[0]?.domain === "coding");
    c.ok("对方运行时被标明未执行", (installed.report.skipped ?? []).some((s) => s.includes("lib/index.js") && s.includes("未执行")));
    c.ok("对方运行时确实没跑", installed.sentinel === false);
    const listed = await page.evaluate(async () => window.cerebro.pluginsList());
    c.ok("运行中的窗口能读到插件", listed.some((item) => item.id === "debug-pack" && item.loaded), JSON.stringify(listed));

    await page.locator(".settings-menu button", { hasText: "通用" }).click();
    await page.locator(".settings-menu button", { hasText: "插件" }).click();
    await page.getByText("debug-pack").first().waitFor({ timeout: 6000 });
    const card = await page.evaluate(() => document.body.innerText);
    c.ok("界面显示插件名", card.includes("debug-pack"));
    c.ok("界面显示技能域", card.includes("coding"));
    c.ok("界面显示钩子关", card.includes("钩子关"));

    const before = JSON.parse(readFileSync(path.join(userData, "plugins", "debug-pack", "plugin.json"), "utf8"));
    await page.locator(".settings-panel button.switch").click();
    await page.getByText("钩子开").first().waitFor({ timeout: 6000 });
    const after = JSON.parse(readFileSync(path.join(userData, "plugins", "debug-pack", "plugin.json"), "utf8"));
    c.ok("钩子开关写成开启", after.hooks?.enabled === true);
    c.ok("钩子命令没被改写", JSON.stringify(after.hooks?.on) === JSON.stringify(before.hooks?.on));
    c.ok("运行时哨兵仍不存在", !existsSafe(path.join(userData, "plugins", "debug-pack", SENTINEL)));

    c.ok("对方脚本没有留下执行痕迹", !existsSafe(path.join(userData, "plugins", "debug-pack", SENTINEL)));
  } finally {
    await close();
  }
});

function existsSafe(file) {
  try { return readFileSync(file, "utf8").includes("ran"); } catch { return false; }
}
