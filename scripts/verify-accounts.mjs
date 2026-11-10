/**
 * 纯逻辑门禁：本机账户（ADR-0016 P0）。
 *
 * ## 为什么这批必须单测而不是 e2e
 *
 * 账户判定错 = 打开别人的会话、把 A 的记忆写给 B。这类缺陷只会在
 * 启动后很远的地方显形（"列表里有不该有的东西"），靠点界面很难发现。
 * 而核心逻辑是纯函数 + 显式目录参数，可以在临时目录里把每条边界跑一遍。
 *
 * ## 覆盖的边界（每条都对应一次真实可能的事故）
 *
 *   1. 哈希/校验         —— 比错就是"密码永远不对"
 *   2. 错误密码           —— 必须 false，不能因为异常而放行
 *   3. 同名账户           —— 用 name 当键会静默覆盖前一个人
 *   4. workspaceKey 冲突  —— 两个账户指向同一目录就是串号
 *   5. 坏文件             —— 静默重置会让"账户突然没了"且不知原因
 *   6. 半截写入           —— 断电后所有账户都打不开
 *   7. active 指向幽灵    —— "已登录但没人"
 *   8. 存量认领           —— 重复认领会建出第二个指向 local/ 的账户
 *   9. 最后一个账户不可删  —— 删到 0 个会让用户以为数据丢了
 *  10. 目录名逃出卷根      —— `..` 之类必须被 sanitize 掉
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_ITERATIONS,
  LEGACY_WORKSPACE_KEY,
  accountDataDir,
  activeUser,
  changePassword,
  checkPasswordPolicy,
  claimExistingData,
  createUser,
  deleteUser,
  hashPassword,
  loadUsers,
  loginUser,
  logoutUser,
  needsClaim,
  newAccountId,
  normalizeDisplayName,
  renameUser,
  sanitizeUsersFile,
  saveUsers,
  usersFileExists,
  usersFilePath,
  verifyPassword,
  workspaceKeyFor,
} from "../dist-electron/core/accounts.js";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-accounts-"));
const ud = path.join(root, "userData");
const ws = path.join(root, "ws");
fs.mkdirSync(ud, { recursive: true });
fs.mkdirSync(ws, { recursive: true });

/* ── 1. 密码哈希 ── */
{
  const auth = hashPassword("correct horse battery");
  check("哈希是 local 类型", auth.kind === "local");
  check("salt 是 32 位 hex", /^[0-9a-f]{32}$/.test(auth.salt), auth.salt.length + " 字符");
  check("hash 是 64 位 hex", /^[0-9a-f]{64}$/.test(auth.hash), auth.hash.length + " 字符");
  check("迭代次数默认 " + DEFAULT_ITERATIONS, auth.iterations === DEFAULT_ITERATIONS);
  check("★ 正确密码通过", verifyPassword("correct horse battery", auth) === true);
  check("★ 错误密码不通过", verifyPassword("correct horse batterY", auth) === false);
  check("空密码不通过", verifyPassword("", auth) === false);
  check("null auth 不通过（不抛错）", verifyPassword("x", null) === false);
  check("坏 salt 不通过（不抛错）", verifyPassword("x", { kind: "local", salt: "zz", hash: "aa", iterations: 1000 }) === false);
  check("hash 长度不对不通过", verifyPassword("x", { kind: "local", salt: auth.salt, hash: "ab", iterations: auth.iterations }) === false);

  /* 同一密码两次哈希必须不同（salt 起作用） */
  const b = hashPassword("correct horse battery");
  check(
    "★ 同一密码两次哈希不同（salt 生效，无法算一次表破解所有人）",
    b.hash !== auth.hash && b.salt !== auth.salt,
    `salt ${auth.salt.slice(0, 8)}… vs ${b.salt.slice(0, 8)}…`,
  );
  check("两个账户的密码互不通用", verifyPassword("correct horse battery", { ...b, hash: auth.hash }) === false);
}

