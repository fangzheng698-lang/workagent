/**
 * 用户工具凭据库 —— 落盘的、加密的、按工具隔离的。
 *
 * ## 为什么不能复用 MemoryCredentialStore
 *
 * 那个是**故意**只活在内存里的，理由写在它的注释里：模型网关 key
 * 来自环境变量，进程退出即消失，从而避免 key 落盘。
 *
 * 但用户自己装的工具不一样：用户填一次 GitLab token，下次启动还得用。
 * 内存版会让用户每次开机重填一遍 —— 这不是安全，是逼用户把 token
 * 写进脚本里（那才是真正的不安全）。
 *
 * ## 因此这里做三件事
 *
 * 1. **落盘但加密**：用 Electron 的 safeStorage（走系统钥匙串），
 *    拿到的是 Keychain/DPAPI 保护的密钥；拿不到就明确降级并告知用户，
 *    绝不假装安全。
 * 2. **按工具隔离**：gitlab 的 token 只在启动 gitlab 那个服务器时
 *    注入 env，其它工具拿不到。不用一个全局 env 池。
 * 3. **永不回显**：读接口只给"有没有/长度/末四位"，不给原文。
 *    UI 需要展示时只能显示掩码。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

/** 加密后端抽象，便于在没有 Electron 的环境（单测）里替换。 */
export interface Cipher {
  /** 是否真的加密了。false 表示只是编码，必须让用户知道。 */
  readonly secure: boolean;
  encrypt(plain: string): string;
  decrypt(blob: string): string;
}

/** 测试用 / 无 safeStorage 时的降级实现：AES + 本地密钥文件。 */
export class LocalKeyCipher implements Cipher {
  /**
   * 严格说这不是"系统级安全"：密钥和密文在同一台机器上。
   * 但它至少防住了"把配置文件拷走就拿到 token"这类最常见的泄露路径，
   * 也防住了误提交进 git。
   *
   * secure = false 是诚实的：UI 会显示"未接入系统钥匙串"。
   */
  readonly secure = false;
  private key: Buffer;

  constructor(keyPath: string) {
    if (fs.existsSync(keyPath)) {
      this.key = fs.readFileSync(keyPath);
    } else {
      this.key = crypto.randomBytes(32);
      fs.mkdirSync(path.dirname(keyPath), { recursive: true });
      fs.writeFileSync(keyPath, this.key, { mode: 0o600 });
    }
  }

  encrypt(plain: string): string {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
  }

  decrypt(blob: string): string {
    const buf = Buffer.from(blob, "base64");
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const d = crypto.createDecipheriv("aes-256-gcm", this.key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
  }
}

/** 一条凭据记录（落盘形态，值已加密）。 */
interface StoredSecret {
  /** 所属工具（MCP server 名或 skill 名）。 */
  owner: string;
  /** 环境变量键。 */
  key: string;
  /** 加密后的值。 */
  blob: string;
  /** 明文长度，仅用于展示"已设置（32 位）"。 */
  length: number;
  /** 末四位，供用户辨认"是不是这个 token"。 */
  tail: string;
  updatedAt: string;
}

interface VaultFile {
  version: 1;
  cipher: "local-aes" | "safe-storage";
  secrets: StoredSecret[];
}

/** 对外暴露的凭据摘要（**不含明文**）。 */
export interface SecretInfo {
  owner: string;
  key: string;
  length: number;
  tail: string;
  updatedAt: string;
}

export class ToolCredentialVault {
  private readonly file: string;
  private readonly cipher: Cipher;
  private doc: VaultFile | null = null;

  constructor(opts: { file: string; cipher: Cipher }) {
    this.file = opts.file;
    this.cipher = opts.cipher;
  }

  /** 加密后端是否真的安全（false 时 UI 必须提示）。 */
  get secure(): boolean {
    return this.cipher.secure;
  }

  private load(): VaultFile {
    if (this.doc) return this.doc;
    if (!fs.existsSync(this.file)) {
      this.doc = { version: 1, cipher: this.cipher.secure ? "safe-storage" : "local-aes", secrets: [] };
      return this.doc;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf-8")) as VaultFile;
      if (!parsed || !Array.isArray(parsed.secrets)) throw new Error("结构不对");
      this.doc = parsed;
      return parsed;
    } catch {
      /**
       * 坏文件不能静默重置 —— 那会让用户"填过的 token 突然消失"
       * 且不知道原因。这里保留原文件（改名备份）后重建。
       */
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try { fs.renameSync(this.file, backup); } catch { /* 忽略 */ }
      this.doc = { version: 1, cipher: this.cipher.secure ? "safe-storage" : "local-aes", secrets: [] };
      return this.doc;
    }
  }

  private save(): void {
    const doc = this.load();
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** 写入或覆盖一个凭据。空值视为删除（避免"存了个空串看起来像设了"）。 */
  set(owner: string, key: string, value: string): { ok: true } | { ok: false; error: string } {
    const k = key.trim();
    if (!k) return { ok: false, error: "环境变量名不能为空" };
    if (!/^[A-Z][A-Z0-9_]{0,60}$/.test(k)) {
      return { ok: false, error: "环境变量名只能是大写字母、数字与下划线，且以字母开头" };
    }
    const doc = this.load();
    const idx = doc.secrets.findIndex((s) => s.owner === owner && s.key === k);
    if (!value) {
      if (idx >= 0) doc.secrets.splice(idx, 1);
      this.save();
      return { ok: true };
    }
    const rec: StoredSecret = {
      owner,
      key: k,
      blob: this.cipher.encrypt(value),
      length: value.length,
      tail: value.slice(-4),
      updatedAt: new Date().toISOString(),
    };
    if (idx >= 0) doc.secrets[idx] = rec; else doc.secrets.push(rec);
    this.save();
    return { ok: true };
  }

  /** 取明文（**只给注入 env 用**，不得进 UI/IPC 返回值）。 */
  get(owner: string, key: string): string | undefined {
    const doc = this.load();
    const rec = doc.secrets.find((s) => s.owner === owner && s.key === key);
    if (!rec) return undefined;
    try { return this.cipher.decrypt(rec.blob); } catch { return undefined; }
  }

  /** 列出摘要（不含明文），供 UI 展示"哪些凭据已配"。 */
  list(owner?: string): SecretInfo[] {
    const doc = this.load();
    return doc.secrets
      .filter((s) => !owner || s.owner === owner)
      .map((s) => ({ owner: s.owner, key: s.key, length: s.length, tail: s.tail, updatedAt: s.updatedAt }));
  }

  /**
   * 为一个工具组装注入用的 env。
   *
   * 只注入**该工具声明的键**，不把整个库倒进去 ——
   * 否则 gitlab 的 token 会出现在 slack 工具的进程环境里。
   */
  envFor(owner: string, keys: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const k of keys) {
      const v = this.get(owner, k);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }

  /** 删除某工具的全部凭据（卸载工具时调用）。 */
  purge(owner: string): number {
    const doc = this.load();
    const before = doc.secrets.length;
    doc.secrets = doc.secrets.filter((s) => s.owner !== owner);
    this.save();
    return before - doc.secrets.length;
  }

  /** 还缺哪些声明的 env（供安装时提示"先填凭据"）。 */
  missing(owner: string, keys: string[]): string[] {
    return keys.filter((k) => this.get(owner, k) === undefined);
  }
}
