/**
 * 执行中插话的可见性 / 送达回执门禁。
 *
 * 两半：
 *  1. 纯逻辑（queue.ts）真跑：插话项不能被自动出队重复发出、撤回项不能被
 *     稍后到达的 queue_update 误判成"已送达"、重复文本要按多重集收口。
 *  2. 源码级接线断言（先剥注释）：主进程确实转发 queue_update、三处
 *     RuntimeEvent 镜像同步、abort 取回原文、渲染层确实消费了这些信号。
 *
 * 真实窗口的行为断言在 scripts/verify-steer-abort.mjs（重型，串行跑）。
 */
import { build } from "esbuild";
import { readFileSync, rmSync } from "node:fs";
import assert from "node:assert/strict";

const tmp = `/tmp/verify-steer-queue-${Date.now()}.mjs`;
await build({
  entryPoints: ["src/queue.ts"],
  bundle: true, format: "esm", outfile: tmp, logLevel: "silent",
});
const mod = await import(`file://${tmp}?t=${Date.now()}`);
rmSync(tmp, { force: true });

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const src = (p) => strip(readFileSync(p, "utf8"));

let fails = 0;
const check = (label, fn) => {
  try { fn(); console.log(`✅ ${label}`); }
  catch (e) { fails++; console.log(`❌ ${label}  ${e.message}`); }
};

const { enqueue, enqueueSteer, takeNext, sendableCount, reconcileSteerQueue,
  shouldAutoSend, MAX_QUEUE } = mod;

check("插话项带 delivery/status，普通排队项保持三字段", () => {
  const s = enqueueSteer([], "补一句", "s1", 1000);
  assert.equal(s.ok, true);
  assert.equal(s.queue[0].delivery, "steer");
  assert.equal(s.queue[0].status, "pending");
  const l = enqueue([], "下一轮再问", "q1", 1000);
  assert.equal(l.queue[0].delivery, undefined);
});

check("两类消息共用有界上限", () => {
  let q = [];
  for (let i = 0; i < MAX_QUEUE; i++) q = enqueueSteer(q, `第 ${i} 句`, `s${i}`, i).queue;
  assert.equal(enqueueSteer(q, "超了", "sx", 999).ok, false);
  assert.equal(enqueue(q, "也超了", "qx", 999).ok, false);
});

check("takeNext 跳过已交给 SDK 的插话项（否则同一句发两遍）", () => {
  const s = enqueueSteer([], "插话", "s1", 0).queue;
  const q = enqueue(s, "排队", "q1", 1).queue;
  assert.equal(sendableCount(q), 1);
  const { next, rest } = takeNext(q);
  assert.equal(next.text, "排队");
  assert.equal(rest.length, 1);
  assert.equal(rest[0].delivery, "steer");
  assert.equal(takeNext(s).next, null);
});

check("shouldAutoSend 只认真正待发送的条数", () => {
  assert.equal(shouldAutoSend({ streaming: false, queueLength: sendableCount(enqueueSteer([], "x", "s", 0).queue), aborted: false }), false);
  assert.equal(shouldAutoSend({ streaming: false, queueLength: 1, aborted: true }), false);
});

check("送达回收队列项，撤回标红并保留", () => {
  let q = enqueueSteer([], "A", "s1", 0).queue;
  q = enqueueSteer(q, "B", "s2", 0).queue;
  q = reconcileSteerQueue(q, [{ text: "A", outcome: "delivered" }]);
  assert.equal(q.length, 1);
  assert.equal(q[0].text, "B");
  q = reconcileSteerQueue(q, [{ text: "B", outcome: "cancelled" }]);
  assert.equal(q.length, 1);
  assert.equal(q[0].status, "cancelled");
});

check("撤回项不会被随后到达的 queue_update 误判成已送达", () => {
  let q = enqueueSteer([], "被中止的那句", "s1", 0).queue;
  q = reconcileSteerQueue(q, [{ text: "被中止的那句", outcome: "cancelled" }]);
  q = reconcileSteerQueue(q, [{ text: "被中止的那句", outcome: "delivered" }]);
  assert.equal(q.length, 1, "abort 与队列快照并发时这条不能凭空消失");
  assert.equal(q[0].status, "cancelled");
});

check("两句相同文本按多重集逐条收口", () => {
  let q = enqueueSteer([], "同一句", "s1", 0).queue;
  q = enqueueSteer(q, "同一句", "s2", 0).queue;
  q = reconcileSteerQueue(q, [{ text: "同一句", outcome: "delivered" }]);
  assert.equal(q.length, 1);
  assert.equal(q[0].id, "s2");
});

