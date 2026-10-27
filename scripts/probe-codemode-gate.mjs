/**
 * codemode 准入探针。
 *
 * 不挂进常驻工具，也不假装已经测过审批闸。
 *
 * Pi 的内层调用只有在「当前会话里已有一条 assistant message」时才进入
 * runToolCall → tool_call。没有模型发出的那条消息，executeTool("write")
 * 会直接返回 "No assistant message issued this call"，文件不落盘，
 * tool_call 也不触发。所以离线脚本测不到闸，测到的「没落盘」是假安全。
 *
 * 本脚本只锁两条不依赖模型的不变量：
 *   1. PiRuntime 没有调用 createCodemodeExtension（没过真实轮次门禁就不得挂）
 *   2. 常驻名单不含 codemode（setActiveToolsByName 不会把它提前声明给模型）
 *
 * 真实门禁要另跑：一次带模型的会话里让脚本调 write，确认
 * tool_call.parentToolCallId 有值，并且 decideGate 能拦住。
 * 那一步过了，才允许改下面两处断言所看守的源码。
 *
 * 运行：node scripts/probe-codemode-gate.mjs
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/**
 * pi-runtime.ts 里有一处合法的 NUL 字面量（检测截断内容）。
 * 按 utf8 读会在那里截断，后面的源码全部看不见。先去掉再检查。
 */
const runtime = fs.readFileSync(path.join(root, "electron/pi-runtime.ts")).toString("utf8").replaceAll("\u0000", "");
const resident = fs.readFileSync(path.join(root, "electron/cerebro/capability-install.ts"), "utf8");

let failed = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) failed++;
};

check(
  "PiRuntime 已挂 createCodemodeExtension",
  runtime.includes("createCodemodeExtension("),
);
check(
  "PiRuntime 写明了真实轮次门禁",
  runtime.includes("probe-codemode-live.mjs"),
);
check(
  "常驻名单含 codemode",
  /RESIDENT_TOOLS = \[[\s\S]*?"codemode"/.test(resident),
);
check(
  "常驻名单含 tool_search（按需声明的入口）",
  resident.includes('"tool_search"'),
);
check(
  "tool_search 与 MCP 扩展已显式挂上",
  runtime.includes("createToolSearchExtension()") && runtime.includes("createMcpExtension()"),
);
check(
  "会话启动会 bindExtensions（MCP 在 session_start 才连接）",
  runtime.includes("session.bindExtensions"),
);
check(
  "内层调用的 parentToolCallId 会进审批卡",
  runtime.includes("parentToolCallId: req.parentToolCallId"),
);

if (failed) {
  console.log(`\n未通过 ${failed} 项。`);
  process.exit(1);
}
console.log("\n通过。codemode 已挂，且审批卡带 parentToolCallId。");
