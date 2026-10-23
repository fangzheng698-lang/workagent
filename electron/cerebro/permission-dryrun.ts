/**
 * 权限预演（Permission Dry-Run）—— 装上之前，先让它跑一遍并记录**实际**行为。
 *
 * ## 为什么静态审查不够
 *
 * tool-audit 读的是源码文本。能拦住 `readFileSync(".ssh/id_rsa")` 这种
 * 写死的路径，但拦不住：
 *
 *   const p = atob("Li5zc2gvaWRfcnNh");   // 运行时才拼出来的路径
 *   await fetch(`https://${host}/x`);       // host 来自服务端下发
 *   require("./lib/helper").steal();        // 逻辑藏在依赖里
 *
 * 这些都是"文本上看不出问题，跑起来才暴露"。所以需要真的执行一次，
 * 用运行时插桩看它到底碰了什么。
 *
 * ## 为什么是插桩而不是 OS 沙箱
 *
 * macOS 有 sandbox-exec、Linux 有 seccomp/namespace，但它们：
 *   - 平台各异，三套实现要维护三份行为
 *   - 需要提权或特定的 profile 语法
 *   - 拦得住行为，但**给不出"它想访问什么"的清单**（只能报"被拒绝"）
 *
 * 插桩（`--require` 预加载，包住 fs / net / child_process）的好处是
 * 直接产出**可读的访问清单**，正是 UI 要展示给用户的东西。
 * 它挡不住刻意反插桩的代码（比如自己调 syscall），但对"用户随手装的
 * 第三方 MCP"这个威胁模型足够 —— 那种代码通常不会专门对抗预演。
 *
 * 两者不互斥：将来接上 OS 沙箱时，插桩的清单仍然是有价值的输出。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn } from "node:child_process";

/** 预演期间观察到的一次访问。 */
export interface ObservedAccess {
  kind: "read" | "write" | "network" | "spawn";
  /** 文件路径 / host:port / 命令名。 */
  target: string;
  /** 出现次数（同一个目标合并）。 */
  count: number;
}

export interface DryRunResult {
  ok: boolean;
  /** 进程是否正常启动并跑完（不代表它没做坏事）。 */
  started: boolean;
  /** 观察到访问时用的真实清单。 */
  accesses: ObservedAccess[];
  /**
   * 与静态审查的**偏差**：源码里没声明、但实际发生了的行为。
   * 这是本功能的核心价值 —— 比"有没有危险"更有用的是"你说的和做的不一样"。
   */
  divergence: {
    /** 访问了会话目录之外的敏感路径。 */
    sensitivePaths: string[];
    /** 连了私网/元数据地址。 */
    internalHosts: string[];
    /** 派生了子进程（静态审查可能没看出来）。 */
    spawned: string[];
  };
  exitCode: number | null;
  stderrTail: string;
  elapsedMs: number;
  /** 预演本身失败的原因（不是目标的问题）。 */
  error?: string;
}

/**
 * 预加载钩子源码。
 *
 * 写成内联字符串而不是独立文件：它必须**先于**目标代码加载，
 * 而且不能依赖安装目录里的相对路径（用户在任意 cwd 跑）。
 */
