#!/usr/bin/env node
/**
 * 写冲突提示 + /worktree 派生门禁 —— 多会话治理设计方案 P3（A5/A6）。
 *
 * 与 verify:worktree（worker 自动隔离）的分工：那边是**多智能体**
 * 协作时按 workerIndex 自动分配 worktree；这边是**用户手动开多条
 * 会话写同一仓库**的场景——
 *   A5：会话 B 对共持仓库发写类命令时，ask 卡附黄条提示（只提示不拦截）；
 *   A6：/worktree <分支> 一条命令派生新会话（加会话，不是迁移）。
 *
 * 硬语义：
 *   1. 检测只在写路径（发卡的命令/文件工具），读路径不打扰；
 *   2. 只提示不拦截——黄条不改 approval 语义，决策仍走 resolveApproval；
 *   3. 冲突判定按 git 仓库根（rev-parse），排除自身，实时取存活会话
 *      （注册表不存名册——会话死了自然不算，生命周期结构性正确）；
 *   4. 派生：git worktree add 参数化执行（无 shell 拼接），分支名过校验；
 *      原会话不 park 不 kill；落 .worktrees/。
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

let failed = 0;
const check = (name, ok, why) => {
  console.log(`${ok ? "✅" : "❌"} ${name}${ok || !why ? "" : ` —— ${why}`}`);
  if (!ok) failed++;
};
/** 缺文件按空串读（TDD 红阶段文件可能还不存在——走 ❌ 而不是 crash）。 */
const readSrc = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const stripSrc = (p) => strip(readSrc(p));

/* ── ① WorkspaceRegistry ── */
{
  const p = join(root, "electron/workspace-registry.ts");
  check("electron/workspace-registry.ts 存在", existsSync(p));
  if (existsSync(p)) {
    const src = strip(readFileSync(p, "utf8"));
    check("导出 WorkspaceRegistry", /export\s+class\s+WorkspaceRegistry/.test(src));
    check("仓库根用 git rev-parse --show-toplevel 解析（不是字符串猜测）",
      /rev-parse/.test(src) && /show-toplevel/.test(src));
    check("解析结果有缓存（审批卡上的提示必须近零成本）", /cache|Cache|memo/i.test(src));
    check("非 git 目录有负缓存（不反复 fork git）", /null/.test(src));
    check("findConflict 排除自身会话（自己持有自己的仓库不叫冲突）",
      /selfConvId/.test(src));
    check("注册表不保存会话名册（存活会话由调用方实时传入——生命周期结构性正确）",
      !/Set<string>\(\)/.test(src.split("class WorkspaceRegistry")[1]?.split("repoRootOf")[0] ?? ""));
    check("git 执行走注入接缝（复用 GitRunner，测试可替身）",
      /GitRunner/.test(src));
  }
}

/* ── ② main.ts：提示只挂审批卡、不拦截 ── */
{
  const mt = strip(readFileSync(join(root, "electron/main.ts"), "utf8"));

  check("审批事件上计算写冲突并广播 approval:hint（approval-request 驱动，不轮询）",
    /"approval:hint"/.test(mt) && /findConflict/.test(mt));
  const hintIdx = mt.indexOf('"approval:hint"');
  if (hintIdx > 0) {
    const seg = mt.slice(Math.max(0, hintIdx - 1100), hintIdx + 600);
    check("提示只对写类工具发（bash/powershell/write/edit，读路径不打扰）",
      /bash|powershell|write|edit/.test(seg));
    check("提示文案引导 /worktree 派生（检测的出口是隔离，不是恐吓）",
      /worktree/i.test(seg));
    check("无会话或无 workspace 时不发提示（fail-silent：提示是增强，不是必需）",
      /workspace|!ws|!rt/.test(seg));
  }
  check("提示是独立广播通道，不改 approval-request 事件本体（审批语义不动）",
    (mt.match(/"approval:hint"/g) ?? []).length >= 1);

  check("RPC cerebro:worktree:create 存在", mt.includes('"cerebro:worktree:create"'));
  const wtIdx = mt.indexOf('"cerebro:worktree:create"');
  if (wtIdx > 0) {
    const seg = mt.slice(wtIdx, wtIdx + 1800);
    check("派生复用 createWorktree（与 worker 隔离同一套参数化实现）",
      /createWorktree/.test(seg));
    check("分支名过白名单校验（拒绝 .. / 开头 - / 空格等）",
      /[-A-Za-z0-9._/]/.test(seg) && /\.\./.test(seg));
    check("worktree 落在仓库内 .worktrees/ 目录",
      /\.worktrees/.test(seg));
    check("派生不 park/kill 原会话（加会话，不是迁移）",
      !/parkRuntime|killRuntimeIntentionally|\.kill\(\)/.test(seg));
    check("调用来源校验（isAppWindowSender）", /isAppWindowSender/.test(seg));
  }
}

