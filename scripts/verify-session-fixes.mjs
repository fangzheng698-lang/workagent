/**
 * 这一轮两处修复的窗口验证。不走模型，不碰用户配置。
 *
 * 1. 审批卡由主进程 requestApproval 发出。点「新建任务」后，首页不能出现整张卡，
 *    只留顶部「会话需要你的确认」。点横幅回到对话，原来那张卡还在。
 *    再从会话菜单进轨迹，轨迹页不能嵌着这张卡。
 * 2. 技能挂载走和线上相同的 bindSedimentedSkill。专家页不用点重新扫描，
 *    卡片上要出现技能名；磁盘上的专家名单也要有这一条。
 *
 * 隔离：userData 在 /tmp。窗口是这次验证自己开的。
 */
import { launchApp } from "./e2e-harness.mjs";
import * as fs from "node:fs";
import * as path from "node:path";

const SKILL = "verify-owned-skill";
let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails += 1;
};

const app = await launchApp({
  tag: "session-fixes",
  env: { CEREBRO_E2E: "1" },
  readyTimeoutMs: 90_000,
});

/**
 * 干净环境会停在「连接模型」。这不是这次要验的缺陷。
 * 走产品自己的「稍后配置」，和用户点那颗按钮同一条路。
 */
const page = app.page;

if (!app.ready) {
  const skip = page.getByRole("button", { name: "稍后配置，先用本地能力" });
  if (await skip.count()) {
    await skip.click();
  } else {
    await page.evaluate(() => sessionStorage.setItem("cortex:setup-skipped", "1"));
    await page.reload({ waitUntil: "domcontentloaded" });
  }
  const up = await page.waitForFunction(async () => {
    const s = await window.cerebro?.snapshot?.().catch(() => null);
    return Boolean(s?.workspace);
  }, null, { timeout: 60_000 }).then(() => true).catch(() => false);
  check("跳过模型配置后运行时起来了", up);
  if (!up) {
    await shot("session-fixes-not-ready");
    await app.close();
    process.exit(1);
  }
}

