/**
 * request_engagement —— 模型向用户提交授权范围草案的工具（设计方案 §8.2）。
 *
 * 它不执行任何操作，只把草案交给 HIT 审批卡：用户可以
 * 「允许一次」（仅下一次越界调用放行）、「本次会话始终允许」（草案固化为
 * 会话绑定）或「拒绝」。返回值是决策结果文本，模型据此继续或停止。
 *
 * 对标 WorkBuddy（asar 实证）：授权动作全在运行时审批卡，设置页只放通用策略。
 * 纯 UI/流程工具：不碰文件系统、不进沙箱、annotations 全只读。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ScopeDraft } from "./scope-gate.js";

export type EngagementDecision = "once" | "session" | "deny";

export type EngagementHooks = {
  /** 把草案交给审批卡并等待用户决策（主进程侧实现，见 pi-runtime.requestEngagementApproval）。 */
  request: (draft: ScopeDraft, summary: string) => Promise<EngagementDecision>;
};

const GUIDE = [
  "使用时机：任务涉及渗透测试、漏洞利用等敏感域，且当前会话未绑定授权范围，",
  "或需要的目标 / 方法超出已绑定范围时，先调用本工具提交授权草案，等用户确认后再执行。",
  "草案要具体：目标写 CIDR / 域名 / 单 IP，方法用 recon/scan/exploit/postexploit，",
  "禁止动作用 dos/social-engineering/waf-evasion/data-exfil。预算按任务规模保守估计。",
  "用户拒绝后不要重复提交相同草案，改为询问用户的真实意图。",
].join("");

export function buildEngagementTool(hooks: EngagementHooks): ToolDefinition {
  return {
    name: "request_engagement",
    label: "请求授权范围",
    description: `向用户提交授权范围草案并等待确认。${GUIDE}`,
    promptSnippet: "request_engagement: 提交授权范围草案，等用户确认（允许一次 / 本次会话始终允许 / 拒绝）",
    exposure: "direct" as const,
    defaultActive: true,
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: false },
    promptGuidelines: [
      "敏感域任务（渗透测试等）开始前若会话无授权范围，先调 request_engagement 提交草案再动手；不要在无授权时直接执行扫描或利用。",
      "草案 targets/methods 要与真实任务一致，宁可窄不可宽；用户确认后再执行，超出部分重新提交草案。",
    ],
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "授权名称，一句话概括本次任务" },
        targets: {
          type: "array",
          items: { type: "string" },
          description: "允许目标：CIDR（10.2.38.0/28）、域名后缀（*.lab.example.com）或单 IP",
        },
        exclusions: { type: "array", items: { type: "string" }, description: "明确排除的目标（可选）" },
        methods: {
          type: "array",
          items: { type: "string", enum: ["recon", "scan", "exploit", "postexploit"] },
          description: "允许的方法类别",
        },
        forbidden: {
          type: "array",
          items: { type: "string", enum: ["dos", "social-engineering", "waf-evasion", "data-exfil"] },
          description: "禁止的动作（可选）",
        },
        maxHosts: { type: "number", description: "最多触达的主机数（可选）" },
        maxRequests: { type: "number", description: "最多发起的请求数（可选）" },
        summary: { type: "string", description: "给用户看的一句话说明：为什么需要这个范围" },
      },
      required: ["name", "targets", "methods"],
    },
    execute: async (_toolCallId, rawParams) => {
      const args = (rawParams ?? {}) as Record<string, unknown>;
      const draft: ScopeDraft = {
        name: typeof args.name === "string" ? args.name : "",
        targets: args.targets,
        exclusions: args.exclusions,
        methods: args.methods,
        forbidden: args.forbidden,
        budgets: {
          maxHosts: typeof args.maxHosts === "number" ? args.maxHosts : undefined,
          maxRequests: typeof args.maxRequests === "number" ? args.maxRequests : undefined,
        },
      };
      const summary = typeof args.summary === "string" ? args.summary : "";
      const decision = await hooks.request(draft, summary);
      let text: string;
      if (decision === "session") {
        text = "用户已确认「本次会话始终允许」：授权草案已绑定到当前会话，可直接在范围内继续执行；仍会逐条审批命令。";
      } else if (decision === "once") {
        text = "用户已确认「允许一次」：下一次超出当前范围的操作会被放行（仅一次），之后需重新请求授权。";
      } else {
        text = "用户拒绝了本次授权请求。请停止相关操作，询问用户的真实意图或按用户指示调整任务。";
      }
      return {
        content: [{ type: "text" as const, text }],
        details: { decision },
      };
    },
  };
}
