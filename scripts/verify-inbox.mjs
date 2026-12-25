#!/usr/bin/env node
/**
 * 统一审批收件箱（Approval Inbox）门禁 —— Cortex-多会话治理设计方案 P1。
 *
 * 设计方案里的硬语义（§2.1 / §5）：
 *   1. 收件箱是视图不是第二决策权威：条目是指针，决策永远走
 *      resolveApproval 单一路径（G4/A7）；
 *   2. 「全部拒绝」逐条转发、逐条独立审计；**不做「全部允许」**（安全反模式）；
 *   3. 登记表纯内存（挂着的卡重启后本来就该消失），approval-resolved 同步清除；
 *   4. scopeProposal（范围闸 HIT 卡）与普通审批同构，收件箱自动纳入；
 *   5. 登记钩子必须在后台会话过滤**之前**——后台会话的卡正是要被收件箱捞起来的；
 *   6. 渲染层条目点击 = 跳转会话，不复制卡 UI（两份卡面 = 两份状态源）。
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

/* ── ① Registry 模块 ── */
{
  const p = join(root, "electron/approval-inbox.ts");
  check("electron/approval-inbox.ts 存在", existsSync(p));
  if (existsSync(p)) {
    const src = strip(readFileSync(p, "utf8"));
    check("导出 ApprovalInboxRegistry 类", /export\s+class\s+ApprovalInboxRegistry/.test(src));
    check("登记条目带会话归属（convId）", /convId|conversationId/.test(src));
    check("登记条目带摘要（tool/target，收件箱要能看懂这张卡是什么）",
      /tool|target|title|kind/.test(src));
    check("scopeProposal 卡标记为 scope 类（收件箱自动纳入范围闸 HIT 卡）",
      /scopeProposal|kind.*scope|"scope"/.test(src));
    check("登记表纯内存（不落盘——挂着的卡重启后本来就该消失）",
      !/writeFileSync|settings-store|settingsStore/.test(src));
    check("移除是幂等的（resolved 事件迟到/重复不炸）",
      /delete\(/.test(src) && !/throw/.test(src.split("remove")[1]?.slice(0, 400) ?? ""));
    check("denyAll 逐条转发（返回每条结果，不是聚合布尔）",
      /denyAll/.test(src) && /map|for/.test(src.split("denyAll")[1]?.slice(0, 600) ?? ""));
    check("没有 allowAll（批量允许是安全反模式，绝不能出现在 API 面上）",
      !/allowAll/.test(src));
  }
}

/* ── ② main.ts 接线 ── */
{
  const mt = strip(readFileSync(join(root, "electron/main.ts"), "utf8"));

  // 登记点：attachProxyEventSinkTo 是全部 sink 挂接的唯一咽喉（3 处调用点），
  // 注册发生在 pushFrom 可见性过滤之前——后台会话的卡正是要被收件箱捞起来的
  const sinkIdx = mt.indexOf("function attachProxyEventSinkTo(");
  check("咽喉点 sink 函数存在且带登记键", sinkIdx > 0);
  if (sinkIdx > 0) {
    const seg = mt.slice(sinkIdx, sinkIdx + 700);
    check("审批事件在咽喉点登记（后台会话过滤之前，后台卡正是要被捞起来的）",
      /approvalInbox\.observe/.test(seg) && /approval-request/.test(seg),
      "attachProxyEventSinkTo 里找不到登记调用");
    check("resolved 事件同步移除登记（卡被处理后收件箱立刻清）",
      /approval-resolved/.test(seg));
  }
  check("全部 sink 挂接都走咽喉点（3 处调用点，无绕过）",
    (mt.match(/attachProxyEventSinkTo\(/g) ?? []).length === 4
      && !/setEventSink\(\(e: RuntimeEvent\)/.test(mt),
    "存在直接 setEventSink 绕过登记的调用点");

  check("RPC cerebro:inbox:list 存在", mt.includes('"cerebro:inbox:list"'));
  check("RPC cerebro:inbox:deny-all 存在", mt.includes('"cerebro:inbox:deny-all"'));
  const denyAllIdx = mt.indexOf('"cerebro:inbox:deny-all"');
  if (denyAllIdx > 0) {
    const seg = mt.slice(denyAllIdx, denyAllIdx + 900);
    check("deny-all 最终走 resolveApproval 单一路径（不新造决策通道）",
      /resolveApproval/.test(seg));
    check("deny-all 带会话路由（打到卡所在的会话，不打当前画面）",
      /runtimeForConversation|conversationId/.test(seg));
  }
  check("没有 cerebro:inbox:allow-all（连 RPC 面都不留口子）",
    !mt.includes("inbox:allow-all"));
}

/* ── ③ 渲染层 ── */
{
  const p = join(root, "src/InboxPanel.tsx");
  check("src/InboxPanel.tsx 存在", existsSync(p));
  if (existsSync(p)) {
    const src = strip(readFileSync(p, "utf8"));
    check("条目点击跳转会话（指针语义：卡在会话内渲染，收件箱不复制卡面）",
      /onOpen|openConversation|switchConv|selectConv|viewConv/.test(src));
    check("收件箱本体不直接调用 approve（决策入口唯一，只有 deny-all 聚合转发）",
      !/approve\(/.test(src) || /inboxDenyAll/.test(src));
  }
  const br = strip(readFileSync(join(root, "src/bridge.ts"), "utf8"));
  check("bridge 暴露 inboxList", /inboxList/.test(br));
  check("bridge 暴露 inboxDenyAll", /inboxDenyAll/.test(br));
}

/* ── ④ 全局徽标与现有提醒兼容 ── */
{
  const mt = strip(readFileSync(join(root, "electron/main.ts"), "utf8"));
  check("flashFrame 失焦提醒保留（收件箱是聚合视图，不是替代品）",
    mt.includes("flashFrame"));
  const cp = strip(readFileSync(join(root, "src/pages/ChatPage.tsx"), "utf8"));
  check("会话内审批卡渲染保留（卡仍钉在输入框上方）",
    cp.includes("approval-dock"));
}

console.log(failed === 0 ? "\n收件箱门禁通过" : `\n${failed} 项未通过`);
process.exit(failed === 0 ? 0 : 1);
