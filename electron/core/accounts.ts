/**
 * 本机账户 —— Cortex 的**唯一身份权威源**（ADR-0016）。
 *
 * ## 为什么需要这个模块（背景不是"缺登录框"）
 *
 * 要把 Cortex 分发给每个终端用户安装，"谁是用户"从可有可无变成第一道门。
 * 但摊开现状会发现身份有三份，且互不同步：
 *
 *   1. `identity.tenantId` —— 进程环境变量 `CEREBRO_TENANT_ID`，个人用户恒空串
 *      （散落到 pi-runtime 里 9 处做门禁，3cc344f 修掉其中一批）
 *   2. `settings.tenantId` —— `cerebro-settings.json`，**默认空串，与 1 不是同一个源**
 *   3. 工作区目录 `{ws}/<user>/` —— 两处各自拼路径
 *
 * 直接加登录框只会诞生第四份身份。所以这里先做收敛：`users.json` 是唯一
 * 权威源，其余全部从它派生。
 *
 * ## 三个字段各司其职（不要合并）
 *
 *   · `id`           —— 内部键，生成后永不改。UI 的 key、目录名、日志全用它。
 *   · `name`         —— 显示名，**可重名**。同名是两个人的常见情况，
 *                       用 name 当键会在第二次注册时静默覆盖前一个人。
 *   · `workspaceKey` —— 磁盘目录名，取自首次创建时清洗后的 name，**生成后不再变**。
 *                       改名不搬目录：搬目录会让用户升级后"所有会话消失"
 *                       （`workspace.ts` 里 CortexWorkspace vs CerebroWorkspace 已经踩过一次）。
 *
 * ## 密码
 *
 * 只存 `salt + PBKDF2-SHA256(password, iterations)` 的 hex，不存明文，
 * 也不存可逆密文 —— 可逆意味着"拿到文件就能还原密码"，而用户往往
 * 在多处复用同一个密码。
 *
 * 比对走 `timingSafeEqual`：普通 `===` 会在第一个不同字节处提前返回，
 * 时间差足以逐字节猜出哈希。
 *
 * ## 为什么是纯函数 + 显式 root 参数
 *
 * 账户判定错 = 打开别人的会话、把 A 的记忆写给 B。这种缺陷只会在启动后
 * 很远的地方显形（列表里有不该有的东西）。所以核心逻辑必须能脱离
 * Electron、用临时目录直接单测（见 `scripts/verify-accounts.mjs`）。
 * 模块内**不读** `app.getPath`，路径一律由调用方给。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

/** `users.json` 的文件名（与设置文件同放 userData 根，便于整体备份/迁移）。 */
export const USERS_FILE = "users.json";

/** 当前结构版本。将来加字段时靠它决定是否迁移。 */
export const USERS_VERSION = 1;

/**
 * PBKDF2 迭代次数。
 *
 * OWASP 2023 对 PBKDF2-HMAC-SHA256 的建议是 600k。这里取 210k 是**折中**：
 * 600k 在低端机上登录要 1s 以上，而本地账户的威胁模型不是"服务端被脱库
 * 后批量爆破"，而是"别人拿到你的笔记本"。210k 仍然让离线爆破代价极高
 * （每秒几千次而非几十亿次），同时保持登录手感。
 *
 * 写进文件里而不是写死：将来调高时，老账户按自己的 iterations 校验，
 * 不会被"升级后密码全错"打死。
 */
export const DEFAULT_ITERATIONS = 210_000;

/** 密码最短长度。**不做复杂度强制**：本地工具强制大小写+符号只会催生 `12345678`。 */
export const MIN_PASSWORD_LENGTH = 8;

/** 单个账户的 workspaceKey 最大长度（目录名，留余量给文件名）。 */
const MAX_WORKSPACE_KEY = 48;

/** 显示名最大长度。 */
const MAX_NAME = 40;

/** 一个本机账户。 */
export interface Account {
  id: string;
  name: string;
  /** 磁盘目录名（`{ws}/<workspaceKey>/`）。生成后不变。 */
  workspaceKey: string;
  auth: {
    kind: "local";
    salt: string;
    hash: string;
    iterations: number;
  };
  /**
   * 云账号绑定（可选）。null = 纯本机账户。
   *
   * 只有 `accountId` / `email` / `linkedAt` —— **绝不含 token**。
   * 云 token 由 safeStorage 加密后单独落文件（ADR-0016 §2.5），
   * 不放进这个纯文本 JSON。
   */
  cloud: { accountId: string; email: string; linkedAt: string } | null;
  createdAt: string;
}

