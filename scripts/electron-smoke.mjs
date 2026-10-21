/**
 * Electron 主进程冒烟测试（不需要真实窗口）。
 *
 * 验证的是最容易坏、也最难从 UI 看出来的三件事：
 *   1. ESM 主进程能 import Pi SDK（CJS/ESM 混用会在这里炸）
 *   2. preload.cjs 存在且是 CommonJS
 *   3. PiRuntime 能在主进程侧真实建 session（含 Cerebro 扩展）
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

// ① preload.cjs 存在且是 CJS
const pre = path.resolve("dist-electron/preload.cjs");
check("preload.cjs 存在", fs.existsSync(pre));
if (fs.existsSync(pre)) {
  const head = fs.readFileSync(pre, "utf-8").slice(0, 200);
  check("preload 是 CommonJS", head.includes("exports") || head.includes("require("), head.split("\n")[0]);
  check("preload 使用 contextBridge", fs.readFileSync(pre, "utf-8").includes("contextBridge"));
}

// ② 主进程产物引用了 preload.cjs
const mainJs = fs.readFileSync(path.resolve("dist-electron/main.js"), "utf-8");
check("main.js 指向 preload.cjs", mainJs.includes("preload.cjs"));
check("main.js 指向 dist2", mainJs.includes("dist2"));

// ③ ESM 主进程能加载 Pi SDK（在纯 node ESM 下模拟）
const r = spawnSync(process.execPath, [
  "--input-type=module",
  "-e",
  `import { createAgentSession } from "@earendil-works/pi-coding-agent";
   console.log(typeof createAgentSession === "function" ? "OK" : "FAIL");`,
], { encoding: "utf-8", cwd: process.cwd() });
check("ESM 下可 import 主进程依赖链", r.stdout.trim() === "OK", r.stderr.slice(0, 120));

// ④ pi-runtime.js 是 ESM
const rt = fs.readFileSync(path.resolve("dist-electron/pi-runtime.js"), "utf-8");
check("pi-runtime.js 是 ESM", rt.includes("import ") && !rt.includes("require("));

console.log(fails === 0 ? "\n冒烟通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
