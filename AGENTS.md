# AGENTS.md — Cortex 开发须知（给 AI 编程智能体）

> 本文件是 AI 智能体（含**多会话并行**）在 Cortex 仓库工作的**强制须知**。
> 违反其中的「构建产物 / 提交卫生」规则，会静默破坏其他会话的工作，或让门禁失真且无报错。
> 决策背后的理由见 `docs/adr/`；项目进度见 `docs/project/BOARD.md`。

## 1. 这是什么

Cortex = **Pi agent 做底座 + Cerebro 治理层叠加**的桌面客户端（Electron + React + TypeScript）。

| 层 | 位置 | 职责 |
|---|---|---|
| 渲染层 | `src/` | React，发自然语言 prompt，收已归一化事件。看不到 SDK/fs。 |
| 主进程 | `electron/` | Node，持审批 + 路径守卫 + 浏览器单例；经 `runtime-proxy.ts` 代理会话。 |
| 会话宿主 | `electron/session-host.ts` | 整份应用一个 utilityProcess，里面按会话挂多条 PiRuntime（ADR-0018，修订 0017）。改 SDK/工具/worker 相关代码都在这层生效。 |
| 验证脚本 | `scripts/*.mjs` | Node，零测试框架，自己 `assert`。 |
| 文档 | `docs/` | 架构、差距分析、ADR、看板。 |

完整架构与「七个实测硬约束」见 **`docs/architecture.md`（必读）**。

## 2. 三条不可让渡的边界

1. **SDK 只在主进程**：Pi AgentSession 是 Node-only（fs / 子进程 / shell / 凭据）。放进 Renderer 等于打开 `nodeIntegration`，隔离假设全部失效。Renderer 只经 `electron/preload.ts` 编译出的 `window.cerebro` 窄桥通信。
2. **preload 必须是 CJS**：`package.json` 是 `type: module`（SDK 纯 ESM），但 preload 只支持 CommonJS。构建后 `scripts/fix-preload.mjs` 把 `preload.js` 改名为 `preload.cjs`。**漏跑这步 = 窗口能开、但 bridge 停在上一个版本**（最隐蔽的静默失效，2026-10-21 踩过）。
3. **Electron ≥ 37 / 内置 Node ≥ 22.19**：Pi SDK 用 `node:fs` 的 `globSync`（Node 22+）。低版本启动即 `SyntaxError`。本机若带 `ELECTRON_RUN_AS_NODE=1` 会让 Electron 退化成纯 Node（窗口不创建）—— **所有启动命令必须 `env -u ELECTRON_RUN_AS_NODE`**。

## 3. 构建与产物

- UI 构建：`node scripts/build-ui.mjs` → 产物在 **`dist2/`**（不是 `dist/`）。
- 完整构建：`npm run build` = `tsc -b` + `fix-preload` + `build-ui`。
- 类型检查：`npx tsc -b --pretty`（app + electron + preload 三个 tsconfig）。可能被沙箱 SIGTERM，超时重试即可，**非代码错**。
- ⚠️ **构建「失败」大多是良性的**：沙箱拦截清 `.vite-temp` 的 unlink，结尾报 Security Center 拦截，但产物已就位。
  判据：`ls -la dist2/assets/` 看时间戳，或 `grep` 新代码是否进 bundle。**不要信任退出码。**

## 4. 验证门禁（门禁即契约）

每个功能配一个独立 `scripts/verify-<feature>.mjs`。详见 ADR-0003。要点：

- **纯逻辑模块**：用 `esbuild` 把 TS 打包成临时 `.mjs` 后 `import` 真跑（见 `verify-density.mjs`）。
- **源码级接线断言必须先 `stripComments` 再正则匹配** —— 注释 / 字符串里的同名符号会让断言**恒真**（已踩坑）。
- **重型门禁**（起真实 Electron 窗口）：`verify-ui` / `verify-modes` / `verify-plus-menu` / `electron-e2e`。**必须串行跑**，并发会抢 Electron 实例导致 SIGTERM。
- 一键全门禁：`npm run gate`（串联 ~50+ 个 verify）。分段用 `bash verify.sh [type|unit|runtime|ui|e2e|pack]`。

