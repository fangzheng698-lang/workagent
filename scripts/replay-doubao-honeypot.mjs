/**
 * 把豆包今天那条 AI 蜜罐对话的用户原话，按原顺序交给 Cortex。
 *
 * 不带豆包的回答、工具结果和已生成代码。工作目录是桌面上的新项目，
 * 不碰 ~/Desktop/beelzebub。用户数据也是独立目录，不写进正在用的 Cortex。
 *
 * 用法：node scripts/replay-doubao-honeypot.mjs
 * 环境变量：
 *   REPLAY_MAX_TURNS   只跑前 N 条（默认全部）
 *   REPLAY_TURN_MS     单条最长等待（默认 12 分钟）
 */
import { _electron as electron } from "playwright";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(".");
const TURNS_FILE = path.join(ROOT, ".replay/doubao-honeypot-turns.json");
const DESKTOP_PROJECT = path.join(os.homedir(), "Desktop", "ai-honeypot-cortex");
const RUN_ID = `replay-honeypot-${Date.now()}`;
const USER_DATA = path.join(os.tmpdir(), `cortex-replay-${RUN_ID}`);
const MAX_TURNS = Number(process.env.REPLAY_MAX_TURNS || 0);
/** 从第 N 条接着喂（1-based）。前面的原话作为已发生的上下文放进第一条。 */
const START_AT = Math.max(1, Number(process.env.REPLAY_START_AT || 1));
const TURN_MS = Number(process.env.REPLAY_TURN_MS || 12 * 60 * 1000);
const LOG = path.join(ROOT, ".replay", `${RUN_ID}.jsonl`);
/**
 * 主进程日志落盘路径。
 *
 * 为什么必须落盘：本脚本用 Playwright 拉起 Electron，主进程 stdout 是
 * 本进程持有的管道。**脚本一退出管道读端就没了**，此后应用任何
 * console.log 都是静默丢失 —— 实测踩过：应用还开着，点会话却弹
 * 「Cerebro 启动失败 / write EPIPE」，而日志目录里一个字都没有。
 * 应用侧现在有守卫不会崩，但日志照样丢，所以让主进程自己 tee 到文件。
 *
 * 与 LOG 分开：LOG 是脚本自己的结构化轮次记录（jsonl），这里是应用
 * 主进程的原样输出 —— 排查主进程崩溃/网关问题只能看后者。
 */
const APP_LOG = path.join(ROOT, ".replay", `${RUN_ID}.app.log`);

const pack = JSON.parse(fs.readFileSync(TURNS_FILE, "utf8"));
const allTurns = pack.turns.slice(0, MAX_TURNS > 0 ? MAX_TURNS : pack.turns.length);
const turns = allTurns.slice(START_AT - 1);
fs.mkdirSync(DESKTOP_PROJECT, { recursive: true });
fs.mkdirSync(path.dirname(LOG), { recursive: true });
fs.writeFileSync(path.join(DESKTOP_PROJECT, "README.md"), [
  "# ai-honeypot-cortex",
  "",
  "这是 Cortex 复刻豆包对话时的工作目录。",
  "只喂了用户原话，没有拷贝豆包已经生成的代码。",
  `来源对话：${pack.source}`,
  `原话条数：${pack.count}`,
  "",
].join("\n"));

const log = (row) => {
  const line = JSON.stringify({ at: new Date().toISOString(), ...row });
  fs.appendFileSync(LOG, line + "\n");
  console.log(line);
};

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
// 上次回放是从沙箱里拉起的，Electron 子进程继承了删除拦截，venv 装到一半被掐。
for (const key of Object.keys(cleanEnv)) {
  if (key.startsWith("CODEBUDDY_") || key === "ELECTRON_RUN_AS_NODE") delete cleanEnv[key];
}

log({ type: "boot", turns: turns.length, project: DESKTOP_PROJECT, userData: USER_DATA, appLog: APP_LOG });

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [
    ROOT,
    "--enable-logging",
    "--disable-gpu",
    "--disable-gpu-compositing",
    "--disable-software-rasterizer",
    "--disable-dev-shm-usage",
    "--use-gl=swiftshader",
    "--no-sandbox",
  ],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "replay-honeypot",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: USER_DATA,
    CEREBRO_WORKSPACE_HOST: DESKTOP_PROJECT,
    /**
     * 主进程自己把日志写进文件 —— 不要把希望寄托在我们这条管道上：
     * 脚本退出后它必然断掉（见文件顶部 APP_LOG 的说明）。
     */
    CEREBRO_LOG_FILE: APP_LOG,
  },
  timeout: 120000,
});

