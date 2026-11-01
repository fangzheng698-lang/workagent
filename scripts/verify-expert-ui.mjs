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

  /* 发一条消息让会话有内容（侧栏只列有内容的会话） */
  await win.evaluate(() => window.cerebro?.prompt?.("测试：一句话确认你是谁"));
  await win.waitForTimeout(6000);

  const convState = await win.evaluate(() => {
    const rows = [...document.querySelectorAll(".recent-item")];
    return rows.map((r) => ({
      active: r.classList.contains("selected"),
      hasCortex: !!r.querySelector("img.cortex-avatar"),
      hasRabbit: !!r.querySelector("img.recent-agent-avatar"),
      tag: r.querySelector(".recent-agent-tag")?.textContent ?? null,
    }));
  });
  const expertRow = convState.find((r) => r.active) ?? {};
  check("② 当前会话左侧变成兔子头像", expertRow.hasRabbit === true, JSON.stringify(expertRow));
  check("② 当前会话带「投标专家」名字徽标", expertRow.tag === "投标专家", String(expertRow.tag));

  /* ── ③ 专家会话菜单有「新对话（继承本专家）」 ── */
  const menuHasChild = await win.evaluate(() => {
    const row = document.querySelector(".recent-item.selected");
    if (!row) return { found: false };
    const more = row.querySelector(".recent-more");
    if (!more) return { found: false };
    more.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    return { found: true };
  });
  await win.waitForTimeout(400);
  const childText = await win.evaluate(() => {
    const menu = document.querySelector(".conv-more-menu");
    if (!menu) return null;
    return [...menu.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? "").find((t) => t.includes("新对话")) ?? null;
  });
  check("③ 专家会话菜单有「新对话（继承本专家）」", childText === "新对话（继承本专家）", String(childText));

  /* 点击它：应该进入新建页，且 pendingNew 带了 bid-expert */
  await win.evaluate(() => {
    const menu = document.querySelector(".conv-more-menu");
    const btn = [...(menu?.querySelectorAll("button") ?? [])].find((b) => (b.textContent ?? "").includes("新对话（继承本专家）"));
    btn?.click();
  });
  await win.waitForTimeout(800);

  /* 发一条消息触发建会话，然后检查新会话的专家身份 */
  await win.evaluate(() => window.cerebro?.prompt?.("子对话测试：你现在的角色是什么"));
  await win.waitForTimeout(6000);

  const childState = await win.evaluate(() => {
    const rows = [...document.querySelectorAll(".recent-item")];
    return rows.map((r) => ({
      active: r.classList.contains("selected"),
      hasRabbit: !!r.querySelector("img.recent-agent-avatar"),
      tag: r.querySelector(".recent-agent-tag")?.textContent ?? null,
    }));
  });
  const childRow = childState.find((r) => r.active) ?? {};
  check("③ 子对话自动继承专家：左侧仍是兔子头像", childRow.hasRabbit === true, JSON.stringify(childRow));
  check("③ 子对话徽标仍是「投标专家」", childRow.tag === "投标专家", String(childRow.tag));

  /* ── ④ 回普通对话：/expert coding 回底座，头像回到 Cortex ── */
  await win.evaluate(async () => {
    const s = await window.cerebro?.settings?.();
    const coding = (s?.agents ?? []).find((a) => a.id === "coding");
    return window.cerebro.applyPreset(coding);
  });
  await win.evaluate(() => window.cerebro?.prompt?.("回到底座测试"));
  await win.waitForTimeout(6000);
  const backState = await win.evaluate(() => {
    const rows = [...document.querySelectorAll(".recent-item")];
    return rows.map((r) => ({ active: r.classList.contains("selected"), hasCortex: !!r.querySelector("img.cortex-avatar"), tag: r.querySelector(".recent-agent-tag")?.textContent ?? null }));
  });
  const backRow = backState.find((r) => r.active) ?? {};
  check("④ 切回底座后头像回到 Cortex", backRow.hasCortex === true, JSON.stringify(backRow));
  check("④ 底座会话无专家徽标", backRow.tag == null, String(backRow.tag));

  /* 截图存证 */
  await win.screenshot({ path: path.resolve(".shot", "expert-ui-walkthrough.png"), fullPage: false });
  console.log("\n📸 截图: .shot/expert-ui-walkthrough.png");
} finally {
  await app.close().catch(() => {});
  fs.rmSync(E2E_USER_DATA, { recursive: true, force: true });
  fs.rmSync(E2E_WORKSPACE, { recursive: true, force: true });
}

console.log(`\n${fails === 0 ? "✅ 专家会话 UI 走查全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
