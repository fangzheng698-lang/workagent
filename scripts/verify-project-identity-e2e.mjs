/**
 * 真窗口端到端：项目身份必须真的进 system prompt。
 *
 * 纯逻辑门禁只能证明 `projectIdentityPrompt()` 输出正确；这条 E2E 证明
 * preload → IPC → PiRuntime → before_agent_start → journal 整条链真的接上，
 * 且 journal 里那块的哈希与纯逻辑输出**逐字节一致**。
 *
 * 用独立 userData / workspace，不碰用户正在跑的 App；网关不可达，不发真实模型请求。
 */
import { _electron as electron } from "playwright";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const RUN_ID = `proj-id-${Date.now()}`;
const wsRoot = path.join(os.tmpdir(), `cortex-${RUN_ID}-ws`);
const userData = path.join(os.tmpdir(), `cortex-${RUN_ID}-ud`);
const linkedDir = path.join(os.tmpdir(), `cortex-${RUN_ID}-code`);
fs.mkdirSync(wsRoot, { recursive: true });
fs.mkdirSync(userData, { recursive: true });
fs.mkdirSync(linkedDir, { recursive: true });

const { projectIdentityOf, projectIdentityPrompt } = await import(
  pathToFileURL(path.resolve("dist-electron/core/project-model.js")).href
);

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const app = await electron.launch({
  executablePath: path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  args: [
    path.resolve("."), "--enable-logging", "--disable-gpu", "--disable-software-rasterizer",
    "--disable-dev-shm-usage", "--no-sandbox",
  ],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "local",
    CEREBRO_CONVERSATION_ID: RUN_ID,
    CEREBRO_USER_DATA: userData,
    CEREBRO_WORKSPACE_HOST: wsRoot,
    CEREBRO_LLM_BASE_URL: "http://127.0.0.1:9/v1",
    CEREBRO_LLM_API_KEY: "e2e-invalid-key",
    CEREBRO_LLM_MODEL: "e2e-no-model",
    CEREBRO_LLM_PROVIDER_ID: "e2e",
  },
  timeout: 150_000,
});

try {
  const win = await app.firstWindow({ timeout: 60_000 });
  await win.waitForLoadState("domcontentloaded");
  await win.waitForFunction(() => typeof window.cerebro?.createProject === "function", null, { timeout: 30_000 });

  /* projects/create 这类 IPC 走 runtime 代理，必须先起一条租户级会话。 */
  const boot = await win.evaluate(
    (cid) => window.cerebro.start({ conversationId: cid, trust: "partial" }),
    RUN_ID,
  );
  check("引导 runtime 启动", boot?.ok === true, boot?.error ?? "");
  if (!boot?.ok) throw new Error("boot runtime 失败");

  const created = await win.evaluate(
    (dir) => window.cerebro.createProject({ name: "E2E蜜罐", linkedDirs: [dir] }),
    linkedDir,
  );
  check("真窗口创建项目成功", created?.ok === true && Boolean(created.project?.id), JSON.stringify(created).slice(0, 200));
  if (!created?.ok) throw new Error("createProject 失败");

  const project = created.project;
  const identity = projectIdentityOf(project, wsRoot);
  const expectedPrompt = projectIdentityPrompt(identity);
  const expectedHash = createHash("sha256").update(expectedPrompt).digest("hex").slice(0, 16);

  const memPath = path.join(wsRoot, project.root, "MEMORY.md");
  check("★ 建项目即写项目记忆骨架", fs.existsSync(memPath));
  if (fs.existsSync(memPath)) {
    const md = fs.readFileSync(memPath, "utf8");
    check("项目记忆含项目名与关联目录", md.includes("E2E蜜罐") && md.includes(linkedDir));
  }

  const conv = await win.evaluate((pid) => window.cerebro.newProjectConversation(pid), project.id);
  check("项目内新建会话成功", Boolean(conv?.conversationId), JSON.stringify(conv).slice(0, 200));
  if (!conv?.conversationId) throw new Error("newProjectConversation 失败");

  const started = await win.evaluate(
    ({ conversationId, projectId }) => window.cerebro.start({ conversationId, projectId, trust: "partial" }),
    { conversationId: conv.conversationId, projectId: project.id },
  );
  check("项目内会话 Pi Runtime 启动", started?.ok === true, started?.error ?? "");
  if (!started?.ok) throw new Error("start 失败");

  try {
    await win.evaluate((cid) => window.cerebro.prompt("项目身份探针", cid), conv.conversationId);
  } catch {
    /* 网关不可达，prompt 必然失败；before_agent_start 在此之前已经跑过 */
  }

  const journalPath = path.join(wsRoot, project.root, "_conversations", conv.conversationId, ".cerebro", "journal.jsonl");
  let records = [];
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(journalPath)) {
      records = fs.readFileSync(journalPath, "utf8")
        .split("\n").filter(Boolean).map((l) => JSON.parse(l));
      if (records.some((r) => (r.blocks ?? []).some((b) => b.name === "project-identity"))) break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  const block = records.flatMap((r) => r.blocks ?? []).find((b) => b.name === "project-identity");
  check("★ 真窗口 journal 出现 project-identity 块", Boolean(block), JSON.stringify(block ?? {}));
  check("注入块非空", (block?.bytes ?? 0) > 100, `bytes=${block?.bytes}`);
  check("★ journal 哈希与纯逻辑生成的系统提示逐字节一致", block?.hash === expectedHash, `expected=${expectedHash} actual=${block?.hash}`);
} finally {
  await app.close();
}

process.exit(fails ? 1 : 0);
