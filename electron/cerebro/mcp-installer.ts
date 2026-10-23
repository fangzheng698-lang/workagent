/**
 * MCP 服务器安装器 —— 真实 spawn、真实握手、真实探活。
 *
 * ## 为什么不复用 listMcpServers
 *
 * 那个只**读写配置文件**（连接交给 Pi 的 MCP 扩展）。但"装上了"和
 * "能用"是两件事：写进 mcp.json 只证明文件有内容，不证明这个命令
 * 能起来、能完成 initialize、能返回 tools/list。
 *
 * 本项目已经吃过"注册成功但没生效"的亏（fetch 工具注册了却不在
 * active 集合里）。所以这里**自己 spawn 一遍**，用真实 JSON-RPC
 * 握手确认，而不是等 Pi 那边报错。
 *
 * ## 协议事实（已核实 pi-mcp/dist/transports/stdio.js）
 *
 *   - 传输：stdio，分帧是**换行分隔的 JSON**（不是 LSP 的 Content-Length）
 *   - 客户端发 initialize → 收到 serverInfo → 发 notifications/initialized
 *   - 再发 tools/list 拿工具清单
 *   - 进程退出时先关 stdin，给 500ms 自己退，再 SIGTERM
 *
 * 分帧简单意味着：任何能读 stdin 写 stdout 的程序都能当 MCP 服务器，
 * 这正是"用户自己生成工具"可行的根本原因。
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** 探活结果。ok=false 时 error 必须能解释"卡在哪一步"。 */
export interface ProbeResult {
  ok: boolean;
  /** 服务器自称的名字与版本（来自 initialize 响应）。 */
  serverInfo?: { name?: string; version?: string };
  /** 真实 tools/list 返回的工具（名字 + 描述 + 注解）。 */
  tools: Array<{
    name: string;
    description: string;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      openWorldHint?: boolean;
    };
  }>;
  /** 失败阶段，便于区分"命令找不到"和"协议不对"。 */
  stage?: "spawn" | "initialize" | "tools-list" | "timeout";
  error?: string;
  /** 服务器 stderr 尾部（排查用，截断）。 */
  stderrTail?: string;
  /** 握手耗时（ms），供 UI 显示"这东西启动有多慢"。 */
  elapsedMs?: number;
}

export interface LaunchSpec {
  /** 可执行命令（如 node / npx / python3）。 */
  command: string;
  args?: string[];
  /** 额外环境变量（凭据从这里注入，不写进脚本）。 */
  env?: Record<string, string>;
  cwd?: string;
  /** 单步超时（ms）。npx 首次拉包会慢，默认给足。 */
  timeoutMs?: number;
}

const PROTOCOL_VERSION = "2024-11-05";

/**
 * 起一个进程并按 MCP 协议握手，拿到工具清单后关掉。
 *
 * 这是**唯一**能证明"这个工具真的能用"的方法。
 * 不依赖 Pi、不依赖配置文件，直接说协议。
 */
export async function probeMcpServer(spec: LaunchSpec): Promise<ProbeResult> {
  const timeoutMs = spec.timeoutMs ?? 60_000;
  const started = Date.now();
  const stderrChunks: string[] = [];

  return await new Promise<ProbeResult>((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const finish = (r: ProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill("SIGKILL"); } catch { /* 已退出 */ }
      resolve({ ...r, elapsedMs: Date.now() - started, stderrTail: stderrChunks.join("").slice(-800) });
    };

    const timer = setTimeout(() => {
      finish({ ok: false, tools: [], stage: "timeout", error: `${timeoutMs / 1000}s 内未完成握手（可能是命令要交互，或 npx 在装包）` });
    }, timeoutMs);

    try {
      child = spawn(spec.command, spec.args ?? [], {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      finish({ ok: false, tools: [], stage: "spawn", error: (e as Error).message });
      return;
    }

    child.on("error", (e) => {
      finish({
        ok: false, tools: [], stage: "spawn",
        error: `${spec.command} 无法启动：${e.message}`,
      });
    });

    child.stderr?.on("data", (d) => {
      stderrChunks.push(String(d));
      if (stderrChunks.join("").length > 4000) stderrChunks.shift();
    });

    const send = (msg: unknown) => {
      try { child.stdin?.write(JSON.stringify(msg) + "\n"); } catch { /* 管道已关 */ }
    };

    let buf = "";
    let serverInfo: ProbeResult["serverInfo"];

    child.stdout?.on("data", (d) => {
      buf += String(d);
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: number; result?: unknown; error?: { message?: string } };
        try { msg = JSON.parse(line); } catch { continue; }

        if (msg.id === 1) {
          if (msg.error) {
            finish({ ok: false, tools: [], stage: "initialize", error: msg.error.message });
            return;
          }
          const r = msg.result as { serverInfo?: { name?: string; version?: string } } | undefined;
          serverInfo = r?.serverInfo;
          // 协议要求：收到 initialize 响应后发 initialized 通知
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        }

        if (msg.id === 2) {
          if (msg.error) {
            finish({ ok: false, tools: [], stage: "tools-list", error: msg.error.message, serverInfo });
            return;
          }
          const list = (msg.result as { tools?: Array<Record<string, unknown>> } | undefined)?.tools ?? [];
          finish({
            ok: true,
            serverInfo,
            tools: list.map((t) => ({
              name: String(t.name ?? ""),
              description: String(t.description ?? ""),
              annotations: (t.annotations as ProbeResult["tools"][number]["annotations"]) ?? undefined,
            })).filter((t) => t.name),
          });
        }
      }
    });

    // 进程提前退出：把退出码与 stderr 一起报出来，别让用户猜
    child.on("exit", (code) => {
      if (settled) return;
      const tail = stderrChunks.join("").trim().slice(-300);
      finish({
        ok: false, tools: [], stage: "initialize",
        error: `进程提前退出（code=${code}）${tail ? `：${tail}` : ""}`,
      });
    });

    send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "cerebro-installer", version: "1.0.0" },
      },
    });
  });
}

