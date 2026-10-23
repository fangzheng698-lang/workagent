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

import { resolvePathStrict, sessionWorkspace, type WorkspaceContext } from "./workspace.js";

/** 带 `path` 参数的内置工具（Pi 8 个工具里，文件类全部用这个字段名）。 */
export const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "find"]);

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
	| { kind: "block"; reason: string };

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

	const raw = input?.path;
	if (typeof raw !== "string" || raw === "") return { kind: "pass" };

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
		return {
			kind: "block",
			reason: `${(e as Error).message}\n如需访问会话内文件，请改用相对路径或 ${base} 下的绝对路径。`,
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
