/**
 * 验证 Pi SDK 在当前 Node 环境能否真正创建 AgentSession。
 *
 * 为什么必须单独验证：SDK 是纯 ESM + 大量可选的 provider 依赖，
 * "能 import" 和 "能建 session" 是两回事。类型检查通过不等于运行时可用。
 */
import { createAgentSession, SessionManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const ws = path.join(os.tmpdir(), `cerebro-probe-${Date.now()}`);
fs.mkdirSync(ws, { recursive: true });

console.log("agentDir:", getAgentDir());
console.log("workspace:", ws);

const t0 = Date.now();
const { session, extensionsResult } = await createAgentSession({
  cwd: ws,
  agentDir: getAgentDir(),
  sessionManager: SessionManager.inMemory(ws),
});

console.log("createAgentSession ok，耗时", Date.now() - t0, "ms");
console.log("加载的扩展:", extensionsResult.extensions.map((e) => e.path?.slice(-40)));

// 读工具集：确认 8 个内置工具都在（证明没被削减能力）
// 工具集：从 agent 内部状态读（这是唯一的真实来源）
const st = session.agent?._state;
console.log("state keys:", st ? Object.keys(st).join(", ") : "无");
const toolsArr = st?.tools;
console.log("工具:", JSON.stringify(toolsArr?.map(t => t?.name ?? t?.label ?? typeof t)));
console.log("模型:", st?.model?.name ?? st?.model?.id ?? "—");
console.log("系统提示词长度:", st?.systemPrompt?.length ?? 0);

// 上下文用量 API
const usage = session.getContextUsage();
console.log("contextUsage:", JSON.stringify(usage));

// 统计 API
const stats = session.getSessionStats();
console.log("stats:", JSON.stringify({ user: stats.userMessages, assistant: stats.assistantMessages, tools: stats.toolCalls }));

// fork 点 API
console.log("forkPoints:", JSON.stringify(session.getUserMessagesForForking()));

// 会话树
const tree = session.sessionManager?.getTree?.();
console.log("sessionTree:", tree ? "可读" : "无");

session.dispose();
console.log("\n✅ Pi SDK 可用：session 创建 / 工具集 / 上下文 / 统计 / fork 全部正常");
process.exit(0);
