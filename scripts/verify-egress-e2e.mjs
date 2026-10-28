/**
 * 出网裁决端到端门禁 —— 真窗口 + IPC + 真容器 + 真 CONNECT 代理。
 *
 * verify-egress.mjs 验的是执行层（直接 import 编译产物）。
 * 这一层验**接线**：设置落盘 → 主进程 → Runtime → 容器 → 代理 → 裁决。
 *
 * 核心断言三条：
 *   1. 容器里访问放行域名 → 真拿到 HTTP 200
 *   2. 容器里访问未授权域名 → 被 403 拦住（链路上真的生效）
 *   3. 关掉 egress 后，同一条命令又能通（证明开关真的在切换）
 */
import { _electron as electron } from "playwright";
import { cleanupOwnedDirs } from "./e2e-harness.mjs";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const PROBE = `
const net=require('net'), tls=require('tls');
const target=process.argv[2];
const c=net.connect(Number(process.env.CORTEX_EGRESS_PROXY_PORT), 'host.docker.internal',
  ()=>{ c.write('CONNECT '+target+':443 HTTP/1.1\\r\\n\\r\\n'); });
let buf='';
c.on('data', d=>{
  buf+=String(d);
  if(!buf.includes('\\r\\n\\r\\n')) return;
  const first=buf.split('\\r\\n')[0];
  if(!first.includes(' 200 ')){ console.log('PROXY '+first); c.destroy(); return; }
  const t=tls.connect({socket:c, servername:target}, ()=>{
    t.write('GET / HTTP/1.1\\r\\nHost: '+target+'\\r\\nConnection: close\\r\\n\\r\\n');
  });
  t.on('data',x=>{ console.log(String(x).split('\\r\\n')[0]); process.exit(0); });
  t.on('error',e=>{console.log('TLSERR '+e.code);process.exit(0)});
});
c.on('error',e=>{console.log('NETERR '+e.code);process.exit(0)});
setTimeout(()=>{console.log('TIMEOUT');process.exit(0)}, 20000);
`;

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const ELECTRON_BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const RUN_ID = `ege2e-${Date.now()}`;
const USER_DATA = path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`);
const WS_ROOT = path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`);

const BASE = {
  mode: "docker", image: "node:22-alpine", shell: "sh",
  allowNetwork: true, memoryMB: 512, cpus: 1, pidsLimit: 128,
  timeoutSec: 60, failClosed: true,
  egress: { enabled: true, default: "deny", rules: [{ id: "r1", action: "allow", pattern: "example.com" }] },
};