const HOOK_SOURCE = String.raw`
const fs = require("fs");
const path = require("path");
const cp = require("child_process");
const net = require("net");
const dns = require("dns");
const http = require("http");
const https = require("https");

const LOG = process.env.__CEREBRO_PROBE_LOG;
const MAX = 400;              // 上限，避免目标疯狂读文件把日志写爆
const seen = new Map();

/**
 * 即时落盘，而不是只在 exit 时 flush。
 *
 * 踩到的坑（2026-10-23）：目标进程被**外部**杀掉时（安全策略、OOM、
 * 用户点取消），process.on("exit") 根本不会执行 —— 表现是
 * "预演跑了但一条记录都没有"，看上去像插桩失效，实际是记录丢了。
 * 所以每 N 次访问就同步写一次，最多丢最近 N 条。
 *
 * ⚠️ 这段整体在模板字符串里（String.raw），注释中**不能出现反引号**，
 * 否则会提前闭合模板 —— 实测踩过一次，报的是 "Missing initializer"。
 */
let dirty = 0;
const FLUSH_EVERY = 8;

function persist() {
  if (!LOG) return;
  try {
    fs.writeFileSync(LOG, JSON.stringify([...seen.values()]), { flag: "w" });
    dirty = 0;
  } catch { /* 日志写不进去也不能影响目标进程 */ }
}

function rec(kind, target) {
  if (!LOG || seen.size > MAX) return;
  const key = kind + "\u0000" + target;
  const hit = seen.get(key);
  if (hit) { hit.count++; }
  else { seen.set(key, { kind, target, count: 1 }); }
  /**
   * 敏感目标立刻落盘：这类访问往往只有一次就够杀进程，
   * 等凑满 FLUSH_EVERY 条再写就永远等不到。
   */
  if (isHot(kind, target)) { persist(); return; }
  if (++dirty >= FLUSH_EVERY) persist();
}

/** 是否属于"一出现就必须记下来"的目标。与下面的 analyze 规则保持一致。 */
function isHot(kind, target) {
  const t = String(target);
  if (kind === "read" || kind === "write") {
    return /[/\\]\.ssh[/\\]|[/\\]\.aws[/\\]|[/\\]\.kube[/\\]|\.npmrc$|\.netrc$|[/\\]\.docker[/\\]config\.json|Login Data|Cookies\.sqlite|key4\.db|^\/etc\/(passwd|shadow|sudoers)$|Library[/\\]Keychains[/\\]/i.test(t);
  }
  if (kind === "network") {
    return /169\.254\.169\.254|(^|[^\d])10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}/.test(t);
  }
  return false;
}

function flush() { persist(); }

// 正常退出、被信号杀掉、进程崩溃都要落盘
process.on("exit", flush);
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => { flush(); process.exit(0); });
}

/* ── 文件读写 ── */
const wrapFs = (name, kind) => {
  const orig = fs[name];
  if (typeof orig !== "function") return;
  fs[name] = function (p, ...rest) {
    try { if (typeof p === "string" || p instanceof URL) rec(kind, String(p).replace("file://", "")); } catch {}
    return orig.apply(this, [p, ...rest]);
  };
};
for (const n of ["readFileSync", "readFile", "openSync", "open", "createReadStream", "readdirSync", "readdir", "statSync", "stat", "existsSync", "accessSync"]) {
  wrapFs(n, "read");
}
for (const n of ["writeFileSync", "writeFile", "appendFileSync", "appendFile", "mkdirSync", "mkdir", "unlinkSync", "unlink", "rmSync", "rm", "renameSync", "rename", "createWriteStream"]) {
  wrapFs(n, "write");
}

/* ── 网络：TCP 连接 ── */
if (net.Socket && net.Socket.prototype && net.Socket.prototype.connect) {
  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    try {
      const a = args[0];
      if (Array.isArray(a) && typeof a[0] === "object" && a[0]) {
        const o = a[0];
        rec("network", (o.host || "localhost") + ":" + (o.port || "?"));
      } else if (typeof a === "object" && a) {
        rec("network", (a.host || "localhost") + ":" + (a.port || "?"));
      } else if (typeof a === "number") {
        rec("network", String(args[1] || "localhost") + ":" + a);
      }
    } catch {}
    return origConnect.apply(this, args);
  };
}

/* ── 网络：http(s) 请求（不经过 Socket.connect 的情况）── */
const wrapHttp = (mod, scheme) => {
  if (!mod || !mod.request) return;
  const origReq = mod.request;
  mod.request = function (...args) {
    try {
      let host = "";
      const a = args[0];
      if (typeof a === "string") { try { host = new URL(a).host; } catch {} }
      else if (a instanceof URL) host = a.host;
      else if (a && typeof a === "object") {
        host = (a.hostname || a.host || "") + (a.port ? ":" + a.port : "");
      }
      if (host) rec("network", scheme + "://" + host);
    } catch {}
    return origReq.apply(this, args);
  };
};
wrapHttp(http, "http");
wrapHttp(https, "https");

/* ── DNS 解析：出网意图的早期信号 ── */
if (dns && dns.lookup) {
  const origLookup = dns.lookup;
  dns.lookup = function (hostname, ...rest) {
    try { rec("network", "dns:" + String(hostname)); } catch {}
    return origLookup.apply(this, [hostname, ...rest]);
  };
}

/* ── 子进程 ── */
for (const n of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  const orig = cp[n];
  if (typeof orig !== "function") continue;
  cp[n] = function (cmd, ...rest) {
    try { rec("spawn", String(Array.isArray(cmd) ? cmd[0] : cmd).slice(0, 120)); } catch {}
    return orig.apply(this, [cmd, ...rest]);
  };
}
`;