const shot = async (name) => {
  try {
    const file = path.resolve(".shot", `${name}.png`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await page.screenshot({ path: file, fullPage: false });
    console.log(`截图：${file}`);
  } catch { /* 窗口可能已经关了 */ }
};

try {
  const snap = await page.evaluate(async () => window.cerebro.snapshot());
  const convA = snap?.conversationId || "";
  check("拿到当前会话", Boolean(convA), convA);

  const cardBefore = await page.locator(".approval-card").count();
  check("发卡前没有审批卡", cardBefore === 0, `count=${cardBefore}`);

  const hold = await page.evaluate(
    (cmd) => window.cerebro.e2eHoldApproval(cmd),
    "echo session-fixes-hold",
  );
  check("主进程发出审批卡", hold?.ok === true, hold?.error || hold?.id || "");
  const sawCard = await page.waitForSelector(".approval-card", { timeout: 8_000 })
    .then(() => true).catch(() => false);
  check("对话里出现了审批卡", sawCard);
  if (!sawCard) {
    await shot("session-fixes-no-card");
    throw new Error("审批卡没出现，切页断言没有意义");
  }

  /* 新建任务只登记待建，不换 runtime。卡不能跟到首页。 */
  await page.locator("[data-nav='chat']").click();
  await page.waitForTimeout(500);
  const home = await page.evaluate(() => {
    const box = document.querySelector(".composer-input");
    return {
      cards: document.querySelectorAll(".approval-card").length,
      banner: document.querySelector(".confirm-banner")?.innerText || "",
      placeholder: box instanceof HTMLTextAreaElement ? box.placeholder : "",
    };
  });
  check("新建任务页没有整张审批卡", home.cards === 0, `count=${home.cards}`);
  check("新建任务页有顶部确认提示", home.banner.includes("会话需要你的确认"), home.banner.replace(/\s+/g, " "));
  check("新建任务页停在首页，不是把对话页藏起来", home.placeholder.includes("告诉我你想做什么"), home.placeholder);

  await page.locator(".confirm-banner").click();
  await page.waitForTimeout(1500);
  const back = await page.evaluate(async (id) => ({
    cards: document.querySelectorAll(".approval-card").length,
    pending: (await window.cerebro.pendingApprovals() || []).map((a) => a.id),
    banner: document.querySelector(".confirm-banner")?.innerText || "",
    conv: (await window.cerebro.settings())?.conversationId || "",
  }), hold.id);
  check("点顶部提示回到原会话", back.conv === convA, String(back.conv));
  check("原审批卡还在，不是新开一张", back.cards >= 1 && back.pending.includes(hold.id),
    `cards=${back.cards} pending=${back.pending.join(",")}`);
  check("回到对话后顶部提示收起", back.banner === "", back.banner.replace(/\s+/g, " "));

  /*
   * 切功能、切会话再回来。等确认的那一轮不能被画成「这一轮有失败」，
   * 也不能变成已完成。人还没点，任务还停在审批上。
   */
  await page.locator("[data-nav='experts']").click();
  await page.waitForSelector("[data-page='experts']", { timeout: 8_000 });
  const parked = await page.evaluate(async () => {
    const s = await window.cerebro.snapshot();
    return { conv: s?.conversationId || "", pending: (await window.cerebro.pendingApprovals() || []).length };
  });
  check("切到专家页后原会话还在，审批没被拆掉", parked.conv === convA && parked.pending >= 1,
    `conv=${parked.conv} pending=${parked.pending}`);

  /* 点「新建任务」只登记，不切 runtime。要复现「切走再回来」，必须真有第二条会话。 */
  await page.locator("[data-nav='chat']").click();
  const proj = await page.evaluate(async () => {
    const created = await window.cerebro.createProject({ name: "切会话验证" });
    if (!created?.ok) return created;
    return window.cerebro.newProjectConversation(created.project.id);
  });
  check("建出第二条会话", proj?.ok === true, proj?.error || proj?.conversationId || "");
  const convB = proj?.conversationId || "";
  if (convB) {
    const rowB = page.locator(`.recent-item[data-conv="${convB}"]`).first();
    if (!(await rowB.count())) {
      await page.locator(".proj-head", { hasText: "切会话验证" }).click();
    }
    await rowB.waitFor({ timeout: 8_000 });
    await rowB.click();
    await page.waitForTimeout(1200);
  }
  const away = await page.evaluate(async () => (await window.cerebro.settings())?.conversationId || "");
  check("侧栏点进了另一条会话", Boolean(convB) && away === convB, `now=${away}`);

  await page.locator(`.recent-item[data-conv="${convA}"]`).first().click();
  await page.waitForTimeout(1800);
  const returned = await page.evaluate(() => {
    const chat = document.querySelector(".chat-page")?.innerText || "";
    const tools = [...document.querySelectorAll(".tool-line")].map((el) => (el.innerText || "").replace(/\s+/g, " ").slice(0, 120));
    const phases = [...document.querySelectorAll(".tp-label")].map((el) => (el.innerText || "").trim());
    return {
      failed: chat.includes("这一轮有失败"),
      liveTool: tools.some((t) => t.includes("正在执行")),
      doneTool: tools.some((t) => t.includes("已执行") || t.includes("执行失败")),
      phases,
      cards: document.querySelectorAll(".approval-card").length,
      tools,
    };
  });
  check("切回后没有标成这一轮有失败", returned.failed === false, returned.phases.join(",") || "无轮次标题");
  check("切回后工具行仍是正在执行", returned.liveTool === true && returned.doneTool === false, returned.tools.join(" | ") || "没有工具行");
  check("切回后审批卡还在", returned.cards >= 1, `cards=${returned.cards}`);

  /* 轨迹从当前会话的「更多」进。没有这一步，轨迹断言不能算测到。 */
  const row = page.locator(`.recent-item[data-conv="${convA}"]`).first();
  const more = row.locator(".recent-more");
  await row.hover();
  const moreCount = await more.count();
  check("当前会话有更多菜单", moreCount > 0, `count=${moreCount}`);
  if (moreCount > 0) {
    await more.click({ force: true });
    const traceBtn = page.getByRole("button", { name: "查看轨迹" });
    await traceBtn.waitFor({ timeout: 4_000 }).catch(() => null);
    const hasTrace = await traceBtn.count();
    check("菜单里有查看轨迹", hasTrace > 0);
    if (hasTrace > 0) {
      await traceBtn.click();
      await page.waitForTimeout(500);
      const trace = await page.evaluate(() => {
        const dock = document.querySelector(".trace-mode .approval-dock");
        const card = document.querySelector(".trace-mode .approval-card");
        return {
          mode: Boolean(document.querySelector(".trace-mode")),
          cards: document.querySelectorAll(".approval-card").length,
          dockHidden: !dock || getComputedStyle(dock).display === "none",
          cardHidden: !card || getComputedStyle(card).display === "none",
          banner: document.querySelector(".confirm-banner")?.innerText || "",
        };
      });
      check("进入了轨迹页", trace.mode);
      check("轨迹页不显示整张审批卡", trace.cards === 0 || (trace.dockHidden && trace.cardHidden),
        `cards=${trace.cards} dockHidden=${trace.dockHidden}`);
      check("轨迹页仍有顶部确认提示", trace.banner.includes("会话需要你的确认"), trace.banner.replace(/\s+/g, " "));
    }
  }

  /* 专家成长。先离开对话，避免技能名只出现在对话通知里被误判。 */
  await page.locator("[data-nav='experts']").click();
  await page.waitForSelector("[data-page='experts']", { timeout: 8_000 });
  const before = await page.locator("[data-page='experts']").innerText();
  check("成长前专家页没有这次的技能名", !before.includes(SKILL));

  const bound = await page.evaluate((name) => window.cerebro.e2eBindSkill(name), SKILL);
  check("技能经真实挂载写到当前专家", bound?.ok === true, bound?.error || bound?.expertId || "");
  if (bound?.ok) {
    await page.waitForFunction((name) => {
      const root = document.querySelector("[data-page='experts']");
      return Boolean(root && root.innerText.includes(name));
    }, SKILL, { timeout: 8_000 }).catch(() => null);
    const after = await page.locator("[data-page='experts']").innerText();
    check("专家页不用重新扫描就出现技能名", after.includes(SKILL), after.slice(0, 180).replace(/\s+/g, " "));

    const settingsFile = await page.evaluate(async () => {
      const env = await window.cerebro.env();
      return env?.userData ? `${env.userData}/cerebro-settings.json` : "";
    });
    const disk = settingsFile && fs.existsSync(settingsFile)
      ? JSON.parse(fs.readFileSync(settingsFile, "utf-8"))
      : { agents: [] };
    const hit = (disk.agents ?? []).find((a) => a.id === bound.expertId);
    check("磁盘上的专家也挂了这份技能", (hit?.ownedSkills ?? []).includes(SKILL),
      `${bound.expertId}=${(hit?.ownedSkills ?? []).join(",")}`);
    const tagged = bound.file && fs.existsSync(bound.file)
      ? fs.readFileSync(bound.file, "utf-8")
      : "";
    check("技能文件记下了归属专家", tagged.includes(`x-cortex-expert: ${bound.expertId}`));
  }
} catch (err) {
  console.log(`❌ 验证中断：${err?.message ?? err}`);
  fails += 1;
  await shot(`session-fixes-${Date.now()}`);
} finally {
  await app.close();
}

console.log(fails === 0 ? "verify-session-fixes: ok" : `verify-session-fixes: ${fails} failed`);
process.exit(fails === 0 ? 0 : 1);
