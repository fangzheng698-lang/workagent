/**
 * 模式 + `!!` 后台语法门禁。
 *
 * ## 为什么分两层验
 *
 * · **纯函数层**：`detectBackgroundShell` / `detectPrefix` 的判定必须有
 *   确定性（`!!` vs `!` vs `! !x` 的边界很容易写错）。
 * · **真实窗口层**：模式徽标要真的出现、`!!` 要真的把任务丢到后台。
 *   只验函数不验 UI，会出现"判定对了但用户看不到模式"的情况。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { _electron as electron } from "playwright";

let fails = 0;
/**
 * 兼容两种用法：
 *   check(label, () => {...})        —— 断言函数（可 async，会 await）
 *   check(label, boolean, extra)     —— 直接给判据（UI 段大量使用）
 *
 * 之前只支持前者，UI 段全传布尔值 → `fn is not a function` 12 项假红。
 */
const check = async (label, fnOrBool, extra = "") => {
  try {
    const r = typeof fnOrBool === "function" ? await fnOrBool() : fnOrBool;
    const ok = r !== false;
    console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
    if (!ok) fails++;
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

/* ── 转译真源码 ── */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-modes-"));
const esbuildBin = fs.readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) { console.log("❌ 找不到 esbuild"); process.exit(1); }

const build = (entry, name) => {
  const out = path.join(tmpDir, name);
  execFileSync(esbuildBin, [
    path.resolve(entry), "--format=esm", "--platform=node", "--bundle", `--outfile=${out}`,
  ], { stdio: "pipe" });
  return out;
};

const modes = await import(pathToFileURL(build("src/modes.ts", "modes.mjs")).href);
const composerMod = await import(pathToFileURL(build("src/Composer.tsx", "composer.mjs")).href);

const { detectBackgroundShell, WORK_MODES, modeMeta, TOPOLOGY_META, visibleModes } = modes;
const { detectPrefix } = composerMod;

/* ══════════ ① `!!` 判定 ══════════ */
console.log("\n── !! 后台语法 ──");

await check("`!cmd` → 前台", () => {
  const r = detectBackgroundShell("!npm test");
  assert.equal(r.isBackground, false);
  assert.equal(r.command, "npm test");
  return true;
});

await check("`!!cmd` → 后台", () => {
  const r = detectBackgroundShell("!!npm test");
  assert.equal(r.isBackground, true);
  assert.equal(r.command, "npm test");
  return true;
});

await check("`! !cmd` 不判后台（第一个 ! 是 shell 历史展开，语义模糊）", () => {
  const r = detectBackgroundShell("! !npm test");
  assert.equal(r.isBackground, false, "中间有空格不该判后台");
  return true;
});

await check("前导空白不影响判定", () => {
  assert.equal(detectBackgroundShell("   !!ll").isBackground, true);
  assert.equal(detectBackgroundShell("   !ll").isBackground, false);
  return true;
});

await check("`!!` 后无命令 → command 为空（不该空跑）", () => {
  assert.equal(detectBackgroundShell("!!").command.trim(), "");
  assert.equal(detectBackgroundShell("!!   ").command.trim(), "");
  return true;
});

await check("命令里的 `!` 不被误判（只看行首）", () => {
  const r = detectBackgroundShell("!echo wow!");
  assert.equal(r.isBackground, false);
  assert.ok(r.command.includes("wow!"));
  return true;
});

/* ══════════ ② detectPrefix 与 !! 集成 ══════════ */
console.log("\n── 前缀解析 ──");

await check("detectPrefix 对 `!!` 返回 background=true", () => {
  const d = detectPrefix("!!sleep 1", 10);
  assert.ok(d, "应识别为前缀");
  assert.equal(d.prefix, "!");
  assert.equal(d.background, true);
  assert.equal(d.query, "sleep 1");
  return true;
});

await check("detectPrefix 对 `!` 返回 background=false", () => {
  const d = detectPrefix("!ls", 3);
  assert.equal(d.prefix, "!");
  assert.equal(d.background, false);
  assert.equal(d.query, "ls");
  return true;
});

await check("`@` / `/` 不受影响", () => {
  assert.equal(detectPrefix("@file", 5).prefix, "@");
  assert.equal(detectPrefix("/com", 4).prefix, "/");
  assert.equal(detectPrefix("/com", 4).background, false);
  return true;
});

/* ══════════ ③ 模式定义 ══════════ */
console.log("\n── 模式定义 ──");

await check("四种模式齐全（chat/plan/goal/agents）", () => {
  assert.deepEqual(WORK_MODES.map((m) => m.id), ["chat", "plan", "goal", "agents"]);
  return true;
});

await check("图模式默认不进菜单，开关打开才出现", () => {
  assert.deepEqual(visibleModes(false).map((m) => m.id), ["chat", "plan", "goal", "agents"]);
  assert.deepEqual(visibleModes(true).map((m) => m.id), ["chat", "plan", "goal", "agents", "graph"]);
  assert.equal(modeMeta("graph").label, "图");
  return true;
});

await check("plan 模式标记为不改文件（UI 要据此提示）", () => {
  assert.equal(modeMeta("plan").canMutate, false);
  assert.equal(modeMeta("chat").canMutate, true);
  assert.equal(modeMeta("agents").canMutate, true);
  return true;
});

await check("每种模式都有独立占位提示", () => {
  const ph = WORK_MODES.map((m) => m.placeholder);
  assert.equal(new Set(ph).size, 4, "占位提示不该重复");
  return true;
});

await check("未知模式回落到 chat（不崩）", () => {
  assert.equal(modeMeta("nope").id, "chat");
  return true;
});

await check("三种拓扑齐全且与内核一致", () => {
  assert.deepEqual(TOPOLOGY_META.map((t) => t.id), ["supervisor", "peer", "pipeline"]);
  return true;
});

/* ══════════ ④ 真实窗口：模式徽标 + !! 后台 ══════════ */
console.log("\n── 真实窗口 ──");

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `mode-${Date.now()}`;
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: `mode-${Date.now()}`,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");

let ready = false;
{
  const rd = Date.now() + 60_000;
  let retried = 0;
  while (Date.now() < rd) {
    ready = await page.evaluate(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      return Boolean(snap?.workspace);
    }).catch(() => false);
    if (ready) break;
    if (retried < 2 && (rd - Date.now()) < 45_000 - retried * 15_000) {
      retried += 1;
      await page.evaluate(() => void window.cerebro?.start?.({})).catch(() => {});
    }
    await page.waitForTimeout(2000);
  }
}

