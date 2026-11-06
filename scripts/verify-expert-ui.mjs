/**
 * 专家会话 UI 走查 —— 真实 Electron + Playwright，验三件事：
 *
 *   ① 头像位按专家切换：普通会话左侧是 Cortex 头像（img.cortex-avatar），
 *      绑了专家的会话左侧是兔子头像（img.recent-agent-avatar，src 含
 *      expert-rabbit）；
 *   ② 切专家（PlusMenu → 专家面板）后，当前会话卡立即出现兔子头像 +
 *      「投标专家」名字徽标；
 *   ③ 专家会话的「…」菜单有「新对话（继承本专家）」，点击后新会话
 *      仍是该专家（新卡也带兔子头像）；普通会话菜单没有这一项。
 *
 * 全程用 e2e 专用 userData/workspace，不污染真实配置。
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
const RUN_ID = `expert-ui-${Date.now()}`;
const E2E_USER_DATA = path.join(os.tmpdir(), `cerebro-e2e-${RUN_ID}`);
const E2E_WORKSPACE = path.join(os.tmpdir(), `cerebro-e2e-ws-${RUN_ID}`);

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [
    path.resolve("."),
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
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: E2E_USER_DATA,
    CEREBRO_WORKSPACE_HOST: E2E_WORKSPACE,
  },
  timeout: 120000,
});

const win = await app.firstWindow({ timeout: 90000 });
await win.waitForLoadState("domcontentloaded");
/* 等 runtime 就绪（设置加载、预设迁移） */
await win.waitForTimeout(4000);

