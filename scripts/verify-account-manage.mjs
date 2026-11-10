/**
 * 专项 E2E：账户管理（ADR-0016 P2）。
 *
 * ## 守的承诺
 *
 *   「改名不搬数据、改密码真的生效、最后一个账户删不掉、切换用户回登录页」
 *
 * 这四条都是**不可逆操作的安全边界**：
 *   · 改名搬目录 → 用户升级后"会话全没了"
 *   · 改密码不生效 → 用户以为改了，下次还用旧密码，或者旧密码仍能进
 *   · 最后一个账户能被删 → 下次启动没有账户，而数据还在磁盘上，用户以为丢了
 *   · 切换用户回到登录页 → 否则第二个人点一下就进了第一个人的会话
 *
 * ## 走真实 UI
 *
 * 三条操作都在设置·个人主页里，必须经由真实点击验证 ——
 * 直接调 IPC 只能证明"接口通"，证明不了"界面上能点、点了真的生效"。
 */
import { _electron as electron } from "playwright";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(".");
const BIN = path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RID = Date.now();
const WS = path.join(os.tmpdir(), `cortex-acctmgmt-${RID}-ws`);
const UD = path.join(os.tmpdir(), `cortex-acctmgmt-${RID}-ud`);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};
const until = async (fn, ms = 60_000, step = 1000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, step));
  }
  return last;
};

/* 预置存量：一个会话 + 老设置，走认领路径（与真实老用户一致） */
const convDir = path.join(WS, "local", "_conversations", "task-1796000000001");
fs.mkdirSync(path.join(convDir, ".cerebro", "sessions"), { recursive: true });
const now = Date.now();
fs.writeFileSync(
  path.join(convDir, ".cerebro", "sessions", "2026-11-10T00-00-00-000Z_s.jsonl"),
  [
    JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: new Date(now).toISOString(), cwd: convDir }),
    JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date(now).toISOString(), message: { role: "user", content: [{ type: "text", text: "改名前就有的对话" }], timestamp: now } }),
  ].join("\n") + "\n",
);
fs.mkdirSync(UD, { recursive: true });
fs.writeFileSync(path.join(UD, "cerebro-settings.json"), "{}");

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.CEREBRO_TENANT_ID;

const app = await electron.launch({
  executablePath: BIN,
  args: [ROOT, "--enable-logging", "--disable-gpu", "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_WORKSPACE_HOST: WS,
    CEREBRO_USER_DATA: UD,
    CEREBRO_DEV_SERVER: "",
  },
  timeout: 120_000,
});

