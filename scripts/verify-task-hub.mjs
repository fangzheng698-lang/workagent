#!/usr/bin/env node
/**
 * 任务面板（Task Hub）门禁 —— Cortex-多会话治理设计方案 P2。
 *
 * 设计方案里的硬语义（§2.2 / §5 / G2 / G4）：
 *   1. 聚合覆盖**全部**存活会话（正在看的 + 停放的）——后台会话的任务
 *      正是要被面板捞起来的，只读当前 runtime 等于没做；
 *   2. 推送不轮询：任务状态变更 → bg-tasks-changed 事件 → tasks:updated
 *      广播；RuntimeEvent 联合里必须显式声明（`as never` 的教训）；
 *   3. 治理事件（approval-* / bg-tasks-changed）与渲染转发解耦：停放
 *      （setEventSink(null)）不得断流观察口——收件箱与任务面板都靠它；
 *   4. 停止 = 现有 cancelBackgroundTask 路由，按会话转发；不新造 kill 语义；
 *   5. 面板只是视图（G4）：展示 + 跳转 + 停止，不承载任何决策。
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

/* ── ① 治理事件通路：停放（静音）不断流 ── */
{
  const sh = strip(readFileSync(join(root, "electron/session-host.ts"), "utf8"));
  check("宿主侧治理事件集合包含 approval-request",
    /approval-request/.test(sh) && /GOVERNANCE|governance|治理/.test(sh));
  check("宿主侧治理事件集合包含 bg-tasks-changed", /bg-tasks-changed/.test(sh));
  check("治理事件绕过停放缓冲（emitFor 对治理事件直接 post，不进 pendingEvents）",
    /function emitFor/.test(sh) && /GOVERNANCE_EVENT_TYPES\.has/.test(sh));

  const rp = strip(readFileSync(join(root, "electron/runtime-proxy.ts"), "utf8"));
  check("proxy 侧治理观察口（setGovernanceEventSink）存在", /setGovernanceEventSink/.test(rp));
  check("治理事件绕过静音（muted 分支下治理事件仍进观察口）",
    /governanceSink\?\.\(/.test(rp));
  check("治理事件不进静音缓冲（重放会重复登记；卡面由 replayPendingApprovals 重建）",
    (() => {
      const idx = rp.indexOf('case "event"');
      if (idx < 0) return false;
      const seg = rp.slice(idx, idx + 700);
      return /governanceSink/.test(seg) && /GOVERNANCE_EVENT_TYPES/.test(seg);
    })());
}

/* ── ② main.ts：观察口注册 + 快照/取消 RPC ── */
{
  const mt = strip(readFileSync(join(root, "electron/main.ts"), "utf8"));

  check("main 注册治理观察口（setGovernanceEventSink）", /setGovernanceEventSink\(/.test(mt));
  const govIdx = mt.indexOf("setGovernanceEventSink(");
  if (govIdx > 0) {
    const seg = mt.slice(govIdx, govIdx + 900);
    check("观察口里登记收件箱（停放会话的审批正是要被捞起来的）",
      /approvalInbox\.observe/.test(seg));
    check("观察口广播 inbox:updated（审批徽标不轮询）", /inbox:updated/.test(seg));
    check("观察口广播 tasks:updated（任务面板不轮询）", /tasks:updated/.test(seg));
  }

  // render sink 回归纯转发：登记职责已上收到治理观察口（单一来源）
  const sinkIdx = mt.indexOf("function attachProxyEventSinkTo(");
  check("咽喉点 sink 函数存在", sinkIdx > 0);
  if (sinkIdx > 0) {
    const seg = mt.slice(sinkIdx, sinkIdx + 700);
    check("render sink 不再重复登记收件箱（观察口是唯一登记点，避免两份状态源）",
      !/approvalInbox\.observe/.test(seg));
  }

  check("RPC cerebro:tasks:snapshot 存在", mt.includes('"cerebro:tasks:snapshot"'));
  const snapIdx = mt.indexOf('"cerebro:tasks:snapshot"');
  if (snapIdx > 0) {
    const seg = mt.slice(snapIdx, snapIdx + 1400);
    check("快照聚合覆盖全部会话（枚举停放+当前，不是只读 runtime）",
      /allConversationIds|parked|sessionHosts/.test(seg));
    check("快照按会话路由取任务（runtimeForConversation）",
      /runtimeForConversation/.test(seg));
    check("快照带会话忙态（sessionBusy）", /sessionBusy/.test(seg));
    check("快照聚合走 buildTaskSnapshot 核心函数", /buildTaskSnapshot/.test(seg));
    check("快照带收件箱联动（waitingApprovals）", /waitingApprovals/.test(seg));
  }

  check("RPC cerebro:tasks:cancel 存在", mt.includes('"cerebro:tasks:cancel"'));
  const cancelIdx = mt.indexOf('"cerebro:tasks:cancel"');
  if (cancelIdx > 0) {
    const seg = mt.slice(cancelIdx, cancelIdx + 900);
    check("停止按会话路由（打到任务所在的会话，不打当前画面）",
      /runtimeForConversation/.test(seg));
    check("停止复用现有 cancelBackgroundTask（不新造 kill 语义）",
      /cancelBackgroundTask/.test(seg));
    check("停止成功后广播 tasks:updated", /tasks:updated/.test(seg));
  }

  check("bg-start 成功后广播 tasks:updated", (() => {
    const idx = mt.indexOf('"cerebro:bg-start"');
    if (idx < 0) return false;
    return /tasks:updated/.test(mt.slice(idx, idx + 1200));
  })());

  check("会话主动拆除时任务面板数据随宿主消亡（cancelBackgroundTask 由 dispose 兜底，主进程不重复实现）",
    !/SIGKILL/.test(mt.slice(mt.indexOf("cerebro:tasks:cancel"), mt.indexOf("cerebro:tasks:cancel") + 900)));
}

/* ── ③ background-tasks.ts：onUpdate 回调 ── */
{
  const bt = strip(readFileSync(join(root, "electron/core/agents/background-tasks.ts"), "utf8"));
  check("BackgroundTaskManager 有 onUpdate 订阅口", /onUpdate\(/.test(bt));
  check("onUpdate 返回退订函数", /return\s*\(\)\s*=>/.test(bt.split("onUpdate")[1]?.slice(0, 400) ?? ""));
  const notifyCount = (bt.match(/this\.notify\(\)/g) ?? []).length;
  check("状态变更点触发通知（启动/结束/取消 ≥3 处）", notifyCount >= 3, `实际 ${notifyCount} 处`);
  check("观察者异常不影响任务链路", /try\s*\{[\s\S]*?cb\(\)/.test(bt) || /try\s*\{[\s\S]*?catch/.test(bt.split("notify")[1]?.slice(0, 300) ?? ""));
}

/* ── ④ pi-runtime.ts：事件显式声明 + 接线 ── */
{
  const pr = strip(readFileSync(join(root, "electron/pi-runtime.ts"), "utf8"));
  check("RuntimeEvent 联合显式声明 bg-tasks-changed（as never 的教训：漏 case 就是静默丢弃）",
    /\|\s*\{\s*type:\s*"bg-tasks-changed"/.test(pr));
  check("bgManager 给任务管理器挂 onUpdate → emit 事件",
    /onUpdate\(\(\)\s*=>\s*this\.emit/.test(pr) && /bg-tasks-changed/.test(pr));
}

/* ── ⑤ 聚合核心 task-hub.ts ── */
{
  const p = join(root, "electron/task-hub.ts");
  check("electron/task-hub.ts 存在", existsSync(p));
  if (existsSync(p)) {
    const src = strip(readFileSync(p, "utf8"));
    check("导出 buildTaskSnapshot", /export\s+function\s+buildTaskSnapshot/.test(src));
    check("行带会话归属 convId", /convId/.test(src));
    check("行带耗时 durationMs（running 用 now-startedAt）", /durationMs/.test(src));
    check("running 优先排序（在跑的排前面）",
      /running/.test(src) && /sort/.test(src));
    check("同会话去重（宿主登记表与停放表可能同时持有同一 runtime）",
      /dedupe|seen|去重|Set\(/.test(src));
    check("快照带汇总 runningTotal", /runningTotal/.test(src));
    check("快照带会话摘要（busy/waitingApprovals）",
      /busy/.test(src) && /waitingApprovals/.test(src));
    check("纯聚合不落盘不触网", !/writeFileSync|fetch\(|net\./.test(src));
  }
}

/* ── ⑥ 渲染层 ── */
{
  const p = join(root, "src/TasksPanel.tsx");
  check("src/TasksPanel.tsx 存在", existsSync(p));
  if (existsSync(p)) {
    const src = strip(readFileSync(p, "utf8"));
    check("TasksPanel 是 default export（懒加载与测试约定）",
      /export\s+default\s+function\s+TasksPanel/.test(src));
    check("条目点击跳转会话（归属是治理的最低要求）",
      /onOpen|openConversation|switchConv|selectConv|viewConv/.test(src));
    check("running 任务有停止按钮", /running/.test(src) && /onCancel|停止/.test(src));
    check("面板不直接新造 kill（停止经 bridge tasksCancel）",
      !/SIGKILL|SIGTERM/.test(src));
    check("failed 任务给错误摘要（不是只给个红点）", /error/.test(src));
  }

  const br = strip(readFileSync(join(root, "src/bridge.ts"), "utf8"));
  check("bridge 暴露 tasksSnapshot", /tasksSnapshot/.test(br));
  check("bridge 暴露 tasksCancel", /tasksCancel/.test(br));
  check("bridge 暴露 onTasksUpdated 订阅", /onTasksUpdated/.test(br));

  const app = strip(readFileSync(join(root, "src/App.tsx"), "utf8"));
  check("App 挂载 TasksPanel", /<TasksPanel/.test(app));
  check("App 订阅 tasks:updated（不轮询）", /onTasksUpdated/.test(app));
  check("App 有任务面板入口角标（运行中 >0 才出现）",
    /runningTotal/.test(app) || /tasksRunning/.test(app));
}

/* ── ⑦ 桥接层与门禁登记 ── */
{
  const pl = strip(readFileSync(join(root, "electron/preload.ts"), "utf8"));
  check("preload 暴露 cerebro:tasks:snapshot", pl.includes('"cerebro:tasks:snapshot"'));
  check("preload 暴露 cerebro:tasks:cancel", pl.includes('"cerebro:tasks:cancel"'));
  check("preload 订阅 tasks:updated 广播", pl.includes('"tasks:updated"'));

  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  check("package.json 登记 verify:tasks 门禁", typeof pkg.scripts?.["verify:tasks"] === "string");
}

console.log(failed === 0 ? "\n任务面板门禁通过" : `\n${failed} 项未通过`);
process.exit(failed === 0 ? 0 : 1);
