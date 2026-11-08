/**
 * worker 会话的守卫扩展 —— 只叠加**不打断**的那部分治理。
 *
 * ## 为什么不能直接把 `buildCerebroExtension()` 挂给 worker
 *
 * 那个扩展闭包持有 `this`（PiRuntime），于是每一项都跟主会话绑死：
 *
 *   · `before_agent_start` 注入 persona / 长期记忆 / 用户画像
 *     → worker 已有自己的 persona（`cerebro-worker`），两个钩子都改写
 *       systemPrompt 会互相覆盖，后注册的赢，行为不确定
 *   · `gateShell` / `requestApproval` 弹的是**主会话的审批卡**
 *     → worker 在后台跑，卡片上没有"哪个 worker 发起的"，用户无法判断；
 *       更糟的是 worker 有并发上限，一张卡卡住会让多个 worker 一起等
 *   · `turnAudit` / `appendTrace` 记进主会话的审计与 trace
 *     → 归因错乱：主会话的 `pathBlocked` 里混进 worker 的拦截
 *
 * 所以这里只保留**判定型**治理：能独立决定 allow / block 的规则。
 * 需要问人的一律降级为 block —— 后台任务没有提问的人。
 *
 * ## 为什么不干脆不挂
 *
 * 不挂的后果是"子比父权限大"：主会话写 `/etc/x` 会被 block，
 * worker 却能写。这比"worker 能力弱一点"严重得多 ——
 * 用户对沙箱边界的信任建立在"所有执行体都受同一套约束"上，
 * 只要有一个执行体绕过，这个信任就没有依据了。
 *
 * ## 降级为 block 而不是 allow，符合「能力优先」吗
 *
 * 符合。worker 拿不到的能力只有**会话外路径**这一项，而这项
 * 主会话可以替它做（用户在主会话确认后把文件放进会话目录），
 * 或者由主管在拆任务时就要求"只用会话内路径"。反过来若默认放行，
 * worker 就成了一条无需确认的越权通道 —— 那不是能力，那是漏洞。
 */
import {
  applyDecision,
  decidePath,
  type PathDecision,
} from "../plugins/enterprise/path-guard.js";
import type { WorkspaceContext } from "../core/workspace.js";
/** 阻断记录（由 PiRuntime 收到后转成进度事件，不写主会话 trace）。 */
export interface WorkerGuardEvent {
  tool: string;
  requested: string;
  reason: string;
}

export interface WorkerGuardOptions {
  /** worker 的标识（`worker-1`），用于事件归因。 */
  workerId: string;
  /** 会话工作区上下文（与主会话同一份，隔离边界才一致）。 */
  wctx: WorkspaceContext;
  /** 被拦截时的旁路通知（可选）。 */
  onBlock?: (ev: WorkerGuardEvent) => void;
}

/** Pi 扩展工厂的最小形状（避免 import 整个 SDK 类型导致 bundle 变大）。 */
type PiLike = {
  on: (
    event: "tool_call",
    handler: (event: {
      toolName: string;
      input: Record<string, unknown>;
      toolCallId?: string;
    }) => Promise<{ block: true; reason: string } | undefined> | { block: true; reason: string } | undefined,
  ) => void;
};

/**
 * 创建 worker 守卫扩展。
 *
 * 只处理一种决策：**路径**。worker 的授权工具集里没有 bash 类，
 * 所以命令语义 / 沙箱那两层在这里没有作用面 —— 加上它们不增加
 * 任何安全性，只会让人误以为"worker 也被命令规则保护着"。
 * 若日后给 worker 开 bash，必须同时把 `command-semantics` 接进来。
 */
export function createWorkerGuard(opts: WorkerGuardOptions): (pi: PiLike) => void {
  return (pi: PiLike) => {
    pi.on("tool_call", (event) => {
      const input = event.input ?? {};
      const requested = typeof input.path === "string" ? input.path : "";
      const decision: PathDecision = decidePath(event.toolName, input, opts.wctx);

      if (decision.kind === "block") {
        opts.onBlock?.({ tool: event.toolName, requested, reason: decision.reason });
        return { block: true, reason: decision.reason };
      }

      /**
       * 会话外路径：worker 没有提问的人，**降级为 block**。
       *
       * 理由必须是可行动的（模型据此改路径，而不是反复重试同一处）：
       * 告诉它"改用会话内相对路径"，而不是一句"被拒绝"。
       */
      if (decision.kind === "approval") {
        const reason =
          `子任务不能访问会话外路径 ${decision.path}。` +
          `\n原因：子智能体在后台运行，没有可确认的用户。` +
          `\n请改用会话工作区内的相对路径（当前工作区：${opts.wctx.tenantId ? "会话目录" : "未配置"}）；` +
          `若该文件确实必需，请在结果里说明需要它，由主管在主会话中处理。`;
        opts.onBlock?.({ tool: event.toolName, requested, reason });
        return { block: true, reason };
      }

      /* pass / rewrite：rewrite 会就地改写 input.path，与主会话同一实现。 */
      return applyDecision(decision, input);
    });
  };
}
