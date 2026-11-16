/**
 * 集成就绪体检：P0/P1 插话能力在 ADR-0017 会话宿主代理链上是否可达。
 *
 * 背景：会话宿主改造把 main.ts 直接持有的 PiRuntime 实例换成了
 * utilityProcess 代理。代理只暴露 call()（除非显式提供 JS Proxy 动态转发），
 * 宿主侧 handleCall 用 rt[method] 动态分发 —— 因此新增的 clearSteerQueue、
 * steer 的 disposition、abort 的 restored 只有在主进程侧走 call() 且**原样
 * 返回**时才能穿过进程边界。直调会在运行时抛 TypeError，且常被 handler 的
 * try/catch 吞成静默失败。
 *
 * 不启动 Electron，不改任何文件：
 *  - 未启用会话宿主（HEAD 基线 / 隔离验收目录）→ 跳过，退出 0；
 *  - 已启用 → 检查语法、调用形式、返回契约、事件通道、产物新鲜度。
 *
 * 任一项不过都表示「主工作区还不能跑窗口级集成验收」，不是 P0/P1 回归。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { transformSync } from "esbuild";

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const src = (p) => strip(readFileSync(p, "utf8"));
const raw = (p) => readFileSync(p, "utf8");

const HOST_FILES = [
  "electron/runtime-proxy.ts",
  "electron/session-host.ts",
  "electron/session-spawn.ts",
];
const hostActive = HOST_FILES.every((f) => existsSync(f))
  && src("electron/main.ts").includes("spawnSessionHost");

if (!hostActive) {
  console.log("[SKIP] 未启用 ADR-0017 会话宿主代理，集成体检不适用（HEAD 基线）");
  process.exit(0);
}

let fails = 0;
const check = (label, fn) => {
  try {
    const note = fn();
    console.log(`[PASS] ${label}${note ? "  " + note : ""}`);
  } catch (e) {
    fails++;
    console.log(`[FAIL] ${label}  ${e.message}`);
  }
};
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const mainSrc = src("electron/main.ts");
const proxySrc = src("electron/runtime-proxy.ts");
const dynamicProxy = /new Proxy\(/.test(proxySrc);

console.log("ADR-0017 会话宿主代理已启用，开始集成就绪体检");
console.log(dynamicProxy
  ? "  代理提供 JS Proxy 动态转发：直调形式合法"
  : "  代理只暴露 call()：主进程侧必须全部改用 runtime.call(\"method\")");

check("主进程源码语法可解析（批量替换没留下 await/async 机械错误）", () => {
  try {
    transformSync(raw("electron/main.ts"), { loader: "ts", target: "es2022" });
  } catch (e) {
    const loc = (e.errors ?? [])
      .map((x) => `${x.text} @L${x.location?.line}`)
      .join("; ");
    throw new Error(loc || String(e));
  }
});

check("宿主侧 handleCall 动态分发（新增方法零成本透传）", () => {
  const h = src("electron/session-host.ts");
  /**
   * 守的是不变量「按方法名查表并调用」，不是某个写法。
   * ADR-0017 收尾时为了支持 getter（currentTrust 等）把取值处改成了
   * `rt as unknown as Record<string, unknown>` + `fn as (...)=>unknown`，
   * 旧的 `rt[method]` 字面量断言因此假红。
   */
  const looksUp = /rt\[method\]/.test(h);
  /* 三种等价形态：fn.apply( / (fn as (...)=c>unknown).apply( / await fn( */
  const callsFn = /fn\.apply\(/.test(h)
    || /\)\.apply\(\s*runtime/.test(h)
    || /await\s+fn\(/.test(h);
  assert(looksUp && callsFn, "未找到按 method 查表 + fn.apply 动态分发");
});

/**
 * 实测踩坑：main.ts 用 `await proxy.call("init", opts)`，代理发出的是
 * { t: "call", method: "init" }；宿主却只在 switch 里处理 { t: "init" }。
 * 于是 init 落进 handleCall，被开头的 `if (!runtime)` 直接回「宿主未初始化」，
 * createRuntime 拿不到 runtime，所有 IPC 变成「Pi Runtime 未启动」。
 * 两条路任选：宿主 handleCall 特判 init，或主进程直接发 t:init 并等 ready。
 */
