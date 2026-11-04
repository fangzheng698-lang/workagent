/**
 * 把登录 shell 的环境灌进 Electron 主进程。
 *
 * Dock / Finder / `open` 拉起的进程只带系统 PATH
 * （/usr/bin:/bin:/usr/sbin:/sbin）。终端里能找到的 pandoc、
 * markitdown、pdftotext 经常在 /usr/local/bin、~/.local/bin。
 * bash 继承的是这份短 PATH。pandoc 报「未找到」时，
 * 模型会自己找、自己装 —— task-1793754928196 的卡顿就是这条。
 *
 * WorkBuddy 的做法（main/shell-env-async.js · loadDarwinShellEnvAsync）：
 * `$SHELL -l -i -c 'echo __ENV_START__ && env'`，超时 5 秒，
 * 把变量写进 process.env。失败时只补常见目录，不写死某个二进制。
 * 开发态它跳过，因为终端已经把环境带进来了。Cortex 的
 * `electron .` 经常不经过登录 shell，所以开发态也要跑；
 * 已经在 PATH 里的命令不会被覆盖，只是多一次 5 秒上限的探测。
 *
 * 不覆盖 HOME / USER / SHELL / TMPDIR：shell 输出里的 HOME
 * 在非 UTF-8 locale 下会变成乱码，写回去会把用户目录指丢。
 */
import { execFile } from "node:child_process";
import * as os from "node:os";

const SHELL_TIMEOUT_MS = 5_000;
const MARKER = "__ENV_START__";

/** 登录 shell 可能写坏、绝不能从 env 输出回灌的键。 */
const KEEP_HOST = new Set(["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP"]);

/** shell 失败时补上的目录。顺序在现有 PATH 前面，已有项不重复。 */
export const FALLBACK_PATH_DIRS = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
];

export function fallbackPathDirs(home = os.homedir()): string[] {
  return [
    ...FALLBACK_PATH_DIRS,
    `${home}/.local/bin`,
    `${home}/.bun/bin`,
    `${home}/.cargo/bin`,
  ];
}

/** 把目录插到 PATH 前面，去掉空项和重复项。不删除原来已有的目录。 */
export function mergePathFront(current: string, extra: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of [...extra, ...current.split(":")]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out.join(":");
}

/**
 * 解析 `echo MARKER && env` 的 stdout。
 * marker 之前是 shell 启动横幅，不能当环境变量。
 */
export function parseEnvDump(stdout: string): Record<string, string> {
  const marked = stdout.includes(MARKER) ? stdout.split(MARKER).slice(1).join(MARKER) : "";
  const out: Record<string, string> = {};
  for (const line of marked.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (key.startsWith("VITE_")) continue;
    if (KEEP_HOST.has(key)) continue;
    out[key] = line.slice(eq + 1);
  }
  return out;
}

function execText(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8", timeout: SHELL_TIMEOUT_MS, env, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout ?? ""));
    });
  });
}

export interface ShellEnvReport {
  loaded: boolean;
  source: "login-shell" | "fallback" | "skipped";
  pathEntries: number;
  applied: number;
  error?: string;
}

/**
 * 只在 darwin 上跑登录 shell。其它平台 GUI 与终端 PATH 通常一致，
 * 不做猜测。失败只补目录，绝不抛 —— 环境加载不能挡住窗口。
 */
export async function loadLoginShellEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ShellEnvReport> {
  if (process.platform !== "darwin") {
    return { loaded: false, source: "skipped", pathEntries: (env.PATH ?? "").split(":").filter(Boolean).length, applied: 0 };
  }
  if (env.CEREBRO_SKIP_SHELL_ENV === "1") {
    return { loaded: false, source: "skipped", pathEntries: (env.PATH ?? "").split(":").filter(Boolean).length, applied: 0 };
  }

  const shell = env.SHELL || "/bin/zsh";
  const home = env.HOME || os.homedir();
  try {
    const stdout = await execText(shell, ["-l", "-i", "-c", `echo ${MARKER} && env`], {
      HOME: home,
      USER: env.USER,
      LOGNAME: env.LOGNAME,
      SHELL: shell,
      TERM: "xterm-256color",
      TMPDIR: env.TMPDIR,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      APPLE_SUPPRESS_DEVELOPER_TOOL_POPUP: "1",
      GIT_TERMINAL_PROMPT: "0",
    });
    const parsed = parseEnvDump(stdout);
    if (!parsed.PATH) throw new Error("登录 shell 没有给出 PATH");
    let applied = 0;
    for (const [key, value] of Object.entries(parsed)) {
      env[key] = value;
      applied++;
    }
    if (!env.LANG) env.LANG = "en_US.UTF-8";
    return {
      loaded: true,
      source: "login-shell",
      pathEntries: env.PATH!.split(":").filter(Boolean).length,
      applied,
    };
  } catch (err) {
    env.PATH = mergePathFront(env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", fallbackPathDirs(home));
    if (!env.LANG) env.LANG = "en_US.UTF-8";
    return {
      loaded: false,
      source: "fallback",
      pathEntries: env.PATH.split(":").filter(Boolean).length,
      applied: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