/* ─────────────────── npx 包预取 ─────────────────── */

/**
 * 用 npx 预取一个 npm 包（只下载不执行）。
 *
 * 为什么要单独预取：`npx -y <pkg>` 会在**第一次调用时**同步下载，
 * 表现为"装好了但一用就卡 60 秒"。先跑一次 `npm exec --package` 预热，
 * 后面真正握手就快了。
 *
 * 注意：这里**不**执行包里的代码，只是让 npm 把包装到 _npx 缓存。
 */
export async function prefetchNpxPackage(
  pkg: string,
  opts: { registry?: string; timeoutMs?: number } = {},
): Promise<{ ok: boolean; error?: string }> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  return await new Promise((resolve) => {
    let done = false;
    const finish = (r: { ok: boolean; error?: string }) => {
      if (done) return; done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `预取超时（${timeoutMs / 1000}s）` }), timeoutMs);

    // `npm exec --package=<pkg> -- true` 会安装但执行一个无害命令
    const child = spawn(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["exec", "--yes", `--package=${pkg}`, "--", process.platform === "win32" ? "cmd" : "true"],
      {
        env: { ...process.env, ...(opts.registry ? { npm_config_registry: opts.registry } : {}) },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const err: string[] = [];
    child.stderr?.on("data", (d) => { err.push(String(d)); if (err.join("").length > 2000) err.shift(); });
    child.on("error", (e) => finish({ ok: false, error: e.message }));
    child.on("exit", (code) => {
      // npm 的 cleanup 警告会让 exit code 非 0，只要有包落盘就算成功
      finish(code === 0 ? { ok: true } : { ok: code === 0 ? true : false, error: err.join("").slice(-300) || `npm 退出码 ${code}` });
    });
  });
}

/**
 * 由 npx 包名构造可直接 spawn 的启动参数。
 *
 * ## 为什么不是简单的一句 `npx -y <pkg>`
 *
 * 实测（2026-10-23）：npx 每次启动前都会对 `~/.npm/_npx/<hash>` 做一次
 * 目录 rename（把旧包挪成 `.server-xxx-XXXX` 再装新的）。在任何开启了
 * 删除保护的宿主上（本项目的安全 shim、企业管控、只读 home），这一步会
 * 失败 → npm 以 code=1 退出 → 表现为"包明明装好了却起不来"，
 * 而 stderr 里只有一句 rename 失败，极难归因。
 *
 * 更稳的做法：**直接找缓存里的包入口用 node 跑**。
 *   ~/.npm/_npx/<hash>/node_modules/<pkg>/package.json 的 bin/main
 *
 * 只有当缓存里找不到时，才回退到 npx（首次安装场景）。
 */
export function npxLaunchSpec(pkg: string, opts: { args?: string[]; env?: Record<string, string> } = {}): LaunchSpec {
  const resolved = resolveNpxCachedEntry(pkg);
  if (resolved) {
    const ext = path.extname(resolved).toLowerCase();
    // .js/.mjs/.cjs 用当前 node 跑；其它（二进制）直接执行
    const command = [".js", ".mjs", ".cjs"].includes(ext) ? process.execPath : resolved;
    const args = [".js", ".mjs", ".cjs"].includes(ext) ? [resolved, ...(opts.args ?? [])] : (opts.args ?? []);
    return { command, args, env: opts.env, cwd: path.dirname(resolved) };
  }
  return {
    command: process.platform === "win32" ? "npx.cmd" : "npx",
    args: ["-y", pkg, ...(opts.args ?? [])],
    env: opts.env,
  };
}

/**
 * 在 npx 缓存里找某个包的入口文件。
 *
 * 缓存布局：`~/.npm/_npx/<hash>/node_modules/<pkg>/package.json`
 * 多个 hash（不同包集合）都要扫，取第一个能找到入口的。
 */
