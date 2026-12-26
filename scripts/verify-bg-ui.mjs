/**
 * 后台任务 UI 门禁（真实窗口）。
 *
 * ## 为什么必须验 UI 而不只验管理器
 *
 * 管理器 11 项门禁已证明"进程能起、能杀、会落盘"。但那个能力用户
 * **看不见** —— 没有胶囊就等于没有这个功能（本项目有过教训：
 * IPC 92 条数据但面板显示 0 步）。
 *
 * 所以这里验三件事：
 *   1. 无任务时**完全不渲染**（常驻空胶囊是噪声）
 *   2. 起任务后胶囊出现且文案正确
 *   3. 点开能看到命令、状态、能取消
 */
import { _electron as electron } from "playwright";
import * as os from "node:os";
import * as path from "node:path";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const run = `bgui-${Date.now()}`;
const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: `bgtask-${Date.now()}`,
    CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
    CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
    /**
     * 隔离 userData 里没有模型凭据，窗口会卡在「连接模型」引导页，
     * ChatPage（胶囊的挂载点）根本不渲染 —— 2026-12-11 假红 11 项的根因。
     * 哪怕是无效凭据也能让主界面挂载起来（本门禁不依赖模型真实回复）。
     */
    CEREBRO_LLM_BASE_URL: "http://127.0.0.1:9/v1",
    CEREBRO_LLM_API_KEY: "e2e-invalid-key",
    CEREBRO_LLM_MODEL: "e2e-no-model",
    CEREBRO_LLM_PROVIDER_ID: "e2e",
  },
  timeout: 120000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");

/** 等 runtime 就绪（快时 3s，慢时 60s+，网关限流时段会拖）。 */
let ready = false;
{
  const rd = Date.now() + 60_000;
  let retried = 0;
  while (Date.now() < rd) {
    ready = await page.evaluate(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      return Boolean(snap?.workspace);
    }).catch(() => false);
    if (ready) break;
    if (retried < 2 && (rd - Date.now()) < 45_000 - retried * 15_000) {
      retried += 1;
      await page.evaluate(() => void window.cerebro?.start?.({})).catch(() => {});
    }
    await page.waitForTimeout(2000);
  }
}
if (!ready) {
  console.log("⏭️  runtime 60s 未就绪 —— 跳过 UI 验证（不假红）");
  await app.close();
  /**
 * 跳过 = 未验证，不能算通过。
 *
 * 这里原本是 process.exit(0)（"不假红"）。后果是：跑批与 CI 会把
 * "窗口没起来、一项都没真验"记成 ✅ PASS，与"全部断言通过"完全无法区分。
 * 这正是本仓库反复出现的假绿。改用 exit 2（与断言失败的 1 区分），
 * 跑批会单独统计为"未验证"，且仍然算不通过。
 */
process.exit(2);
}

/* ── ① 无任务时不渲染胶囊 ── */
const before = await page.evaluate(() => document.querySelectorAll(".bg-tasks").length);
check("没有任务时完全不渲染胶囊（不留空占位）", before === 0, `找到 ${before} 个`);

/* ── ② 起一个真实后台任务 ── */
const started = await page.evaluate(async () => {
  const r = await window.cerebro.bgStart("sh -c 'for i in $(seq 1 300); do echo step-$i; sleep 0.5; done'");
  return r;
});
check("通过 IPC 真的启动了后台任务", started?.ok === true, started?.ok ? started.task?.id : started?.error);

/* 等胶囊出现（轮询） */
let capsule = null;
{
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    capsule = await page.evaluate(() => {
      const el = document.querySelector(".bg-capsule");
      if (!el) return null;
      return {
        text: (el.innerText || "").replace(/\n/g, " ").trim(),
        live: el.classList.contains("live"),
        /* 胶囊必须极小 —— 常驻区域不能撑高输入区 */
        height: Math.round(el.getBoundingClientRect().height),
      };
    }).catch(() => null);
    if (capsule) break;
    await page.waitForTimeout(600);
  }
}

check("运行中的胶囊出现在输入框左下", Boolean(capsule), capsule?.text ?? "未出现");
check("胶囊文案说明「N 个后台任务运行中」", /1 个后台任务运行中/.test(capsule?.text ?? ""), capsule?.text ?? "");
check("运行中状态有 live 标记（配色区分）", capsule?.live === true);
check("胶囊高度足够小（不撑高输入区）", (capsule?.height ?? 999) <= 34, `高 ${capsule?.height}px`);

/* ── ③ 展开详情 ── */
await page.evaluate(() => {
  const btn = document.querySelector(".bg-capsule");
  btn?.click();
});
await page.waitForTimeout(600);