/* ── 2. 密码策略 ── */
{
  check("7 位被拒", checkPasswordPolicy("1234567") !== null);
  check("8 位通过", checkPasswordPolicy("12345678") === null);
  check("同一字符重复被拒", checkPasswordPolicy("00000000") !== null);
  check("不强制大小写/符号", checkPasswordPolicy("aaaaaaaa1") === null);
}

/* ── 3. 名称与目录名清洗 ── */
{
  check("显示名去控制字符", normalizeDisplayName("方\u0000政") === "方 政");
  check("显示名折叠空白", normalizeDisplayName("  方   政  ") === "方 政");
  check("显示名限长 40", normalizeDisplayName("字".repeat(80)).length === 40);
  check("中文目录名保留", workspaceKeyFor("方政") === "方政");
  check("空格转连字符", workspaceKeyFor("Zhang San") === "Zhang-San");
  check("路径分隔符被替换", !workspaceKeyFor("a/b").includes("/"));
  check("★ 空名兜底 user（不能是空串）", workspaceKeyFor("") === "user");
  check("★ 纯点号不会变成 ..", workspaceKeyFor("..") === "user", workspaceKeyFor(".."));
  check("重名自动加序号", workspaceKeyFor("方政", new Set(["方政"])) === "方政-2");
  check("id 形如 u-<hex>", /^u-[0-9a-f]{16}$/.test(newAccountId()));
}

/* ── 4. 建账户 / 同名 ── */
let first = null;
{
  const r = createUser(ud, { name: "方政", password: "password123" });
  check("★ 建首个账户成功", r.ok === true, r.ok ? r.account.id : r.error);
  first = r.ok ? r.account : null;
  check("workspaceKey 取自显示名", first?.workspaceKey === "方政", first?.workspaceKey ?? "");
  check("users.json 落盘", usersFileExists(ud), usersFilePath(ud));
  check("建完即登录（active 指向新账户）", loadUsers(ud).activeUserId === first?.id);

  /* 同名第二人：不能覆盖，必须换目录 */
  const r2 = createUser(ud, { name: "方政", password: "password456" });
  check("★ 同名账户允许创建（name 不是键）", r2.ok === true, r2.ok ? r2.account.id : r2.error);
  check("★ 同名账户换了 workspaceKey（不串号）", r2.ok && r2.account.workspaceKey === "方政-2", r2.ok ? r2.account.workspaceKey : "");
  check("两个账户 id 不同", r2.ok && r2.account.id !== first?.id);
  check("文件里现在 2 个账户", loadUsers(ud).users.length === 2);

  /* 短密码被拒 */
  const bad = createUser(ud, { name: "某人", password: "123" });
  check("短密码建号被拒", bad.ok === false, bad.ok ? "" : bad.error);
  const noName = createUser(ud, { name: "   ", password: "password123" });
  check("空名字建号被拒", noName.ok === false);
}

/* ── 5. 登录 / 登出 ── */
{
  const r = loginUser(ud, first.id, "password123");
  check("★ 正确密码登录成功", r.ok === true, r.ok ? "" : r.error);
  check("登录后 activeUser 就是它", activeUser(loadUsers(ud))?.id === first.id);

  const wrong = loginUser(ud, first.id, "wrong-password");
  check("★ 错误密码登录失败", wrong.ok === false, wrong.ok ? "" : wrong.error);
  check("失败不改任何状态（仍登录着）", loadUsers(ud).activeUserId === first.id);

  const ghost = loginUser(ud, "u-nope", "password123");
  check("不存在的账户登录失败", ghost.ok === false);

  const out = logoutUser(ud);
  check("登出清空 active", out.activeUserId === "");
  check("登出保留 lastUserId（登录页预选）", out.lastUserId === first.id);
  check("登出后 activeUser 为 null", activeUser(out) === null);
}