## 5. 提交卫生（多会话并行 —— 最高优先级）

本机常有多会话同时改同一仓库。**这是本仓库最痛的纪律**（见 ADR-0004）：

- ❌ 绝不 `git add -A` / `git add .`，也不要 `git add -p` 后一路全 `y`。
- ✅ **只 add 自己改的文件**。提交前 `git diff <file>` 逐文件核对归属，陌生改动一律不碰。
- **共享文件**要特别小心：`src/styles.css`、`src/pages/ChatPage.tsx`、`scripts/verify-turn.mjs` 等常被多会话同时改。若只改了其中一档，用 `git add -p` **只暂存自己的 hunk**（`n`/`y`/`n`），其余他人未提交改动保持未暂存、不误带入。
- 提交信息只描述自己的改动；不要顺手把他人未提交改动一起提交。
- **不主动 push 到远端**（除非用户明确要求）。本仓库只推 `codeup`，不推 `github`（用户长期约定）。
- 提交后 `git log --oneline -1` 核验 HEAD 只含自己的文件。

## 6. 代码放哪

- 渲染层纯逻辑：`src/*.ts`（可被 Renderer import）。
- 主进程代码：`electron/**`（注意 `tsconfig.electron.json` 的 `rootDir: "electron"`，**不能从 `src/` import**）。
- 新门禁：`scripts/verify-<feature>.mjs`，并在 `package.json` 的 `verify:*` 或 `gate` 里登记（便于 discover）。

## 7. 门禁写法模板（新增功能必带门禁）

```js
// scripts/verify-<feature>.mjs
import { build } from "esbuild";
import { writeFileSync, rmSync, readFileSync } from "node:fs";
import assert from "node:assert";
import test from "node:test";

const tmp = `/tmp/verify-<feature>-${Date.now()}.mjs`;
await build({
  entryPoints: ["src/<module>.ts"],
  bundle: true, format: "esm", outfile: tmp, logLevel: "silent",
});
const mod = await import(`file://${tmp}?t=${Date.now()}`);
rmSync(tmp, { force: true });

// 源码级接线断言：先剥注释，避免被注释/字符串里的同名符号骗过
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const src = strip(readFileSync("src/<file>.tsx", "utf8"));

await test("关键不变量", async () => {
  assert.equal(mod.someExport(/* ... */), /* ... */);
  assert.ok(/someWiring/.test(src), "源码应接线 someWiring");
});
```

## 8. 常用命令速查

```bash
# 构建
node scripts/build-ui.mjs                 # → dist2/
npm run build                             # tsc + fix-preload + build-ui

# 类型检查
npx tsc -b --pretty

# 门禁（串行）
node scripts/verify-<feature>.mjs          # 单功能门禁
npm run gate                              # 全部串联
bash verify.sh ui                         # UI 结构（playwright 进程内路由）

# 真实窗口端到端（必须 unset ELECTRON_RUN_AS_NODE）
env -u ELECTRON_RUN_AS_NODE CEREBRO_DISABLE_CHROMIUM_SANDBOX=1 \
  CEREBRO_ALLOW_MULTI_INSTANCE=1 npm run electron:start

# 提交（只 add 自己的文件）
git add <我改的文件>; git commit -m "feat(...): ..."
```

## 9. 不要做的事

- 不要为了「让门禁绿」而删掉别人的门禁或改共享文件里不是自己写的那一档。
- 不要在 Renderer 里 `require` / import Pi SDK。
- 不要把 `dist2/` 当 `dist/` —— 构建脚本与打包 `files` 都指向 `dist2`。
- 不要相信构建脚本的退出码（见 §3）。
- 不要并发跑重型 Electron 门禁。
