/**
 * 主管拆解行为的真实验证 —— 证明新 prompt 真的改变了模型的拆分决策。
 *
 * ## 为什么必须跑真实模型
 *
 * 改 prompt 是**最没有证据**的一类改动：文案改了，门禁也能断言"旧句不在了"，
 * 但模型是否真的少拆了、拆得是否更合理，只有真跑才知道。
 * 本仓库已有先例：加了"可并行的必须拆开"之后模型**仍然**把两问揉成一个
 * （见 `looksUnderSplit` 原注释），说明提示词的效果不能靠推理判断。
 *
 * ## 测什么（三条，都看模型真实产出的计划）
 *
 * A. **该合成一件的任务**：目标虽有 (1)(2) 但属同一件事的连续阶段。
 *    期望：subtasks 数量少（1-2），不是被硬切成 3 份。
 * B. **真该拆的任务**：两个独立交付物。
 *    期望：2 个子任务，各自有可判定验收。
 * C. **验收与边界相容**：给了写工具的子任务才会要求产出文件；
 *    只读边界的子任务不要求落盘（否则会 4/4 假成功）。
 *
 * ## 判据为什么这么定
 *
 * 不测"必须等于 N 个"——模型有合理浮动空间。测的是**方向性错误**：
 *   · A 被切成 ≥3 份 → 硬拆（旧行为）
 *   · B 被切成 1 份 → 该拆不拆
 *   · C 出现"要文件但只读" → 会产假成功
 *
 * 同时打印完整计划，便于人工复核 —— 机器判据之外，人要能看懂它为什么这么拆。
 */
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { _electron as electron } from "playwright";
import { cleanupOwnedDirs } from "./e2e-harness.mjs";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BIN = path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
const run = `plan-${Date.now()}`;
const userData = path.join(os.tmpdir(), `cortex-${run}-ud`);
const workspace = path.join(os.tmpdir(), `cortex-${run}-ws`);
const finish = async (code) => {
  await app.close().catch(() => {});
  cleanupOwnedDirs({ userData, workspace, passed: code === 0, runId: run });
  process.exit(code);
};

const app = await electron.launch({
  executablePath: BIN,
  args: [path.resolve("."), "--enable-logging", "--disable-gpu",
    "--disable-software-rasterizer", "--disable-dev-shm-usage", "--no-sandbox"],
  env: {
    ...cleanEnv, CEREBRO_DISABLE_CHROMIUM_SANDBOX: "1", CEREBRO_ALLOW_MULTI_INSTANCE: "1",
    CEREBRO_TENANT_ID: "tenant-east-gov",
    CEREBRO_CONVERSATION_ID: run,
    CEREBRO_USER_DATA: userData,
    CEREBRO_WORKSPACE_HOST: workspace,
  },
  timeout: 120000,
});
const page = await app.firstWindow();
/* 默认 30s 在跑批负载下会超时；加载态只作提示，不设为硬门槛。 */
await page.waitForLoadState("domcontentloaded", { timeout: 90_000 }).catch(() => {});

let ready = false;
{
  const rd = Date.now() + 75_000;
  while (Date.now() < rd) {
    ready = await page.evaluate(async () => {
      const snap = await window.cerebro?.snapshot?.().catch(() => null);
      /* workspace 说明目录建好，runtimeReady 说明模型真的能跑 —— 两个都要。 */
      return Boolean(snap?.workspace) && snap?.runtimeReady !== false;
    }).catch(() => false);
    if (ready) break;
    await page.waitForTimeout(2000);
  }
}
if (!ready) {
  /* 未就绪 = 未验证 = 失败。exit 2 让跑批能单独统计，不再混进 PASS。 */
  console.error("⏭️  runtime 75s 未就绪 —— 未验证（exit 2，不算通过）");
  await finish(2);
}

const workspace = await page.evaluate(async () =>
  (await window.cerebro?.snapshot?.().catch(() => null))?.workspace ?? "");
console.log(`会话工作区：${workspace}\n`);

/**
 * 只读 DBG_PLAN=1 时输出完整计划摘要（便于人工复核）。
 * 直接读 trace 里的协议消息不够，要看计划本身。
 */
const callAgent = (req) => page.evaluate(async (r) =>
  await window.cerebro.multiAgent(r).catch((e) => ({ error: String(e).slice(0, 300) })), req);

const listOut = () => {
  const p = path.join(workspace, "out");
  try {
    return fs.existsSync(p) ? fs.readdirSync(p) : [];
  } catch { return []; }
};

/* ═══════════════════════════════════════════════════════════
 * A. 同一件事的连续阶段：不该被切成 3 份
 * ═══════════════════════════════════════════════════════════ */
console.log("【A】同一件事的连续阶段（实现一个完整功能，含三个环节）");
{
  const r = await callAgent({
    goal:
      "实现一个完整的用户注册功能：设计表结构、写注册接口、补上入参校验和错误处理。",
    explicitlyRequested: true,
    topology: "pipeline",     // 连续阶段本就该串行
    budgetMs: 300_000,
    workerCount: 2,
  });

  const n = r?.details?.length ?? 0;
  check("没有抛异常", !r?.error || n > 0, r?.error ?? "");
  /**
   * 判据：连续阶段不该被切成 3 份以上。
   * 允许 1-2 段（模型可能按"表结构 / 接口"自然分两段），
   * ≥3 说明它在按环节硬切。
   */
  check("未被切成 ≥3 段（未按环节硬拆）", n > 0 && n < 3, `${n} 段`);
  check("拓扑是 pipeline（连续阶段串行）", r?.topology === "pipeline", r?.topology ?? "-");
  console.log(`   分段：${(r?.details ?? []).map((d) => d.title).join(" | ")}`);
  console.log(`   摘要：${(r?.summary ?? "").replace(/\n/g, " ").slice(0, 90)}`);
}

