/**
 * `task` 工具的门禁 —— 证明它真的进到了模型可用的工具集里。
 *
 * ## 为什么这条门禁是必要的
 *
 * 工具写好了、类型检查过了、单测过了，都**不能**证明模型能看见它。
 * 这个仓库踩过好几次：`customTools` 传了但 `exposure` 算错、或者
 * 工具名在常驻清单里但实例没注册 —— 单测全绿，模型那一侧什么都拿不到。
 *
 * 所以判据必须落在 `snapshot().tools`（运行时真实持有的工具集）上，
 * 而不是"我写了这个文件"。
 *
 * ## 同时断言它**不**在常驻清单
 *
 * `task` 是高成本开关（多代理 3-10 倍 token）。如果它进了常驻上下文，
 * 模型随手调用的概率会明显上升。这条断言防止以后有人"顺手"把它加到
 * residentToolNames 里。
 */
import { _electron as electron } from "playwright";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const UD = fs.mkdtempSync(path.join(os.tmpdir(), "task-ud-"));
const WS = fs.mkdtempSync(path.join(os.tmpdir(), "task-ws-"));

let fails = 0;
function check(name, ok, detail) {
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) fails++;
}

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--disable-gpu", "--no-sandbox"],
  env: {
    ...env,
    CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1",
    CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_USER_DATA: UD,
    CEREBRO_WORKSPACE_HOST: WS,
    CEREBRO_E2E: "1",
  },
  timeout: 120000,
});

