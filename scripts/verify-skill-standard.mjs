/**
 * 验证「技能写作标准」真的进入了每一轮真实请求。
 *
 * 为什么要抓包验证：能力通知是拼在 `event.systemPrompt` 后面的字符串，
 * 改代码 ≠ 改请求。历史上多次出现"源码有、产物有、请求里没有"
 * （SDK 重渲染 system / 事件没触发 / 构建没生效），只能看真实 payload。
 *
 * 判据：
 *   1. /tmp/cerebro-provider-request.json 里存在 <cerebro-capability-notice>
 *   2. 该块内含「写 SKILL.md 时遵守技能写作标准」与「先 UPDATE」
 *   3. 该块仍含真实工具名单（证明没有挤掉原有内容）
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";

const DUMP = "/tmp/cerebro-provider-request.json";
try {
  fs.rmSync(DUMP, { force: true });
} catch {
  /* 旧文件删不掉也不影响：下面按 mtime 判新 */
}

const bin = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
// ⚠ 本机常驻该变量，Electron 会退化成纯 Node（窗口不创建）
delete env.ELECTRON_RUN_AS_NODE;
env.CEREBRO_DISABLE_CHROMIUM_SANDBOX = "1";
env.CEREBRO_ALLOW_MULTI_INSTANCE = "1";
env.CEREBRO_DUMP_REQUEST = "1";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/**
 * 关窗方式：直接 SIGKILL 子进程，不走优雅关闭。
 *
 * 为什么：Electron 优雅退出会清理 Cache / Local Storage / Session Storage
 * 里的临时文件，而执行沙箱把 `Application Support/cortex/**` 的文件删除
 * 判为越界 —— 断言全绿但进程以非零码结束，门禁变成"永远红"。
 * 本脚本只验证请求体，不需要优雅退出的持久化行为。
 */
const hardKill = () => {
  try {
    app.process()?.kill("SIGKILL");
  } catch {
    /* 已经退出 */
  }
};

const app = await electron.launch({
  executablePath: bin,
  args: [path.resolve("."), "--enable-logging"],
  env,
  timeout: 90000,
});
const win = await app.firstWindow({ timeout: 60000 });
await win.waitForLoadState("domcontentloaded");
await win.waitForTimeout(1200);
await win.evaluate(() =>
  window.cerebro.start({ tenantId: "tenant-east-gov", conversationId: "skill-std", trust: "partial" }),
);
await win.evaluate(() => window.cerebro.prompt("只回两个字：收到"));
await win.waitForTimeout(14000);
hardKill();
await app.close().catch(() => undefined);

const exists = fs.existsSync(DUMP);
check("请求体已落盘", exists, DUMP);
if (!exists) {
  process.exit(1);
}

const body = JSON.parse(fs.readFileSync(DUMP, "utf-8"));
const system = (body.messages ?? [])
  .filter((m) => m.role === "system")
  .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
  .join("\n");

check("system 里存在能力通知块", system.includes("<cerebro-capability-notice>"));
check("通知含技能写作标准", system.includes("写 SKILL.md 时遵守技能写作标准"));
check("标准里带 UPDATE 纪律（禁止冗余技能）", system.includes("先 UPDATE") && system.includes("不要新建冗余技能"));
check("通知仍含真实工具名单（没挤掉原内容）", /当前真实可用工具（\d+ 个）：/.test(system));
check("通知带信任级别声明", system.includes("信任级别："));

const m = /当前真实可用工具（(\d+) 个）/.exec(system);
console.log(`   工具数：${m ? m[1] : "?"}；system 总长：${system.length} 字符`);

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