export interface UsersFile {
  version: number;
  /** 当前登录账户 id。空串 = 未登录（锁屏页）。 */
  activeUserId: string;
  /** 上次登录的账户 id，用于登录页预选。空串 = 从未登录过。 */
  lastUserId: string;
  users: Account[];
  /**
   * 迁移标记。`"single-user"` 表示这份 users.json 是从「一个目录、无账户」
   * 的老形态认领来的，那时 workspaceKey 被固定写成 `local`。
   * UI 需要能解释"为什么我的数据目录叫 local 而不是我的名字"。
   */
  migratedFrom?: string;
}

export function emptyUsersFile(): UsersFile {
  return { version: USERS_VERSION, activeUserId: "", lastUserId: "", users: [] };
}

/* ─────────── 清洗 ─────────── */

/**
 * 显示名清洗：去控制字符、折叠空白、限长。
 *
 * 空串不猜默认名 —— 名字是用户身份的一部分，自动填 "User 1" 只会让
 * 登录页出现两个长得一样、分不清谁是谁的头像。
 */
export function normalizeDisplayName(raw: string): string {
  const s = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.slice(0, MAX_NAME);
}

/**
 * 显示名 → 目录名。
 *
 * 保留中文（macOS / Windows / Linux 都支持 UTF-8 目录名，用户看 Finder
 * 时更容易认出"这是我的目录"）。只替换真正危险的字符：路径分隔符、
 * Windows 保留字符、以及前导点（隐藏目录）。
 *
 * 结果为空的兜底是 `"user"` 而不是空串 —— 空目录名会拼出 `{ws}//`，
 * 归一后就是卷根本身，那等于把账户目录塌成共享区。
 */
export function workspaceKeyFor(name: string, taken: Set<string> = new Set()): string {
  const base = String(name ?? "")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.\-_]+|[.\-_]+$/g, "")
    .slice(0, MAX_WORKSPACE_KEY)
    .replace(/[.\-_]+$/g, "");
  const root = base || "user";
  if (!taken.has(root)) return root;
  for (let i = 2; i < 1000; i += 1) {
    const next = `${root}-${i}`;
    if (!taken.has(next)) return next;
  }
  /* 理论上到不了；到了也不能返回重名（会串账户） */
  return `${root}-${Date.now()}`;
}

/**
 * 内部 id。用 `u-` 前缀 + 随机 hex，不用用户名派生。
 *
 * 好处：改名不改 id，日志与 UI key 永远稳定；坏处：不可读 ——
 * 但可读性交给 `name`，id 只要求唯一且不被猜测。
 */
export function newAccountId(): string {
  return `u-${crypto.randomBytes(8).toString("hex")}`;
}

/* ─────────── 密码 ─────────── */

/**
 * 生成 `salt` + `hash`。
 *
 * salt 用 16 字节随机 —— 目的不是保密，而是让两个用同一密码的账户
 * 得到不同哈希，从而无法"算一次表破解所有人"。
 */
export function hashPassword(password: string, iterations: number = DEFAULT_ITERATIONS): Account["auth"] {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto
    .pbkdf2Sync(String(password ?? ""), salt, iterations, 32, "sha256")
    .toString("hex");
  return { kind: "local", salt, hash, iterations };
}

/**
 * 校验密码。**任何异常都返回 false**，不抛错。
 *
 * 为什么吞异常：登录路径上抛错会把"哈希格式坏了"变成白屏，
 * 而正确行为是"这次登录不通过"（并允许用户走恢复码）。
 */