/* ── 6. 改名不搬目录 ── */
{
  const before = loadUsers(ud).users.find((u) => u.id === first.id).workspaceKey;
  const r = renameUser(ud, first.id, "方政（工作）");
  check("改名成功", r.ok === true);
  const after = loadUsers(ud).users.find((u) => u.id === first.id);
  check("★ 改名不改 workspaceKey（不搬目录）", after.workspaceKey === before, `${before} → ${after.workspaceKey}`);
  check("显示名已更新", after.name === "方政（工作）");
}

/* ── 7. 改密码 ── */
{
  const wrongOld = changePassword(ud, first.id, "nope", "newpassword1");
  check("旧密码不对改密码失败", wrongOld.ok === false);
  const r = changePassword(ud, first.id, "password123", "newpassword1");
  check("★ 改密码成功", r.ok === true, r.ok ? "" : r.error);
  check("新密码可登录", loginUser(ud, first.id, "newpassword1").ok === true);
  check("旧密码已失效", loginUser(ud, first.id, "password123").ok === false);
  logoutUser(ud);
}

/* ── 8. 坏文件不崩 + 备份 ── */
{
  const bad = path.join(root, "bad-ud");
  fs.mkdirSync(bad, { recursive: true });
  fs.writeFileSync(usersFilePath(bad), "{ 这不是 JSON", "utf-8");
  const f = loadUsers(bad);
  check("★ 坏文件返回空结构（不抛错）", Array.isArray(f.users) && f.users.length === 0);
  const backups = fs.readdirSync(bad).filter((n) => n.includes(".corrupt-"));
  check("★ 坏文件被改名备份（可人工抢救）", backups.length === 1, backups.join(","));
}

/* ── 9. sanitize 的防线 ── */
{
  const dirty = {
    version: 1,
    activeUserId: "u-ghost",
    lastUserId: "u-ghost",
    users: [
      /* 正常 */
      { id: "u-ok", name: "甲", workspaceKey: "jia", auth: { kind: "local", salt: "aa", hash: "bb", iterations: 1000 }, cloud: null, createdAt: "2026-01-01" },
      /* 目录名试图逃出卷根 */
      { id: "u-esc", name: "乙", workspaceKey: "../etc", auth: { kind: "local", salt: "aa", hash: "bb" } },
      /* 重复 workspaceKey → 串号，丢弃后一条 */
      { id: "u-dup", name: "丙", workspaceKey: "jia", auth: { kind: "local", salt: "aa", hash: "bb" } },
      /* auth 结构坏 */
      { id: "u-badauth", name: "丁", workspaceKey: "ding", auth: { kind: "local" } },
      /* 非法 id */
      { id: "../../x", name: "戊", workspaceKey: "wu", auth: { kind: "local", salt: "aa", hash: "bb" } },
      null,
      42,
    ],
  };
  const clean = sanitizeUsersFile(dirty);
  const ids = clean.users.map((u) => u.id);
  check("★ 逃出卷根的 workspaceKey 被丢弃", !ids.includes("u-esc"), ids.join(","));
  check("★ 重复 workspaceKey 只留先出现的", ids.includes("u-ok") && !ids.includes("u-dup"), ids.join(","));
  check("auth 不完整的账户被丢弃", !ids.includes("u-badauth"));
  check("非法 id 被丢弃", clean.users.every((u) => /^[A-Za-z0-9_-]+$/.test(u.id)));
  check("★ active 指向不存在的账户时被清空", clean.activeUserId === "");
  check("杂项（null / 数字）不炸", clean.users.length === 1 || clean.users.length === 0);
}

/* ── 10. 原子写：不留半截文件 ── */
{
  const f = loadUsers(ud);
  saveUsers(ud, f);
  const leftovers = fs.readdirSync(ud).filter((n) => n.includes(".tmp-"));
  check("★ 写完不留 .tmp 临时文件", leftovers.length === 0, leftovers.join(","));
  check("写后文件可被 JSON.parse", (() => { try { JSON.parse(fs.readFileSync(usersFilePath(ud), "utf-8")); return true; } catch { return false; } })());
}