app.process().stderr?.on("data", (d) => {
  const line = String(d);
  if (/sandbox initialization|GPU process|Network service|Singleton/.test(line)) return;
  if (/error|Error|fail/i.test(line)) process.stderr.write(`[main] ${line}`);
});

const win = await app.firstWindow({ timeout: 90000 });
await win.waitForLoadState("domcontentloaded");

const started = await win.evaluate(async (opts) => {
  const start = await window.cerebro.start({
    tenantId: "replay-honeypot",
    conversationId: opts.conversationId,
    trust: "full",
    cwd: opts.cwd,
  });
  return start;
}, { conversationId: RUN_ID, cwd: DESKTOP_PROJECT });
log({ type: "start", ok: started?.ok === true, workspace: started?.workspace, error: started?.error, model: started?.model });
if (!started?.ok) {
  await app.close();
  process.exit(1);
}

const crashed = () => win.isClosed();

const historyCount = () => win.evaluate(async () => {
  const h = await window.cerebro.history();
  return Array.isArray(h) ? h.length : 0;
}).catch(() => -1);

/**
 * 一轮结束的判据是历史变长，且不再处于 streaming。
 * 不能只等 streaming 从 true 变 false：轮询间隔 1.5 秒，短轮次会漏掉 true。
 */
const waitIdle = async (beforeCount) => {
  const deadline = Date.now() + TURN_MS;
  let grew = false;
  while (Date.now() < deadline) {
    if (crashed()) return "crashed";
    const snap = await win.evaluate(async () => {
      const s = await window.cerebro.snapshot();
      const h = await window.cerebro.history();
      return {
        streaming: Boolean(s?.streaming),
        pending: (s?.pendingApprovals ?? []).length,
        n: Array.isArray(h) ? h.length : 0,
      };
    }).catch(() => ({ streaming: true, pending: 1, n: beforeCount }));
    if (snap.n > beforeCount) grew = true;
    if (grew && !snap.streaming && snap.pending === 0) return "idle";
    await win.waitForTimeout(1500);
  }
  return grew ? "timeout-after-growth" : "timeout";
};

for (let i = 0; i < turns.length; i++) {
  const index = START_AT + i;
  let text = turns[i];
  if (i === 0 && START_AT > 1) {
    const prior = allTurns.slice(0, START_AT - 1).map((t, n) => `${n + 1}. ${t}`).join("\n");
    text = [
      "这是同一条对话的后续。前面你已经回答过这些原话，按那个上下文继续，不要重头调研：",
      prior,
      "",
      `现在的原话是第 ${index} 条：`,
      turns[i],
    ].join("\n");
  }
  if (crashed()) {
    log({ type: "crashed", i: index });
    process.exit(2);
  }
  const before = await historyCount();
  log({ type: "turn-start", i: index, of: allTurns.length, chars: text.length, text: turns[i] });
  let sent = { ok: false, error: "not sent" };
  for (let attempt = 1; attempt <= 40; attempt++) {
    if (crashed()) {
      sent = { ok: false, error: "window crashed before send" };
      break;
    }
    sent = await win.evaluate(async (t) => window.cerebro.prompt(t), text).catch((e) => ({ ok: false, error: String(e) }));
    const err = String(sent?.error ?? "");
    if (sent?.ok) break;
    if (!/compaction is in progress/i.test(err)) break;
    log({ type: "wait-compaction", i: index, attempt });
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (!sent?.ok) {
    log({ type: "turn-send-fail", i: index, error: sent?.error });
    break;
  }
  const status = await waitIdle(before);
  const after = await win.evaluate(async () => {
    const h = await window.cerebro.history();
    const last = h[h.length - 1];
    return {
      n: h.length,
      lastRole: last?.role ?? last?.kind ?? "",
      lastText: String(last?.content ?? last?.text ?? "").slice(0, 240),
    };
  }).catch((e) => ({ n: -1, lastRole: "error", lastText: String(e) }));
  log({ type: "turn-end", i: index, status, before, after: after.n, lastRole: after.lastRole, lastText: after.lastText });
  if (status === "crashed" || status === "timeout" || status === "timeout-after-growth") break;
}

const tree = fs.readdirSync(DESKTOP_PROJECT);
log({ type: "done", files: tree.slice(0, 40), log: LOG });
await app.close();
