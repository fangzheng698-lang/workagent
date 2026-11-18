/**
 * 会话级模型解析（纯逻辑，主进程与门禁共用）。
 *
 * ## 为什么是会话级而不是"切一下全局"
 *
 * 之前的 gateway 是单一生效端点：任何会话里点一次模型，所有 runtime 都跟着换。
 * 这和"会话绑定专家"对不上——用户在 A 里配的推理模型，不该在切回 B 时被
 * B 的模型顶掉。这里把"该会话该用哪份网关"收敛成一个函数，start/settings:save
 * 两处必须走同一条判断，否则会出现"界面显示 A、实际请求 B"的静默串号。
 *
 * ## 凭据隔离
 *
 * 命中的会话其 gateway 会作为 override 传进 PiRuntime；主进程不得再对这条
 * runtime 调 setGateway()（那会写 process.env，把同进程其他会话的 key 冲掉）。
 * 调用方用 isSessionModelPinned() 判断是否需要跳过全局热更。
 */

import { gatewaySignature, type GatewayConfig } from "./gateway.js";

/** Settings 在模型解析上真正需要的部分（避免依赖整个 settings-store）。 */
export interface SessionModelSettings {
  gateway?: GatewayConfig | null;
  conversationModels?: Record<string, GatewayConfig> | null;
}

/** 这条会话是否钉了自己的模型；钉住的会话不受全局 gateway 切换影响。 */
export function isSessionModelPinned(settings: SessionModelSettings, conversationId: string): boolean {
  const id = String(conversationId ?? "").trim();
  return Boolean(id && settings.conversationModels?.[id]);
}

/** 该会话真正生效的网关：会话覆盖优先，没配则回落全局默认。 */
export function resolveSessionGateway(settings: SessionModelSettings, conversationId: string): GatewayConfig | null {
  const id = String(conversationId ?? "").trim();
  return (id ? settings.conversationModels?.[id] : undefined) ?? settings.gateway ?? null;
}

/** 生效网关的指纹；主进程用它判断 parked runtime 能不能接回。 */
export function sessionGatewaySignature(settings: SessionModelSettings, conversationId: string): string {
  return gatewaySignature(resolveSessionGateway(settings, conversationId));
}

/** 从记录里移除一条会话覆盖；返回新对象，不改入参。 */
export function withoutSessionModel(
  models: Record<string, GatewayConfig> | null | undefined,
  conversationId: string,
): Record<string, GatewayConfig> {
  const out = { ...(models ?? {}) };
  delete out[String(conversationId ?? "").trim()];
  return out;
}
