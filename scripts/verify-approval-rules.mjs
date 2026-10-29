/**
 * 规则级审批的门禁 —— 真实窗口、真实 `gateShell`、真实规则文件。
 *
 * ## 为什么不用纯函数测
 *
 * `approval-rules.test.mjs` 已经把匹配逻辑钉死了（24 项）。这里要证明
 * 的是**另一件事**：规则真的接进了准入链路，且顺序正确。
 *
 * 顺序错在哪会出问题：
 *   · 规则排在 decideGate 之前 → 规则能 allow 一个本来该 block 的（越权）
 *   · 规则排在四档之后       → `exec: allow` 先放行，deny 规则永远拦不住
 * 这两种错纯函数测试都发现不了，必须走真实链路。
 *
 * ## 判据落在 outcome 上
 *
 *   allowed —— 没被拦（要么规则 allow、要么本来就只读）
 *   blocked —— 被拦（规则 deny 或既有硬底线）
 *   pending —— 会弹审批卡
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
/* 本机有 ELECTRON_RUN_AS_NODE=1，会让 Electron 退化成纯 Node、不建窗口 */
delete env.ELECTRON_RUN_AS_NODE;

const UD = fs.mkdtempSync(path.join(os.tmpdir(), "rules-ud-"));
const WS = fs.mkdtempSync(path.join(os.tmpdir(), "rules-ws-"));

/**
 * 预置规则文件。
 *
 * 故意**不**用默认样板：默认样板必须保持保守（否则用户一上手处处被拦），
 * 而门禁要验的是"规则能精确生效"，用它就不够。这里写一份能覆盖
 * 三种 action 的规则。
 */
const RULES = {
  allow: ["bash(git status)", "bash(git log:*)"],
  ask: [],
  deny: ["bash(git push:*)", "bash(git reset --hard:*)", "read(./.env)"],
};
fs.writeFileSync(path.join(UD, "policy-rules.json"), JSON.stringify(RULES, null, 2), "utf-8");