const wiring = [
  ["主进程转发 SDK queue_update", "electron/pi-runtime.ts", /case "queue_update"/],
  ["主进程有差集判定（多重集）", "electron/pi-runtime.ts", /diffSteering\(/],
  ["主进程停止前清空队列", "electron/pi-runtime.ts", /session\?\.clearQueue\?\.\(\)/],
  ["撤回插话有独立入口", "electron/pi-runtime.ts", /clearSteerQueue\(\)/],
  ["主进程 RuntimeEvent 镜像", "electron/pi-runtime.ts", /type: "queue-update"/],
  ["bridge RuntimeEvent 镜像", "src/bridge.ts", /type: "queue-update"/],
  ["pi/runtime stub RuntimeEvent 镜像", "src/pi/runtime.ts", /type: "queue-update"/],
  ["bridge 透传 disposition", "src/bridge.ts", /disposition: "queued" \| "handled"/],
  ["bridge abort 回传 restored", "src/bridge.ts", /restored: string\[\]/],
  ["preload 暴露 steerClear", "electron/preload.ts", /steerClear/],
  ["main 撤回 IPC", "electron/main.ts", /pi:steer:clear/],
  ["main abort 回传原文", "electron/main.ts", /restored/],
  ["设置归一化保留 steerMode", "electron/core/settings-store.ts", /ui\.steerMode === "steer"/],
  ["渲染层消费 queue-update", "src/usePiRuntime.ts", /case "queue-update"/],
  ["渲染层只在确认送达后画用户气泡", "src/usePiRuntime.ts", /steerNote:/],
  ["ChatPage 插话先入可见队列", "src/pages/ChatPage.tsx", /enqueueSteer\(/],
  ["ChatPage 用快照收口状态", "src/pages/ChatPage.tsx", /reconcileSteerQueue\(/],
  ["ChatPage 自动出队排除插话项", "src/pages/ChatPage.tsx", /sendableCount\(queue\)/],
  ["ChatPage 停止走回填路径", "src/pages/ChatPage.tsx", /const stop = async/],
  ["队列面板显示插话待送达", "src/pages/ChatPage.tsx", /条插话待送达/],
  ["设置页可切插话方式", "src/pages/SettingsPage.tsx", /steerMode:/],
  ["撤回项可一键重发", "src/components.tsx", /onRetry\(/],
  ["BlockView 独立块路径也带送达标记", "src/components.tsx", /steerNote/],
  /**
   * 主消息流走 TurnView，不是 BlockView。曾经只改了 components.tsx，
   * 类型检查照过、源码断言照绿，真窗口里 .steer-note 数量为 0。
   * 这两条把「实际渲染路径」钉死，防止再次假接线。
   */
  ["TurnView 主消息流渲染插话送达标记", "src/TurnView.tsx", /turn\.user\.steerNote/],
  ["TurnView 透传重发入口给轮内 BlockView", "src/TurnView.tsx", /onRetry=\{onRetry\}/],
  ["ChatPage 给 TurnView 提供重发回调", "src/pages/ChatPage.tsx", /onRetry=\{resend\}/],
  /**
   * 注入式 IDE 会用 NODE_OPTIONS=--require=<language-shim> 给每个 Node
   * 子进程挂同步钩子，实测会让 Pi SDK 模块求值永久阻塞主线程（脚本内
   * setTimeout 都触发不了）。四个门禁必须在启动被测进程前清掉它，
   * 否则 SDK 门禁静默挂死、窗口门禁假报「宿主未初始化」。
   */
  ["slash-ui 门禁隔离宿主注入钩子", "scripts/verify-slash-ui.mjs", /delete env\.NODE_OPTIONS/],
  ["steer-abort 门禁隔离宿主注入钩子", "scripts/verify-steer-abort.mjs", /delete env\.NODE_OPTIONS/],
  ["steer-mode 门禁隔离宿主注入钩子", "scripts/verify-steer-mode.mjs", /delete env\.NODE_OPTIONS/],
  ["steer-sdk 门禁隔离宿主注入钩子", "scripts/verify-steer-sdk.mjs", /delete cleanEnv\.NODE_OPTIONS/],
];
for (const [label, file, re] of wiring) {
  check(label, () => assert.ok(re.test(src(file)), `${file} 缺少 ${re}`));
}

check("旧的一次性 toast 文案已下线", () => {
  assert.ok(!src("src/pages/ChatPage.tsx").includes('notify("已插入当前这一轮")'));
});

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\n插话队列门禁通过");