const pop = await page.evaluate(() => {
  const el = document.querySelector(".bg-pop");
  if (!el) return null;
  return {
    rows: el.querySelectorAll(".bg-row").length,
    cmd: (el.querySelector(".bg-cmd")?.innerText || "").trim(),
    status: (el.querySelector(".bg-status")?.innerText || "").trim(),
    hasCancel: Boolean(el.querySelector(".bg-cancel")),
    hasProgressBar: Boolean(el.querySelector(".bg-progress, progress")),
  };
});

check("点开后有任务详情", Boolean(pop) && pop.rows >= 1, `${pop?.rows ?? 0} 行`);
check("详情里显示真实命令（用户要能核对跑的是什么）", /seq 1 300/.test(pop?.cmd ?? ""), pop?.cmd?.slice(0, 50) ?? "");
check("详情里有状态文案", /运行中/.test(pop?.status ?? ""), pop?.status ?? "");
check("运行中的任务提供取消按钮", pop?.hasCancel === true);
check("不画假的进度条（shell 没有可靠进度来源）", pop?.hasProgressBar === false);

/* ── ④ 取消真的生效 ── */
await page.evaluate(() => {
  document.querySelector(".bg-cancel")?.click();
});
let cancelled = false;
{
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const st = await page.evaluate(async () => {
      const list = await window.cerebro.bgList();
      const t = list.find((x) => x.status === "cancelled" || x.status === "failed");
      return t ? t.status : null;
    }).catch(() => null);
    if (st) { cancelled = true; break; }
    await page.waitForTimeout(700);
  }
}
check("点取消后任务真的被终止", cancelled);

/* ── ⑤ 任务结束后胶囊仍在（可回看），但不再显示"运行中" ── */
await page.waitForTimeout(3000);
const after = await page.evaluate(() => {
  const el = document.querySelector(".bg-capsule");
  return el ? { text: (el.innerText || "").replace(/\n/g, " ").trim(), live: el.classList.contains("live") } : null;
});
check(
  "任务结束后胶囊改为显示历史条数（不再谎报运行中）",
  Boolean(after) && !/运行中/.test(after.text) && !after.live,
  after?.text ?? "胶囊消失",
);