let fails = 0;
function check(name, ok, detail) {
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) fails++;
}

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
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(9000);

  /* ── ① 规则确实被读进来了 ── */
  const info = await page.evaluate(() => window.cerebro?.rulesInfo?.());
  check("规则文件被加载", info?.rules === 5, `共 ${info?.rules} 条`);
  check("规则文件路径指向 userData", String(info?.path ?? "").includes("policy-rules.json"), info?.path ?? "");

  const gate = (tool, args) => page.evaluate((r) => window.cerebro?.e2eGate?.(r), { tool, args });

  /**
   * 会话工作区的真实路径 —— 必须从运行时取，不能自己拼。
   *
   * 踩过：我以为它是 `CEREBRO_WORKSPACE_HOST` 那个临时目录，于是传了
   * `/tmp/xxx/.env` 进去，而实际工作区是
   * `<host>/tenant-xxx/_conversations/task-xxx/`。两者不同层，
   * 相对化必然失败，路径规则永远不命中 —— 看上去像"规则没生效"，
   * 其实是门禁自己构造错了输入。
   */
  const snap = await page.evaluate(() => window.cerebro?.snapshot?.());
  const WS_REAL = String(snap?.workspace ?? "");
  check("取到会话工作区路径", WS_REAL.length > 0, WS_REAL || "(空)");

  /* ── ② deny 规则真的拦住 ── */
  const push = await gate("bash", { command: "git push origin main" });
  check("deny 规则拦住 git push", push?.outcome === "blocked", `outcome=${push?.outcome}`);
  check("拦截理由点名了命中的规则", /git push/.test(push?.reason ?? ""), (push?.reason ?? "").slice(0, 60));

  const resetHard = await gate("bash", { command: "git reset --hard HEAD~3" });
  check("deny 规则拦住 git reset --hard", resetHard?.outcome === "blocked", `outcome=${resetHard?.outcome}`);

  /* ── ③ allow 规则真的放行（这是四档做不到的） ── */
  const status = await gate("bash", { command: "git status" });
  check("allow 规则放行 git status", status?.outcome === "allowed", `outcome=${status?.outcome}`);

  const log = await gate("bash", { command: "git log --oneline -5" });
  check("allow 前缀规则放行 git log", log?.outcome === "allowed", `outcome=${log?.outcome}`);

  /* ── ④ 没命中规则的命令仍走原链路（不该被规则意外放行） ── */
  const rmCmd = await gate("bash", { command: "rm -rf /tmp/nonexistent-xyz" });
  check(
    "未命中规则的命令仍走原链路（不放行）",
    rmCmd?.outcome === "pending" || rmCmd?.outcome === "blocked",
    `outcome=${rmCmd?.outcome}`,
  );

  /* ── ⑤ 路径规则 ── */
  const envRead = await gate("read", { path: `${WS_REAL}/.env` });
  check("路径规则拒绝读 .env", envRead?.outcome === "blocked", `outcome=${envRead?.outcome}`);

  const normalRead = await gate("read", { path: `${WS_REAL}/src.ts` });
  check("普通文件读取不受影响", normalRead?.outcome === "allowed", `outcome=${normalRead?.outcome}`);

  /* ── ⑥ 前缀匹配不误伤 ── */
  const pushx = await gate("bash", { command: "git pushx" });
  check(
    "前缀规则不误伤 git pushx（应落到审批而非被规则拦）",
    pushx?.outcome === "pending",
    `outcome=${pushx?.outcome}`,
  );

  /* ── ⑦ 关键：规则必须比四档更严（否则顺序错了也测不出来） ── */
  /**
   * 把 exec 档设成 allow（"少问"），再看 deny 规则是否仍然生效。
   *
   * ## 为什么这条必不可少
   *
   * 上面那些断言都在默认的 `exec: ask` 下跑。在那个配置里，规则 allow
   * 与四档 ask 的结果**看不出区别**，规则 deny 也会被 ask 掩盖 ——
   * 于是把规则判定整块挪到四档之后（顺序错），门禁照样全绿。
   * 我实测过：这么变异一次，15 项断言一条都没红。
   *
   * 只有在四档**会放行**时，规则的位置才暴露真实差异：
   *   · 规则在前 → deny 拦住（正确）
   *   · 规则在后 → 四档已 allow 并 return，deny 永远不执行（错误）
   */
  await page.evaluate(() =>
    window.cerebro?.setPolicy?.({ read: "allow", write: "allow", exec: "allow", external: "ask" }),
  );

  const pushUnderAllow = await gate("bash", { command: "git push origin main" });
  check(
    "exec=allow 时 deny 规则仍生效（规则优先于四档）",
    pushUnderAllow?.outcome === "blocked",
    `outcome=${pushUnderAllow?.outcome}`,
  );

  const plainRm = await gate("bash", { command: "npm run build" });
  check(
    "exec=allow 时未命中规则的命令正常放行",
    plainRm?.outcome === "allowed",
    `outcome=${plainRm?.outcome}`,
  );

  /* 恢复默认策略，避免影响后面的热重载断言 */
  await page.evaluate(() =>
    window.cerebro?.setPolicy?.({ read: "allow", write: "ask", exec: "ask", external: "ask" }),
  );

  /* ── ⑧ 热重载：改文件后不重启即生效 ── */
  fs.writeFileSync(
    path.join(UD, "policy-rules.json"),
    JSON.stringify({ allow: ["bash(git status)"], ask: [], deny: [] }, null, 2),
    "utf-8",
  );
  const reloaded = await page.evaluate(() => window.cerebro?.reloadRules?.());
  check("热重载读到新的规则数", reloaded?.rules === 1, `共 ${reloaded?.rules} 条`);

  const pushAfter = await gate("bash", { command: "git push origin main" });
  check(
    "移除 deny 规则后 git push 不再被规则拦",
    pushAfter?.outcome !== "blocked",
    `outcome=${pushAfter?.outcome}`,
  );
} finally {
  await app.close();
  fs.rmSync(UD, { recursive: true, force: true });
  fs.rmSync(WS, { recursive: true, force: true });
}

console.log("");
if (fails === 0) console.log("规则级审批门禁通过");
else console.log(`${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