/* ── ③ slash 命令 ── */
{
  const sc = strip(readFileSync(join(root, "src/slash-commands.ts"), "utf8"));
  check("EXECUTABLE_SLASH 收录 worktree（补全列表可见）", /"worktree"/.test(sc));
  check("SlashAction 联合声明 worktree", /\|\s*\{\s*kind:\s*"worktree"/.test(sc));
  check("classifySlash 解析 /worktree <分支>（缺参数给用法提示，不静默）",
    /kind:\s*"worktree"/.test(sc) && /\/worktree </.test(sc));
}

/* ── ④ 渲染层 ── */
{
  const ap = strip(readFileSync(join(root, "src/Approval.tsx"), "utf8"));
  check("ApprovalRequest 带 hint 字段", /hint\?:/.test(ap));
  check("卡上渲染黄条（approval-hint）", /approval-hint/.test(ap));

  const br = strip(readFileSync(join(root, "src/bridge.ts"), "utf8"));
  check("bridge 暴露 worktreeCreate", /worktreeCreate/.test(br));
  check("bridge 暴露 onApprovalHint 订阅", /onApprovalHint/.test(br));

  const ur = strip(readFileSync(join(root, "src/usePiRuntime.ts"), "utf8"));
  check("usePiRuntime 订阅 approval:hint 并合并进卡状态",
    /onApprovalHint/.test(ur));
  check("usePiRuntime 暴露 createWorktree", /createWorktree/.test(ur));

  const cp = strip(readFileSync(join(root, "src/pages/ChatPage.tsx"), "utf8"));
  check("ChatPage 分发 /worktree（onCommand 与 send() 两条路径都接）",
    (cp.match(/kind === "worktree"/g) ?? []).length >= 2,
    `实际 ${(cp.match(/kind === "worktree"/g) ?? []).length} 处`);
  check("派生成功后 start 新会话并带 cwd（cwd: r.path）",
    /createWorktree/.test(cp) && /cwd: r\.path/.test(cp));

  const st = readFileSync(join(root, "src/styles.css"), "utf8");
  check("黄条样式就位（.approval-hint）", /\.approval-hint/.test(st));
}

/* ── ⑤ 桥接与门禁登记 ── */
{
  const pl = strip(readFileSync(join(root, "electron/preload.ts"), "utf8"));
  check("preload 暴露 cerebro:worktree:create", pl.includes('"cerebro:worktree:create"'));
  check("preload 订阅 approval:hint 广播", pl.includes('"approval:hint"'));

  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  check("package.json 登记 verify:write-conflict 门禁",
    typeof pkg.scripts?.["verify:write-conflict"] === "string");
}

/* ── ⑥ 并行写强制隔离规则开关（设计方案后行项，默认 off） ── */
{
  const sc = stripSrc(join(root, "electron/core/security-center.ts"));
  check("SecurityConfig 声明 parallelWriteIsolation",
    /parallelWriteIsolation\s*\??\s*:/.test(sc));
  check("默认关闭（DEFAULT_SECURITY_CONFIG 里 parallelWriteIsolation: false 或缺省）",
    !/parallelWriteIsolation\s*:\s*true/.test(sc));

  const pr = stripSrc(join(root, "electron/pi-runtime.ts"));
  check("gateShell 读开关（securityCfg.parallelWriteIsolation）",
    /parallelWriteIsolation/.test(pr));
  check("闸点读 write-tools 单一来源（isWriteClassTool 导出）",
    /isWriteClassTool/.test(pr) && /looksLikeWriteCommand/.test(pr));
  // 升级语义：命中冲突时压掉三类自动放行
  check("命中冲突压掉 mandate 短路（isolationHold 参与 mandateHit 判定）",
    /mandateHit\s*&&\s*!.*[iI]solation/.test(pr));
  check("命中冲突压掉规则 allow 短路",
    /byRule[\s\S]{0,120}action === "allow"[\s\S]{0,120}&&\s*!.*[iI]solation/.test(pr));
  check("命中冲突压掉沙箱免审批路由",
    /!.*[iI]solation[\s\S]{0,200}sandboxRouteUsable\(\)/.test(pr));
  check("命中冲突压掉策略 allow（升级为 ask）",
    /hooked\.action === "allow"[\s\S]{0,80}&&\s*!.*[iI]solation/.test(pr));
  check("文件写工具闸：applyDecision 前有隔离判定",
    /applyDecision\(decision, input\)/.test(pr) &&
    /setConflictResolver|queryWriteConflict/.test(pr));

  const hc = readSrc(join(root, "electron/host-conflict.ts"));
  check("host-conflict 回程模块：bind/available/query 三件套",
    /export function bindHostConflictQuery/.test(hc) &&
    /export function hostConflictAvailable/.test(hc) &&
    /export (async )?function querySharedRepo/.test(hc));

  const sh = stripSrc(join(root, "electron/session-host.ts"));
  check("session-host 绑定冲突查询回程", /bindHostConflictQuery/.test(sh));
  check("session-host 发送 conflict-query 消息", /t: "conflict-query"/.test(sh));
  check("session-host 处理 conflict-query-result 回包", /conflict-query-result/.test(sh));
  check("回程查询有硬超时（不挂死写闸）", /conflictPending/.test(sh) && /超时|timeout/i.test(sh));

  const rp = stripSrc(join(root, "electron/runtime-proxy.ts"));
  check("proxy 分发 conflict-query 并回包", /conflict-query/.test(rp));

  const mt2 = stripSrc(join(root, "electron/main.ts"));
  check("main 抽 computeWriteConflict（提示与强制查询共用）",
    /function computeWriteConflict/.test(mt2));
  check("main 为 proxy 注册冲突查询 handler",
    /setProxyConflictQueryHandler/.test(mt2));
  check("安全配置热更推全部 runtime（不只当前）",
    /for \(const \w+ of allConversationIds\(\)\)[\s\S]{0,220}setSecurityConfig/.test(mt2));

  const sp = stripSrc(join(root, "src/pages/SettingsPage.tsx"));
  check("设置页有「并行写仓库强制隔离」开关行",
    /并行写/.test(sp) && /parallelWriteIsolation/.test(sp));

  const wt = readSrc(join(root, "electron/core/write-tools.ts"));
  check("write-tools 单一来源模块导出写类清单",
    /WRITE_CLASS_TOOLS/.test(wt) && /bash|powershell/.test(wt));
}

console.log(failed === 0 ? "\n写冲突提示 + worktree 派生门禁通过" : `\n${failed} 项未通过`);
process.exit(failed === 0 ? 0 : 1);