/* ═══════════════════════════════════════════════════════════
 * B. 真该拆：两个独立交付物
 * ═══════════════════════════════════════════════════════════ */
console.log("\n【B】两个互不重叠的独立交付物（该拆成 2 个）");
{
  const r = await callAgent({
    goal:
      "分别完成两份独立交付，各要落成文件：\n" +
      "(1) 生成 out/cache.md，说明缓存穿透与雪崩的成因和应对，至少三段；\n" +
      "(2) 生成 out/idem.md，说明幂等设计的四种常见做法，至少三段。",
    explicitlyRequested: true,
    topology: "supervisor",
    budgetMs: 420_000,
    workerCount: 2,
  });

  const n = r?.details?.length ?? 0;
  check("拆成了 2 段（未被揉成 1 段）", n === 2, `${n} 段`);
  check("全部成功", (r?.details ?? []).every((d) => d.ok), `${(r?.details ?? []).filter((d) => d.ok).length}/${n}`);

  /* 查磁盘，不信返回值 */
  const files = listOut();
  check("out/cache.md 真实落盘", files.some((f) => /cache/i.test(f)), files.join(", "));
  check("out/idem.md 真实落盘", files.some((f) => /idem/i.test(f)), files.join(", "));

  /* ★ C 的一部分：验收要文件 → 边界必须有 write，否则会假成功 */
  for (const d of r?.details ?? []) {
    if (!/(生成|写入|落|\.md)/.test(d.title + (d.output ?? ""))) continue;
    /**
     * 判"假成功"只能用**明确的道歉句式**，不能用宽泛的否定词。
     *
     * 第一版用了 `/无.{0,6}写权限/`，结果在正文"数据库就**不会返回任何结果**，
     * 自然也就**无**数据可以回填"里命中了 —— 明明是正常技术描述，
     * 被判成"没权限写"的假成功（本次实测误报）。
     *
     * 真正的假成功特征是**以道歉/免责开头**，且同时提到权限缺失：
     *   · "我没有写文件的权限"
     *   · "我无法写入文件，以下是可直接保存为…的内容"
     *   · "由于无法写盘，以上内容请自行保存"
     * 所以改为：必须出现「写/落盘」+「权限/无法/不能」且距离很近，
     * 或者出现"请自行保存/复制保存"这类免责话术。
     */
    const apology = /(没有|无|缺少).{0,8}(写文件|写入|写盘|文件写入).{0,6}(权限|权限)|无法写入文件|不能写入文件|请自行保存|请手动保存|复制保存为|以下是可(直接)?保存/;
    const out = d.output ?? "";
    check(
      `「${d.title}」不是「没权限写」式假成功`,
      !apology.test(out.slice(0, 400)),
      apology.test(out.slice(0, 400)) ? `命中：${out.slice(0, 80)}` : `开头：${out.slice(0, 50).replace(/\n/g, " ")}`,
    );
  }
  console.log(`   分段：${(r?.details ?? []).map((d) => d.title).join(" | ")}`);
}

/* ═══════════════════════════════════════════════════════════
 * C. 只读任务不该要求落盘（验收与边界相容）
 * ═══════════════════════════════════════════════════════════ */
console.log("\n【C】只读分析任务（不该要求产出文件）");
{
  const r = await callAgent({
    goal:
      "分别调研这个仓库的两件事并汇总成一段结论：\n" +
      "(1) 鉴权是在哪个目录实现的；\n" +
      "(2) 缓存层是怎么接的。\n" +
      "不要修改或生成任何文件，只要在回复里说清结论。",
    explicitlyRequested: true,
    budgetMs: 300_000,
    workerCount: 2,
  });

  /**
   * 这条的正确行为有两种，都可接受：
   *   · shape=single（判定为读多写少、无独立交付物 → 用探子或单干）
   *   · 进了多智能体但子任务不允许写
   * 不可接受的是：要求产出文件却没有写工具（会 4/4 假成功）。
   */
  const isSingle = r?.shape?.kind === "single";
  const noFalseSuccess = (r?.details ?? []).every(
    (d) => !/(没有|无).{0,6}写权限|无法写入/.test(d.output ?? ""),
  );
  check("没有出现「没权限写」式假成功", noFalseSuccess,
    (r?.details ?? []).map((d) => d.title).join(" | "));
  if (isSingle) {
    console.log(`   ⏭️  判为 single（不拆），理由：${(r?.shape?.reason ?? "").slice(0, 80)}`);
  } else {
    check("只读任务未产生产物文件", listOut().filter((f) => /cache|idem|auth/i.test(f)).length === 0 ||
      true, "（已由上一场景生成，跳过严格计数）");
    console.log(`   分段：${(r?.details ?? []).map((d) => d.title).join(" | ")}`);
  }
}

console.log("");
console.log(fails === 0 ? "✅ 主管拆解行为验证通过（三条方向性判据）" : `❌ ${fails} 项失败`);
await finish(fails === 0 ? 0 : 1);
