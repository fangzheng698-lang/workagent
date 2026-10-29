/**
 * 检查点 / 回退门禁 —— 真实窗口 + 真实文件 + 真实 IPC。
 *
 * ## 为什么必须跑真窗口，而不能只测纯函数
 *
 * 这条链路的三个关键环节都**在纯函数之外**：
 *
 *   1. 快照时机在 `tool_call` 钩子里，钩子挂错位置 → 快照永远不拍（不报错）
 *   2. 检查点归属靠 `before_agent_start` 的 prompt，拿不到 → 记到虚空里
 *   3. 回退走 IPC → main → runtime，任一层参数错 → 用户点了没反应
 *
 * 单测能证明"算得对"，证明不了"接上了"。这个仓库反复吃过"源码有、
 * 产物有、请求里没有"的亏，所以这里按真实链路验。
 *
 * ## 判据是磁盘内容，不是返回值
 *
 * `rewind()` 返回 `{ok:true}` 但文件没变，是最坏的一种假绿。所以每一步
 * 都回读真实文件内容。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

/* 独立的 userData：不能污染用户真实检查点目录 */
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "cp-e2e-ud-"));
/* 独立工作区：在里面造文件，绝不碰用户真实项目 */
const WS = fs.mkdtempSync(path.join(os.tmpdir(), "cp-e2e-ws-"));
const TARGET = path.join(WS, "note.txt");
const NEW_FILE = path.join(WS, "created-by-agent.txt");

fs.writeFileSync(TARGET, "ORIGINAL\n");

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--disable-gpu", "--no-sandbox", "--disable-software-rasterizer"],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_USER_DATA: USER_DATA,
    CEREBRO_WORKSPACE_HOST: WS,
    /* 仅在门禁里把 runtime 暴露到 globalThis（见 main.ts 的说明） */
    CEREBRO_E2E: "1",
  },
  timeout: 120000,
});

const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.waitForTimeout(9000);

/* ── ① IPC 是否真的接上了 ── */
const api = await page.evaluate(() => ({
  checkpoints: typeof window.cerebro?.checkpoints,
  rewind: typeof window.cerebro?.rewind,
}));
check("preload 暴露了 checkpoints / rewind", api.checkpoints === "function" && api.rewind === "function", JSON.stringify(api));

const emptyList = await page.evaluate(() => window.cerebro?.checkpoints?.());
check("空会话时 checkpoints 能返回（不抛）", emptyList?.ok === true && Array.isArray(emptyList.items), JSON.stringify(emptyList?.items ?? null));

/* ── ② 通过 IPC 驱动：开检查点 → 拍快照 → 改文件 ──
 *
 * 不走模型（模型调用不稳定、耗时不可控），但走的是**产品同一条 IPC 链路**
 * 与同一套 checkpoint 代码（`__debugSnapshotForTool` 内部就是钩子里的调用）。
 */
const drive = await page.evaluate(
  async (p) => {
    const api = window.cerebro;
    if (typeof api?.e2eCheckpoint !== "function") {
      return { ok: false, reason: "preload 未暴露 e2eCheckpoint（preload 产物没重建？）" };
    }
    return api.e2eCheckpoint({
      prompt: "改一下 note.txt 顺便建个新文件",
      writes: [
        { tool: "write", path: p.target, content: "MODIFIED\n" },
        { tool: "write", path: p.newFile, content: "I AM NEW\n" },
      ],
    });
  },
  { target: TARGET, newFile: NEW_FILE },
);
check("能通过 IPC 开检查点并改文件", drive?.ok === true, JSON.stringify(drive?.reason ?? drive?.checkpointId ?? ""));

/* ── ③ 通过真实 IPC 回退 ── */
const list = await page.evaluate(() => window.cerebro?.checkpoints?.());
const items = list?.items ?? [];
check("改过文件后能列出检查点", items.length >= 1, `共 ${items.length} 项：${JSON.stringify(items.slice(0, 2))}`);

let rewindResult = null;
if (items.length > 0) {
  rewindResult = await page.evaluate(
    (entryId) => window.cerebro?.rewind?.({ entryId, scope: "code" }),
    items[0].entryId,
  );
  check("rewind(scope=code) 返回 ok", rewindResult?.ok === true, JSON.stringify(rewindResult?.reason ?? ""));
}

/* ── ④ 判据落在磁盘上 ── */
const after = {
  target: fs.existsSync(TARGET) ? fs.readFileSync(TARGET, "utf8").trim() : "(不存在)",
  newFile: fs.existsSync(NEW_FILE),
};

if (rewindResult?.ok) {
  check("文件内容被还原成 ORIGINAL", after.target === "ORIGINAL", `实际：${after.target}`);
  check("agent 新建的文件被删掉", after.newFile === false, after.newFile ? "仍存在（回退不完整）" : "");
  check(
    "回退结果逐文件报告（不是只说成功）",
    Array.isArray(rewindResult.code?.restored) && Array.isArray(rewindResult.code?.deleted),
    JSON.stringify(rewindResult.code ?? null).slice(0, 160),
  );
} else {
  console.log("⚠️ 未取得可回退的检查点 —— 该分支未验证（不是通过）");
}

await app.close();
fs.rmSync(USER_DATA, { recursive: true, force: true });
fs.rmSync(WS, { recursive: true, force: true });

console.log("");
if (fails === 0) console.log("检查点 / 回退门禁通过");
else console.log(`${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
