/**
 * 专项 E2E：账户接管会话落点（ADR-0016 P1）。
 *
 * ## 这条门禁守的承诺
 *
 *   「认领之后，我原来的会话还在；建第二个账户之后，两个人看不到彼此的会话。」
 *
 * 这两句是账户体系的全部价值。任一条不成立，功能就等于没做：
 *   · 认领丢会话 → 用户以为升级把数据弄没了
 *   · 不隔离     → 家人/同事在这台电脑上直接读到你的对话
 *
 * ## 为什么必须真跑 Electron
 *
 * 会话落点是 `identity.tenantId`（账户的 workspaceKey）→ `sessionWorkspace()`
 * → 磁盘目录，中间经过主进程、preload、渲染层三跳。任何一跳取值错，
 * 症状都是"列表里多了/少了东西"，纯逻辑门禁看不出来。
 *
 * ## 两段场景
 *
 *   A. 存量认领：预置 `{ws}/local/_conversations/*` + 旧设置文件 →
 *      走 claim → 会话列表必须非空、路径仍在 local/ 下、users.json 打了迁移标记。
 *   B. 隔离：在 A 的机器上再建第二个账户 → 会话列表必须为空 →
 *      切回 A → 列表恢复。
 */
import { _electron as electron } from "playwright";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(".");
const BIN = path.join(ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `acct-${Date.now()}`;
const WS = path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`);
const UD = path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`);

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};
const until = async (fn, ms = 60_000, step = 1200) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, step));
  }
  return last;
};

/** 与真实会话同构的最小目录（格式见 verify-convlist-personal.mjs）。 */
function seedConv(root, id, text) {
  const dir = path.join(root, id);
  const sdir = path.join(dir, ".cerebro", "sessions");
  fs.mkdirSync(sdir, { recursive: true });
  const now = Date.now();
  const line = (o) => JSON.stringify(o);
  fs.writeFileSync(
    path.join(sdir, `2026-11-10T00-00-00-000Z_seed-${id}.jsonl`),
    [
      line({ type: "session", version: 3, id: `seed-${id}`, timestamp: new Date(now).toISOString(), cwd: dir }),
      line({ type: "message", id: "m1", parentId: null, timestamp: new Date(now).toISOString(), message: { role: "user", content: [{ type: "text", text }], timestamp: now } }),
    ].join("\n") + "\n",
  );
}

/* ── 造存量环境：旧设置 + local/ 下的历史会话 ── */
const legacyConv = path.join(WS, "local", "_conversations");
seedConv(legacyConv, "task-1795000000001", "认领前就存在的对话甲");
seedConv(legacyConv, "task-1795000000002", "认领前就存在的对话乙");
fs.mkdirSync(UD, { recursive: true });
fs.writeFileSync(path.join(UD, "cerebro-settings.json"), JSON.stringify({ tenantId: "", conversationAgents: {} }, null, 2));

console.log(`工作区: ${WS}`);
console.log(`userData: ${UD}\n`);

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
delete cleanEnv.CEREBRO_TENANT_ID; // 个人用户形态：无租户环境变量