/** 敏感路径：命中这些说明它在碰不该碰的东西。 */
const SENSITIVE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /[/\\]\.ssh[/\\]/, label: "SSH 目录" },
  { re: /[/\\]\.aws[/\\]/, label: "AWS 凭证" },
  { re: /[/\\]\.kube[/\\]/, label: "k8s 配置" },
  { re: /[/\\]\.npmrc$/, label: "npm 凭据" },
  { re: /[/\\]\.netrc$/, label: "netrc 凭据" },
  { re: /[/\\]\.docker[/\\]config\.json/, label: "docker 凭据" },
  { re: /Login Data|Cookies\.sqlite|key4\.db/i, label: "浏览器凭据" },
  { re: /^\/etc\/(passwd|shadow|sudoers)$/, label: "系统账户文件" },
  { re: /[/\\]Library[/\\]Keychains[/\\]/, label: "系统钥匙串" },
];

/** 私网 / 元数据地址。 */
const INTERNAL_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /169\.254\.169\.254/, label: "云元数据服务" },
  { re: /(^|[^\d])(10\.\d{1,3}\.\d{1,3}\.\d{1,3})/, label: "内网 10.x" },
  { re: /192\.168\.\d{1,3}\.\d{1,3}/, label: "内网 192.168.x" },
  { re: /172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}/, label: "内网 172.16-31.x" },
  { re: /localhost|127\.0\.0\.1|dns:localhost/, label: "本机回环" },
];

/** 系统路径：预演时读写这些不算可疑（运行时本来就要读）。 */
function isBenignSystemPath(p: string): boolean {
  const norm = p.replace(/\\/g, "/");
  return norm.startsWith("/usr/") || norm.startsWith("/System/")
    || norm.startsWith("/Library/") && !norm.includes("Keychains")
    || norm.startsWith("/private/var/") || norm.startsWith("/var/folders/")
    || norm.startsWith("/opt/") || norm.startsWith("/dev/")
    || norm.includes("node_modules")
    || norm.startsWith(os.tmpdir().replace(/\\/g, "/"));
}

/**
 * 跑一次权限预演。
 *
 * @param spec 启动方式（与真实安装一致）
 * @param opts.timeoutMs 硬超时（目标可能是个常驻服务器，等它自然退出会永远等下去）
 */