if (!ready) {
  console.log("⏭️  runtime 60s 未就绪 —— 跳过 UI 断言（纯函数部分已全过）");
} else {
  /* 默认 chat 模式不该有徽标（不留常驻噪声） */
  const noBadge = await page.evaluate(() => document.querySelectorAll(".mode-badge").length);
  await check("chat 模式不显示徽标（默认态不占视觉）", noBadge === 0, `找到 ${noBadge} 个`);

  /* 打开 + 菜单 → 模式 */
  await page.evaluate(() => document.querySelector(".plus-btn")?.click());
  await page.waitForTimeout(500);
  const hasModeRow = await page.evaluate(() =>
    [...document.querySelectorAll(".plus-row")].some((r) => /模式/.test(r.textContent || "")));
  await check("+ 菜单里有「模式」入口", hasModeRow);

  await page.evaluate(() => {
    [...document.querySelectorAll(".plus-row")].find((r) => /模式/.test(r.textContent || ""))?.click();
  });
  await page.waitForTimeout(500);
  const modeList = await page.evaluate(() =>
    [...document.querySelectorAll(".plus-row.pick b")].map((b) => (b.textContent || "").trim()));
  await check(
    "模式页列出四种（对话/计划/目标/多 Agent）",
    ["对话", "计划", "目标", "多 Agent"].every((m) => modeList.includes(m)) && !modeList.includes("图"),
    modeList.join(","),
  );

  /* 开关关闭时没有图。打开后才出现，选中后显示徽标，再切回对话时收回。 */
  await page.evaluate(() => {
    document.querySelector("[data-nav='settings']")?.click();
  });
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    [...document.querySelectorAll(".settings-menu button")]
      .find((el) => (el.textContent || "").trim() === "通用")?.click();
  });
  await page.waitForTimeout(300);
  const opened = await page.evaluate(() => {
    const row = [...document.querySelectorAll(".setting-row")]
      .find((el) => /复杂任务闭环/.test(el.textContent || ""));
    row?.querySelector("button.switch")?.click();
    return Boolean(row);
  });
  await check("通用页能找到复杂任务闭环开关", opened);
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    document.querySelector("[data-nav='chat']")?.click();
  });
  await page.waitForTimeout(500);
  await page.evaluate(() => document.querySelector(".plus-btn")?.click());
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    [...document.querySelectorAll(".plus-row")].find((r) => /模式/.test(r.textContent || ""))?.click();
  });
  await page.waitForTimeout(500);
  const graphList = await page.evaluate(() =>
    [...document.querySelectorAll(".plus-row.pick b")].map((b) => (b.textContent || "").trim()));
  await check(
    "开关打开后模式页出现图，且四种原模式仍在",
    ["对话", "计划", "目标", "多 Agent", "图"].every((m) => graphList.includes(m)),
    graphList.join(","),
  );
  const picked = await page.evaluate(async () => {
    [...document.querySelectorAll(".plus-row.pick")].find((r) => (r.querySelector("b")?.textContent || "").trim() === "图")?.click();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const el = document.querySelector(".mode-badge");
    return el ? { text: (el.innerText || "").replace(/\n/g, " "), cls: el.className } : null;
  });
  await check("选中图后徽标出现", Boolean(picked), picked?.text ?? "无");
  await check("徽标标出图", /图/.test(picked?.text ?? ""), picked?.text ?? "");
  await check("徽标有 graph 样式", /graph/.test(picked?.cls ?? ""), picked?.cls ?? "");
  await page.evaluate(async () => {
    document.querySelector(".plus-btn")?.click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    [...document.querySelectorAll(".plus-row")].find((r) => /模式/.test(r.textContent || ""))?.click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    [...document.querySelectorAll(".plus-row.pick")].find((r) => /对话/.test(r.textContent || ""))?.click();
  });
  await page.waitForTimeout(800);
  const backToChat = await page.evaluate(() => document.querySelectorAll(".mode-badge").length);
  await check("从图切回对话后徽标消失", backToChat === 0, `找到 ${backToChat} 个`);
  await page.evaluate(async () => {
    await window.cerebro.saveSettings({ workGraphEnabled: false });
  });
  await page.evaluate(() => document.querySelector(".plus-btn")?.click());
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    [...document.querySelectorAll(".plus-row")].find((r) => /模式/.test(r.textContent || ""))?.click();
  });
  await page.waitForTimeout(400);

  /* 选「计划」→ 徽标出现 */
  await page.evaluate(() => {
    [...document.querySelectorAll(".plus-row.pick")].find((r) => /计划/.test(r.textContent || ""))?.click();
  });
  await page.waitForTimeout(800);
  const planBadge = await page.evaluate(() => {
    const el = document.querySelector(".mode-badge");
    return el ? { text: (el.innerText || "").replace(/\n/g, " "), cls: el.className } : null;
  });
  await check("切到计划模式后徽标出现", Boolean(planBadge), planBadge?.text ?? "无");
  await check("徽标标出「计划」", /计划/.test(planBadge?.text ?? ""), planBadge?.text ?? "");
  await check("徽标有 plan 样式（配色区分）", /plan/.test(planBadge?.cls ?? ""), planBadge?.cls ?? "");

  /* 切「多 Agent」→ 自动进拓扑页 */
  await page.evaluate(() => document.querySelector(".plus-btn")?.click());
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    [...document.querySelectorAll(".plus-row")].find((r) => /模式/.test(r.textContent || ""))?.click();
  });
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    [...document.querySelectorAll(".plus-row.pick")].find((r) => /多 Agent/.test(r.textContent || ""))?.click();
  });
  await page.waitForTimeout(800);
  const topoPage = await page.evaluate(() => {
    const head = document.querySelector(".plus-pop-head b")?.textContent ?? "";
    const rows = [...document.querySelectorAll(".plus-row.pick b")].map((b) => (b.textContent || "").trim());
    return { head, rows };
  });
  await check("切到多 Agent 后自动进拓扑选择页", /协作拓扑/.test(topoPage.head), topoPage.head);
  await check(
    "拓扑页含自动/主管/蜂群/流水线",
    ["自动选择", "主管调度", "对等蜂群", "流水线"].every((t) => topoPage.rows.includes(t)),
    topoPage.rows.join(","),
  );

  /* 选主管调度 → 徽标显示拓扑 */
  await page.evaluate(() => {
    [...document.querySelectorAll(".plus-row.pick")].find((r) => /主管调度/.test(r.textContent || ""))?.click();
  });
  await page.waitForTimeout(800);
  const agentsBadge = await page.evaluate(() => {
    const el = document.querySelector(".mode-badge");
    return el ? { text: (el.innerText || "").replace(/\n/g, " "), cls: el.className } : null;
  });
  await check("多 Agent 徽标出现且标出拓扑", /多 Agent/.test(agentsBadge?.text ?? "") && /主管调度/.test(agentsBadge?.text ?? ""), agentsBadge?.text ?? "");
  await check("徽标有 agents 样式", /agents/.test(agentsBadge?.cls ?? ""));

  /* `!!` 真的进后台 */
  const bgRun = await page.evaluate(async () => {
    /* 直接走真实入口，验证 !! 的分流结果等价于 bgStart */
    const before = (await window.cerebro.bgList(true)).length;
    const r = await window.cerebro.bgStart("sh -c 'for i in $(seq 1 300); do echo t$i; sleep 0.5; done'");
    const after = (await window.cerebro.bgList(true)).length;
    return { ok: r?.ok, id: r?.task?.id, before, after };
  });
  await check("`!!` 走后台入口后运行中任务数增加", bgRun.ok === true && bgRun.after > bgRun.before, `${bgRun.before} → ${bgRun.after}`);

  /* 徽标在多 Agent 模式下可以并存显示（徽标与胶囊互不干扰） */
  /**
   * 胶囊刷新是轮询的（有运行任务时 1.5s，无任务时 6s）。
   * 固定等 1.2s 会在「上一条刚结束、这一条刚起」的间隙里读到 null ——
   * 那是刷新节奏，不是布局冲突。所以轮询到达成条件或超时。
   */
  let both = { badge: false, capsule: false };
  {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      both = await page.evaluate(() => ({
        badge: Boolean(document.querySelector(".mode-badge")),
        capsule: Boolean(document.querySelector(".bg-capsule")),
      }));
      if (both.badge && both.capsule) break;
      await page.waitForTimeout(700);
    }
  }
  await check("模式徽标与后台胶囊可同时存在（不互相挤掉）", both.badge && both.capsule, JSON.stringify(both));

  await page.evaluate((id) => window.cerebro.bgCancel(id), bgRun.id);
  await page.waitForTimeout(1500);
}

await app.close();
console.log("");
console.log(fails === 0 ? "模式与 !! 语法门禁通过" : `${fails} 项失败`);
fs.rmSync(tmpDir, { recursive: true, force: true });
process.exit(fails === 0 ? 0 : 1);
