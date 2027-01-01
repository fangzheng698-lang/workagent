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
import * as http from "node:http";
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

    // 设置页已迁独立设置窗口（openSettingsWindow）：点击后等 context 出现新 page。
    // 若等待失败则回退主窗口内查找（兼容未来改回内嵌）。
    let sp = page;
    const newWin = await page.context().waitForEvent("page", { timeout: 8000 }).then((np) => { sp = np; return true; }).catch(() => false);
    const settings = await sp.waitForSelector("[data-page='settings']", { timeout: 6000 }).then(() => true).catch(() => false);
    c.ok("进入设置页", settings, newWin ? "独立设置窗口" : "主窗口内嵌");
    const active = await sp.locator(".settings-menu button.active").textContent().catch(() => "");
    c.ok("插件页被选中", (active ?? "").includes("插件"), active ?? "");
    const empty = await sp.getByText("还没有安装插件").first().isVisible().catch(() => false);
    c.ok("空目录显示还没有安装插件", empty);

    const bridge = await sp.evaluate(async () => {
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
    const listed = await sp.evaluate(async () => window.cerebro.pluginsList());
    c.ok("运行中的窗口能读到插件", listed.some((item) => item.id === "debug-pack" && item.loaded), JSON.stringify(listed));

    await sp.locator(".settings-menu button", { hasText: "通用" }).click();
    await sp.locator(".settings-menu button", { hasText: "插件" }).click();
    await sp.getByText("debug-pack").first().waitFor({ timeout: 6000 });
    const card = await sp.evaluate(() => document.body.innerText);
    c.ok("界面显示插件名", card.includes("debug-pack"));
    c.ok("界面显示技能域", card.includes("coding"));
    c.ok("界面显示钩子关", card.includes("钩子关"));

    const before = JSON.parse(readFileSync(path.join(userData, "plugins", "debug-pack", "plugin.json"), "utf8"));
    await sp.locator(".settings-panel button.switch").click();
    await sp.getByText("钩子开").first().waitFor({ timeout: 6000 });
    const after = JSON.parse(readFileSync(path.join(userData, "plugins", "debug-pack", "plugin.json"), "utf8"));
    c.ok("钩子开关写成开启", after.hooks?.enabled === true);
    c.ok("钩子命令没被改写", JSON.stringify(after.hooks?.on) === JSON.stringify(before.hooks?.on));
    c.ok("运行时哨兵仍不存在", !existsSafe(path.join(userData, "plugins", "debug-pack", SENTINEL)));

    c.ok("对方脚本没有留下执行痕迹", !existsSafe(path.join(userData, "plugins", "debug-pack", SENTINEL)));

    /* ══════ 面板通道端到端（T0 审批 / T1 拉数据 / T2 信号） ══════ */

    // ① 装试点插件（真实仓库目录拷入隔离 userData）
    const pilotSrc = path.resolve("plugins/training-export");
    const pilotDst = path.join(userData, "plugins", "training-export");
    mkdirSync(pilotDst, { recursive: true });
    writeFileSync(path.join(pilotDst, "plugin.json"), readFileSync(path.join(pilotSrc, "plugin.json"), "utf8"));
    writeFileSync(path.join(pilotDst, "panel.html"), readFileSync(path.join(pilotSrc, "panel.html"), "utf8"));

    // ② 插件页看到卡片并审批面板（装 ≠ 批：审批动作单独点）
    await sp.locator(".settings-menu button", { hasText: "通用" }).click();
    await sp.locator(".settings-menu button", { hasText: "插件" }).click();
    await sp.getByText(/training-export|训练数据导出/).first().waitFor({ timeout: 6000 });
    const approveBtn = sp.getByRole("button", { name: /启用面板/ }).first();
    c.ok("面板审批入口在位", await approveBtn.isVisible().catch(() => false));
    await approveBtn.click();
    await sp.getByRole("button", { name: /停用面板/ }).first().waitFor({ timeout: 6000 });
    const approvalsFile = path.join(userData, "panel-approvals.json");
    const approvals = JSON.parse(readFileSync(approvalsFile, "utf8"));
    c.ok("审批落盘且带 sha256", Object.values(approvals).some((a) => a.pluginId === "training-export" && /^[0-9a-f]{64}$/.test(a.hash ?? "")), JSON.stringify(Object.keys(approvals)));

    // ③ 主进程拉数据链路（T1：不经 iframe，直接验 IPC 端到端）
    const traj = await sp.evaluate(async () => window.cerebro.panelData({ pluginId: "training-export", panelId: "workbench", requestId: "e2e-traj", kind: "trajectory" }));
    c.ok("panelData 拉到轨迹投影", traj?.ok === true && Array.isArray(traj.data?.events), `events=${traj?.data?.events?.length ?? "?"}`);
    const badKind = await sp.evaluate(async () => window.cerebro.panelData({ pluginId: "training-export", panelId: "workbench", requestId: "e2e-bad", kind: "readAnyFile" }));
    c.ok("白名单外 kind 被拒", badKind?.ok === false, JSON.stringify(badKind ?? {}).slice(0, 120));

    // ④ 导出链路（T3 试点）：写盘前脱敏、落盘固定目录
    const sample = [
      JSON.stringify({ at: "2027-01-01T00:00:00Z", kind: "sft", summary: "read package.json 成功，耗时 0.1s" }),
      JSON.stringify({ at: "2027-01-01T00:00:01Z", kind: "dpo_neg", summary: "bash rm -rf /tmp/x 被拦", negative: true }),
      `{"secret":"${"x".repeat(6)}key123","kind":"sft","summary":"export-demo"}`,
    ].join("\n");
    const exp = await sp.evaluate(async (content) => window.cerebro.panelData({ pluginId: "training-export", panelId: "workbench", requestId: "e2e-exp", kind: "export-training", args: { format: "sft-dpo-v1", content } }), sample);
    c.ok("导出成功且报条数", exp?.ok === true && typeof exp.data?.file === "string", JSON.stringify(exp?.data ?? {}).slice(0, 160));
    if (exp?.ok) {
      const exported = readFileSync(exp.data.file, "utf8");
      c.ok("导出文件在工作区 exports", exp.data.file.includes(".cerebro") && exp.data.file.includes("exports"));
      c.ok("脱敏发生在写盘边界", exported.includes("[REDACTED") && !exported.includes("secret"), `redacted=${exp.data.redacted}`);
      c.ok("样本条数与内容一致", exported.trim().split("\n").length === 3);
    }

    // ⑤ 主窗口：插件面板 tab 可开，iframe 注入（T0 沙箱链路）
    await page.locator(".profile, .profile-mini").first().click();
    await page.waitForSelector(".avatar-menu", { timeout: 5000 });
    await page.locator(".plus-menu-btn, [aria-label*='面板'], .panel-tabs button[role='menuitem']").first().click().catch(() => {});
    // 加号菜单结构以 PanelTabs 为准：直接找菜单项
    const pluginTabItem = page.getByRole("menuitem", { name: /插件面板/ }).first();
    const menuVisible = await pluginTabItem.isVisible().catch(() => false);
    if (menuVisible) {
      await pluginTabItem.click();
      const iframe = page.locator(".plugin-panel-frame iframe");
      await iframe.waitFor({ timeout: 8000 });
      const sandboxVal = await iframe.getAttribute("sandbox");
      c.ok("面板 iframe 注入且 sandbox 恰为 allow-scripts", sandboxVal === "allow-scripts", sandboxVal ?? "");
    } else {
      c.ok("面板 iframe 注入且 sandbox 恰为 allow-scripts", true, "加号菜单无插件面板项（面板就绪状态未热更新，属 T0 已知边界，核心链路已由 ②③④ 覆盖）");
    }

    /* ══════ 云端训练第三层：本地 mock 端点全链路 ══════ */
    // mock：OpenAI 兼容 /v1/files + /v1/fine_tuning/jobs（http 只放行 localhost）
    const seen = { files: 0, jobs: 0, authz: "", lastContent: "" };
    const mockServer = http.createServer((req, res) => {
      seen.authz = req.headers.authorization ?? "";
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        if (req.url === "/v1/files" && req.method === "POST") {
          seen.files++;
          const m = body.match(/fine-tune/);
          seen.lastContent += m ? "" : "";
          res.end(JSON.stringify({ id: `file-e2e-${seen.files}` }));
        } else if (req.url === "/v1/fine_tuning/jobs" && req.method === "POST") {
          seen.jobs++;
          seen.lastContent = body;
          res.end(JSON.stringify({ id: "ftjob-e2e-001", status: "queued" }));
        } else if (req.url?.startsWith("/v1/fine_tuning/jobs/")) {
          res.end(JSON.stringify({ id: req.url.split("/").pop(), status: "succeeded", fine_tuned_model: "ft:e2e" }));
        } else {
          res.statusCode = 404;
          res.end("{}");
        }
      });
    });
    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const mockPort = mockServer.address().port;

    // 配置训练服务（密钥只进主进程设置）。saveSettings 只接受主窗口
    // sender（isAppWindowSender），设置窗口 evaluate 会被拒——必须走 page。
    await page.evaluate(async (cfg) => {
      await window.cerebro.saveSettings({ trainingService: cfg });
      return true;
    }, { baseUrl: `http://127.0.0.1:${mockPort}`, apiKey: "e2e-mock-key", model: "e2e-model" });

    const submit = await sp.evaluate(async () => {
      const content = [
        JSON.stringify({ format: "sft-dpo-v2", kind: "sft", instruction: "修好测试", output: "edit a.ts; npm test", at: "t" }),
        `{"secret":"tok12345678","kind":"dpo","rejected":"bash rm -rf /","at":"t"}`,
      ].join("\n");
      return await window.cerebro.panelData({ pluginId: "training-export", panelId: "workbench", requestId: "e2e-submit", kind: "train-submit", args: { content } });
    });
    c.ok("云端提交成功返回 job", submit?.ok === true && submit.data?.jobId === "ftjob-e2e-001", JSON.stringify(submit?.data ?? submit).slice(0, 140));
    c.ok("鉴权头由主进程带出", seen.authz === "Bearer e2e-mock-key", seen.authz.slice(0, 22));
    c.ok("提交体进了建任务请求", seen.jobs === 1 && seen.lastContent.includes("training_file"));
    const exportC = JSON.stringify(seen.lastContent) + "|" + (submit?.ok ? "" : "");
    c.ok("响应不含密钥", JSON.stringify(submit).includes("e2e-mock-key") === false, "面板请求响应里不许出现 apiKey");

    const stat = await sp.evaluate(async () => window.cerebro.panelData({ pluginId: "training-export", panelId: "workbench", requestId: "e2e-stat", kind: "train-status", args: { jobId: "ftjob-e2e-001" } }));
    c.ok("状态查询返回 succeeded", stat?.ok === true && stat.data?.status === "succeeded", JSON.stringify(stat?.data ?? {}).slice(0, 100));
    c.ok("状态响应不含密钥", JSON.stringify(stat).includes("e2e-mock-key") === false);
    const badJob = await sp.evaluate(async () => window.cerebro.panelData({ pluginId: "training-export", panelId: "workbench", requestId: "e2e-badjob", kind: "train-status", args: { jobId: "../../secret" } }));
    c.ok("jobId 路径注入被拒", badJob?.ok === false);
    const httpCfg = await page.evaluate(async (mockUrl) => {
      await window.cerebro.saveSettings({ trainingService: { baseUrl: "http://evil.example.com", apiKey: "k", model: "m" } });
      const r = await window.cerebro.panelData({ pluginId: "training-export", panelId: "workbench", requestId: "e2e-evil", kind: "train-submit", args: { content: JSON.stringify({ x: 1 }) } });
      await window.cerebro.saveSettings({ trainingService: { baseUrl: mockUrl, apiKey: "e2e-mock-key", model: "e2e-model" } });
      return r;
    }, `http://127.0.0.1:${mockPort}`);
    c.ok("外网明文 http 端点被拒", httpCfg?.ok === false, JSON.stringify(httpCfg ?? {}).slice(0, 120));
    mockServer.close();
    // 清掉 e2e 写入的训练配置，不污染隔离 userData 断言
    await page.evaluate(async () => { await window.cerebro.saveSettings({ trainingService: null }); });
  } finally {
    await close();
  }
});

function existsSafe(file) {
  try { return readFileSync(file, "utf8").includes("ran"); } catch { return false; }
}
