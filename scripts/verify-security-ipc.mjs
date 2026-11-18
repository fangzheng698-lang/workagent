/**
 * IPC 安全边界门禁 —— 源码级断言，守住首次安全审计修掉的几个缺口。
 *
 * 为什么是源码级：这些是 `ipcMain.handle` 的边界策略，编译产物里
 * 逻辑散在 bundle、判据会失真。直接读 electron/main.ts / preload.ts，
 * 剥掉注释（注释里会引用旧写法，不剥会恒真 —— 项目踩过这个坑），
 * 只判真代码。
 *
 * 覆盖：
 *   M3  preview-bytes 外部文件必须经路径守卫，不得"存在即放行"
 *   M4  shell:open-path 必须校验 scheme + 限制到可信目录
 *   M7  打包配置不得把 .env.local 作为 extraResources
 *   L1  preload 的 e2e 方法必须按 CEREBRO_E2E 条件挂载
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

let fails = 0;
const check = (label, fn) => {
  try { fn(); console.log(`✅ ${label}`); }
  catch (e) { fails += 1; console.log(`❌ ${label}\n   ${e.message}`); }
};

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
const mainSrc = fs.readFileSync(path.resolve("electron/main.ts"), "utf8");
const code = strip(mainSrc);

const handlerBody = (channel, span = 2200) => {
  const marker = `ipcMain.handle("${channel}"`;
  const i = code.indexOf(marker);
  assert.ok(i > 0, `找不到 handler: ${channel}`);
  return code.slice(i, i + span);
};

/* ── M3 preview-bytes ── */
check("★ preview-bytes 外部文件必须经 runtime.readFile 路径守卫", () => {
  const body = handlerBody("cerebro:preview-bytes");
  assert.ok(
    body.includes('readFile", abs)'),
    "外部文件必须调用 runtime.call('readFile', abs) 走路径守卫",
  );
  assert.ok(body.includes("二进制"), "须沿用 doc-preview 的『二进制被拒=路径已放行』判据");
  assert.ok(
    !/userOpened\s*=\s*[^;]*existsSync/.test(body),
    "不得再以『文件存在』作为外部文件放行依据",
  );
});

/* ── M4 shell:open-path ── */
check("★ open-path 必须限制 scheme，http(s) 走 openExternal", () => {
  const body = handlerBody("shell:open-path", 1800);
  assert.ok(body.includes("openExternal(raw)"), "http(s) 应交给 openExternal");
  assert.ok(
    body.includes("test(raw)) return"),
    "必须拒绝非 http(s) 的任意 scheme（file:/javascript:/data:）",
  );
});

check("★ open-path 必须限制到工作区/userData/已登记外部文件", () => {
  const body = handlerBody("shell:open-path", 1800);
  assert.ok(body.includes('getPath("userData")'), "须允许 userData 目录");
  assert.ok(body.includes("runtime?.workspace"), "须允许会话工作区");
  assert.ok(body.includes('readFile", abs)'), "外部文件须经 readFile 判据放行");
  assert.ok(!body.includes("openPath(target)"), "不得把渲染层原值直接交给 openPath");
});

/* ── M1 高危 IPC 来源校验 ── */
check("★ 高危 IPC 必须有本应用窗口来源校验", () => {
  assert.ok(
    code.includes("function isAppWindowSender("),
    "main.ts 应有 isAppWindowSender 守卫",
  );
  for (const ch of ["cerebro:approve", "cerebro:shell", "cerebro:bg-start", "cerebro:secrets:set", "cerebro:settings:save", "cerebro:mcp:install", "cerebro:skill:install"]) {
    const body = handlerBody(ch, 700);
    assert.ok(
      body.includes("isAppWindowSender(e)"),
      `${ch} 必须校验调用来源是本应用窗口`,
    );
  }
});

/* ── M7 打包配置 ── */
check("★ .env.local 不得作为 extraResources 打进产物", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  const extra = JSON.stringify(pkg.build?.extraResources ?? []);
  assert.ok(
    !extra.includes(".env.local"),
    "build.extraResources 含 .env.local：会随 dmg 分发出去",
  );
});

/* ── M6 审批卡执行时明示隔离状态（本轮补修） ── */
check("★ 命令审批卡必须明示当前沙箱隔离状态（裸跑/沙箱）", () => {
  const app = strip(fs.readFileSync(path.resolve("src/Approval.tsx"), "utf8"));
  // 只对命令类工具探测（文件审批不显示，避免噪音）
  assert.ok(
    /isCommand\s*=\s*\/\^\(bash\|shell\|powershell\|exec\)\$/i.test(app) || app.includes('"bash|shell|powershell|exec"'),
    "必须有命令类工具判定，避免文件审批也显示隔离状态",
  );
  // 探测来自主进程实时配置
  assert.ok(app.includes("sandboxProbe"), "审批卡必须调 sandboxProbe 拿实时隔离配置");
  // 裸跑与沙箱两种状态都要区分显示
  assert.ok(
    app.includes('mode === "off"') && app.includes("approval-isolation"),
    "必须区分显示宿主裸跑与沙箱隔离，不能只显示一种",
  );
  assert.ok(app.includes("宿主裸跑"), "裸跑态必须有明确警示文案");
});

/* ── S1 项目级扩展 RCE（第二次专项审计） ── */
check("★ 所有 DefaultResourceLoader 必须 noExtensions 根治磁盘扩展 RCE", () => {
  const rt = strip(fs.readFileSync(path.resolve("electron/pi-runtime.ts"), "utf8"));
  const loaders = (rt.match(/new DefaultResourceLoader\(/g) ?? []).length;
  const noExt = (rt.match(/noExtensions:\s*true/g) ?? []).length;
  const overrides = (rt.match(/extensionsOverride:/g) ?? []).length;
  assert.ok(loaders >= 2, `应有主会话与 worker 两处 loader，实际 ${loaders}`);
  /**
   * 根治靠 noExtensions:true（实测：默认配置会执行磁盘扩展顶层代码，
   * noExtensions 不执行且 inline 仍加载）。extensionsOverride 是加载后过滤，
   * 挡不住 jiti.import 的顶层副作用，只作纵深防御，不能替代 noExtensions。
   */
  assert.ok(
    noExt >= loaders,
    `每处 loader 都要有 noExtensions:true 从源头断链，实际 loader=${loaders} noExt=${noExt}`,
  );
  assert.ok(
    overrides >= loaders,
    `每处 loader 还要有 extensionsOverride 纵深防御，实际 override=${overrides}`,
  );
  assert.ok(
    rt.includes('startsWith("<inline:")') && rt.includes('startsWith("builtin:")'),
    "override 判据必须 fail-closed：只放行 synthetic path（inline/builtin）",
  );
});

/* ── L1 preload e2e 后门按环境挂载 ── */
check("★ preload 的 e2e 方法必须按 CEREBRO_E2E 条件挂载", () => {
  const pre = strip(fs.readFileSync(path.resolve("electron/preload.ts"), "utf8"));
  const e2e = (pre.match(/e2e[A-Z]\w*:/g) ?? []).length;
  assert.ok(e2e > 0, "preload 里应存在 e2e 方法（否则本断言无意义）");
  assert.ok(
    pre.includes("CEREBRO_E2E"),
    "preload 必须按 CEREBRO_E2E 条件挂载 e2e 方法，不能无条件暴露",
  );
});

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