/* ── 11. 删账户 ── */
{
  const two = createUser(ud, { name: "第三人", password: "password789" });
  check("再建一个（凑够 2 个才可删）", two.ok === true);
  const before = loadUsers(ud).users.length;
  const r = deleteUser(ud, two.ok ? two.account.id : "");
  check("删非最后账户成功", r.ok === true, r.ok ? "" : r.error);
  check("账户数减少 1", loadUsers(ud).users.length === before - 1);

  /* 只剩最后一个时不许删 */
  const left = loadUsers(ud).users;
  if (left.length === 1) {
    const lastDel = deleteUser(ud, left[0].id);
    check("★ 最后一个账户不能删", lastDel.ok === false, lastDel.ok ? "" : lastDel.error);
  }
  /* 删没了的账户不能删 */
  check("不存在的账户不能删", deleteUser(ud, two.ok ? two.account.id : "").ok === false);
}

/* ── 12. accountDataDir ── */
{
  const d = accountDataDir(ud, "u-abc123");
  check("账户数据目录在 accounts/<id> 下", d === path.join(ud, "accounts", "u-abc123"), d);
  check("★ 非法 id 返回空串（不拼路径）", accountDataDir(ud, "../escape") === "");
}

/* ── 13. 存量认领 ── */
{
  const ud2 = path.join(root, "claim-ud");
  const ws2 = path.join(root, "claim-ws");
  fs.mkdirSync(ud2, { recursive: true });
  /* 造存量：老版本写过的设置 + local/ 下有会话目录 */
  fs.writeFileSync(path.join(ud2, "cerebro-settings.json"), JSON.stringify({ tenantId: "" }), "utf-8");
  fs.mkdirSync(path.join(ws2, "local", "_conversations", "task-1"), { recursive: true });

  check("★ 存量用户需要认领（不是新建账户）", needsClaim({ userData: ud2, workspaceRoot: ws2, settingsFileExists: true }) === true);

  const wrong = claimExistingData(ud2, { name: "老用户", password: "123" });
  check("认领时短密码被拒", wrong.ok === false);

  const r = claimExistingData(ud2, { name: "老用户", password: "password123" });
  check("★ 认领成功", r.ok === true, r.ok ? r.account.id : r.error);
  check("★ workspaceKey 固定为 local（复用存量目录，不搬数据）", r.ok && r.account.workspaceKey === LEGACY_WORKSPACE_KEY, r.ok ? r.account.workspaceKey : "");
  check("认领后打了迁移标记", loadUsers(ud2).migratedFrom === "single-user");
  check("认领后 active 已登录", loadUsers(ud2).activeUserId === r.account.id);
  check("★ 认领不可重复（否则两个账户指向 local/ 串号）", claimExistingData(ud2, { name: "第二人", password: "password123" }).ok === false);
  check("已有 users.json 时 needsClaim 为 false", needsClaim({ userData: ud2, workspaceRoot: ws2, settingsFileExists: true }) === false);

  /* 全新安装：无设置、无 local → 不是存量 */
  const ud3 = path.join(root, "fresh-ud");
  const ws3 = path.join(root, "fresh-ws");
  fs.mkdirSync(ud3, { recursive: true });
  fs.mkdirSync(ws3, { recursive: true });
  check("★ 全新安装不走认领", needsClaim({ userData: ud3, workspaceRoot: ws3, settingsFileExists: false }) === false);

  /* 只有空 local/ 目录（用户打开过应用但没建会话）：仍算存量 —— 设置存在即算 */
  const ud4 = path.join(root, "empty-local-ud");
  fs.mkdirSync(ud4, { recursive: true });
  fs.writeFileSync(path.join(ud4, "cerebro-settings.json"), "{}", "utf-8");
  check("有设置文件即算存量（即使 local/ 为空）", needsClaim({ userData: ud4, workspaceRoot: ws3, settingsFileExists: true }) === true);
}

/* ── 清理 ── */
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {}

console.log("");
console.log(fails === 0 ? "===== 全部通过 =====" : `===== ${fails} 项失败 =====`);
process.exit(fails === 0 ? 0 : 1);
