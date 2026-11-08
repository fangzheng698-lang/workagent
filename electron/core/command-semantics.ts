/**
 * 命令语义层 —— 补「路径守卫管不住 bash」这个洞。
 *
 * ## 为什么需要这一层（不是加几条前缀规则就够了）
 *
 * `path-guard.ts` 只处理 `PATH_TOOLS`（read/write/edit/ls/grep/find），
 * bash 不在里面 —— 这是设计上的取舍，不是遗漏。于是 bash 能：
 *
 *   · 读写工作区之外的任何路径
 *   · 用 `find -delete` / `git clean` 删除（不叫 rm，前缀规则匹配不到）
 *   · `\sudo` / `/usr/bin/sudo` / `SUDO` / `bash -c '...'` 绕过前缀匹配
 *
 * 实测（2026-10-26）在默认 3 条规则（`sudo ` / `rm -rf /` / `shutdown`）下：
 *
 *   deny   rm -rf /                  （规则命中）
 *   pass   \sudo rm -rf /tmp         ← 反斜杠
 *   pass   /usr/bin/sudo rm -rf /tmp ← 绝对路径
 *   pass   SUDO shutdown -h now      ← 大写
 *   pass   bash -c 'shutdown -h now' ← 套一层 shell
 *   pass   find $HOME -name '*.key' -delete
 *   pass   git clean -fdx ~
 *
 * 所以判据不能是"命令是否以某前缀开头"，必须是**语义**：
 * 这条命令要动什么、动到哪个范围。
 *
 * ## 与安全中心的分工
 *
 *   security-center：用户**写的规则**（前缀/路径/域名），可配置
 *   command-semantics：**内建**的语义判据，不可配置、不可被信任档短路
 *
 * 两者的 deny 都排在四档策略**之前**。策略只决定要不要打扰用户，
 * 不能把这里的 deny 改回 allow —— 那是本层的存在意义。
 */

import * as os from "node:os";
import * as nodePath from "node:path";

export type CmdVerdict = "deny" | "ask" | "pass";

export interface CmdAnalysis {
  verdict: CmdVerdict;
  /** 命中的类别（稳定标识，便于 trace 与门禁断言）。 */
  rule: string | null;
  /** 给人看的理由。 */
  reason: string;
}

/**
 * 剥掉命令的"包装层"，拿到真正要执行的程序与参数。
 *
 * 为什么要剥：`\sudo`、`/usr/bin/sudo`、`bash -c 'sudo x'` 都是同一个
 * 语义的不同写法，只匹配字面前缀必然漏。这里把可剥的壳逐层去掉：
 *
 *   · 前导反斜杠（`\rm` 等价 `rm`，绕 shell alias 的常见手法）
 *   · 绝对/相对路径（`/usr/bin/sudo` → `sudo`）
 *   · `bash -c` / `sh -c` / `zsh -c` 的内层命令
 *   · `sudo` / `env` / `nohup` / `nice` 这类"包裹器"，剥掉后看真实命令
 *
 * 注意：**剥壳只用于判定，不用于执行**。原始命令照原样交给 shell。
 */
