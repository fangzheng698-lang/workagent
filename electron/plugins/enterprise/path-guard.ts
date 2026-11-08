/**
 * `tool_call` 路径归一 —— 纯函数，便于单测与变异验证。
 *
 * ## 为什么抽出来
 *
 * 逻辑内联在事件回调里 = **不可守卫**。这条在本项目已踩过一次
 * （2026-10-08：判定内联在 `CreateSandbox` 构造函数里，把缺陷改回去
 * 测试仍全绿）。凡"行为契约"必须抽成纯函数，才能用单测 + 变异锁死。
 *
 * 本函数只做决策，不产生副作用：调用方拿到 `{ path }` 或 `{ block, reason }`
 * 自己去改 `event.input.path` / 返回 block。
 */

import * as os from "node:os";
import * as nodePath from "node:path";
import { resolvePathStrict, sessionWorkspace, type WorkspaceContext } from "../../cerebro/workspace.js";

/** 带 `path` 参数的内置工具（Pi 8 个工具里，文件类全部用这个字段名）。 */
export const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "find"]);

/**
 * 无论如何都不允许碰的系统路径 —— 这些位置**不接受审批豁免**。
 *
 * 会话外的普通路径可以走审批（用户显式确认后放行），但系统目录不行：
 * 一次误确认的代价是不可恢复的，而它们的正常用途几乎为零。
 */
const PROTECTED_PREFIXES = [
  "/System", "/Library", "/usr", "/bin", "/sbin", "/etc", "/var",
  "/private", "/dev", "/Network", "/cores", "/.vol",
];

/** 展开 `~`。Pi 模型常写 `~/Desktop/x`，而 `path.resolve` 不认 `~`。 */
function expandHome(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return nodePath.join(os.homedir(), raw.slice(2));
  return raw;
}

/**
 * 是否属于"给审批也不能碰"的位置。
 *
 * 除了系统目录，还包含 SSH 私钥目录 —— 它在用户家目录下（本该可审批），
 * 但内容一旦被读走就是长期凭据泄露，且几乎没有正当使用场景。
 */
export function isProtectedPath(p: string): boolean {
  const home = os.homedir();
  const ssh = nodePath.join(home, ".ssh");
  if (p === ssh || p.startsWith(ssh + "/")) return true;
  return PROTECTED_PREFIXES.some((x) => p === x || p.startsWith(x + "/"));
}

/**
 * 判定某个工具名是否应当接受路径归一。
 *
 * ## 为什么不能只查 PATH_TOOLS（fail-closed）
 *
 * 原实现 `if (!PATH_TOOLS.has(toolName)) return { kind: "pass" }` 意味着：
 * **任何不在白名单里的工具，它的 path 参数完全不受约束**。
 * 内置六个文件工具够用，但一旦接入 MCP / 自定义工具，
 * 一个 `mcp__files__write { path: "/etc/passwd" }` 会直接落到真实路径上。
 *
 * 现在的规则：**只要 input 里带 path，就按路径管**。
 * 不认识的工具不再天然豁免 —— 名字不在白名单不是"免检"的理由。
 */
export function shouldGuardPath(toolName: string, input: Record<string, unknown> | null | undefined): boolean {
  if (PATH_TOOLS.has(toolName)) return true;
  /**
   * 非内置工具：只有当它真的传了 `path` 时才介入。
   * 这样 `fetch { url }` 之类不会误伤，而带 path 的第三方工具会被一并约束。
   */
  const raw = input?.path;
  return typeof raw === "string" && raw !== "";
}

export type PathDecision =
	/** 不改写，放行（无 path 参数 / 已在会话内且原样可用） */
	| { kind: "pass" }
	/** 改写为新的绝对路径后放行 */
	| { kind: "rewrite"; path: string }
	/** 拒绝执行，附可读理由 */
	| { kind: "block"; reason: string }
	/**
	 * 会话外路径：**需用户审批**。
	 *
	 * 与 block 的区别是这件事**用户批准了就该做成**（读桌面上的文件、
	 * 改另一个目录里的配置），拦下来只会让任务做不完；
	 * 与 pass 的区别是它必须留下一次显式确认的记录。
	 * 批准后用 `path` 里的**真实绝对路径**执行，不归一进会话目录。
	 */
	| { kind: "approval"; path: string; reason: string };

