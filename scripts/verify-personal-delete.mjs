/**
 * 专项门禁：personal 模式（无租户）下**删除会话必须成功**。
 *
 * ## 这条门禁守住的是什么（2026-11-10 用户反馈）
 *
 * 用户点侧栏「删除会话」，弹出的是「删除失败：租户未配置」。
 * 根因不是删除逻辑，而是 `deleteConversation` 第一行的
 * `if (!tenant) return "租户未配置"` —— 个人用户根本没有租户概念
 * （main.ts 已移除硬编码兜底租户），于是**每条会话都删不掉**，
 * 报错还是企业内部才有的词。
 *
 * 同一批被这道门禁误伤的还有：建项目 / 项目内建会话 / 项目记忆 /
 * 记忆与画像读写。所以这里不只删一条会话，把这几条一起钉住。
 *
 * ## 为什么必须真跑 Electron
 *
 * 静态门禁只能证明"源码里没有那句 return"，证明不了：
 *   · 会话目录真的被删掉了（IPC 通、rmSync 真执行）
 *   · 落点是 `{ws}/local/` 而不是 `{ws}/{空}`
 *     —— 列表扫 local/、删除按空租户拼路径的话，会得到
 *        「会话目录不存在」，侧栏看得见、删不掉
 *
 * ## 隔离
 *
 * 临时工作区 + 临时 userData，不碰真实数据；`CEREBRO_TENANT_ID` 显式置空，
 * 就是个人用户的真实启动形态。
 */