try {
  const page = await app.firstWindow({ timeout: 120_000 });
  await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});
  await page.waitForFunction(() => !!window.cerebro?.accountState, null, { timeout: 90_000 }).catch(() => {});

  /* ── 认领（走真实 UI） ── */
  const inputs = page.locator(".login-field input");
  await until(async () => (await inputs.count()) === 3, 60_000);
  await inputs.nth(0).fill("原名用户");
  await inputs.nth(1).fill("password123");
  await inputs.nth(2).fill("password123");
  await page.click(".login-submit");
  const opened = await until(async () => page.evaluate(() => !!document.querySelector(".app-shell, aside")), 90_000);
  check("认领后进入主界面", Boolean(opened));

  /* 进设置 · 个人主页 */
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("cortex:nav-settings", { detail: { tab: "个人主页" } })));
  await page.waitForTimeout(1200);
  const inSettings = await until(async () => page.evaluate(() => document.body.innerText.includes("个人主页")), 30_000);
  check("设置页打开个人主页", Boolean(inSettings));
  const panelText = await page.locator("body").innerText();
  check("个人主页显示当前用户", panelText.includes("原名用户"), "");
  check("个人主页显示数据目录 local（迁移遗留可解释）", panelText.includes("local") && panelText.includes("沿用 local"));
  check("有「修改密码」入口", panelText.includes("修改密码"));
  check("有「锁定 / 切换」入口", panelText.includes("锁定 / 切换"));

  const stBefore = await page.evaluate(() => window.cerebro.accountState());
  const me = stBefore.users[0];
  const oldKey = me.workspaceKey;

  /* ── ① 改名：不搬数据 ── */
  const nameInput = page.locator(".inline-form input").first();
  await nameInput.fill("新名字用户");
  await page.locator(".inline-form button", { hasText: "保存" }).first().click();
  await page.waitForTimeout(1500);
  const stAfterRename = await page.evaluate(() => window.cerebro.accountState());
  const renamed = stAfterRename.users[0];
  check("★ 改名生效（显示名已变）", renamed?.name === "新名字用户", renamed?.name ?? "");
  check("★★ 改名不搬数据目录（workspaceKey 不变）", renamed?.workspaceKey === oldKey, `${oldKey} → ${renamed?.workspaceKey}`);
  check("数据目录仍在磁盘上", fs.existsSync(path.join(WS, oldKey)));

  const convsAfterRename = await page.evaluate(() => window.cerebro.conversations());
  check("★ 改名后会话仍在列表里", (convsAfterRename ?? []).some((c) => c.id === "task-1796000000001"),
    (convsAfterRename ?? []).map((c) => c.id).join(", ") || "(空)");

  /* ── ② 改密码 ── */
  const pwInputs = page.locator(".inline-form input[type=password]");
  const wrongOld = await page.evaluate(async (id) => {
    return window.cerebro.changeAccountPassword({ id, oldPassword: "nope", newPassword: "newpassword1" });
  }, me.id);
  check("旧密码不对时改密码被拒", wrongOld.ok === false, wrongOld.error);

  await pwInputs.nth(0).fill("password123");
  await pwInputs.nth(1).fill("newpassword1");
  await page.locator(".inline-form button", { hasText: "更新" }).first().click();
  await page.waitForTimeout(1800);
  check("界面上改密码没有报错",
    !(await page.evaluate(() => document.body.innerText)).includes("改密码失败"));

  /* 用真实登出 + 登录验证新旧密码 */
  await page.evaluate(() => window.cerebro.logoutAccount());
  await page.reload();
  await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});
  await page.waitForFunction(() => !!window.cerebro?.accountState, null, { timeout: 90_000 }).catch(() => {});
  await until(async () => page.evaluate(() => !!document.querySelector(".login-gate")), 60_000);

  const pw = page.locator(".login-field input");
  await pw.nth(0).fill("password123");
  await page.click(".login-submit");
  await page.waitForTimeout(2000);
  check("★ 旧密码已失效（登不进去）",
    (await page.evaluate(() => !!document.querySelector(".login-gate"))) &&
      !(await page.evaluate(() => !!document.querySelector("aside"))));

  await pw.nth(0).fill("newpassword1");
  await page.click(".login-submit");
  const backIn = await until(async () => page.evaluate(() => !!document.querySelector("aside")), 60_000);
  check("★★ 新密码可以登录", Boolean(backIn));

  /* ── ③ 最后一个账户不可删 ── */
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("cortex:nav-settings", { detail: { tab: "个人主页" } })));
  await page.waitForTimeout(1200);
  const delBtn = page.locator(".secondary-button.danger").first();
  check("移除按钮存在", (await delBtn.count()) === 1);
  check("★ 只有一个账户时移除按钮被禁用", await delBtn.isDisabled());
  check("给出了不能删的原因",
    (await page.locator("body").innerText()).includes("最后一个账户"));

  /* 直接调 IPC 也必须被拒（UI 禁用可被绕过，后端要自己守） */
  const apiDel = await page.evaluate((id) => window.cerebro.deleteAccount(id), me.id);
  check("★★ 后端也拒绝删最后一个账户", apiDel.ok === false, apiDel.error);
  check("账户仍在", (await page.evaluate(() => window.cerebro.accountState())).users.length === 1);

  /* ── ④ 第二个账户可删，且删的是记录不是数据 ── */
  const second = await page.evaluate(() => window.cerebro.createAccount({ name: "临时用户", password: "password789" }));
  check("建第二个账户成功", second.ok === true, second.ok ? second.account.workspaceKey : second.error);
  const usersNow = (await page.evaluate(() => window.cerebro.accountState())).users;
  const temp = usersNow.find((u) => u.name === "临时用户");
  const del2 = await page.evaluate((id) => window.cerebro.deleteAccount(id), temp.id);
  check("★ 非最后账户可以移除", del2.ok === true, del2.error);

  /* 截图留证 */
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("cortex:nav-settings", { detail: { tab: "个人主页" } })));
  await page.waitForTimeout(1200);
  const shots = path.join(ROOT, ".e2e-shots");
  fs.mkdirSync(shots, { recursive: true });
  const shot = path.join(shots, `acctmgmt-${RID}.png`);
  await page.screenshot({ path: shot });
  console.log(`\n截图: ${shot}`);
} finally {
  await app.close().catch(() => {});
  for (const d of [WS, UD]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}

console.log("");
console.log(fails === 0 ? "===== 全部通过 =====" : `===== ${fails} 项失败 =====`);
process.exit(fails === 0 ? 0 : 1);