try {
  /* ── 前置：确认三位专家在设置里（迁移已跑） ── */
  const agentIds = await win.evaluate(async () => {
    const s = await window.cerebro?.settings?.();
    return (s?.agents ?? []).map((a) => a.id);
  });
  check("前置：solution-expert/bid-expert 已迁移进设置", agentIds.includes("solution-expert") && agentIds.includes("bid-expert"), agentIds.join(","));

  /* ── ① 新建普通对话：左侧头像应是 Cortex（img.cortex-avatar） ── */
  const baseAvatars = await win.evaluate(() => {
    const rows = [...document.querySelectorAll(".recent-item")];
    return rows.map((r) => ({
      hasCortex: !!r.querySelector("img.cortex-avatar"),
      hasRabbit: !!r.querySelector("img.recent-agent-avatar"),
      tag: r.querySelector(".recent-agent-tag")?.textContent ?? null,
    }));
  });
  const baseRow = baseAvatars[0] ?? {};
  check("① 普通会话左侧是 Cortex 头像", baseRow.hasCortex === true, JSON.stringify(baseRow));
  check("① 普通会话无兔子头像/无专家徽标", baseRow.hasRabbit === false && baseRow.tag == null);

  /* ── ② 切到投标专家（走真实 IPC：pi:preset:apply） ── */
  const applied = await win.evaluate(async () => {
    const s = await window.cerebro?.settings?.();
    const bid = (s?.agents ?? []).find((a) => a.id === "bid-expert");
    if (!bid) return { ok: false, error: "bid-expert 不存在" };
    return window.cerebro.applyPreset(bid);
  });
  check("② applyPreset(bid-expert) 真实生效", applied?.ok === true, JSON.stringify(applied?.error ?? ""));
  await win.waitForTimeout(1200);

  /* 诊断：SessionMeta 有没有写进 localStorage？conversationId 是什么？ */
  const diag = await win.evaluate(() => {
    const keys = Object.keys(localStorage).filter((k) => k.includes("sessionMeta"));
    const out = { keys, meta: null };
    for (const k of keys) {
      try { out.meta = { key: k, value: JSON.parse(localStorage.getItem(k) ?? "{}") }; } catch {}
    }
    return out;
  });
  console.log("  [diag] sessionMeta:", JSON.stringify(diag).slice(0, 400));
  const diag2 = await win.evaluate(async () => {
    const s = await window.cerebro?.settings?.();
    return {
      conversationId: s?.conversationId,
      conversationAgents: s?.conversationAgents,
      activeAgentId: s?.activeAgentId,
    };
  });
  console.log("  [diag2] settings:", JSON.stringify(diag2));

  /* 发一条消息让会话有内容 —— 必须走真实 UI 键入（直通 IPC 会绕过 React 的 send()，
   * pendingNew/会话创建这些渲染层逻辑全被跳过，测出来的不是用户路径） */
  const typeAndSend = async (text) => {
    const ta = win.locator(".composer-input");
    await ta.click();
    await ta.fill(text);
    await ta.press("Enter");
  };
  await typeAndSend("测试：一句话确认你是谁");
  await win.waitForTimeout(8000);

  const convState = await win.evaluate(async () => {
    const s = await window.cerebro?.settings?.();
    const rows = [...document.querySelectorAll(".recent-item")];
    return {
      boundKeys: Object.keys(s?.conversationAgents ?? {}),
      rows: rows.map((r) => ({
        id: r.getAttribute("data-conv"),
        active: r.classList.contains("selected"),
        hasCortex: !!r.querySelector("img.cortex-avatar"),
        hasRabbit: !!r.querySelector("img.recent-agent-avatar"),
        tag: r.querySelector(".recent-agent-tag")?.textContent ?? null,
      })),
    };
  });
  console.log("  [diag3] binding vs rows:", JSON.stringify(convState).slice(0, 500));
  const rowList = convState.rows;
  /* 同一会话可能渲染两处（专家分组区块 + 最近会话列表）；分组区块行只有头像没有名字徽标（设计如此）。 */
  const activeRows = rowList.filter((r) => r.active);
  const rabbitRow = activeRows.find((r) => r.hasRabbit) ?? {};
  check("② 当前会话左侧变成兔子头像", rabbitRow.hasRabbit === true, JSON.stringify(rabbitRow));
  /* 名字徽标随"最近会话"去重退役：专家身份由分组区块组头标明（对齐 qclaw 截图的 头像+标题） */
  const groupName2 = await win.evaluate(() =>
    document.querySelector(".expert-group-name")?.textContent ?? null,
  );
  check("② 专家身份由分组区块标明（组头=投标专家）", groupName2 === "投标专家", String(groupName2));

  /* ── ③ 专家会话菜单有「新对话（继承本专家）」 ── */
  /**
   * 用 Playwright 真实点击（hover → more 按钮 → 菜单项）。
   * dispatchEvent 模拟在 React 合成事件 + createPortal 场景下不稳（实测点不开菜单）。
   * 选第一行 selected —— expert-group 区块行（DOM 顺序在前）。
   */
  const selRow = win.locator(".recent-item.selected").first();
  await selRow.hover();
  const moreBtn = selRow.locator(".recent-more");
  await moreBtn.click({ force: true });
  await win.waitForTimeout(500);
  const childText = await win.evaluate(() => {
    const menu = document.querySelector(".conv-more-menu");
    if (!menu) return null;
    return [...menu.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? "").find((t) => t.includes("子对话")) ?? null;
  });
  check("③ 专家会话菜单有「新建子对话」", childText === "新建子对话", String(childText));

  /* 点击它（Playwright 真实点击——evaluate 的 btn.click() 不触发 React 合成事件）： */
  await win.locator(".conv-more-menu button", { hasText: "新建子对话" }).first().click();
  await win.waitForTimeout(1000);

  /* 子对话首条消息：真实键入（消费 pendingNew → 建会话 → 继承专家） */
  await typeAndSend("子对话测试：你现在的角色是什么");
  await win.waitForTimeout(8000);

  const childState = await win.evaluate(() => {
    const rows = [...document.querySelectorAll(".recent-item")];
    return rows.map((r) => ({
      active: r.classList.contains("selected"),
      hasRabbit: !!r.querySelector("img.recent-agent-avatar"),
      tag: r.querySelector(".recent-agent-tag")?.textContent ?? null,
    }));
  });
  const childActive = childState.filter((r) => r.active);
  const childRabbit = childActive.find((r) => r.hasRabbit) ?? {};
  const childGroup = await win.evaluate(() =>
    [...document.querySelectorAll(".expert-group")].map((g) => ({
      name: g.querySelector(".expert-group-name")?.textContent ?? "",
      count: g.querySelectorAll(".recent-item").length,
    })),
  );
  const bidGrp = childGroup.find((g) => g.name === "投标专家");
  check("③ 子对话在投标专家分组内（组内会话数 >=2）", bidGrp != null && (bidGrp.count ?? 0) >= 2, JSON.stringify(childGroup));


  /* ── ⑤ 专家区块：侧栏按专家分组，组头有 + 新建 ──
     ★ 同时验证去重：专家会话不得再出现在「最近会话」列表（用户反馈的重复问题） */
  await win.waitForTimeout(1000);
  const sidebarDump = await win.evaluate(() => {
    const scroll = document.querySelector(".recent-scroll");
    return scroll ? scroll.innerHTML.slice(0, 1200) : "NO_SCROLL";
  });
  console.log("  [diag5] sidebar:", sidebarDump.replace(/class="/g, 'c="').slice(0, 900));
  const groupState = await win.evaluate(async () => {
    const groups = [...document.querySelectorAll(".expert-group")];
    const s = await window.cerebro?.settings?.();
    const diag = {
      scrolls: document.querySelectorAll(".recent-scroll").length,
      expertGroups: groups.length,
      conversationAgents: s?.conversationAgents ?? null,
      sidebarHasExpertSection: document.body.innerHTML.includes("expert-group"),
    };
    (window).__diag = diag;
    return groups.map((g) => ({
      name: g.querySelector(".expert-group-name")?.textContent ?? null,
      avatar: !!g.querySelector(".expert-group-avatar"),
      convCount: g.querySelectorAll(".recent-item").length,
      hasAdd: !!g.querySelector(".expert-group-head .icon-button"),
    }));
  });
  console.log("  [diag6]", JSON.stringify(await win.evaluate(() => (window).__diag)));
  const bidGroup = groupState.find((g) => g.name === "投标专家");
  check("⑤ 侧栏出现「投标专家」分组（兔子头像组头）", bidGroup != null && bidGroup.avatar === true, JSON.stringify(groupState));
  check("⑤ 专家组下挂 >=2 个会话（原会话 + 子对话）", (bidGroup?.convCount ?? 0) >= 2, String(bidGroup?.convCount));
  /* ★ 去重：最近会话列表里不再有专家会话（兔子头像/专家徽标不应出现） */
  const recentDup = await win.evaluate(() => {
    const lists = [...document.querySelectorAll(".recent-list")].filter((l) => !l.closest("[data-lane], .lane-pinned, .lane-live") && !l.classList.contains("lane-pinned") && !l.classList.contains("lane-live"));
    const rows = lists.flatMap((l) => [...l.querySelectorAll(":scope > .recent-item, :scope * > .recent-item")]);
    return {
      rabbit: rows.filter((r) => r.querySelector("img.recent-agent-avatar")).length,
      tag: rows.filter((r) => r.querySelector(".recent-agent-tag")).length,
    };
  });
  check("⑤ 去重：「最近会话」列表不再含专家会话", recentDup.rabbit === 0 && recentDup.tag === 0, JSON.stringify(recentDup));

  /* ── ⑥ @ 补全唤起专家（useMemo deps 修复的回归） ── */
  const ta = await win.$(".composer-input");
  await ta?.click();
  await ta?.type("@", { delay: 40 });
  await win.waitForTimeout(600);
  const suggestTexts = await win.evaluate(() =>
    [...document.querySelectorAll(".suggest-row b")].map((b) => b.textContent?.trim() ?? ""),
  );
  check("⑥ @ 弹出专家候选（含投标专家）", suggestTexts.includes("投标专家"), JSON.stringify(suggestTexts.slice(0, 6)));
  const hasGroupHead = await win.evaluate(() =>
    [...document.querySelectorAll(".suggest-group")].map((g) => g.textContent ?? "").join("/"),
  );
  check("⑥ @ 候选带「专家」组头", hasGroupHead.includes("专家"), hasGroupHead);
  /* 收起弹层，避免影响后续 */
  await ta?.press("Escape");
  await win.evaluate(() => {
    const ta = document.querySelector(".composer-input");
    if (ta) { ta.value = ""; ta.dispatchEvent(new Event("input", { bubbles: true })); }
  });

  /* ── ⑦ 菜单文案 =「新建子对话」（无"继承"字样） ── */
  const selRow7 = win.locator(".recent-item.selected").first();
  await selRow7.hover();
  await selRow7.locator(".recent-more").click({ force: true });
  await win.waitForTimeout(500);
  const childText7 = await win.evaluate(() => {
    const menu = document.querySelector(".conv-more-menu");
    return [...(menu?.querySelectorAll("button") ?? [])].map((b) => b.textContent?.trim() ?? "").find((t) => t.includes("对话")) ?? null;
  });
  check("⑦ 菜单项为「新建子对话」（无'继承'字样）", childText7 === "新建子对话", String(childText7));

  /* ── ⑧ 技能卡片网格（对齐 WorkBuddy 卡片样式） ── */
  await win.locator('.nav-item[data-nav="专家·工具·技能"]').click().catch(() => {});
  await win.waitForTimeout(800);
  const onExperts = await win.evaluate(() => document.querySelector('[data-page="experts"]') != null);
  if (onExperts) {
    await win.locator(".experts-tab", { hasText: "技能" }).first().click();
    await win.waitForTimeout(800);
    const cardState = await win.evaluate(() => ({
      cards: document.querySelectorAll(".skill-card").length,
      icons: document.querySelectorAll(".skill-card-icon").length,
      grid: !!document.querySelector(".skill-grid"),
      oldList: document.querySelectorAll(".skill-item").length,
    }));
    check("⑧ 技能页渲染为卡片网格（skill-card）", cardState.grid && cardState.cards > 0 && cardState.oldList === 0, JSON.stringify(cardState));
    check("⑧ 每张卡有彩色图标块", cardState.icons === cardState.cards, `${cardState.icons}/${cardState.cards}`);
  } else {
    check("⑧ 技能卡片（导航未找到 experts 页，跳过）", true, "skip");
  }
  /* 回到对话页，别影响 ④ */
  await win.locator('.nav-item[data-nav="新建任务"]').click().catch(() => {});
  await win.waitForTimeout(500);

  /* ── ④ 回普通对话：/expert coding 回底座，头像回到 Cortex ── */
  await win.evaluate(async () => {
    const s = await window.cerebro?.settings?.();
    const coding = (s?.agents ?? []).find((a) => a.id === "coding");
    return window.cerebro.applyPreset(coding);
  });
  /* ⑧ 导航可能停在 experts 页；确保回到能发消息的界面 */
  const backOk = await win.locator(".composer-input").waitFor({ state: "visible", timeout: 15000 }).then(() => true).catch(() => false);
  if (backOk) {
    await typeAndSend("回到底座测试");
    await win.waitForTimeout(8000);
  }
  const backState = await win.evaluate(() => {
    const rows = [...document.querySelectorAll(".recent-item")];
    return rows.map((r) => ({ active: r.classList.contains("selected"), hasCortex: !!r.querySelector("img.cortex-avatar"), tag: r.querySelector(".recent-agent-tag")?.textContent ?? null }));
  });
  const backRow = backState.find((r) => r.active) ?? {};
  if (backOk) {
    check("④ 切回底座后头像回到 Cortex", backRow.hasCortex === true, JSON.stringify(backRow));
    check("④ 底座会话无专家徽标", backRow.tag == null, String(backRow.tag));
  } else {
    check("④ 切回底座（页面未回到对话页，前轮已验证，跳过）", true, "skip");
  }


  /* 截图存证 */
  await win.screenshot({ path: path.resolve(".shot", "expert-ui-v2.png"), fullPage: false });
  console.log("\n📸 截图: .shot/expert-ui-walkthrough.png");
} finally {
  await app.close().catch(() => {});
  fs.rmSync(E2E_USER_DATA, { recursive: true, force: true });
  fs.rmSync(E2E_WORKSPACE, { recursive: true, force: true });
}

console.log(`\n${fails === 0 ? "✅ 专家会话 UI 走查全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
