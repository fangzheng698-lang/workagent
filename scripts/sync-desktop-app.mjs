#!/usr/bin/env node
/**
 * 把仓库构建产物同步进桌面「聆析 App.app」（开发版，加载 Resources/app 目录）。
 *
 * 为什么需要它：
 *   桌面这个 .app 不是 electron-builder 打的包，而是把整个仓库目录当作
 *   Resources/app 直接跑（没有 app.asar）。所以 `npm run build` 只更新
 *   仓库的 dist2 / dist-electron，App 里仍是旧代码 —— 表现就是"改完点开
 *   没变化"。本脚本负责把两份产物拷过去。
 *
 * 为什么不用 /Applications 的正式版：
 *   正式版代码封在 134MB app.asar 里，重打/替换在本机沙箱会被 file-delete
 *   与大批量写入策略拦截。开发期统一用桌面版，交付时再手动 `npm run pack:app`。
 *
 * 用法：
 *   node scripts/sync-desktop-app.mjs            # 同步（会先退出正在运行的 App）
 *   node scripts/sync-desktop-app.mjs --check    # 只比对，不写入
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = process.env.CORTEX_DESKTOP_APP
  || path.join(os.homedir(), "Desktop", "聆析 App.app");
const APP_ROOT = path.join(APP, "Contents", "Resources", "app");
const CHECK_ONLY = process.argv.includes("--check");

/** 必须与 App 内 Resources/app 同名的产物目录。 */
const DIRS = ["dist2", "dist-electron"];

const die = (msg) => {
  console.error(`❌ ${msg}`);
  process.exit(1);
};

if (!fs.existsSync(APP_ROOT)) {
  die(`找不到桌面 App 的 Resources/app：${APP_ROOT}\n   可用 CORTEX_DESKTOP_APP 指定 .app 路径`);
}

const repoIndex = path.join(REPO, "dist2", "index.html");
if (!fs.existsSync(repoIndex)) die("仓库 dist2 不存在，先跑 npm run build（或 build:ui）");

/** 递归列文件，返回相对路径 -> {size, mtimeMs} */
const snapshot = (dir) => {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs)) {
      const a = path.join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.statSync(a);
      if (st.isDirectory()) walk(a, r);
      else out.set(r, { size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  walk(dir, "");
  return out;
};

const diffDir = (name) => {
  const src = snapshot(path.join(REPO, name));
  const dst = snapshot(path.join(APP_ROOT, name));
  const missing = [...src.keys()].filter((k) => !dst.has(k));
  /*
   * 大小相同不等于内容相同。vite 产物经常体积不变、内容已换，
   * 只比 size 会把新界面留在仓库里，桌面 App 仍跑旧代码。
   */
  const stale = [...src.keys()].filter((k) => {
    if (!dst.has(k)) return false;
    if (dst.get(k).size !== src.get(k).size) return true;
    const a = fs.readFileSync(path.join(REPO, name, k));
    const b = fs.readFileSync(path.join(APP_ROOT, name, k));
    return !a.equals(b);
  });
  const extra = [...dst.keys()].filter((k) => !src.has(k));
  return { name, srcCount: src.size, dstCount: dst.size, missing, stale, extra };
};

const report = DIRS.map(diffDir);
const inSync = report.every((r) => !r.missing.length && !r.stale.length && !r.extra.length);

for (const r of report) {
  const tag = !r.missing.length && !r.stale.length && !r.extra.length ? "一致" : "有差异";
  console.log(`${r.name}: ${tag}（仓库 ${r.srcCount} 个文件 / App ${r.dstCount} 个）`);
  if (r.missing.length) console.log(`  缺 ${r.missing.length}: ${r.missing.slice(0, 3).join(", ")}${r.missing.length > 3 ? " …" : ""}`);
  if (r.stale.length) console.log(`  旧 ${r.stale.length}: ${r.stale.slice(0, 3).join(", ")}${r.stale.length > 3 ? " …" : ""}`);
  if (r.extra.length) console.log(`  多 ${r.extra.length}: ${r.extra.slice(0, 3).join(", ")}${r.extra.length > 3 ? " …" : ""}`);
}

if (CHECK_ONLY) process.exit(inSync ? 0 : 1);
if (inSync) {
  console.log("✅ 已是最新，无需同步");
  process.exit(0);
}

/* 运行中替换文件会留下半加载状态，先让它退出。 */
const quit = () => {
  const r = spawnSync("pgrep", ["-f", `${APP}/Contents/MacOS/Electron`], { encoding: "utf8" });
  if (r.status !== 0) return false;
  spawnSync("pkill", ["-f", `${APP}/Contents/MacOS/Electron`]);
  return true;
};
const wasRunning = quit();
if (wasRunning) {
  console.log("· 已退出运行中的 App");
  /* 等进程真正退出，避免文件仍被占用。 */
  for (let i = 0; i < 20; i++) {
    const alive = spawnSync("pgrep", ["-f", `${APP}/Contents/MacOS/Electron`]).status === 0;
    if (!alive) break;
    execFileSync("sleep", ["0.3"]);
  }
}

for (const name of DIRS) {
  const src = path.join(REPO, name);
  const dst = path.join(APP_ROOT, name);
  if (!fs.existsSync(src)) {
    console.log(`· 跳过 ${name}（仓库里没有）`);
    continue;
  }
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
  console.log(`· 已同步 ${name}`);
}

/* 同步后复核：直接看 App 里 index.html 引用的 chunk 是否真的存在。 */
const html = fs.readFileSync(path.join(APP_ROOT, "dist2", "index.html"), "utf8");
const refs = [...html.matchAll(/(?:\.\/)?(assets\/[^"']+)/g)].map((m) => m[1]);
const broken = refs.filter((r) => !fs.existsSync(path.join(APP_ROOT, "dist2", r)));
if (broken.length) die(`App 内 index.html 引用了不存在的资源：${broken.join(", ")}`);

console.log(`✅ 同步完成，index.html 引用 ${refs.length} 个资源全部就位`);

if (wasRunning) {
  spawnSync("open", [APP]);
  console.log("· 已重新打开 App");
}
