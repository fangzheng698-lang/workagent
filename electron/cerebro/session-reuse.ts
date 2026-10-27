/**
 * 切会话能不能复用当前 runtime。
 *
 * 对齐 WorkBuddy：agent 按 cwd 常驻，切最近会话只 loadSession，不拆进程。
 * Pi 没有热切换 API，能复用的是已经加载好的模型和扩展。三条都要成立，
 * 缺一条就整段重建：
 *
 *   · 当前 runtime 已启动完（否则没有可复用的东西）
 *   · 信任档没变（变了审批语义就不能沿用旧 runtime）
 *   · 调用方没有指定另一个 cwd（工具 cwd 是建会话时钉死的）
 *
 * 抽成纯函数是为了能单测。真正「工作区变了」的判断在 adoptConversation
 * 里，它要算路径，这里够不着。
 */
export function canReuseRuntime(
  current: { ready: boolean; trust: string } | null,
  opts: { trust?: string; cwd?: string },
): boolean {
  if (!current?.ready) return false;
  if (opts.cwd) return false;
  if (opts.trust !== undefined && opts.trust !== current.trust) return false;
  return true;
}