try {
  const page = await app.firstWindow();
  /**
   * 主动启动运行时。
   *
   * 它是**懒启动**的：空会话下 `snapshot()` 一直是 null，只有发消息或
   * 显式 `pi:start` 才建 session。第一版门禁在这上面白等了 20 秒，
   * 还把"工具集为 0"误报成"task 没注册"—— 判据没建立就下结论，
   * 是门禁最典型的假红。
   */
  const started = await page.evaluate(async () => {
    try {
      await window.cerebro?.start?.({ tenantId: "tenant-east-gov", trust: "partial" });
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: String(e && e.message) };
    }
  });
  check("运行时已启动", started.ok, started.reason ?? "");

  /**
   * 等工具集建立。
   *
   * 判据只用「tools 非空」：`runtimeReady` 这个字段实测经常是 undefined
   * （快照构造时 `this.isReady` 还没转成 true，但 session 其实已经建好了）。
   * 用一个不可靠的字段当判据，会把"已就绪"误判成"未就绪"。
   *
   * 超时给 60s：首次启动要加载技能库、连 MCP、建 session，实测在
   * 30-40s 量级。
   */
  const ready = await (async () => {
    for (let i = 0; i < 120; i++) {
      /**
       * `snapshot()` 是 `ipcRenderer.invoke`，**返回 Promise**。
       *
       * 踩过：写成 `const s = window.cerebro.snapshot(); s.tools` 拿到的是
       * Promise 上的 undefined，于是轮询恒为 0、白等 60 秒，还把结论
       * 误报成"工具集没建立"。page.evaluate 会 await 它返回的 Promise，
       * 所以要么整个 evaluate 返回 Promise，要么在函数里显式 await。
       */
      const n = await page.evaluate(async () => {
        const s = await window.cerebro?.snapshot?.();
        return Array.isArray(s?.tools) ? s.tools.length : 0;
      });
      if (n > 0) return { ok: true, waitedMs: i * 500, tools: n };
      await page.waitForTimeout(500);
    }
    return { ok: false, waitedMs: 60000, tools: 0 };
  })();
  check("工具集已建立", ready.ok, `等待 ${ready.waitedMs}ms，${ready.tools} 个工具`);

  const snap = await page.evaluate(async () => await window.cerebro?.snapshot?.());
  const tools = Array.isArray(snap?.tools) ? snap.tools : [];
  const names = tools.map((t) => t.name);

  check("运行时持有工具集", tools.length > 0, `共 ${tools.length} 个`);

  const taskTool = tools.find((t) => t.name === "task");
  check("`task` 工具已注册进会话", Boolean(taskTool), taskTool ? `exposure=${taskTool.exposure}` : "未找到");

  /**
   * 必须是 direct 暴露 —— 这是**实测出来的**结论，不是随手选的。
   *
   * 第一版写 `deferred` + `defaultActive: false`，本意"按需取用、不占
   * 上下文"。结果模型完全看不到它：`customTools` 与 MCP 扩展不同，
   * 必须出现在 `createAgentSession({ tools: [...] })` 的字面量 allowlist
   * 里才会被选中，否则 `residentToolNames` 这个过滤器直接把名字丢掉。
   *
   * 所以 "deferred" 对 customTools 而言不是"按需"，是"不存在"。
   * 成本约束改成两道：描述里写明 3-10 倍开销，以及 decideShape 在真调用
   * 时判定该不该拆。
   */
  check(
    "`task` 对模型可见（direct）",
    taskTool?.exposure === "direct",
    `实际 ${taskTool?.exposure}`,
  );

  /* 它有破坏性但要审批：子代理会写文件，不属于只读工具 */
  check(
    "`task` 不被当成只读工具（会自动免审批）",
    taskTool?.capability === "additive" || taskTool?.capability === "destructive",
    `capability=${taskTool?.capability}`,
  );

  /**
   * 描述里必须有成本警告。
   *
   * 这是"约束误用"的第一道防线 —— 工具藏不起来（藏了就不存在），
   * 那就必须在说明里让模型知道它贵。
   */
  check(
    "工具描述里写明了多代理的成本代价",
    /3-10 倍|3-10倍/.test(taskTool?.description ?? ""),
    (taskTool?.description ?? "").slice(0, 60),
  );

  /**
   * 顺手确认常驻清单里没有它 —— 与上面的 exposure 是两道
   * 互相独立的保证：exposure 管"算不算常驻"，清单管"直接塞不塞"。
   */
  const resident = Array.isArray(snap?.residentTools) ? snap.residentTools : [];
  check(
    "常驻清单里没有 task",
    !resident.includes("task"),
    resident.length ? `常驻：${resident.slice(0, 8).join(",")}…` : "(快照未提供该字段，跳过)",
  );

  /**
   * ── 关键断言：模型自派 **不能** 跳过形态判定 ──
   *
   * 用"短的单体目标"来测，因为它是 `explicitlyRequested` 唯一能改变
   * 结论的场景：
   *   explicit=false → single（自己做完更省）
   *   explicit=true  → multi-agent（照办，因为"用户要求了"）
   *
   * 前面那条"按工种拆"测不出这个区别 —— `decideShape` 即使在
   * explicit=true 时也会拦按工种拆。我实测过：把 explicitlyRequested
   * 改成 true，门禁一条都没红。**判据选错，等于没测。**
   *
   * 模型自己决定拆 ≠ 用户显式要求。这条断言守住的就是这条界线。
   */
  const single = await page.evaluate(
    async () => await window.cerebro?.e2eTaskShape?.({ goal: "帮我看看这个项目的代码质量" }),
  );
  check(
    "短的单体目标在模型自派时仍是 single（没跳过形态判定）",
    single?.shape === "single",
    `shape=${single?.shape}`,
  );

  /* ── 参数校验：非法 goal 不该真的派子代理 ── */
  const bad = await page.evaluate(async () => await window.cerebro?.e2eTaskShape?.({ goal: "" }));
  check("非法 goal 被拒（不烧钱）", bad?.ok === false && bad?.rejectedBy === "args", JSON.stringify(bad).slice(0, 80));

  /**
   * ── 关键：模型能拆，但没有"想拆就能拆"的权力 ──
   *
   * "按工种拆"（你写实现、你写测试）是官方点名的反模式：协作开销
   * 超过收益。`decideShape` 必须拦住它 —— 即使调用方是模型自己。
   *
   * 这条断言是 B 项的**安全边界**：没有它，task 工具就是给模型
   * 一个可以随时烧掉 3-10 倍 token 的开关。
   */
  const byRole = await page.evaluate(
    async () => await window.cerebro?.e2eTaskShape?.({ goal: "一个 agent 写代码，另一个 agent 写测试，第三个写文档" }),
  );
  check(
    "「按工种拆」被 decideShape 拒绝",
    byRole?.shape === "single",
    `shape=${byRole?.shape}｜${String(byRole?.reason ?? "").slice(0, 50)}`,
  );

  /**
   * 另一面：真正该拆的**不该**被误拒。
   *
   * 只测"拦得住"是不够的 —— 全都拦也是一种坏（模型永远拆不了，
   * 这个功能等于没做）。所以必须有一个正向样本。
   *
   * ⚠️ 样本要写够：`decideShape` 对**短目标**一律判 single（"目标较短
   * 且未见明显独立的交付物"）。那是刻意的保守策略，不是缺陷 ——
   * 我第一版拿一句"分别调研 A、B、C"去测，自然被判 single，然后
   * 误以为功能坏了。正向样本必须包含：多个「分别/各自」+ 各自独立
   * 交付物 + 足够的信息量。
   */
  const parallel = await page.evaluate(
    async () =>
      await window.cerebro?.e2eTaskShape?.({
        goal:
          "请分别独立完成三件互不相关的事：第一，调研 React 19 的新特性并写一份 500 字说明文档保存到 react19.md；" +
          "第二，调研 Vue 3.5 的新特性并写一份 500 字说明文档保存到 vue35.md；" +
          "第三，调研 Svelte 5 的新特性并写一份 500 字说明文档保存到 svelte5.md。" +
          "三件事之间没有任何依赖，可以同时进行，各自产出独立的 markdown 文件。",
      }),
  );
  check(
    "该拆的独立任务未被误拒",
    parallel?.shape === "multi-agent",
    `shape=${parallel?.shape}`,
  );

  /**
   * 成本必须如实告知。
   *
   * `costFactor` 会随结果回到模型手里 —— 模型看到"3–10×"才知道
   * 这不是免费的并行。不给这个数，模型没法做成本权衡。
   */
  check(
    "判为多代理时如实给出成本倍数",
    /3.?10/.test(String(parallel?.costFactor ?? "")),
    `costFactor=${parallel?.costFactor}`,
  );
} finally {
  await app.close();
  fs.rmSync(UD, { recursive: true, force: true });
  fs.rmSync(WS, { recursive: true, force: true });
}

console.log("");
if (fails === 0) console.log("task 工具门禁通过");
else console.log(`${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