/* ── ⑥ 续跑链路（真重启）：SIGKILL 模拟崩溃 → 重启恢复 interrupted → 续跑按钮 → 串链新任务 ── */
{
  const seeded = await page.evaluate(async () => {
    const r = await window.cerebro.bgStart("echo seed-output; sleep 90");
    return r?.ok ? { id: r.task.id, logFile: r.task.logFile } : null;
  });
  check("预置：起一个将被强杀打断的任务", Boolean(seeded), seeded?.id ?? "");

  if (seeded) {
    await new Promise((r) => setTimeout(r, 800));
    /* 不走 app.close()（那会触发 dispose → cancelled）；强杀 = 真崩溃，
       tasks.json 里该任务保持 running，重启后必须恢复成 interrupted。 */
    app.process().kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 1500));

    const app2 = await electron.launch({
      executablePath: BIN,
      args: [path.resolve("."), "--enable-logging", "--disable-gpu",
        "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
      env: {
        ...env, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
        CEREBRO_TENANT_ID: "tenant-east-gov",
        CEREBRO_CONVERSATION_ID: `bgtask-${run.replace("bgui-", "")}`,
        CEREBRO_USER_DATA: path.join(os.tmpdir(), `cortex-${run}-ud`),
        CEREBRO_WORKSPACE_HOST: path.join(os.homedir(), "CerebroWorkspace"),
        CEREBRO_LLM_BASE_URL: "http://127.0.0.1:9/v1",
        CEREBRO_LLM_API_KEY: "e2e-invalid-key",
        CEREBRO_LLM_MODEL: "e2e-no-model",
        CEREBRO_LLM_PROVIDER_ID: "e2e",
      },
      timeout: 120000,
    });
    const page2 = await app2.firstWindow();
    await page2.waitForLoadState("domcontentloaded");

    /* 等 runtime 就绪（恢复逻辑跑在 bgManager 惰性初始化里） */
    let ready2 = false;
    for (let i = 0; i < 30 && !ready2; i++) {
      ready2 = await page2.evaluate(async () => {
        const snap = await window.cerebro?.snapshot?.().catch(() => null);
        return Boolean(snap?.workspace);
      }).catch(() => false);
      if (!ready2) {
        if (i === 1) await page2.evaluate(() => void window.cerebro?.start?.({})).catch(() => {});
        await page2.waitForTimeout(2000);
      }
    }
    check("重启后 runtime 就绪", ready2);
    /* bgList 本身触发 bgManager 惰性初始化 + restore */
    await page2.waitForTimeout(2500);

    /* 第二次启动窗口停在会话列表页（会话已存在，不再直接进对话页）；
       胶囊挂在 ChatPage，必须先点进那个会话。 */
    const convId = `bgtask-${run.replace("bgui-", "")}`;
    const opened = await page2.evaluate((cid) => {
      const hits = [...document.querySelectorAll("div,button,li,a,span")]
        .filter((e) => {
          const t = e.textContent ?? "";
          const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent?.includes(cid));
          const r = e.getBoundingClientRect();
          return own && r.height > 8 && r.height < 90 && r.width > 20;
        });
      const el = hits[0];
      if (!el) return false;
      (el.closest("button,[role=button],div[onclick],li") ?? el).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return true;
    }, convId);
    await page2.waitForTimeout(1500);
    const hasCapsule2 = await page2.evaluate(() => Boolean(document.querySelector(".bg-capsule")));
    check("进入会话页后胶囊挂载", opened && hasCapsule2, opened ? `capsule=${hasCapsule2}` : "没找到会话项");

    const list2 = await page2.evaluate(async () => await window.cerebro.bgList());
    const recovered = (list2 ?? []).find((t) => t.id === seeded.id);
    check(
      "重启后任务恢复为 interrupted（不静默消失）",
      recovered?.status === "interrupted",
      `实际 ${recovered?.status ?? "未找到"}`,
    );

    /* 打开胶囊详情（ChatPage 刚挂载时事件可能未就绪，轮询重试点击） */
    let pop2 = null;
    {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !pop2) {
        await page2.click(".bg-capsule").catch(() => {});
        await page2.waitForTimeout(600);
        pop2 = await page2.evaluate(() => {
          const el = document.querySelector(".bg-pop");
          if (!el) return null;
          const rows = [...el.querySelectorAll(".bg-row")];
          const row = rows.find((r) => (r.querySelector(".bg-cmd")?.innerText || "").includes("seed-output"));
          return {
            status: (row?.querySelector(".bg-status")?.innerText || "").trim(),
            hasRetry: Boolean(row?.querySelector(".bg-cancel")),
          };
        }).catch(() => null);
        if (pop2 && !pop2.status) pop2 = null; /* 面板开了但行未渲染完，再等 */
      }
    }
    check("详情显示「重启时中断」", /重启时中断/.test(pop2?.status ?? ""), pop2?.status ?? "面板未打开");
    check("interrupted 行提供续跑按钮", pop2?.hasRetry === true);

    /* 点续跑（重试式） → 出现 retriedOf 串链的新任务 */
    let chained = null;
    {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && !chained) {
        await page2.evaluate(() => {
          const rows = [...document.querySelectorAll(".bg-pop .bg-row")];
          const row = rows.find((r) => (r.querySelector(".bg-cmd")?.innerText || "").includes("seed-output"));
          row?.querySelector(".bg-cancel")?.click();
        }).catch(() => {});
        await page2.waitForTimeout(900);
        chained = await page2.evaluate(async (oldId) => {
          const list = await window.cerebro.bgList();
          return list.find((t) => t.retriedOf === oldId) ?? null;
        }, seeded.id).catch(() => null);
      }
    }
    check("点击续跑产生 retriedOf 串链的新任务", Boolean(chained), chained ? `新 id ${chained.id}` : "未出现");
    check("续跑新任务真的在运行", chained?.status === "running", chained?.status ?? "");

    await app2.close();
  }
}

await app.close();

/* ── 源码断言：`!`/`!!` 前缀的两条发送路径都必须拦截（用户实测回归） ──
 *
 * 事故：`!! sleep 120` 被 Enter 整句发给模型。根因——Composer 的
 * `!` 执行分支挂在 `if (!state)` 里，而 recompute 对行首 `!` 必置
 * state 非空，分支成死代码；Enter 落到弹层空 items → return false →
 * 普通发送。发送按钮（send()）也只拦 `/` 不拦 `!`。
 */
{
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = join(fileURLToPath(import.meta.url), "..", "..");
  const read = (p) => {
    try { return readFileSync(join(root, p), "utf8"); } catch { return ""; }
  };
  const composer = read("src/Composer.tsx");
  const chat = read("src/pages/ChatPage.tsx");
  let f2 = 0;
  const c = (name, ok) => { console.log(`${ok ? "✅" : "❌"} ${name}`); if (!ok) f2++; };

  c("Composer：弹层分支里 `!` 前缀 Enter 先于空 items 判定执行",
    /state\.prefix === "!" && e\.key === "Enter"[\s\S]{0,400}items\.length === 0/.test(composer));
  c("Composer：`!` 执行用 detectBackgroundShell 判前后台",
    /detectBackgroundShell\(value\)/.test(composer));
  c("ChatPage：send() 拦截行首 `!`（发送按钮路径）",
    /clean\.startsWith\("!"\)[\s\S]{0,200}detectBackgroundShell\(clean\)/.test(chat));
  c("ChatPage：拦截后走 runShell 不进模型",
    /detectBackgroundShell\(clean\)[\s\S]{0,300}runShell\(/.test(chat));
  console.log(f2 === 0 ? "`!` 前缀拦截源码断言通过" : `${f2} 项失败`);
  if (f2 > 0) process.exitCode = 1;
}

console.log("");
console.log(fails === 0 ? "后台任务 UI 门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
