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
  return softAsk ?? { verdict: "pass", rule: null, reason: "" };
}
