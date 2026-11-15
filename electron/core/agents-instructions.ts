/**
 * 项目规约（AGENTS.md）—— 把「仓库里写下的规则」自动带进系统提示。
 *
 * ## 为什么需要（现状的洞）
 *
 * 现状只有三处能影响模型行为：`USER.md`（人的偏好）、`MEMORY.md`（萃取
 * 出来的项目事实）、智能体画像。**没有一处是「人主动写、且希望立刻生效」**：
 *
 *   · USER.md 由萃取管线维护，写进去要等下一轮萃取，且它是"人的属性"，
 *     放项目规约属于串味；
 *   · MEMORY.md 同理 —— 它记的是"系统观察到的事实"，不是"我要你遵守的规则"；
 *   · 智能体画像要进设置页改，且换项目就得再改一次。
 *
 * 后果是用户在 MEMORY.md 里手写规约（本机实测就有一条「Cortex 用户配置
 * 为 …/settings.json，MCP 配此」），然后被下一轮萃取当成"可精简的事实"
 * 合并或删掉 —— 规则一旦进了萃取管线就不再受人控制。
 *
 * ## 为什么分两级（工作区根 + 项目根）
 *
 * 与 Claude Code 的 `CLAUDE.md`、Codex 的 `AGENTS.md` 对齐：就近覆盖。
 *
 *   工作区根 `<workspace>/AGENTS.md`  —— 跨项目通用（"提交只 add 自己的文件"）
 *   项目根   <cwd>/AGENTS.md          —— 仅本项目（"这里用 Next.js 不用 Vite"）
 *
 * 两级**同时注入**而不是后者覆盖前者：它们是不同抽象层级的规则，
 * "项目用什么技术栈"不会与"不许 git add -A"冲突。覆盖语义只在
 * 同名条目时才有意义，而模型读冲突规则的代价远小于漏读一条硬规矩。
 *
 * ## 为什么不在 cwd 向上逐级找
 *
 * monorepo 里向上找会命中父目录的 AGENTS.md（可能是另一个子项目的规则），
 * 而且"到底注入了哪几个文件"变得不可预期 —— 用户改 A 仓库却影响了 B
 * 仓库的会话。只认两级，路径可枚举、可写进 journal 审计。
 */

/** 单份规约的字节上限。超了整份拒绝而不是截断（半条规则比没规则更危险）。 */
export const MAX_INSTRUCTIONS_BYTES = 24 * 1024;

/** 不变量比规约更短。超限整份拒绝，不允许截成半条契约。 */
export const MAX_INVARIANTS_BYTES = 4 * 1024;

/** 两级合计上限。防两个大文件叠加吃掉窗口。 */
export const MAX_TOTAL_INSTRUCTIONS_BYTES = 32 * 1024;

export type InstructionsScope = "workspace" | "project" | "invariants" | "ledger";

export interface InstructionsSource {
  scope: InstructionsScope;
  /** 绝对路径，供 journal 记账与用户排查。 */
  path: string;
  /** 文件内容（已过预算筛选）。 */
  text: string;
  /** 原始字节数，用于"是否被裁剪"的说明。 */
  bytes: number;
}

export interface InstructionsResolution {
  /** 拼好的注入文本；空串表示两级都不存在或都为空。 */
  text: string;
  /** 实际采用的来源（按注入顺序）。 */
  sources: InstructionsSource[];
  /**
   * 被拒绝的来源。**必须让用户/模型知道**：
   * 一个 30KB 的 AGENTS.md 静默不生效，用户会以为规则已生效并照着期望行为
   * 判断模型，比"没有规约"更难排查。
   */
  rejected: Array<{ scope: InstructionsScope; path: string; bytes: number; reason: string }>;
}