export function verifyPassword(password: string, auth: Account["auth"] | null | undefined): boolean {
  if (!auth || auth.kind !== "local") return false;
  if (typeof auth.salt !== "string" || typeof auth.hash !== "string") return false;
  const iterations = Number.isFinite(auth.iterations) && auth.iterations > 0
    ? Math.floor(auth.iterations)
    : DEFAULT_ITERATIONS;
  let actual: Buffer;
  try {
    actual = crypto.pbkdf2Sync(String(password ?? ""), auth.salt, iterations, 32, "sha256");
  } catch {
    return false;
  }
  let expected: Buffer;
  try {
    expected = Buffer.from(auth.hash, "hex");
  } catch {
    return false;
  }
  /* 长度不同时 timingSafeEqual 会抛错，先比长度（长度不是秘密） */
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

/**
 * 密码策略校验。返回 null 表示通过，否则是给用户看的原因。
 *
 * 只拦两件事：太短、全是同一字符（`00000000`）。**不要求**大小写/符号 ——
 * 本地工具做复杂度强制，用户会把密码写在便签上贴屏幕，总体更不安全。
 */
export function checkPasswordPolicy(password: string): string | null {
  const s = String(password ?? "");
  if (s.length < MIN_PASSWORD_LENGTH) {
    return `密码至少 ${MIN_PASSWORD_LENGTH} 位`;
  }
  if (/^(.)\1+$/.test(s)) return "密码不能是同一个字符重复";
  return null;
}

/* ─────────── 读写 ─────────── */

export function usersFilePath(userData: string): string {
  return path.join(userData, USERS_FILE);
}

/**
 * 清洗单个账户。返回 null 表示这条**不可用**。
 *
 * 缺 id / 缺 workspaceKey / auth 结构坏 → 整条丢弃。
 * 为什么丢整条而不是修补：一个 auth 坏的账户点进去后密码永远不对，
 * 用户会以为"我的密码被改了"；而"这个账户加载失败"至少是诚实的。
 */
export function sanitizeAccount(raw: unknown): Account | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = String(o.id ?? "").trim();
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const name = normalizeDisplayName(String(o.name ?? ""));
  if (!name) return null;
  const wk = String(o.workspaceKey ?? "").trim();
  /* 目录名只允许安全字符：含 `/` 或 `..` 会让账户目录逃出卷根 */
  if (!wk || !/^[^\\/:*?"<>|]+$/.test(wk) || wk === "." || wk === "..") return null;
  if (wk.includes("..")) return null;

  const a = (o.auth ?? {}) as Record<string, unknown>;
  if (String(a.kind ?? "") !== "local") return null;
  const salt = String(a.salt ?? "");
  const hash = String(a.hash ?? "");
  if (!salt || !hash) return null;
  const iterations = Number.isFinite(Number(a.iterations)) && Number(a.iterations) > 0
    ? Math.floor(Number(a.iterations))
    : DEFAULT_ITERATIONS;

  let cloud: Account["cloud"] = null;
  const c = o.cloud as Record<string, unknown> | null | undefined;
  if (c && typeof c === "object") {
    const accountId = String(c.accountId ?? "").trim();
    if (accountId) {
      cloud = {
        accountId,
        email: String(c.email ?? "").trim(),
        linkedAt: String(c.linkedAt ?? "") || new Date().toISOString(),
      };
    }
  }

  return {
    id,
    name,
    workspaceKey: wk,
    auth: { kind: "local", salt, hash, iterations },
    cloud,
    createdAt: String(o.createdAt ?? "") || new Date().toISOString(),
  };
}

/**
 * 清洗整个文件。
 *
 * 与 `sanitizeStore` 同一策略：坏条目逐条丢弃，不因为一条坏掉全盘不可用。
 * 重复 id 保留先出现的；重复 workspaceKey 保留先出现的 —— 后者尤其重要，
 * 两个账户指向同一目录就是串号。
 */
export function sanitizeUsersFile(raw: unknown): UsersFile {
  if (!raw || typeof raw !== "object") return emptyUsersFile();
  const o = raw as Record<string, unknown>;
  const list = Array.isArray(o.users) ? o.users : [];
  const users: Account[] = [];
  const seenId = new Set<string>();
  const seenKey = new Set<string>();
  for (const item of list) {
    const clean = sanitizeAccount(item);
    if (!clean) continue;
    if (seenId.has(clean.id) || seenKey.has(clean.workspaceKey)) continue;
    seenId.add(clean.id);
    seenKey.add(clean.workspaceKey);
    users.push(clean);
  }
  const active = String(o.activeUserId ?? "");
  const last = String(o.lastUserId ?? "");
  const out: UsersFile = {
    version: USERS_VERSION,
    /* 指向不存在账户的 activeUserId 必须清空：否则启动时会"已登录但没人" */
    activeUserId: users.some((u) => u.id === active) ? active : "",
    lastUserId: users.some((u) => u.id === last) ? last : "",
    users,
  };
  const migrated = String(o.migratedFrom ?? "");
  if (migrated) out.migratedFrom = migrated;
  return out;
}

/** 文件是否存在（用于区分"首次启动"与"文件被删"）。 */
export function usersFileExists(userData: string): boolean {
  try {
    return fs.existsSync(usersFilePath(userData));
  } catch {
    return false;
  }
}

/**
 * 读账户文件。
 *
 * 文件不存在 → 空结构（首次启动的合法态）。
 * 文件损坏 → **改名备份后返回空结构**，与凭据库同一策略：
 *   静默重置会让用户"账户突然没了"且不知原因；留一份 `.corrupt-<ts>`
 *   至少能人工抢救。
 */
export function loadUsers(userData: string): UsersFile {
  const p = usersFilePath(userData);
  if (!fs.existsSync(p)) return emptyUsersFile();
  try {
    return sanitizeUsersFile(JSON.parse(fs.readFileSync(p, "utf-8")));
  } catch (e) {
    try {
      fs.renameSync(p, `${p}.corrupt-${Date.now()}`);
    } catch {
      /* 改名失败也不能挡住启动 */
    }
    console.warn(`[cortex] 账户文件损坏，已备份并回空：${p}（${(e as Error).message}）`);
    return emptyUsersFile();
  }
}

/**
 * 写账户文件。
 *
 * 先写临时文件再 rename：断电/崩溃时不会留下半截 JSON。
 * 没走 rename 的话，一次断电就能让**所有账户**打不开。
 */
export function saveUsers(userData: string, next: UsersFile): UsersFile {
  const normalized = sanitizeUsersFile(next);
  const p = usersFilePath(userData);
  fs.mkdirSync(userData, { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, p);
  return normalized;
}

/* ─────────── 操作 ─────────── */

export type CreateResult =
  | { ok: true; file: UsersFile; account: Account }
  | { ok: false; error: string };

/**
 * 建账户。
 *
 * `workspaceKeyOverride` 只给存量迁移用（固定写 `local` 以复用已有目录），
 * 普通注册不要传 —— 传了就等于让两个账户可以指向同一目录。
 */
export function createUser(
  userData: string,
  input: { name: string; password: string; workspaceKeyOverride?: string },
): CreateResult {
  const name = normalizeDisplayName(input.name);
  if (!name) return { ok: false, error: "请填写名字" };
  const pwErr = checkPasswordPolicy(input.password);
  if (pwErr) return { ok: false, error: pwErr };

  const file = loadUsers(userData);
  const taken = new Set(file.users.map((u) => u.workspaceKey));
  const override = String(input.workspaceKeyOverride ?? "").trim();
  let workspaceKey: string;
  if (override) {
    if (taken.has(override)) {
      return { ok: false, error: `目录 ${override} 已被其他账户占用` };
    }
    workspaceKey = override;
  } else {
    workspaceKey = workspaceKeyFor(name, taken);
  }

  const account: Account = {
    id: newAccountId(),
    name,
    workspaceKey,
    auth: hashPassword(input.password),
    cloud: null,
    createdAt: new Date().toISOString(),
  };
  file.users.push(account);
  file.activeUserId = account.id;
  file.lastUserId = account.id;
  const saved = saveUsers(userData, file);
  return { ok: true, file: saved, account };
}

/**
 * 登录：校验密码并置为 active。
 *
 * 失败时**不改文件**（连 lastUserId 都不动）—— 一次密码错误不该改写任何状态。
 */
export function loginUser(userData: string, id: string, password: string): { ok: true; file: UsersFile } | { ok: false; error: string } {
  const file = loadUsers(userData);
  const account = file.users.find((u) => u.id === id);
  if (!account) return { ok: false, error: "账户不存在" };
  if (!verifyPassword(password, account.auth)) return { ok: false, error: "密码不正确" };
  const next = { ...file, activeUserId: account.id, lastUserId: account.id };
  return { ok: true, file: saveUsers(userData, next) };
}

/** 登出（锁屏）：只清 active，保留 lastUserId 供登录页预选。 */
export function logoutUser(userData: string): UsersFile {
  const file = loadUsers(userData);
  return saveUsers(userData, { ...file, activeUserId: "" });
}

/**
 * 当前登录账户。null = 未登录。
 *
 * 这是全项目"我是谁"的**唯一入口**。pi-runtime 的 `userKey()`、
 * 主进程的 userData 子目录、记忆路径都应该经它，不要各自读 settings。
 */
export function activeUser(file: UsersFile): Account | null {
  if (!file.activeUserId) return null;
  return file.users.find((u) => u.id === file.activeUserId) ?? null;
}

/** 改显示名。**不碰 workspaceKey**（见文件头注释）。 */
export function renameUser(userData: string, id: string, name: string): { ok: true; file: UsersFile } | { ok: false; error: string } {
  const next = normalizeDisplayName(name);
  if (!next) return { ok: false, error: "名字不能为空" };
  const file = loadUsers(userData);
  const i = file.users.findIndex((u) => u.id === id);
  if (i < 0) return { ok: false, error: "账户不存在" };
  const users = [...file.users];
  users[i] = { ...users[i], name: next };
  return { ok: true, file: saveUsers(userData, { ...file, users }) };
}

/** 改密码（需旧密码）。 */
export function changePassword(
  userData: string,
  id: string,
  oldPassword: string,
  newPassword: string,
): { ok: true; file: UsersFile } | { ok: false; error: string } {
  const file = loadUsers(userData);
  const i = file.users.findIndex((u) => u.id === id);
  if (i < 0) return { ok: false, error: "账户不存在" };
  if (!verifyPassword(oldPassword, file.users[i].auth)) return { ok: false, error: "旧密码不正确" };
  const pwErr = checkPasswordPolicy(newPassword);
  if (pwErr) return { ok: false, error: pwErr };
  const users = [...file.users];
  users[i] = { ...users[i], auth: hashPassword(newPassword) };
  return { ok: true, file: saveUsers(userData, { ...file, users }) };
}

/**
 * 删账户记录（**不删磁盘数据**）。
 *
 * 与 deleteProject 同一取舍：删记录可逆（重新认领即可再看到），
 * 删目录不可逆。真要清磁盘走设置页的容量清理入口，那里有明确后果提示。
 *
 * 不允许删到 0 个账户：那会让下次启动进入"没有任何账户"的状态，
 * 而存量数据还在 —— 用户会以为数据丢了。最后一个账户走"重置应用"。
 */
export function deleteUser(userData: string, id: string): { ok: true; file: UsersFile } | { ok: false; error: string } {
  const file = loadUsers(userData);
  if (!file.users.some((u) => u.id === id)) return { ok: false, error: "账户不存在" };
  if (file.users.length <= 1) {
    return { ok: false, error: "这是最后一个账户，不能删除（如需清空请用重置应用）" };
  }
  const users = file.users.filter((u) => u.id !== id);
  const next: UsersFile = {
    ...file,
    users,
    activeUserId: file.activeUserId === id ? "" : file.activeUserId,
    lastUserId: file.lastUserId === id ? "" : file.lastUserId,
  };
  return { ok: true, file: saveUsers(userData, next) };
}

/* ─────────── 存量迁移 ─────────── */

/**
 * 迁移前的存量数据目录名（`{ws}/local/`，见 `workspace.ts` 的 ⓪ 分支）。
 *
 * 迁移时把 workspaceKey **固定写成它**：存量会话全在 `{ws}/local/` 下，
 * 新账户换个目录名，用户就会觉得"我的历史对话没了"。
 * 宁可目录名与新账户名不一致，也不搬几十 GB 会话与产物。
 */
export const LEGACY_WORKSPACE_KEY = "local";

/**
 * 是否该走"认领本机数据"而不是"新建账户"。
 *
 * 判据只看两件事，任一为真即算存量用户：
 *   1. `cerebro-settings.json` 存在（老版本一定写过它）
 *   2. `{ws}/local/` 目录非空
 *
 * 都不用"userData 非空"：Electron 在 whenReady 之前就写进了
 * Cache/GPUCache/Local Storage，那个判据恒真（main.ts 的迁移逻辑里
 * 踩过同一个坑）。
 */
export function needsClaim(opts: {
  userData: string;
  workspaceRoot: string;
  settingsFileExists: boolean;
}): boolean {
  if (usersFileExists(opts.userData)) return false;
  if (opts.settingsFileExists) return true;
  try {
    const dir = path.join(opts.workspaceRoot, LEGACY_WORKSPACE_KEY);
    if (!fs.existsSync(dir)) return false;
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * 认领存量数据：建一个 workspaceKey = `local` 的账户。
 *
 * 幂等：已有 users.json 时直接返回失败，绝不重复认领（那会建出第二个
 * 指向 local/ 的账户，两个账户看到同一批会话）。
 */
export function claimExistingData(
  userData: string,
  input: { name: string; password: string },
): CreateResult {
  if (usersFileExists(userData)) {
    return { ok: false, error: "已经完成认领，无需重复操作" };
  }
  const r = createUser(userData, { ...input, workspaceKeyOverride: LEGACY_WORKSPACE_KEY });
  if (!r.ok) return r;
  const file = saveUsers(userData, { ...r.file, migratedFrom: "single-user" });
  return { ok: true, file, account: r.account };
}

/* ─────────── 每账户目录 ─────────── */

/**
 * 账户级 userData 子目录：`{userData}/accounts/<id>/`。
 *
 * 这里放的是「跟人走的本机数据」：设置（含 BYOK 的 gateway/apiKey）、
 * 检查点、自动备份、定时任务。**不放在 userData 根** —— 根目录是进程级
 * 设施（窗口状态、Chromium 缓存），与"是谁"无关。
 */
export function accountDataDir(userData: string, accountId: string): string {
  const id = String(accountId ?? "").trim();
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return "";
  return path.join(userData, "accounts", id);
}
