#!/usr/bin/env node
/**
 * 会话级模型热切换 retire 语义门禁（对齐 pi ≥1.11 #11692）。
 *
 * pi 1.11 给 ModelRuntime 加了 dispose()：退役 = 停目录刷新与 auth 解析、
 * 等在途凭据写完 —— OAuth 轮换中已开始的 refresh token 请求会被写完而不是丢。
 * Cortex 的对齐点：
 *   1. PiRuntime.dispose() 必须退役 modelRuntimeRef（不能只拆 session）；
 *   2. start() 重入换目录时，旧 runtime 必须先退役再换引用；
 *   3. 宿主进程收到 SIGTERM（主进程 rt.kill()）必须先优雅退役再退出；
 *   4. worker 与主会话共享同一 runtime（factory 复用语义）—— worker 的
 *      dispose 绝不能碰 modelRuntimeRef，退役只归 PiRuntime.dispose()；
 *   5. 宿主侧所有 teardown 保持 await（等凭据写完，不抢 process.exit）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

let failed = 0;
const check = (name, ok, why) => {
  console.log(`${ok ? "✅" : "❌"} ${name}${ok || !why ? "" : ` —— ${why}`}`);
  if (!ok) failed++;
};

/* ── ① PiRuntime.dispose() 退役 ModelRuntime ── */
{
  const rt = strip(readFileSync(join(root, "electron/pi-runtime.ts"), "utf8"));
  // 类方法本体：从 "  dispose()" 起截一段足够覆盖整个方法的窗口
  const m = rt.match(/\n  (?:async )?dispose\(\)[:\s\S]{0,900}?\n  \}/);
  check("PiRuntime.dispose() 方法存在", m !== null);
  if (m) {
    const body = m[0];
    check("dispose 是 async（能等在途凭据写完）", /async dispose\(\)/.test(body));
    check("dispose 退役 modelRuntimeRef（置 null 后调用 .dispose()）",
      body.includes("this.modelRuntimeRef = null") && /mr\s*&&|mr\?\.dispose|await mr/.test(body),
      "找不到对 modelRuntimeRef 的退役调用");
    check("pinnedModelRef 一并清空（防退役实例被复用）",
      body.includes("this.pinnedModelRef = null"));
    check("退役调用有 catch 兜底（无在途写/已退役不炸 teardown）",
      /catch\s*(\(\)\s*=>\s*\{[^}]*\}|\{)/.test(body));
    check("退役等待有界（mr.dispose 被 race 包住，防网络黑洞里的 OAuth 轮换挂死 await 方）",
      /Promise\.race\(\s*\[\s*mr\?\.dispose\(\)/.test(body) && /setTimeout/.test(body));
  }

  /* ── ② start() 重入换目录：旧 runtime 先退役 ── */
  const assignIdx = rt.indexOf("this.modelRuntimeRef = modelRuntime ?? null");
  check("start() 里 modelRuntimeRef 赋值点存在", assignIdx > 0);
  if (assignIdx > 0) {
    const before = rt.slice(Math.max(0, assignIdx - 600), assignIdx);
    check("赋值前有重入退役守卫（旧 ref 存在且不同 → dispose）",
      /this\.modelRuntimeRef\s*&&\s*this\.modelRuntimeRef\s*!==\s*modelRuntime/.test(before) &&
      /\.dispose\(\)/.test(before),
      "重入重建会泄漏旧 ModelRuntime（目录刷新/auth 解析不停）");
  }
}

/* ── ③ 宿主进程 SIGTERM 优雅退役 ── */
{
  const sh = strip(readFileSync(join(root, "electron/session-host.ts"), "utf8"));
  const sigIdx = sh.indexOf('process.on("SIGTERM"');
  check("宿主注册了 SIGTERM 处理（proc.kill() 是 SIGTERM，默认处理不会给退役窗口）",
    sigIdx > 0);
  if (sigIdx > 0) {
    const body = sh.slice(sigIdx, sigIdx + 1000);
    check("SIGTERM 走统一的并行退役实现（disposeAllSessions，dispose/SIGTERM 语义同源）",
      /disposeAllSessions\(sessions\)/.test(body));
    check("退役等待有上限（超时照样退出，kill 不能被挂住的凭据拖死）",
      /race|setTimeout/.test(body));
    check("最终退出进程", /process\.exit/.test(body));
  }
  /* ── ⑤ 宿主侧 teardown 保持 await（不抢 process.exit）── */
  const awaited = (sh.match(/await\s+\w+\.runtime\.dispose\(\)/g) ?? []).length;
  check(`session-host 的 runtime.dispose() 全部 await（实测 ${awaited} 处）`, awaited >= 3);
  /* dispose 消息处理里退役之后再 exit */
  const dIdx = sh.indexOf('case "dispose"');
  const exitIdx = sh.indexOf("process.exit(0)", dIdx);
  const seg = sh.slice(dIdx, exitIdx);
  check('"{t:"dispose"}" 关应用路径退役全部后才 exit(0)',
    dIdx > 0 && exitIdx > dIdx && /disposeAllSessions\(sessions\)/.test(seg));

  /* ── ③b 退役核心 host-retire.ts（单测覆盖行为，这里钉实现形态）── */
  const hr = strip(readFileSync(join(root, "electron/host-retire.ts"), "utf8"));
  check("退役核心：Promise.all 并行（wall ≈ 最慢一条，不是求和）",
    hr.includes("export async function disposeAllSessions") && /Promise\.all/.test(hr));
  check("退役核心：逐条 try/catch（单条凭据写挂了不毁整批）",
    /try\s*\{/.test(hr) && /catch\s*\{[^}]*failed\+\+/.test(hr));
  check("退役核心：占位自守（runtime 缺失用可选链，init 窗口不炸）",
    /live\.runtime\?\.dispose\?\.\(\)/.test(hr));
  check("退役核心：返回 failed 计数（主进程诊断要知道没退干净几条）",
    /failed\s*:\s*\d|failed,/.test(hr) || /failed\s*\}/.test(hr));
}

/* ── ④ worker 共享 runtime 不退役 ── */
{
  const raw = readFileSync(join(root, "electron/pi-runtime.ts"), "utf8");
  // worker 工厂返回的 dispose：只拆自己的 session，绝不能碰 modelRuntimeRef
  let workerIdx = -1;
  for (let from = 0; ; ) {
    const i = raw.indexOf("async dispose() {", from);
    if (i < 0) break;
    if (raw.slice(i, i + 400).includes("unsub")) { workerIdx = i; break; }
    from = i + 1;
  }
  check("worker 工厂的 dispose 存在", workerIdx > 0);
  if (workerIdx > 0) {
    const body = strip(raw.slice(workerIdx, workerIdx + 400));
    check("worker dispose 不触 modelRuntimeRef（共享 factory 语义：退役不归 worker）",
      !body.includes("modelRuntimeRef"));
    check("worker dispose 只释放自己的 session", /session\.dispose\(\)/.test(body));
  }
}

/* ── ⑥ 编译产物一致性 ── */
{
  const built = join(root, "dist-electron/pi-runtime.js");
  let ok = true, why = "";
  try {
    const t = readFileSync(built, "utf8");
    ok = /dispose/.test(t) && t.includes("modelRuntimeRef");
    why = "dist-electron 过期，跑 npx tsc -b --force";
  } catch { ok = false; why = "dist-electron/pi-runtime.js 不存在"; }
  check("编译产物已包含 retire 逻辑", ok, why);
}

/* ── ⑦ 关应用退出协议（before-quit 主动 dispose） ── */
{
  const px = strip(readFileSync(join(root, "electron/runtime-proxy.ts"), "utf8"));
  check("RuntimeLike 暴露 disposeHost（宿主级消息，不走 seq/pending）",
    px.includes("disposeHost(): void;") && /postMessage\(\{\s*t:\s*"dispose"\s*\}\)/.test(px));
  const dHostIdx = px.indexOf("disposeHost() {");
  const impl = px.slice(dHostIdx, px.indexOf("kill()", dHostIdx));
  check("disposeHost 不置 exited（宿主自退由 exit 事件收敛，避免双重置态）",
    impl.length > 0 && !impl.includes("exited = true"));

  const mn = strip(readFileSync(join(root, "electron/main.ts"), "utf8"));
  const qIdx = mn.indexOf('app.on("before-quit"');
  check("main.ts 注册了 before-quit 退出协议", qIdx > 0);
  if (qIdx > 0) {
    const seg = mn.slice(qIdx, qIdx + 1200);
    check("对全部存活宿主（sessionHosts/parked/runtime）发 disposeHost",
      /sessionHosts\.values\(\)/.test(seg) && /parked\.values\(\)/.test(seg) && /disposeHost\(\)/.test(seg));
    check("有宽限期 preventDefault + 二次 quit（1.5s 内没退交给 SIGTERM 兜底）",
      /preventDefault/.test(seg) && /setTimeout/.test(seg) && /app\.quit\(\)/.test(seg));
    check("重入守卫（quitGraceArmed，防 preventDefault 递归）", /quitGraceArmed/.test(seg));
  }

  const sh = strip(readFileSync(join(root, "electron/session-host.ts"), "utf8"));
  const dIdx2 = sh.indexOf('case "dispose"');
  const dSeg = sh.slice(dIdx2, dIdx2 + 700);
  check("宿主 dispose 走统一并行退役实现（串行 N 条会话会把自退时间乘倍）",
    dIdx2 > 0 && /disposeAllSessions\(sessions\)/.test(dSeg));
}

console.log(failed === 0 ? "\n会话级热切换 retire 门禁通过" : `\n${failed} 项未通过`);
process.exit(failed === 0 ? 0 : 1);