/** 去掉 BOM 与纯空白；纯空白文件视同不存在（空文件不该产生空块）。 */
function normalize(raw: string): string {
  const s = String(raw ?? "").replace(/^\uFEFF/, "");
  return s.trim() ? s : "";
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * 读盘后、解析前的唯一裁剪点。
 *
 * 不变量超限仍原样交给解析器整份拒绝。会话记录只留尾部完整行：
 * 最近一次没验证的改动必须还在，旧记录可以丢。
 */
export function prepareInstructionRaw(
  scope: InstructionsScope,
  raw: string,
): string {
  if (scope !== "ledger") return raw;
  return tailWithinBudget(raw, MAX_INVARIANTS_BYTES);
}

/** 会话记录只保留尾部完整行。旧记录可以被丢掉，半行不行。 */
export function tailWithinBudget(raw: string, maxBytes: number): string {
  const text = String(raw ?? "");
  if (byteLength(text) <= maxBytes) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const lineBytes = byteLength(lines[i]) + 1;
    if (used + lineBytes > maxBytes) break;
    kept.push(lines[i]);
    used += lineBytes;
  }
  return kept.reverse().join("\n");
}

/**
 * 纯逻辑解析：给定两级原文，产出注入文本。
 *
 * 不做 IO —— 读盘由调用方负责，这样预算与拒绝规则能被 node --test 直接钉死。
 */
export function resolveInstructions(
  inputs: Array<{ scope: InstructionsScope; path: string; raw: string | null | undefined }>,
): InstructionsResolution {
  const sources: InstructionsSource[] = [];
  const rejected: InstructionsResolution["rejected"] = [];
  let total = 0;

  for (const input of inputs) {
    const text = normalize(input.raw ?? "");
    if (!text) continue;
    const bytes = byteLength(text);
    const cap = input.scope === "invariants" || input.scope === "ledger"
      ? MAX_INVARIANTS_BYTES
      : MAX_INSTRUCTIONS_BYTES;
    if (bytes > cap) {
      /*
       * 整份拒绝，不截断。
       *
       * 截断的后果是"半条规则生效"：用户写了 30KB 的五章规约，砍在第 24KB，
       * 后面"禁止 force push"这类硬规矩静默消失，而模型看到的内容看起来完整。
       * 拒绝则是显式的、可提示的。
       */
      rejected.push({
        scope: input.scope,
        path: input.path,
        bytes,
        reason: `超过单份上限 ${cap} 字节`,
      });
      continue;
    }
    const pinned = input.scope === "invariants" || input.scope === "ledger";
    if (!pinned && total + bytes > MAX_TOTAL_INSTRUCTIONS_BYTES) {
      rejected.push({
        scope: input.scope,
        path: input.path,
        bytes,
        reason: `超过两级合计上限 ${MAX_TOTAL_INSTRUCTIONS_BYTES} 字节`,
      });
      continue;
    }
    if (!pinned) total += bytes;
    sources.push({ scope: input.scope, path: input.path, text, bytes });
  }

  if (sources.length === 0) return { text: "", sources, rejected };

  /*
   * 注入顺序：工作区根 → 项目根。
   *
   * 项目级在后，离请求更近、权重更高 —— 与记忆注入"画像在前、项目事实在后"
   * 的方向相反，因为这里的项目规约本身就比通用规约更具体、更该赢。
   */
  const rank: Record<InstructionsScope, number> = {
    workspace: 0,
    project: 1,
    invariants: 2,
    ledger: 3,
  };
  const ordered = [...sources].sort((a, b) => rank[a.scope] - rank[b.scope]);

  const body = ordered
    .map((s) => {
      const label = s.scope === "workspace" ? "工作区规约"
        : s.scope === "project" ? "项目规约"
        : s.scope === "invariants" ? "项目不变量"
        : "会话记录";
      return `<!-- ${label}: ${s.path} -->\n${s.text}`;
    })
    .join("\n\n");

  const text = [
    "以下是用户写在仓库里的项目规约，**优先级高于你自己的默认习惯**。",
    "与记忆条目冲突时以本段为准；本段内部冲突时以靠后的项目规约为准。",
    "",
    body,
  ].join("\n");

  return { text, sources: ordered, rejected };
}