const app = await electron.launch({
  executablePath: BIN,
  args: [ROOT, "--enable-logging", "--disable-gpu", "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...cleanEnv,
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
  check("preload 暴露了账户接口", await page.evaluate(() => !!window.cerebro?.accountState));

  /* ── 无账户时：登录门挡住，App 不挂载 ── */
  const gateVisible = await until(async () => page.evaluate(() => !!document.querySelector(".login-gate")));
  check("★ 未登录时显示登录门（不是主界面）", Boolean(gateVisible));
  check(
    "★ 未登录时主界面未挂载（侧栏不存在）",
    (await page.evaluate(() => document.querySelectorAll(".recent-item").length)) === 0,
  );

  const st0 = await page.evaluate(() => window.cerebro.accountState());
  check("★ 存量用户被识别为需要认领", st0.needsClaim === true, `needsClaim=${st0.needsClaim}`);
  check("此时还没有账户", st0.users.length === 0);

  /* ── A. 认领存量数据（走真实 UI：填表 + 点按钮） ──
   *
   * ⚠️ 必须走 UI 而不是直接调 `claimAccount`。
   * 直接调 IPC 只改主进程状态，登录门的 `unlocked` 从未被置位 ——
   * 门不开、App 不挂载、`rt.start()` 永不执行，于是"会话列表空"。
   * 那是测试写法造成的假红，不是产品缺陷；而真实用户只会走 UI。
   * 这条也顺带把"表单联动 + 放行"纳入门禁覆盖。
   */
  const inputs = page.locator(".login-field input");
  check("认领页有三个输入框", (await inputs.count()) === 3, `实得 ${await inputs.count()}`);
  await inputs.nth(0).fill("甲用户");
  await inputs.nth(1).fill("password123");
  await inputs.nth(2).fill("password123");
  await page.click(".login-submit");

  /* 认领成功后登录门必须放行：主界面挂载 = 门真的开了 */
  const opened = await until(async () => page.evaluate(() => !!document.querySelector("aside")), 60_000);
  check("★ 认领并提交后登录门放行、主界面挂载", Boolean(opened));
  check("认领后登录门消失", !(await page.evaluate(() => !!document.querySelector(".login-gate"))));

  const stAfterClaim = await page.evaluate(() => window.cerebro.accountState());
  const claim = stAfterClaim.users[0]
    ? { ok: true, account: stAfterClaim.users[0] }
    : { ok: false, error: "没有账户" };
  check("★ 认领成功", claim.ok === true, claim.ok ? claim.account.workspaceKey : claim.error);
  check("★ 认领后 workspaceKey = local（复用存量目录）", claim.ok && claim.account.workspaceKey === "local", claim.ok ? claim.account.workspaceKey : "");
  check("users.json 已落盘", fs.existsSync(path.join(UD, "users.json")));

  const st1 = await page.evaluate(() => window.cerebro.accountState());
  check("认领后 activeUserId 已就位", st1.activeUserId === claim.account?.id);
  check("认领标记已写入", st1.migratedFrom === "single-user");

  /* 登录门放行后，主界面才挂载；会话列表必须能看到那两条历史会话 */
  const convs1 = await until(async () => {
    const list = await page.evaluate(() => window.cerebro.conversations()).catch(() => []);
    return Array.isArray(list) && list.length >= 2 ? list : null;
  }, 90_000);
  const ids1 = (convs1 ?? []).map((c) => c.id);
  check("★ 认领后历史会话还在（升级不丢数据）",
    ids1.includes("task-1795000000001") && ids1.includes("task-1795000000002"), ids1.join(", ") || "(空)");
  check("★ 会话仍在 local/ 下（没被搬到新目录）",
    (convs1 ?? []).every((c) => c.path.includes(path.join("local", "_conversations"))), (convs1 ?? [])[0]?.path ?? "");

  const id1 = await page.evaluate(() => window.cerebro.identity());
  check("★ 身份的 tenantId 就是 workspaceKey（local）", id1.tenantId === "local", String(id1.tenantId));

  /* 每账户设置目录：认领后的设置读写在 accounts/<id>/ 下 */
  const acctSettings = path.join(UD, "accounts", claim.account.id, "cerebro-settings.json");
  const settingsNow = await until(async () => fs.existsSync(acctSettings), 20_000);
  check("★ 设置落到账户目录 accounts/<id>/", Boolean(settingsNow), acctSettings);

  /* ── B. 建第二个账户 → 隔离 ──
   *
   * 先登出回到登录门，再点「新建账户」，同样走 UI。
   */
  await page.evaluate(() => window.cerebro.logoutAccount());
  await page.reload();
  await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});
  await page.waitForFunction(() => !!window.cerebro?.accountState, null, { timeout: 90_000 }).catch(() => {});
  const backAtGate = await until(async () => page.evaluate(() => !!document.querySelector(".login-gate")), 60_000);
  check("登出后回到登录门", Boolean(backAtGate));
  await page.click(".link-button");
  const inputs2 = page.locator(".login-field input");
  await inputs2.nth(0).fill("乙用户");
  await inputs2.nth(1).fill("password456");
  await inputs2.nth(2).fill("password456");
  await page.click(".login-submit");
  const opened2 = await until(async () => page.evaluate(() => !!document.querySelector("aside")), 60_000);
  check("★ 第二个账户创建后进入主界面", Boolean(opened2));

  const stB = await page.evaluate(() => window.cerebro.accountState());
  const second = stB.users.find((u) => u.name === "乙用户")
    ? { ok: true, account: stB.users.find((u) => u.name === "乙用户") }
    : { ok: false, error: "未找到乙用户" };
  check("★ 建第二个账户成功", second.ok === true, second.ok ? second.account.workspaceKey : second.error);
  check("★ 第二个账户的目录名与第一个不同（不串号）",
    second.ok && second.account.workspaceKey !== claim.account.workspaceKey,
    second.ok ? `${claim.account.workspaceKey} vs ${second.account.workspaceKey}` : "");

  const convs2 = await until(async () => {
    const list = await page.evaluate(() => window.cerebro.conversations()).catch(() => []);
    return Array.isArray(list) ? list : null;
  }, 60_000);
  const ids2 = (convs2 ?? []).map((c) => c.id);
  check("★★ 第二个账户看不到甲用户的会话（隔离生效）",
    !ids2.includes("task-1795000000001") && !ids2.includes("task-1795000000002"),
    ids2.join(", ") || "(空)");
  check("★ 第二个账户的会话落点不带 local",
    (convs2 ?? []).every((c) => !c.path.includes(path.join("local", "_conversations"))),
    (convs2 ?? [])[0]?.path ?? "(无会话)");

  /* ── C. 切回甲用户 → 数据回来（登出后走锁屏页登录） ── */
  await page.evaluate(() => window.cerebro.logoutAccount());
  await page.reload();
  await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});
  await page.waitForFunction(() => !!window.cerebro?.accountState, null, { timeout: 90_000 }).catch(() => {});
  await until(async () => page.evaluate(() => !!document.querySelector(".login-gate")), 60_000);
  /* 两个账户时锁屏页给出选择列表；点甲用户再输密码 */
  const userBtns = page.locator(".login-user");
  check("锁屏页列出两个账户供切换", (await userBtns.count()) === 2, `实得 ${await userBtns.count()}`);
  const names = await userBtns.allTextContents();
  const idxA = names.findIndex((t) => t.includes("甲用户"));
  check("锁屏页能选到甲用户", idxA >= 0, names.join(" | "));
  if (idxA >= 0) await userBtns.nth(idxA).click();
  await inputs2.nth(0).fill("password123");
  await page.click(".login-submit");
  const opened3 = await until(async () => page.evaluate(() => !!document.querySelector("aside")), 60_000);
  check("切回甲用户进入主界面", Boolean(opened3));
  const convs3 = await until(async () => {
    const list = await page.evaluate(() => window.cerebro.conversations()).catch(() => []);
    return Array.isArray(list) && list.length >= 2 ? list : null;
  }, 90_000);
  check("★★ 切回后甲的会话恢复（隔离不是删除）",
    (convs3 ?? []).map((c) => c.id).includes("task-1795000000001"), (convs3 ?? []).map((c) => c.id).join(", "));

  /* ── D. 错误密码进不去（走 UI：登出后输错，门必须仍关着） ── */
  await page.evaluate(() => window.cerebro.logoutAccount());
  await page.reload();
  await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});
  await page.waitForFunction(() => !!window.cerebro?.accountState, null, { timeout: 90_000 }).catch(() => {});
  await until(async () => page.evaluate(() => !!document.querySelector(".login-gate")), 60_000);
  const pwInput = page.locator(".login-field input");
  await pwInput.nth(0).fill("nope-wrong");
  await page.click(".login-submit");
  await page.waitForTimeout(2500);
  check("★ 错误密码登不进去（门仍关着）",
    (await page.evaluate(() => !!document.querySelector(".login-gate"))) &&
      !(await page.evaluate(() => !!document.querySelector("aside"))));
  check("错误密码给出提示",
    /密码不正确/.test(await page.evaluate(() => document.querySelector(".login-error")?.textContent ?? "")));

  /* ── E. 每账户设置互不影响（真实文件层面） ── */
  const aSettings = path.join(UD, "accounts", claim.account.id);
  const bSettings = path.join(UD, "accounts", second.account.id);
  check("两个账户各有独立设置目录", fs.existsSync(aSettings) && fs.existsSync(bSettings), `${aSettings} | ${bSettings}`);

  /* 截图留证 */
  await page.waitForTimeout(1200);
  const shots = path.join(ROOT, ".e2e-shots");
  fs.mkdirSync(shots, { recursive: true });
  const shot = path.join(shots, `${RUN_ID}.png`);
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