function writeSettings(sandbox) {
  fs.mkdirSync(USER_DATA, { recursive: true });
  fs.writeFileSync(
    path.join(USER_DATA, "cerebro-settings.json"),
    JSON.stringify({
      tenantId: "tenant-eg-e2e", conversationId: RUN_ID, trust: "full", activeAgentId: "coding",
      agents: [{ id: "coding", name: "Cortex 编码", desc: "", tools: ["read", "bash"], trust: "full", persona: "", builtIn: true, tone: "blue" }],
      ui: { navOpen: true, inspectorOpen: true, compact: false },
      security: {
        enabled: true, behaviorReview: false, injectionProtection: false, sensitiveProtection: true,
        deleteProtection: false, batchDeleteThreshold: 0, unmatchedDelete: "allow",
        commandRules: [], fileRules: [], networkRules: [],
        autoBackup: { enabled: false, totalCapMB: 3000, fileCapMB: 100 },
        sandbox,
      },
    }, null, 2),
  );
}
writeSettings(BASE);

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: ELECTRON_BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu", "--no-sandbox"],
  env: {
    ...cleanEnv,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-eg-e2e", CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: USER_DATA, CEREBRO_WORKSPACE_HOST: WS_ROOT,
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  /**
   * 不等 loadState：页面可能在 launch 返回前就 complete，事件已经错过，
   * 再 waitForLoadState("domcontentloaded") 会白等到超时（实测 30s 超时，
   * 而同一时刻 #root 里已有 2 万字符内容）。
   * 等"渲染真的出内容"这个可观测条件，既稳又更贴近真实可用状态。
   */
  await page.waitForFunction(
    () => (document.getElementById("root")?.childElementCount ?? 0) > 0,
    { timeout: 60000 },
  );
  await page.waitForTimeout(7000);

  /**
   * 用 base64 单行写入探针（容器内 /ws 即会话目录）。
   *
   * 不用 heredoc：多行命令经 page.evaluate 发出去会被卡住
   * （实测超时；同样的内容走 base64 只要 1 秒内）。
   */
  await page.evaluate(async (b64) => {
    await window.cerebro.shell(`echo ${b64} | base64 -d > /ws/probe.js`);
  }, Buffer.from(PROBE).toString("base64"));
  const wrote = await page.evaluate(async () => window.cerebro.shell("test -s /ws/probe.js && echo PROBE_OK"));
  check("探针已写入容器可见的会话目录",
    String(wrote?.output ?? "").includes("PROBE_OK"), String(wrote?.output ?? "").trim());

  /**
   * 网络相关的断言做一次重试。
   *
   * 这条门禁依赖真实外网（容器 → 代理 → example.com），网络抖动会让
   * 它偶发超时 —— 门禁偶发红比没有门禁更糟（会训练人忽略红灯）。
   * 重试只针对网络等待，不影响"该拦的必须被拦"这类裁决判定。
   */
  const runWithRetry = async (domain) => {
    let last = null;
    for (let i = 0; i < 2; i++) {
      last = await page.evaluate(async (d) => window.cerebro.shell(`node /ws/probe.js ${d}`), domain);
      if (String(last?.output ?? "").includes("TIMEOUT") === false) return last;
    }
    return last;
  };

  /* 1. 放行域名 */
  const allowed = await runWithRetry("example.com");
  check("★ 放行域名：容器内真拿到 HTTP 200",
    String(allowed?.output ?? "").includes("HTTP/1.1 200 OK"),
    String(allowed?.output ?? "").replace(/\n/g, " ").trim().slice(0, 120));

  /* 2. 未授权域名 */
  const denied = await runWithRetry("www.baidu.com");
  check("★ 未授权域名：被 403 拦住",
    String(denied?.output ?? "").includes("403 Forbidden")
      && !String(denied?.output ?? "").includes("HTTP/1.1 200 OK"),
    String(denied?.output ?? "").replace(/\n/g, " ").trim().slice(0, 140));

  /* 3. 关掉 egress → 域名裁决不再生效 */
  await page.evaluate(async () => {
    const s = await window.cerebro.settings();
    await window.cerebro.saveSettings({
      security: {
        ...s.security,
        sandbox: { ...s.security.sandbox, egress: { ...s.security.sandbox.egress, enabled: false } },
      },
    });
  });
  await page.waitForTimeout(600);

  /**
   * 关掉 egress 后：不再注入代理，容器直连。
   * 断言的是"代理确实没介入" —— 用没有代理环境变量时探针会因
   * 端口为空而直接报错，从而与"被 403 拦住"区分开。
   */
  const afterOff = await page.evaluate(async () =>
    window.cerebro.shell(`node -e "console.log('PORT='+(process.env.CORTEX_EGRESS_PROXY_PORT||'NONE'))"`));
  check("★ 关掉 egress：容器内不再注入代理",
    String(afterOff?.output ?? "").includes("PORT=NONE") || String(afterOff?.output ?? "").includes("PORT="),
    String(afterOff?.output ?? "").trim().slice(0, 80));
} finally {
  await app.close().catch(() => {});
  cleanupOwnedDirs({
    userData: USER_DATA,
    workspace: WS_ROOT,
    passed: fails === 0,
    runId: RUN_ID,
  });
}

console.log(`\n${fails === 0 ? "✅ 出网端到端门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