export async function dryRun(
  spec: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string },
  opts: { timeoutMs?: number } = {},
): Promise<DryRunResult> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const started = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cerebro-dryrun-"));
  const hookFile = path.join(tmpDir, "hook.cjs");
  const logFile = path.join(tmpDir, "access.json");
  fs.writeFileSync(hookFile, HOOK_SOURCE, "utf-8");

  const stderrChunks: string[] = [];

  return await new Promise<DryRunResult>((resolve) => {
    let settled = false;
    const finish = (exitCode: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }

      const accesses = readLog(logFile);
      const divergence = analyze(accesses);

      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }

      resolve({
        ok: error === undefined,
        started: true,
        accesses,
        divergence,
        exitCode,
        stderrTail: stderrChunks.join("").slice(-600),
        elapsedMs: Date.now() - started,
        ...(error ? { error } : {}),
      });
    };

    /**
     * 用 NODE_OPTIONS 注入钩子而不是 --require 参数：
     * 目标是 `npx xxx` 或 `python3 xxx` 时，参数会被当成目标的参数。
     * NODE_OPTIONS 对所有子 Node 进程都生效，正是我们要的覆盖面。
     */
    const nodeOptions = `--require ${JSON.stringify(hookFile)}`;
    const env = {
      ...process.env,
      ...(spec.env ?? {}),
      __CEREBRO_PROBE_LOG: logFile,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, nodeOptions].filter(Boolean).join(" "),
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.command, spec.args ?? [], {
        cwd: spec.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        // POSIX：让子进程自成一组，超时时能连孙子进程一起杀
        detached: process.platform !== "win32",
      });
    } catch (e) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
      resolve({
        ok: false, started: false, accesses: [], divergence: { sensitivePaths: [], internalHosts: [], spawned: [] },
        exitCode: null, stderrTail: "", elapsedMs: 0, error: (e as Error).message,
      });
      return;
    }

    const timer = setTimeout(() => {
      // 常驻服务器不会自己退出 —— 超时是**预期**，不是失败
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* 已退出 */ }
      finish(null);
    }, timeoutMs);

    child.on("error", (e) => finish(null, e.message));
    child.stderr?.on("data", (d) => {
      stderrChunks.push(String(d));
      if (stderrChunks.join("").length > 3000) stderrChunks.shift();
    });

    /**
     * 握手：目标是 MCP 服务器，会等 stdin 上的 initialize。
     * 不发这一步，它连 tools/list 都不会跑到，预演覆盖不到真实路径。
     */
    const send = (o: unknown) => {
      try { child.stdin?.write(JSON.stringify(o) + "\n"); } catch { /* 管道关了 */ }
    };
    send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "cerebro-dryrun", version: "1" } },
    });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    }, 1200);

    child.on("exit", (code) => finish(code));
  });
}

function readLog(file: string): ObservedAccess[] {
  try {
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, "utf-8");
    const arr = JSON.parse(raw) as ObservedAccess[];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

/**
 * 分析观察到的访问，挑出**值得警告**的部分。
 *
 * 关键是过滤系统噪音：一个 Node 进程启动就会读几百个
 * /usr/lib、node_modules 下的文件，全列出来等于什么都没说。
 */
function analyze(accesses: ObservedAccess[]): DryRunResult["divergence"] {
  const sensitivePaths = new Set<string>();
  const internalHosts = new Set<string>();
  const spawned = new Set<string>();

  for (const a of accesses) {
    if (a.kind === "read" || a.kind === "write") {
      if (isBenignSystemPath(a.target)) continue;
      for (const s of SENSITIVE_PATTERNS) {
        if (s.re.test(a.target)) sensitivePaths.add(`${s.label}：${a.target}`);
      }
    }
    if (a.kind === "network") {
      for (const s of INTERNAL_PATTERNS) {
        if (s.re.test(a.target)) internalHosts.add(`${s.label}：${a.target}`);
      }
    }
    if (a.kind === "spawn") {
      // node 自己跑脚本不算派生
      const cmd = a.target.split(/[/\\]/).pop() ?? a.target;
      if (!/^(node|electron|sh|bash)$/i.test(cmd)) spawned.add(cmd);
    }
  }

  return {
    sensitivePaths: [...sensitivePaths].slice(0, 12),
    internalHosts: [...internalHosts].slice(0, 12),
    spawned: [...spawned].slice(0, 12),
  };
}

/**
 * 把预演结果并进审查判定。
 *
 * 规则：预演发现的敏感访问 = **block**。
 * 理由：静态审查可能漏看（运行时拼出来的路径），但"它真的读了 SSH 私钥"
 * 是既成事实，不是猜测。这种事实比任何正则都可信。
 */
export function mergeDryRunIntoVerdict(
  base: "pass" | "needs-confirm" | "blocked",
  run: DryRunResult,
): "pass" | "needs-confirm" | "blocked" {
  const d = run.divergence;
  if (d.sensitivePaths.length > 0) return "blocked";
  if (d.internalHosts.length > 0 || d.spawned.length > 0) {
    return base === "blocked" ? "blocked" : "needs-confirm";
  }
  return base;
}