check("init 握手协议一致（init 不能被 handleCall 当普通方法拒绝）", () => {
  const h = src("electron/session-host.ts");
  const mainCallsInit = /\.call\(\s*"init"/.test(mainSrc);
  const mainPostsRawInit = /postMessage\(\s*\{\s*t:\s*"init"/.test(mainSrc);
  const hostHandlesInitInCall = /method\s*===?\s*"init"/.test(h);
  assert(!mainCallsInit || mainPostsRawInit || hostHandlesInitInCall,
    "主进程 call(\"init\") 发的是 t:call，宿主 case \"init\" 收不到；handleCall 在 runtime=null 时回「宿主未初始化」，createRuntime 永远拿不到 runtime");
});

check("宿主 → renderer 事件通道无白名单（queue-update 不会被过滤）", () => {
  const h = src("electron/session-host.ts");
  assert(/post\(\{\s*t:\s*"event"/.test(h), "宿主未 post t:event");
  const i = mainSrc.indexOf("function pushFrom");
  assert(i >= 0, "main.ts 未找到 pushFrom");
  const m = mainSrc.slice(i, i + 700);
  assert(m.includes('send("pi:event", e)'), "pushFrom 未直发 pi:event");
  assert(!/switch\s*\(|allowedEvents|whitelist/i.test(m), "pushFrom 存在事件过滤");
});

/**
 * 调用点允许三种等价写法（前两种都真正走代理，第三种是兼容层）：
 *   runtime.call("steer", x)              纯代理
 *   runtime.call<string[]>("abort")       带类型参数的纯代理
 *   callRuntime(runtime, "steer", x)      兼容层（直连/代理双形态都能跑）
 * 只要**不再是直调**、且方法名以字符串形式出现在调用里就算接线正确。
 */
const callForms = [
  ["插话撤回 pi:steer:clear", "clearSteerQueue", /runtime\.clearSteerQueue\(/],
  ["插话发送 pi:steer", "steer", /runtime\.steer\(/],
  ["停止 pi:abort", "abort", /runtime\.abort\(/],
  ["主消息 prompt", "prompt", /runtime\.prompt\(/],
  ["压缩 pi:compact", "compact", /runtime\??\.compact\(/],
  ["会话树跳转 pi:navigate", "navigateTree", /runtime\??\.navigateTree\(/],
  ["检查点列表", "listCheckpoints", /runtime\??\.listCheckpoints\(/],
  ["回退 rewind", "rewind", /runtime\??\.rewind\(/],
  ["记忆萃取", "runMemoryExtract", /runtime\??\.runMemoryExtract\(/],
  ["终端命令", "runShell", /runtime\??\.runShell\(/],
  ["多智能体", "runMultiAgentTask", /runtime\??\.runMultiAgentTask\(/],
  ["安装审查", "auditInstall", /runtime\??\.auditInstall\(/],
  ["MCP 安装", "installMcpServer", /runtime\??\.installMcpServer\(/],
  ["MCP 探活", "probeMcp", /runtime\??\.probeMcp\(/],
  ["MCP 试运行", "dryRunInstall", /runtime\??\.dryRunInstall\(/],
  ["技能安装", "installSkillFrom", /runtime\??\.installSkillFrom\(/],
  ["技能仓库扫描", "scanSkillRepo", /runtime\??\.scanSkillRepo\(/],
  ["技能卸载", "uninstallSkill", /runtime\??\.uninstallSkill\(/],
  ["技能重扫", "reloadSkills", /runtime\??\.reloadSkills\(/],
];
for (const [label, method, direct] of callForms) {
  check(`${label} 走代理 call 形式`, () => {
    if (dynamicProxy) return "（Proxy 动态转发，直调合法）";
    assert(!direct.test(mainSrc), `仍存在直调 ${direct}；代理对象上没有该方法`);
    /* 泛型参数里可以再嵌 <>，不能用 [^>]*。类型实参不含引号和括号。 */
    const pure = new RegExp(`runtime\\??\\.call\\s*(?:<[^("]*>)?\\s*\\(\\s*"${method}"`);
    const compat = new RegExp(`callRuntime\\s*(?:<[^>]*>)?\\s*\\(\\s*[^,]+,\\s*"${method}"`);
    assert(pure.test(mainSrc) || compat.test(mainSrc),
      `未找到 call("${method}") 或 callRuntime(rt, "${method}")`);
  });
}

check("steer 回执 disposition 原样返回（不被代理吞字段）", () => {
  const i = mainSrc.indexOf('ipcMain.handle("pi:steer"');
  assert(i >= 0, "未找到 pi:steer handler");
  const block = mainSrc.slice(i, i + 420);
  /* 同样允许纯 call() 与 callRuntime() 两种写法；关键是「原样 return」。 */
  const viaCall = /return\s+(?:await\s+)?runtime\.call\s*(?:<[^>]*>)?\s*\(\s*"steer"/
    .test(block);
  const viaCompat = /return\s+(?:await\s+)?callRuntime\s*(?:<[^>]*>)?\s*\([^,]+,\s*"steer"/
    .test(block);
  const viaProxy = dynamicProxy && /return\s+await\s+runtime\.steer\(/.test(block);
  assert(viaCall || viaCompat || viaProxy,
    "steer handler 未原样返回调用结果，disposition 会丢");
});

check("abort 撤回原文 restored 仍在返回值里", () => {
  const i = mainSrc.indexOf('ipcMain.handle("pi:abort"');
  assert(i >= 0, "未找到 pi:abort handler");
  const block = mainSrc.slice(i, i + 520);
  assert(/restored/.test(block) && /return\s*\{\s*ok:\s*true[^}]*restored/.test(block),
    "abort handler 未返回 restored，撤回原文会静默丢失");
});

check("三处 RuntimeEvent 镜像都含 queue-update", () => {
  for (const f of ["electron/pi-runtime.ts", "src/bridge.ts", "src/pi/runtime.ts"]) {
    assert(src(f).includes('"queue-update"'), `${f} 缺 queue-update`);
  }
});

/**
 * 上面的名单是已知漏网。这里再扫一遍全文：代理没挂上的方法，
 * 只要还写成 runtime.xxx()，运行时就是 is not a function。
 * 注释已被 strip 掉，字符串字面量里的 runtime. 不算调用。
 */
check("主进程不再直调代理上不存在的方法", () => {
  if (dynamicProxy) return "（Proxy 动态转发，直调合法）";
  const proxyOwn = new Set([
    "call", "alive", "kill", "conversationKey", "currentConversationId",
    "onExit", "crashHost", "inflight", "setEventSink",
    "workspace", "modelName", "hasSession", "currentTrust",
  ]);
  const bad = [];
  const re = /runtime\??\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (const line of mainSrc.split("\n")) {
    let m;
    while ((m = re.exec(line))) {
      if (!proxyOwn.has(m[1])) bad.push(m[1]);
    }
  }
  assert(bad.length === 0, `仍在直调：${[...new Set(bad)].join(", ")}`);
});

check("主进程产物的压缩走 call（不是 runtime?.compact）", () => {
  const built = raw("dist-electron/main.js");
  assert(built.includes('call("compact"'), "dist-electron/main.js 未含 call(\"compact\")，需重新编译主进程");
  assert(!/runtime\?\.compact\(/.test(built), "产物里仍是 runtime?.compact()，界面压缩还会报 is not a function");
});

check("主进程产物含插话撤回与 queue-update（产物不陈旧）", () => {
  assert(raw("dist-electron/main.js").includes("pi:steer:clear"),
    "dist-electron/main.js 缺 pi:steer:clear");
  assert(raw("dist-electron/pi-runtime.js").includes("queue-update"),
    "dist-electron/pi-runtime.js 缺 queue-update");
});

check("主进程产物含 /thinking 生效档位回执", () => {
  assert(raw("dist-electron/pi-runtime.js").includes("session.thinkingLevel ?? level"),
    "pi-runtime.js 未含生效档位回执，需重新编译主进程");
});

check("UI 产物含送达标记（dist2 不陈旧）", () => {
  const js = readdirSync("dist2/assets").filter((f) => f.endsWith(".js"));
  assert(js.some((f) => raw(`dist2/assets/${f}`).includes("steer-note")),
    "dist2 里没有 steer-note");
});

console.log(fails === 0
  ? "\n集成就绪：0 项失败，可以跑窗口级集成验收"
  : `\n集成未就绪：${fails} 项失败（需 ADR-0017 收尾；不是 P0/P1 回归）`);
process.exit(fails === 0 ? 0 : 1);