import { _electron as electron } from "playwright";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(".");
const ELECTRON_BIN = path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `personal-del-${Date.now()}`;
const WS = path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`);
const UD = path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/** 造一个与真实会话同构的最小会话目录（格式见 verify-convlist-personal.mjs）。 */
function seedConv(root, id, userText) {
  const dir = path.join(root, id);
  const sdir = path.join(dir, ".cerebro", "sessions");
  fs.mkdirSync(sdir, { recursive: true });
  const now = Date.now();
  const lines = [
    { type: "session", version: 3, id: `seed-${id}`, timestamp: new Date(now).toISOString(), cwd: dir },
    {
      type: "message", id: "m1", parentId: null, timestamp: new Date(now).toISOString(),
      message: { role: "user", content: [{ type: "text", text: userText }], timestamp: now },
    },
  ];
  fs.writeFileSync(
    path.join(sdir, `2026-11-10T00-00-00-000Z_seed-${id}.jsonl`),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
  return dir;
}

/* personal 模式的真实落点：{ws}/local/_conversations（profile.ts PERSONAL_TENANT） */
const looseRoot = path.join(WS, "local", "_conversations");
const seedId = "task-1794300000001";
const seedId2 = "task-1794300000002";
const seededDir = seedConv(looseRoot, seedId, "这条必须能被删掉");
seedConv(looseRoot, seedId2, "这条留着做对照");
fs.mkdirSync(UD, { recursive: true });
/* settings.tenantId 留空 —— 与个人用户首次启动一致 */
fs.writeFileSync(path.join(UD, "cerebro-settings.json"), JSON.stringify({ tenantId: "", conversationAgents: {} }, null, 2));

console.log(`工作区: ${WS}`);
console.log(`userData: ${UD}\n`);

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
delete cleanEnv.CEREBRO_TENANT_ID; // 显式无租户 = 个人用户形态

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [
    ROOT,
    "--enable-logging",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-dev-shm-usage",
    "--no-sandbox",
  ],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    /*
     * 无人值守自动建账户（ADR-0016）：本门禁预置会话目录后直接断言 IPC，
     * 不走登录 UI。不设会停在登录门 → runtime 未启动 → 全项假红。
     */
    CEREBRO_AUTO_ACCOUNT: "1",
    /*
     * 无人值守自动建账户（ADR-0016）：本门禁预置会话目录后直接断言 IPC，
     * 不走登录 UI。不设会停在登录门 → runtime 未启动 → 全项假红。
     */
    CEREBRO_AUTO_ACCOUNT: "1",
    CEREBRO_WORKSPACE_HOST: WS,
    CEREBRO_USER_DATA: UD,
    CEREBRO_DEV_SERVER: "",
  },
  timeout: 120_000,
});

try {
  const page = await app.firstWindow({ timeout: 120_000 });
  await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});

  /* 等 preload 桥接 + 运行时起来 */
  await page.waitForFunction(() => !!window.cerebro, null, { timeout: 90_000 }).catch(() => {});
  const hasBridge = await page.evaluate(() => !!window.cerebro);
  check("preload 桥接已注入", hasBridge);
  if (!hasBridge) {
    console.log("  页面键:", await page.evaluate(() => Object.keys(window).filter((k) => /cerebr|cortex/i.test(k)).join(",") || "(无)"));
    console.log("  url:", page.url());
  }

  if (hasBridge) {
    /* 等会话列表能返回（不要求非空：运行时自建的会话也可能刚好还没落盘） */
    let list = [];
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      try {
        list = await page.evaluate(() => window.cerebro.conversations());
        if (Array.isArray(list) && list.some((c) => c.id === seedId)) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 1500));
    }
    const ids = list.map((c) => c.id);
    check("★ 个人模式能列出预置会话", ids.includes(seedId) && ids.includes(seedId2), ids.join(", ") || "(空)");

    /* ── ① 删除不是当前会话的那一条：必须成功 ── */
    const del = await page.evaluate((id) => window.cerebro.deleteConversation(id), seedId);
    check(
      "★ 删除会话成功（不再报「租户未配置」）",
      del && del.ok === true,
      del?.ok ? "" : `error=${del?.error ?? "无返回"}`,
    );
    check("★ 会话目录真的从磁盘上消失", !fs.existsSync(seededDir), seededDir);
    check("对照会话未被误删", fs.existsSync(path.join(looseRoot, seedId2)));

    const after = await page.evaluate(() => window.cerebro.conversations());
    check(
      "★ 删掉的会话不再出现在列表里",
      !after.map((c) => c.id).includes(seedId),
      after.map((c) => c.id).join(", "),
    );

    /* ── ② 同一批被误伤的路径：个人模式下建项目 / 建会话 / 项目记忆 ── */
    const proj = await page.evaluate(() => window.cerebro.createProject({ name: "个人项目" }));
    check(
      "★ 个人模式能建项目（原来同样被租户门禁挡住）",
      proj && proj.ok === true,
      proj?.ok ? proj.project.id : `error=${proj?.error ?? "无返回"}`,
    );

    if (proj?.ok) {
      const pid = proj.project.id;
      const conv = await page.evaluate((id) => window.cerebro.newProjectConversation(id), pid);
      check("个人模式能在项目内建会话", conv && conv.ok === true, conv?.ok ? conv.path : `error=${conv?.error}`);
      if (conv?.ok) {
        check("会话落在 local/_projects 下", conv.path.includes(path.join("local", "_projects", pid, "_conversations")), conv.path);
      }
      const saved = await page.evaluate(([id]) => window.cerebro.saveProjectMemory(id, "- 个人模式也能写项目记忆\n"), [pid]);
      check("个人模式能写项目记忆", saved && saved.ok === true, saved?.ok ? "" : `error=${saved?.error}`);
    }

    /* ── ③ 记忆路径不再是空串（原来 tenant 为空直接返回 ""） ── */
    const mem = await page.evaluate(() => window.cerebro.memory());
    check(
      "★ 个人模式记忆文件有落点（不是空串）",
      Boolean(mem && typeof mem.path === "string" && mem.path.includes(path.join("local", "memory"))),
      String(mem?.path ?? "(无)"),
    );

    /* 截图留证：侧栏删完之后的样子 */
    await page.waitForTimeout(1500);
    const shotDir = path.join(ROOT, ".e2e-shots");
    fs.mkdirSync(shotDir, { recursive: true });
    const shot = path.join(shotDir, `${RUN_ID}.png`);
    await page.screenshot({ path: shot });
    console.log(`\n截图: ${shot}`);
  }
} finally {
  await app.close().catch(() => {});
  /* 只清自己造的临时目录 */
  for (const d of [WS, UD]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

console.log(fails === 0 ? "\n===== 全部通过 =====" : `\n===== ${fails} 项失败 =====`);
process.exit(fails === 0 ? 0 : 1);
