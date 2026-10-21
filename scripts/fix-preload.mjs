/**
 * 把编译出的 preload.js 改名为 preload.cjs。
 *
 * ## 为什么必须改名
 *
 * package.json 是 `type: module`（Pi SDK 是纯 ESM，主进程必须 ESM），
 * 而 Electron 的 preload 脚本**不支持 ESM**，必须是 CommonJS。
 * 在 `type: module` 下 `.js` 会被当成 ESM 解析 → preload 抛错，
 * 表现为 contextBridge 从未注入、`window.cerebro` 永远 undefined。
 *
 * 这个故障很难从报错里看出来（Electron 只说 preload 加载失败），
 * 所以用构建步骤强制改名，不依赖人记得。
 *
 * ## ⚠️ 曾经的静默失败（2026-10-21 修）
 *
 * 旧逻辑是「`.cjs` 已存在就删掉新 `.js`」，看起来是幂等处理重复产物，
 * 实际后果是：**改了 preload.ts 之后，新编译出的 .js 被丢弃，旧 .cjs 永远留着**。
 * 症状极其隐蔽 —— 类型检查通过、构建通过、窗口正常打开，
 * 只有 `window.cerebro` 少了新方法，UI 上表现为"某块永远没数据"。
 *
 * 正确语义：`.js` 是本次编译的**新产物**，必须覆盖 `.cjs`。
 * 只有当两者内容完全一致时才可以跳过（保留 mtime，避免无意义重建）。
 */
import * as fs from "node:fs";
import * as path from "node:path";

const dir = path.resolve("dist-electron");
const src = path.join(dir, "preload.js");
const dst = path.join(dir, "preload.cjs");

if (!fs.existsSync(src)) {
  // tsc -b 增量编译且源码未变时不会重新产出 .js，此时 .cjs 就是最新，正常。
  if (fs.existsSync(dst)) {
    console.log("preload.cjs 已就位（源码未变更，无新产物）");
    process.exit(0);
  }
  const anyJs = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".js")) : [];
  if (anyJs.length === 0) {
    console.error("dist-electron 没有任何 .js —— 编译没有产出，请先跑 tsc -b");
    process.exit(1);
  }
  console.error("dist-electron 有产物但没有 preload —— 检查 tsconfig.preload.json");
  process.exit(1);
}

const next = fs.readFileSync(src);
const prev = fs.existsSync(dst) ? fs.readFileSync(dst) : null;

if (prev && prev.equals(next)) {
  fs.unlinkSync(src);
  console.log("preload.cjs 已是最新（内容一致），清理重复 .js");
} else {
  fs.writeFileSync(dst, next);
  fs.unlinkSync(src);
  console.log(prev ? "preload.js → preload.cjs（已更新为本次编译产物）" : "preload.js → preload.cjs");
}