/**
 * 决定一次 `tool_call` 的路径应如何处理。
 *
 * 判定顺序（即优先级）：
 *   1. 非文件工具 → pass（bash 的路径在执行层处理，不在这里改）
 *   2. 没有 path / path 非字符串 / 空串 → pass
 *      （grep、find 不传 path 时默认 cwd，那是 Pi 的正常语义）
 *   3. 工作区不可确定 → block（fail-closed，绝不静默降级到卷根）
 *   4. 越界（卷外 / 借 `..` 逃逸）→ block，理由里带上"该怎么改"
 *   5. 归一后与原值不同 → rewrite
 *   6. 否则 → pass
 *
 * 第 5 步只在**真需要**时才改：模型给相对路径 `a.py` 时归一结果是
 * `{ws}/a.py`，这确实需要改（否则工具会用自己 cwd 去解析）。
 * 而模型给 `{ws}/a.py` 时归一结果与原文相同 → 不动，transcript 更好读。
 */
export function decidePath(
	toolName: string,
	input: Record<string, unknown> | null | undefined,
	wctx: WorkspaceContext,
): PathDecision {
	if (!shouldGuardPath(toolName, input)) return { kind: "pass" };

	/**
	 * `~` 必须在这里展开，不能留给 `resolvePathStrict`。
	 *
	 * 后者把非绝对路径一律当"相对会话目录"处理，于是 `~/Desktop/x`
	 * 会变成会话目录里一个名叫 `~` 的文件夹 —— 不报错、不拦截，
	 * 只是**静默地去了错误的地方**。这比拒绝更糟：模型和用户都以为
	 * 读的是桌面，实际读写的是会话内的 `~/Desktop/x`。
	 */
	const rawArg = input?.path;
	if (typeof rawArg !== "string" || rawArg === "") return { kind: "pass" };
	const raw = expandHome(rawArg);

	const base = sessionWorkspace(wctx);
	if (!base) {
		return {
			kind: "block",
			reason:
				"Cerebro 会话工作区未配置：请传 --cerebro-tenant / --cerebro-conversation，" +
				"或设置 CEREBRO_TENANT_ID / CEREBRO_CONVERSATION_ID。",
		};
	}

	let resolved: string;
	try {
		resolved = resolvePathStrict(raw, wctx);
	} catch (e) {
		const why = (e as Error).message;
		const absolute = nodePath.resolve(raw);

		/**
		 * 只有**能确定落到哪个真实绝对路径**的越界才谈得上审批。
		 *
		 * 相对路径借 `..` 逃逸（如 `../../etc/passwd`）时，模型自己都
		 * 没说清要访问哪里 —— 拿它去弹审批卡是让用户为一个模糊的目标
		 * 背书，所以这类仍然直接拦。
		 */
		if (!nodePath.isAbsolute(raw)) {
			return { kind: "block", reason: `${why}\n如需访问会话内文件，请改用相对路径或 ${base} 下的绝对路径。` };
		}
		if (isProtectedPath(absolute)) {
			return {
				kind: "block",
				reason: `${why}\n${absolute} 属于系统保护路径，任何情况下都不允许访问（包括审批）。`,
			};
		}
		return {
			kind: "approval",
			path: absolute,
			reason: `${why}\n如果你确实要让本次任务访问它，请在弹出的审批卡上确认。`,
		};
	}

	return resolved === raw ? { kind: "pass" } : { kind: "rewrite", path: resolved };
}

/**
 * 把决策应用到 input 对象上（就地改写），返回是否应 block。
 *
 * 就地改写是 Pi 的官方约定：`agent-session.ts::_beforeToolCall` 把 `args`
 * 以**同一引用**传给 `emitToolCall`，所以改 `event.input.path` 后执行时
 * 拿到的就是新值（源码已核，不是文档推测）。
 */
export function applyDecision(
	decision: PathDecision,
	input: Record<string, unknown> | null | undefined,
): { block: true; reason: string } | undefined {
	if (decision.kind === "block") return { block: true, reason: decision.reason };
	if (decision.kind === "rewrite" && input) input.path = decision.path;
	return undefined;
}