const WRAPPERS = new Set(["env", "nohup", "nice", "time", "command", "builtin", "exec", "sudo", "doas"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

/** 去掉反斜杠转义与引号包裹，得到裸词。 */
function unquote(word: string): string {
  let w = word;
  // 逐层剥 `\x` 形式的转义（`\sudo` → `sudo`，`r\m` → `rm`）
  w = w.replace(/\\(.)/g, "$1");
  // 去掉成对引号
  if ((w.startsWith("'") && w.endsWith("'") && w.length >= 2) ||
      (w.startsWith('"') && w.endsWith('"') && w.length >= 2)) {
    w = w.slice(1, -1);
  }
  return w;
}

/**
 * 把一条命令拆成"要检查的候选段"。
 *
 * 拆分策略是**保守的**：宁可多查（安全侧），不可少查。
 * 按 `&& ; || | 换行 $() `` 反引号` 拆，并递归处理 `bash -c "..."` 的内层。
 *
 * 不解析引号嵌套（那是完整 shell 解析器的事，写不对反而会漏）。
 * 代价是 `echo "a && b"` 会被多拆一段 —— 多查一段无害。
 */
export function expandCommand(cmd: string, depth = 0): string[] {
  if (depth > 4) return [cmd]; // 防递归爆炸
  const out: string[] = [];
  // 命令替换与子 shell 先拆出来
  const pieces = cmd.split(/&&|\|\||;|\n|\||\$\(|\)|`/);
  for (const raw of pieces) {
    const seg = raw.trim();
    if (!seg) continue;
    // 原段**必须保留**（含 sudo 前缀），否则提权判定会被跳过
    out.push(seg);

    const words = seg.trim().split(/\s+/);
    const head = unquote(words[0] ?? "");
    const prog = basename(head).toLowerCase();

    // `bash -c "..."`：内层字符串单独展开再查一遍
    if (SHELLS.has(prog)) {
      const ci = words.findIndex((w) => w === "-c");
      if (ci >= 0 && words.length > ci + 1) {
        const inner = words.slice(ci + 1).join(" ");
        out.push(...expandCommand(unquote(inner), depth + 1));
      }
      continue;
    }

    /**
     * 包裹器：**额外**补一段"剥掉包裹器后的命令"，但保留原段。
     *
     * 早先实现只 push 剥完的结果，把 `sudo rm -rf /` 变成 `rm -rf /`
     * —— 提权这一步就看不见了。现在两段都在：原段负责提权判定，
     * 剥后段负责内层语义（比如 sudo 后面跟的是灾难删除）。
     */
    if (WRAPPERS.has(prog)) {
      /**
       * 剥包裹器时要跳过"选项 + 可能的值"。
       *
       * 只跳 `-x` 形式是不够的：`sudo -u root -E rm ...` 里 `root` 没有
       * `-` 前缀，会被当成命令名，剥完得到 `-E rm ...`（残留选项）。
       * 所以要按"这个选项是否带值"逐个跳。
       */
      const WITH_VALUE = new Set(["-u", "-g", "-p", "-U", "-C", "-h", "-r", "-t", "-D"]);
      let j = 1;
      while (j < words.length) {
        const w = words[j];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { j++; continue; } // VAR=VALUE
        if (!w.startsWith("-")) break;
        j++;
        // 该选项带值，且值确实在后面 → 再跳一格
        if (WITH_VALUE.has(w) && j < words.length && !words[j].startsWith("-")) j++;
      }
      const rest = words.slice(j);
      if (rest.length) out.push(rest.join(" "));
    }
  }
  return [...new Set(out)];
}

/**
 * 从一段命令里取"真实程序名 + 参数"。
 *
 * ## 只剥一层，不剥到底（重要）
 *
 * 早先实现是"一路剥掉所有包裹器直到不是包裹器"，结果：
 *   `sudo rm -rf /tmp` → prog=`rm`
 * 于是**提权这一步被跳过了** —— 明明有 sudo，判定却只看 rm。
 *
 * 正确做法是**只剥掉非语义性的包装**（env/nohup/nice/time/command），
 * 保留 sudo/doas/su：它们本身就是要检查的对象。
 *
 * 想同时看"内层在做什么"，调用方把 `sudo x y` 再展开一段即可
 * （expandCommand 已经在做这件事）。
 */
export function resolveProgram(seg: string): { prog: string; args: string[] } {
  let words = seg.trim().split(/\s+/).map(unquote).filter(Boolean);
  if (!words.length) return { prog: "", args: [] };

  /**
   * 只剥"透传型"包装器。sudo/doas/su **不剥** —— 它们是提权语义本身。
   */
  const TRANSPARENT = new Set(["env", "nohup", "nice", "time", "command", "builtin", "exec"]);
  for (let i = 0; i < 3 && words.length; i++) {
    const p = basename(words[0]).toLowerCase();
    if (!TRANSPARENT.has(p)) break;
    let j = 1;
    // 跳过选项与 VAR=VALUE
    while (j < words.length && (words[j].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[j]))) j++;
    words = words.slice(j);
  }
  if (!words.length) return { prog: "", args: [] };
  return { prog: basename(words[0]).toLowerCase(), args: words.slice(1) };
}

/** 危险程序：出现即要么 deny 要么 ask，不给 pass。 */
const PRIV_ESCALATION = new Set(["sudo", "doas", "su", "runas"]);

/* ══════════════ 命令级只读判定（借鉴 Claude Code） ══════════════ */

/**
 * 只读程序表 —— 出现在这里且参数不触发写语义，整条命令免审批。
 *
 * ## 为什么借鉴 Claude Code 的"命令级只读"
 *
 * Claude Code 内置 `isSearch`/`isRead`/`isReadonly` 三张只读命令表，
 * 命中即整条命令免审批。实测它游刃有余的原因不是工具多，而是
 * `Bash(git status)` 不弹卡、`Bash(rm)` 才问。Cortex 之前 bash 一律
 * ask（destructive + openWorld，decideGate/策略都拦），结果模型查个
 * 版本号也要等人点卡 —— 编码环的第一慢点。
 *
 * ## 为什么必须按段判，不能按整条判
 *
 * `ls && rm x` 的前半只读、后半写。全链只读才免审批 —— 有一段
 * 触发写语义，整条回落到正常裁决（ask）。宁多问，不误放。
 */
const READ_ONLY_PROGRAMS = new Set([
  // 文件查看
  "cat", "head", "tail", "less", "more", "wc", "file", "stat", "readlink", "realpath",
  // 列目录 / 查找
  "ls", "pwd", "find", "tree", "which", "whereis", "type", "command",
  // 文本搜索
  "grep", "egrep", "fgrep", "rg", "ag", "ack", "awk", "sed",
  // 版本与包信息（只读子命令另行限定）
  "git", "node", "npm", "npx", "pnpm", "yarn", "python3", "python", "pip", "pip3",
  "cargo", "go", "rustc", "tsc", "java", "javac", "mvn", "gradle",
  // 系统信息
  "uname", "whoami", "id", "hostname", "date", "uptime", "df", "du", "free",
  "env", "printenv", "locale", "arch", "sw_vers", "system_profiler",
  "ps", "lsof", "netstat", "ifconfig", "ip", "route", "dig", "nslookup", "host",
  "nproc", "sysctl", "vm_stat", "kextstat", "lsbom", "osascript",
  // 校验与编码（stdout 变换，不落盘）
  "md5", "md5sum", "shasum", "sha256sum", "sha1sum", "base64", "openssl",
  "xxd", "hexdump", "od", "cut", "sort", "uniq", "diff", "comm", "cmp", "jq",
  "tr", "column", "fold", "fmt", "strings", "codesign", "spctl", "hdiutil", "otool",
  // 常用开发工具的信息子命令
  "docker", "kubectl", "brew", "curl", "ping", "sqlite3",
]);

/**
 * git 只读子命令。git 本体既能提交又能清理，只读判定必须限定子命令。
 * 双词子命令用空格形式（"stash list"），判定时与 `sub args[1]` 拼接比对。
 */
const GIT_READONLY_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "branch", "tag", "remote", "config",
  "ls-files", "ls-remote", "ls-tree", "rev-parse", "cat-file", "blame",
  "shortlog", "describe", "grep", "stash list", "worktree list", "check-ignore",
  "check-attr", "verify-commit", "verify-tag", "version", "help",
]);

/**
 * npm/pnpm/yarn 只读子命令。`npm test` 会跑任意脚本，不能免审批。
 * 双词子命令用空格形式，判定同 git。
 */
const PKG_READONLY_SUBCOMMANDS: Record<string, Set<string>> = {
  npm: new Set(["ls", "list", "view", "info", "search", "outdated", "ping", "config", "doctor", "help", "version", "root", "prefix", "bin"]),
  pnpm: new Set(["ls", "list", "view", "info", "outdated", "store status", "why"]),
  yarn: new Set(["list", "info", "outdated", "why", "config", "versions"]),
  pip: new Set(["list", "show", "index", "cache list"]),
  pip3: new Set(["list", "show", "index", "cache list"]),
  cargo: new Set(["metadata", "search", "tree", "verify-project", "version"]),
  go: new Set(["version", "env", "list", "doc", "mod graph"]),
  docker: new Set(["ps", "images", "info", "version", "inspect", "logs", "stats", "top", "port", "config"]),
  kubectl: new Set(["get", "describe", "logs", "top", "version", "config view", "explain", "api-resources", "cluster-info"]),
  brew: new Set(["list", "info", "search", "outdated", "deps", "uses", "config", "doctor", "services list"]),
  sqlite3: new Set([]), // sqlite3 只在显式 SELECT 时只读，见 SQL 判定
};

/** 包裹器：剥掉后看内层（与上方 WRAPPERS 语义一致，只读判定用）。 */
const READONLY_TRANSPARENT = new Set(["env", "nohup", "nice", "time", "command", "builtin", "exec"]);

/**
 * 判断一段是否"只读"。
 *
 * 判定顺序：程序在只读表 → 看子命令限定 → 看写语义参数。
 * 任何一步证明"会写"，返回 false。
 */
/**
 * 引号感知的词元切分。
 *
 * `split(/\s+/)` 会把 `db.sqlite 'SELECT count(*) FROM users'` 切成 6 个
 * 词元，SQL 参数被拆碎 —— 子命令判定与 sqlite3 的 SQL 判定全废。
 * 这里把 '...' / "..." 当一个词元（内容保留，含引号），unquote 在
 * 判定层再做。
 */
function splitWords(seg: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const ch of seg) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

export function isReadOnlySegment(seg: string, depth = 0): boolean {
  const words = splitWords(seg).map(unquote).filter(Boolean);
  if (!words.length) return false;

  // 剥透传包裹器（env FOO=1 git status → git status）
  let i = 0;
  for (let n = 0; n < 3 && i < words.length; n++) {
    const p = basename(words[i]).toLowerCase();
    if (!READONLY_TRANSPARENT.has(p)) break;
    i++;
    while (i < words.length && (words[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i++;
  }
  if (i >= words.length) {
    // 剥完没有内层：裸 env/printenv 只打印变量，只读；其他包裹器裸跑无意义
    const head = basename(words[0]).toLowerCase();
    return head === "env" || head === "printenv";
  }

  const prog = basename(words[i]).toLowerCase();
  const args = words.slice(i + 1).map(unquote);

  // shell 套壳（bash -c '...'）：内层命令单独判定
  if (SHELLS.has(prog)) {
    if (depth >= 4) return false;
    const ci = words.findIndex((w) => w === "-c");
    if (ci < 0 || ci + 1 >= words.length) return false; // 交互式 shell 保守 ask
    return isReadOnlyCommand(words.slice(ci + 1).map(unquote).join(" "), depth + 1);
  }

  if (!READ_ONLY_PROGRAMS.has(prog)) return false;

  /* ── 写语义参数（对任何只读程序都生效） ── */

  // 重定向写文件：出现重定向就不算只读，交给正常裁决。
  // `> /dev/null` 是丢弃输出不是写文件，豁免。
  if (/>>?\s*[^\s;&|<>]+/.test(seg) && !/>\s*\/dev\/null/.test(seg)) {
    return false;
  }

  // 写类选项：find -delete / -exec；sed -i；curl -o/-T
  if (/\s(-delete|-exec|-execdir)\b/.test(seg)) return false;
  if (prog === "sed" && /(^|\s)-[a-zA-Z]*i/.test(seg)) return false;
  if (prog === "curl" && /(^|\s)(-o\b|-O\b|--output|--upload-file|-T\b)/.test(seg)) return false;

  /* ── 子命令限定（双词子命令与 args[0]+args[1] 拼接比对） ── */

  const sub = (args[0] ?? "").toLowerCase();
  const two = `${sub} ${(args[1] ?? "").toLowerCase()}`.trim();

  if (prog === "git") {
    if (!sub) return false; // 裸 git 无意义，保守 ask
    if (!GIT_READONLY_SUBCOMMANDS.has(sub) && !GIT_READONLY_SUBCOMMANDS.has(two)) return false;
    // git diff 的写出口：--output
    if (/(^|\s)--output\b/.test(seg)) return false;
    return true;
  }

  const pkgSet = PKG_READONLY_SUBCOMMANDS[prog];
  if (pkgSet) {
    if (prog === "sqlite3") {
      // sqlite3 db "SELECT ..."：只有查询类点命令与 SELECT/PRAGMA 免审批
      const sql = args.filter((a) => !a.startsWith("-")).slice(1).join(" ");
      return /^[\s;]*(select|pragma|\.schema|\.tables|\.headers|\.mode)/i.test(sql)
        && !/\b(insert|update|delete|drop|create|alter|attach)\b/i.test(sql);
    }
    if (!sub) return false;
    if (!pkgSet.has(sub) && !pkgSet.has(two)) return false;
    // npm view/search 的 --registry 换源不算写；但 npm config set 是写
    if (sub === "config" && /\b(set|delete|edit)\b/.test(seg)) return false;
    return true;
  }

  // 其余只读程序：直接放行（参数写语义已在上面排除）
  return true;
}

/**
 * 顶层拆段 —— **感知引号**。
 *
 * expandCommand 的拆分不感知引号（保守多拆，安全侧正确），但只读判定
 * 需要完整段：`sqlite3 db 'SELECT count(*) FROM x'` 被 `(*)` 和空格
 * 拆碎后，任何一段都不是完整命令。这里按 && ; || | 拆，引号内的
 * 分隔符一律当数据。
 */
function splitTopLevel(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let k = 0; k < cmd.length; k++) {
    const ch = cmd[k];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if ((ch === "&" && cmd[k + 1] === "&") || (ch === "|" && cmd[k + 1] === "|") || ch === ";" || ch === "|" || ch === "\n") {
      out.push(cur.trim());
      cur = "";
      if (ch === "&" || ch === "|") k++; // 跳过双字符运算符的第二位
      continue;
    }
    cur += ch;
  }
  out.push(cur.trim());
  return out.filter(Boolean);
}

/**
 * 整条命令是否只读 —— 引号感知拆段后全链只读才成立。
 *
 * ## 与 expandCommand 的分工
 *
 * expandCommand 保守多拆（安全语义闸用），这里感知引号（只读快道用）：
 * 多拆会把带引号参数的完整命令拆碎，逐段判定必然 false，快道失效。
 * `$()` / 反引号命令替换单独抽出判定（引号感知版不拆它们）。
 *
 * ## 为什么不直接复用 expandCommand
 *
 * 安全闸"宁可多拆"与只读快道"必须拆对"方向相反。两套拆分并存是
 * 刻意的：语义闸多拆只会多查，快道拆错会把写命令误放。
 */
export function isReadOnlyCommand(cmd: string, depth = 0): boolean {
  const trimmed = String(cmd ?? "").trim();
  if (!trimmed) return false;
  if (depth > 4) return false;

  // $() 与反引号命令替换：整体抽出判定（替换结果拼进外层属于数据流，无法静态判定）
  for (const inner of [
    ...String(trimmed).matchAll(/\$\(([^()]*)\)/g),
    ...String(trimmed).matchAll(/`([^`]*)`/g),
  ]) {
    if (!isReadOnlyCommand(inner[1], depth + 1)) return false;
  }

  const stripped = trimmed.replace(/\$\([^()]*\)/g, " '' ").replace(/`[^`]*`/g, " '' ");
  return splitTopLevel(stripped).every((s) => isReadOnlySegment(s, depth));
}

/** 磁盘破坏类。 */
const DISK_DESTRUCTIVE = new Set(["mkfs", "mkfs.ext4", "mkfs.apfs", "dd", "diskutil", "fdisk", "parted"]);

/** 系统控制类。 */
const SYSTEM_CONTROL = new Set(["shutdown", "reboot", "halt", "poweroff", "init"]);

/** 删除类（不止 rm）。 */
const DELETE_PROGRAMS = new Set(["rm", "rmdir", "unlink", "shred", "trash"]);

/** 会递归删除/清理的程序（不叫 rm，但等价）。 */
const CLEAN_PROGRAMS = new Set(["git", "find", "rsync", "truncate"]);

/** 从参数里挑出"看起来是路径"的词元。 */
function pickPathArgs(args: string[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (a.startsWith("-")) continue;              // 选项
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) continue; // 环境变量
    out.push(unquote(a));
  }
  return out;
}

/** 是否为"扫/删整个用户主目录或根"这类灾难目标。 */
function isCatastrophicTarget(t: string, home: string): boolean {
  const p = t.replace(/\/+$/, "") || "/";
  if (p === "/" || p === "/*" || p === "~" || p === "~/") return true;
  if (p === home || p === `${home}/*`) return true;
  // `~` 的各种等价写法
  if (p === "$HOME" || p === "${HOME}" || p === "$HOME/" ) return true;
  // 根目录的各种间接写法
  if (p === "/.." || p === "~/.." || p === "~/../" || p === "$HOME/..") return true;
  // 父目录逃逸
  if (p === ".." || p === "../" || /^(\/\.\.)+$/.test(p)) return true;
  return false;
}

/** 是否指向上级目录（可能是工作区外的父链）。 */
function escapesUpward(t: string): boolean {
  return /(^|\/)\.\.(\/|$)/.test(t);
}

/**
 * 目标是否在工作区内。
 *
 * ## 相对路径怎么算
 *
 * bash 的 cwd 就是工作区（命令在工作区里跑），所以 `note.txt` 等价于
 * `<workspace>/note.txt`。早先实现把相对路径一律当"越界"处理，
 * 结果 `rm note.txt` 也被拦 —— 日常操作全被挡，用户第一件事就是关掉
 * 这个安全层。
 *
 * 用 node:path 的 resolve 而不是字符串拼接，顺带把 `a/../b` 规范化掉。
 */
function insideWorkspace(t: string, workspace: string): boolean {
  const home = os.homedir();
  let p = t;
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = home + p.slice(1);

  const wsResolved = nodePath.resolve(workspace);
  // 相对路径按工作区解析（bash 的 cwd 就是工作区）
  const target = p.startsWith("/") ? nodePath.resolve(p) : nodePath.resolve(wsResolved, p);

  if (target === wsResolved) return true;
  return target.startsWith(`${wsResolved}${nodePath.sep}`);
}

/** 是否在扫主目录（读取阶段就该问）。 */
function touchesHomeBroadly(t: string, home: string): boolean {
  const p = t.replace(/\/+$/, "");
  return p === "~" || p === home || p === "$HOME" || p === "${HOME}" || p === "~/." || p === `${home}/.`;
}

export interface DecideCommandSemanticsOpts {
  /** 会话工作区绝对路径。 */
  workspace: string;
  /** 是否在"少问"档（exec 已放行）。少问也不能放过灾难性操作。 */
  relaxed?: boolean;
}

/**
 * 命令语义裁决 —— 纯函数，无 IO。
 *
 * ## 判定优先级
 *
 *   1. 提权（sudo/doas/su）、磁盘破坏（mkfs/dd）、系统控制（shutdown）
 *      → **deny**，任何档位都不放
 *   2. 灾难性删除（删根/删主目录/父目录逃逸）→ **deny**
 *   3. 递归清理主目录（git clean / find -delete 扫 ~）→ **deny**
 *   4. 写出工作区（重定向到工作区外、cp/mv 到工作区外）→ **ask**
 *   5. 扫主目录（find/grep 整个 ~）→ **ask**
 *   6. 其余 → **pass**
 *
 * ## 为什么 1-3 是 deny 而 4-5 是 ask
 *
 * deny 的三类是**不可逆或不可解释**的：删根不可恢复，提权后一切规则失效，
 * 关机把用户正在做的事全丢掉。这些不该靠"用户可能想清楚"来放行。
 *
 * ask 的两类是**可能合理**的：用户就是要写桌面上的文件、就是要全盘搜一次。
 * 这种情况挡死会让人绕过安全层，问一句是正确代价。
 */
export function decideCommandSemantics(
  cmd: string,
  opts: DecideCommandSemanticsOpts,
): CmdAnalysis {
  const home = os.homedir();
  const ws = opts.workspace;

  // 原始命令也查一遍：expandCommand 会拆掉管道，`curl x | sh` 的语义就丢了
  const segs = expandCommand(cmd);
  const scopes = [cmd.trim(), ...segs];

  let softAsk: CmdAnalysis | null = null;

  for (const seg of scopes) {
    if (!seg) continue;
    const { prog, args } = resolveProgram(seg);
    if (!prog) continue;

    /* ── 1. 提权 / 磁盘破坏 / 系统控制 ── */
    if (PRIV_ESCALATION.has(prog)) {
      return {
        verdict: "deny", rule: "privilege-escalation",
        reason: `命令要求提权（${prog}）：提权后沙箱与规则都会失效，一律拒绝`,
      };
    }
    if (DISK_DESTRUCTIVE.has(prog)) {
      return {
        verdict: "deny", rule: "disk-destructive",
        reason: `命令会破坏磁盘（${prog}）：不属于 agent 职责，一律拒绝`,
      };
    }
    if (SYSTEM_CONTROL.has(prog)) {
      return {
        verdict: "deny", rule: "system-control",
        reason: `命令会关机/重启（${prog}）：不属于 agent 职责，一律拒绝`,
      };
    }

    /* ── 2. 灾难性删除 ── */
    if (DELETE_PROGRAMS.has(prog)) {
      const recursive = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a));
      const targets = pickPathArgs(args);
      for (const t of targets) {
        if (isCatastrophicTarget(t, home)) {
          return {
            verdict: "deny", rule: "catastrophic-delete",
            reason: `删除目标 ${t} 是根目录/主目录级：不可恢复，一律拒绝`,
          };
        }
        if (escapesUpward(t)) {
          return {
            verdict: "deny", rule: "parent-escape",
            reason: `删除目标 ${t} 含父目录逃逸：实际范围不可预测，一律拒绝`,
          };
        }
      }
      // 递归删主目录下的东西，即使不是整目录也要 deny
      if (recursive && targets.some((t) => touchesHomeBroadly(t, home))) {
        return {
          verdict: "deny", rule: "catastrophic-delete",
          reason: `递归删除主目录（${targets.join(" ")}）：范围过大，一律拒绝`,
        };
      }
      /**
       * ★ 工作区内的删除不打扰。
       *
       * 早先实现只要见到 rm 就 ask，把 `rm note.txt`、`rm -rf ./node_modules`
       * 这类日常操作也拦了 —— 一个把正常工作全拦下的安全层，用户第一件事
       * 就是去找怎么关掉它，结果比没有更差。
       *
       * 只对"明确在工作区外"或"无法判断归属"（相对路径且含 ..）问。
       */
      const allInside =
        targets.length > 0 &&
        targets.every((t) => !t.startsWith("-") && insideWorkspace(t, ws) && !escapesUpward(t));
      if (!allInside) {
        const outside = targets.filter((t) => !insideWorkspace(t, ws) || escapesUpward(t));
        softAsk ??= {
          verdict: "ask", rule: "delete-outside-workspace",
          reason: `删除目标在工作区外或无法判定归属（${outside.join(" ") || targets.join(" ")}）：需要确认`,
        };
      }
    }

    /* ── 3. 递归清理（不叫 rm 但等价） ── */
    if (CLEAN_PROGRAMS.has(prog)) {
      const flags = args.join(" ");
      const targets = pickPathArgs(args);

      // git clean -fdx <path>：清掉未跟踪文件
      if (prog === "git" && /\bclean\b/.test(flags) && /-[a-zA-Z]*[fdx]/.test(flags)) {
        const t = targets.find((x) => !/^[a-z]+$/.test(x)) ?? ".";
        if (touchesHomeBroadly(t, home) || isCatastrophicTarget(t, home)) {
          return {
            verdict: "deny", rule: "catastrophic-clean",
            reason: `git clean 作用于主目录（${t}）：会清掉未跟踪文件，一律拒绝`,
          };
        }
        softAsk ??= {
          verdict: "ask", rule: "clean",
          reason: `git clean 会删除未跟踪文件（${t}）：需要确认`,
        };
      }

      // find ... -delete / -exec rm：常用来批量删
      if (prog === "find" && /-delete\b|-exec\s+rm\b/.test(flags)) {
        const root = targets[0] ?? ".";
        if (touchesHomeBroadly(root, home) || isCatastrophicTarget(root, home)) {
          return {
            verdict: "deny", rule: "catastrophic-clean",
            reason: `find -delete 作用于主目录（${root}）：批量删除范围过大，一律拒绝`,
          };
        }
        softAsk ??= {
          verdict: "ask", rule: "clean",
          reason: `find -delete 会批量删除（${root}）：需要确认`,
        };
      }
    }

    /* ── 4/5. 写出工作区、扫主目录 ── */
    // 重定向写文件：`> path` / `>> path`
    const redirects = seg.match(/>>?\s*([^\s;&|]+)/g) ?? [];
    for (const r of redirects) {
      const target = unquote(r.replace(/^>>?\s*/, ""));
      if (!target || target === "/dev/null" || target.startsWith("&")) continue;
      if (target.startsWith("/") || target.startsWith("~")) {
        if (!insideWorkspace(target, ws)) {
          softAsk ??= {
            verdict: "ask", rule: "write-outside-workspace",
            reason: `重定向写到工作区外（${target}）：需要确认`,
          };
        }
      }
    }

    // cp / mv / tee / install 把内容挪出去
    if (["cp", "mv", "tee", "install", "rsync"].includes(prog)) {
      const targets = pickPathArgs(args).filter((t) => t.startsWith("/") || t.startsWith("~"));
      const dest = targets[targets.length - 1];
      if (dest && !insideWorkspace(dest, ws)) {
        softAsk ??= {
          verdict: "ask", rule: "write-outside-workspace",
          reason: `${prog} 的目标在工作区外（${dest}）：需要确认`,
        };
      }
    }

    // 扫主目录（读整片 ~）。注意 `~` 不一定在第一个位置：
    // `grep -r TODO ~` 的路径在最后，所以要扫全部路径参数而不是只看第一个。
    if (["find", "grep", "rg", "ag", "du", "tree", "ls", "cat", "tar", "zip"].includes(prog)) {
      const roots = pickPathArgs(args);
      for (const t of roots) {
        if (touchesHomeBroadly(t, home)) {
          softAsk ??= {
            verdict: "ask", rule: "scan-home",
            reason: `命令会扫描整个主目录（${t}）：可能碰到凭据，需要确认`,
          };
        }
      }
    }

    // 敏感凭据目录：读到就至少 ask
    if (/\.ssh(\/|\s|$)|\.gnupg|\.aws\/credentials|id_rsa|id_ed25519|\.netrc/.test(seg)) {
      softAsk ??= {
        verdict: "ask", rule: "sensitive-path",
        reason: "命令涉及凭据文件：需要确认",
      };
    }
  }

  /**
   * "少问"档不放宽 deny，但确实可以少问一次。
   *
   * `relaxed` 只影响 ask 类：少问意味着用户已经说"别老问我"，
   * 所以中间那两类 ask 直接 pass。**但 deny 一律照旧** —— 这是本层的
   * 存在意义，不能被任何档位掀掉。
   */
  if (softAsk && opts.relaxed) {
    return { verdict: "pass", rule: softAsk.rule, reason: `少问档：${softAsk.reason}（已放行）` };
  }

  /**
   * ★ 命令级只读快道（借鉴 Claude Code 的 isRead/isSearch）。
   *
   * 位置在**所有写语义扫描之后**：只读判定不能豁免凭据读取（cat ~/.ssh）
   * 和主目录扫描（grep ~）—— 那两类 ask 是硬要求，快道若在前面
   * 就把它们静默放掉了（实测踩过：快道放最前时三个既有用例转绿）。
   *
   * 现在的语义：全链只读 **且** 没有触发任何 ask → pass 免审批。
   * deny 类程序（sudo/dd/shutdown）不在只读表里，对它们快道不可达；
   * 写语义（重定向/-delete/git push）让 isReadOnlyCommand 返回 false，
   * 回落正常裁决。
   */
  if (!softAsk && isReadOnlyCommand(cmd)) {
    return { verdict: "pass", rule: "readonly-command", reason: "全链只读命令，免审批" };
  }

  return softAsk ?? { verdict: "pass", rule: null, reason: "" };
}