export function resolveNpxCachedEntry(pkg: string): string | null {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  if (!home) return null;
  const root = path.join(home, ".npm", "_npx");
  if (!fs.existsSync(root)) return null;

  let hashes: string[];
  try { hashes = fs.readdirSync(root); } catch { return null; }

  for (const h of hashes) {
    const pkgJson = path.join(root, h, "node_modules", pkg, "package.json");
    if (!fs.existsSync(pkgJson)) continue;
    try {
      const p = JSON.parse(fs.readFileSync(pkgJson, "utf-8")) as {
        bin?: string | Record<string, string>;
        main?: string;
        exports?: Record<string, unknown>;
        type?: string;
      };
      const dir = path.dirname(pkgJson);
      // 优先 bin（那是 MCP 服务器真正的入口）
      let rel: string | undefined;
      if (typeof p.bin === "string") rel = p.bin;
      else if (p.bin && typeof p.bin === "object") rel = Object.values(p.bin)[0];
      if (!rel) rel = p.main;
      if (!rel) {
        // 最后兜底：dist/index.js
        const guess = path.join(dir, "dist", "index.js");
        rel = fs.existsSync(guess) ? "dist/index.js" : undefined;
      }
      if (!rel) continue;
      const full = path.join(dir, rel);
      if (fs.existsSync(full)) return full;
    } catch { continue; }
  }
  return null;
}

/** 由本地脚本路径构造启动参数（按扩展名选解释器）。 */
export function scriptLaunchSpec(
  scriptPath: string,
  opts: { args?: string[]; env?: Record<string, string>; cwd?: string } = {},
): LaunchSpec {
  const ext = path.extname(scriptPath).toLowerCase();
  const interpreter = ext === ".py" ? "python3"
    : ext === ".ts" ? (process.platform === "win32" ? "npx.cmd" : "npx")
      : process.execPath;
  const args = ext === ".ts"
    ? ["-y", "tsx", scriptPath, ...(opts.args ?? [])]
    : [scriptPath, ...(opts.args ?? [])];
  return { command: interpreter, args, env: opts.env, cwd: opts.cwd ?? path.dirname(scriptPath) };
}

/* ─────────────────── 配置写入 ─────────────────── */

export interface InstallRequest {
  /** MCP 服务器名（会成为工具前缀 mcp__<name>__）。 */
  name: string;
  /** 启动方式。 */
  launch: LaunchSpec;
  /** 给人看的用途说明。 */
  description?: string;
  /** 需要的环境变量键（凭据在这里声明，值从凭据库取）。 */
  requiredEnv?: string[];
}

/** 校验服务器名：会成为工具名的一部分，必须是安全标识符。 */
export function validateServerName(name: string): string | null {
  const n = name.trim();
  if (!n) return "服务器名不能为空";
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(n)) {
    return "服务器名只能用小写字母开头、字母数字与连字符（2-41 字符）—— 它会成为工具名前缀";
  }
  // 与内置工具名冲突会造成调试困难
  const reserved = new Set(["read", "write", "edit", "ls", "grep", "find", "bash", "powershell", "fetch", "web_search"]);
  if (reserved.has(n)) return `"${n}" 与内置工具同名，换一个`;
  return null;
}

/**
 * 把 server 条目合并进 mcp.json（保留其它条目）。
 *
 * 为什么不整体重写：用户可能手工加过 server，或者有注释性字段。
 * 合并 + 原子写（先写临时文件再 rename）避免写一半崩掉导致配置全丢。
 */
export function writeMcpEntry(configPath: string, req: InstallRequest): { ok: true; path: string } | { ok: false; error: string } {
  let doc: { mcpServers?: Record<string, unknown> } = {};
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, "utf-8");
      doc = raw.trim() ? JSON.parse(raw) : {};
    } catch (e) {
      return { ok: false, error: `现有 mcp.json 无法解析，拒绝覆盖：${(e as Error).message}` };
    }
  }
  if (!doc.mcpServers || typeof doc.mcpServers !== "object") doc.mcpServers = {};

  doc.mcpServers[req.name] = {
    command: req.launch.command,
    ...(req.launch.args?.length ? { args: req.launch.args } : {}),
    ...(req.description ? { description: req.description } : {}),
    ...(req.launch.env && Object.keys(req.launch.env).length ? { env: req.launch.env } : {}),
    ...(req.requiredEnv?.length ? { cerebroRequiredEnv: req.requiredEnv } : {}),
    enabled: true,
    /**
     * 新装的一律 deferred：不默认占据模型上下文。
     * 用户能在工具页看到它，需要时再设为常驻 ——
     * 十来个 MCP 工具全 direct 会直接把上下文吃掉。
     */
    exposure: "deferred",
  };

  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmp = `${configPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf-8");
    fs.renameSync(tmp, configPath);
    return { ok: true, path: configPath };
  } catch (e) {
    return { ok: false, error: `写入失败：${(e as Error).message}` };
  }
}

/** 从 mcp.json 移除一个 server（安装失败回滚 / 用户卸载）。 */
export function removeMcpEntry(configPath: string, name: string): boolean {
  if (!fs.existsSync(configPath)) return false;
  try {
    const doc = JSON.parse(fs.readFileSync(configPath, "utf-8")) as { mcpServers?: Record<string, unknown> };
    if (!doc.mcpServers || !(name in doc.mcpServers)) return false;
    delete doc.mcpServers[name];
    const tmp = `${configPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf-8");
    fs.renameSync(tmp, configPath);
    return true;
  } catch {
    return false;
  }
}
