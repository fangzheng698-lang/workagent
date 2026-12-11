/**
 * 后台任务管理器门禁 —— 用**真实子进程**验，不用 mock。
 *
 * ## 为什么必须真进程
 *
 * 这里被测的是进程生命周期：spawn 是否真的起了、stdout 是否真的落盘、
 * SIGTERM 是否真的杀掉、超时是否真的兜住。这些用 mock 全都能"通过"，
 * 但线上一条都不会成立 —— 那是最典型的假绿。
 *
 * 所以每个用例都跑真命令（sleep / echo / sh -c exit）。代价是慢几秒，
 * 收益是"杀掉"这件事真的被验证过。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = async (label, fn, extra = "") => {
  try {
    const r = await fn();
    const ok = r !== false;
    console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
    if (!ok) fails++;
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

/* 转译真源码 */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-bg-"));
const esbuildBin = fs.readdirSync(path.resolve("node_modules/@esbuild"))
  .map((d) => path.resolve("node_modules/@esbuild", d, "bin/esbuild"))
  .find((p) => fs.existsSync(p));
if (!esbuildBin) { console.log("❌ 找不到 esbuild"); process.exit(1); }

const outFile = path.join(tmpDir, "bg.mjs");
execFileSync(esbuildBin, [
  path.resolve("electron/core/agents/background-tasks.ts"),
  "--format=esm", "--platform=node", "--bundle", `--outfile=${outFile}`,
], { stdio: "pipe" });

const { BackgroundTaskManager } = await import(pathToFileURL(outFile).href);

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-bgwork-"));
const logDir = path.join(workDir, "logs");

/** 等状态变化（轮询，不 sleep 固定时长）。 */
const waitStatus = async (mgr, id, want, maxMs = 15_000) => {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const t = mgr.get(id);
    if (t && want.includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 60));
  }
  return mgr.get(id);
};

await check("启动后台任务 → 真的跑起来并完成", async () => {
  const mgr = new BackgroundTaskManager(logDir, 5);
  const r = mgr.start("echo hello-bg", workDir);
  assert.equal(r.ok, true, "启动应成功");
  const t = await waitStatus(mgr, r.task.id, ["done", "failed"]);
  assert.equal(t.status, "done", `应正常完成，实际 ${t.status}（${t.error ?? ""}）`);
  assert.equal(t.exitCode, 0);
  mgr.dispose();
  return true;
});

await check("输出落盘到日志文件（进程重启后仍可查）", async () => {
  const mgr = new BackgroundTaskManager(logDir, 5);
  const r = mgr.start("echo 落盘验证内容", workDir);
  const t = await waitStatus(mgr, r.task.id, ["done", "failed"]);
  assert.equal(t.status, "done");
  /* 文件是唯一真相：内存 tail 只是预览 */
  assert.ok(fs.existsSync(t.logFile), `日志文件应存在：${t.logFile}`);
  const content = fs.readFileSync(t.logFile, "utf8");
  assert.ok(content.includes("落盘验证内容"), `日志应含输出，实际：${JSON.stringify(content.slice(0, 80))}`);
  mgr.dispose();
  return true;
});

await check("readLog 能读出完整日志", async () => {
  const mgr = new BackgroundTaskManager(logDir, 5);
  const r = mgr.start("echo readlog-probe", workDir);
  await waitStatus(mgr, r.task.id, ["done", "failed"]);
  const log = mgr.readLog(r.task.id);
  assert.equal(log.ok, true);
  assert.ok(log.content.includes("readlog-probe"));
  mgr.dispose();
  return true;
});

await check("失败命令 → status=failed 且带非零退出码", async () => {
  const mgr = new BackgroundTaskManager(logDir, 5);
  const r = mgr.start("sh -c 'echo 出错了 >&2; exit 3'", workDir);
  const t = await waitStatus(mgr, r.task.id, ["done", "failed"]);
  assert.equal(t.status, "failed", `应判失败，实际 ${t.status}`);
  assert.equal(t.exitCode, 3, `退出码应为 3，实际 ${t.exitCode}`);
  mgr.dispose();
  return true;
});

await check("stderr 也进日志（不能只收 stdout）", async () => {
  const mgr = new BackgroundTaskManager(logDir, 5);
  const r = mgr.start("sh -c 'echo 标准错误探针 >&2'", workDir);
  const t = await waitStatus(mgr, r.task.id, ["done", "failed"]);
  assert.ok(fs.readFileSync(t.logFile, "utf8").includes("标准错误探针"), "stderr 应落盘");
  mgr.dispose();
  return true;
});

await check("cancel 真的杀掉长任务（不是标记而已）", async () => {
  const mgr = new BackgroundTaskManager(logDir, 5);
  /**
   * 用会**持续写文件**的命令：进程活着就一定有新内容。
   * 这是唯一能证明"真的死了"的判据 —— 只看 status 字段的话，
   * `cancel()` 先把状态改成 cancelled 就会让断言恒真
   * （变异验证已证明：不 kill 也照样"通过"）。
   */
  const heartbeat = path.join(workDir, `hb-${Date.now()}.txt`);
  const r = mgr.start(`sh -c 'i=0; while true; do echo $i >> ${heartbeat}; i=$((i+1)); sleep 0.1; done'`, workDir);
  assert.equal(r.ok, true);

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !fs.existsSync(heartbeat)) {
    await new Promise((res) => setTimeout(res, 80));
  }
  assert.ok(fs.existsSync(heartbeat), "心跳文件应被创建（证明进程在跑）");
  const sizeBefore = fs.statSync(heartbeat).size;
  assert.ok(sizeBefore > 0, "进程应已写入内容");

  assert.equal(mgr.running().length >= 1, true, "应有一个在跑");
  assert.equal(mgr.cancel(r.task.id), true, "cancel 应返回 true");

  /* 等进程真的停：给 SIGTERM + 宽限期足够时间 */
  await new Promise((res) => setTimeout(res, 1500));

  /* 关键判据：过一段时间后文件**不再增长** = 进程已死 */
  const sizeAtCancel = fs.statSync(heartbeat).size;
  await new Promise((res) => setTimeout(res, 900));
  const sizeAfter = fs.statSync(heartbeat).size;
  assert.equal(sizeAfter, sizeAtCancel, `进程仍在写文件（${sizeAtCancel} → ${sizeAfter}），说明没被杀掉`);

  const t = await waitStatus(mgr, r.task.id, ["cancelled", "failed"], 8000);
  assert.equal(t.status, "cancelled", `应为 cancelled，实际 ${t.status}`);
  assert.equal(mgr.running().length, 0, "杀掉后不应还有运行中任务");
  mgr.dispose();
  return true;
});

await check("并发上限生效，超出直接拒绝并说明原因", async () => {
  const mgr = new BackgroundTaskManager(logDir, 2);
  const a = mgr.start("sleep 30", workDir);
  const b = mgr.start("sleep 30", workDir);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(mgr.running().length, 2);
  const c = mgr.start("sleep 30", workDir);
  assert.equal(c.ok, false, "第 3 个应被拒");
  assert.ok(/上限 2/.test(c.error), `拒绝理由应说明上限，实际：${c.error}`);
  /* 关键：拒绝时不能偷偷降级成同步执行 */
  assert.equal(mgr.running().length, 2, "拒绝后运行数不变");
  mgr.cancel(a.task.id);
  mgr.cancel(b.task.id);
  await waitStatus(mgr, a.task.id, ["cancelled"], 8000);
  await waitStatus(mgr, b.task.id, ["cancelled"], 8000);
  mgr.dispose();
  return true;
});

await check("空命令被拒", () => {
  const mgr = new BackgroundTaskManager(logDir, 5);
  const r = mgr.start("   ", workDir);
  assert.equal(r.ok, false);
  mgr.dispose();
  return true;
});

await check("墙钟超时 → 自动终止并说明原因", async () => {
  /* 用 1.2s 上限验证，不等 30 分钟 */
  const mgr = new BackgroundTaskManager(logDir, 5, 1200);
  const r = mgr.start("sleep 30", workDir);
  const t = await waitStatus(mgr, r.task.id, ["cancelled", "failed"], 12_000);
  assert.ok(["cancelled", "failed"].includes(t.status), `应被终止，实际 ${t.status}`);
  assert.ok(/时长上限/.test(t.error ?? ""), `应说明超时，实际：${t.error}`);
  mgr.dispose();
  return true;
});

await check("dispose 清场（应用退出不能留下僵尸进程）", async () => {
  const mgr = new BackgroundTaskManager(logDir, 5);
  const r = mgr.start("sleep 30", workDir);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(mgr.running().length, 1);
  mgr.dispose();
  assert.equal(mgr.running().length, 0, "dispose 后不应有运行中任务");
  const t = mgr.get(r.task.id);
  assert.equal(t.status, "cancelled", `应标记为 cancelled，实际 ${t.status}`);
  assert.ok(/应用退出/.test(t.error ?? ""), "应说明是被退出终止");
  return true;
});

await check("running() 只返回运行中的（UI 胶囊数据源）", async () => {
  const mgr = new BackgroundTaskManager(logDir, 5);
  const done = mgr.start("echo quick", workDir);
  await waitStatus(mgr, done.task.id, ["done"]);
  const long = mgr.start("sleep 30", workDir);
  await new Promise((res) => setTimeout(res, 300));
  const running = mgr.running();
  assert.equal(running.length, 1, `应只有 1 个运行中，实际 ${running.length}`);
  assert.equal(running[0].id, long.task.id);
  assert.equal(mgr.all().length >= 2, true, "all() 应包含已完成的历史任务");
  mgr.cancel(long.task.id);
  await waitStatus(mgr, long.task.id, ["cancelled"], 8000);
  mgr.dispose();
  return true;
});

await check("持久化：索引落盘 + 重启恢复 interrupted + tail 回填", async () => {
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-bgpersist-"));
  const logDir2 = path.join(dir2, "logs");
  try {
    /* 第一轮生命周期：一个跑完，一个还在跑（模拟崩溃：不 dispose） */
    const mgr1 = new BackgroundTaskManager(logDir2, 5);
    const done1 = mgr1.start("echo persisted-ok", dir2);
    await waitStatus(mgr1, done1.task.id, ["done"]);
    const sleep1 = mgr1.start("sleep 8", dir2);
    await new Promise((res) => setTimeout(res, 300));

    const idxFile = path.join(logDir2, "tasks.json");
    assert.ok(fs.existsSync(idxFile), "tasks.json 应落盘");
    const idx1 = JSON.parse(fs.readFileSync(idxFile, "utf-8"));
    assert.equal(idx1.length, 2, `索引应有 2 条，实际 ${idx1.length}`);
    assert.equal(
      idx1.find((t) => t.id === sleep1.task.id)?.status,
      "running",
      "崩溃模拟下 sleep 任务在索引里应为 running",
    );
    assert.ok(!fs.existsSync(`${idxFile}.tmp`), "原子写不应残留 tmp 文件");

    /* 模拟重启：同目录新建 manager */
    const mgr2 = new BackgroundTaskManager(logDir2, 5);
    const recovered = mgr2.get(sleep1.task.id);
    assert.ok(recovered, "重启后应恢复历史任务");
    assert.equal(recovered.status, "interrupted", `running 应转 interrupted，实际 ${recovered.status}`);
    assert.ok(/重启/.test(recovered.error ?? ""), "应说明是重启导致中断");
    assert.equal(typeof recovered.endedAt, "number", "interrupted 任务应有结束时间");
    const kept = mgr2.get(done1.task.id);
    assert.equal(kept.status, "done", "已完成状态应原样保留");
    assert.ok(kept.tail.includes("persisted-ok"), "tail 应从日志回填");
    assert.ok(mgr2.running().length === 0, "恢复后不应有 running 任务");
    mgr2.dispose();
    return true;
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

await check("续跑：interrupted 任务用原命令+原目录重起，retriedOf 串链", async () => {
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-bgretry-"));
  const logDir3 = path.join(dir3, "logs");
  try {
    /* 造一个"崩溃"现场：running 任务，不 dispose，进程直接被替换 */
    const mgrA = new BackgroundTaskManager(logDir3, 5);
    const r1 = mgrA.start("echo step-one && sleep 5", dir3);
    await new Promise((res) => setTimeout(res, 300));
    mgrA.children.clear(); /* 模拟父进程死亡后子进程失联 */

    const mgrB = new BackgroundTaskManager(logDir3, 5); /* 模拟重启 */
    const old = mgrB.get(r1.task.id);
    assert.equal(old?.status, "interrupted", `恢复应为 interrupted，实际 ${old?.status}`);

    /* 续跑 */
    const rr = mgrB.retry(r1.task.id);
    assert.ok(rr.ok, `续跑应成功：${rr.ok ? "" : rr.error}`);
    assert.equal(rr.task.retriedOf, r1.task.id, "新任务应串回被续跑任务");
    assert.equal(rr.task.cwd, old.cwd, "必须回到原目录");
    assert.equal(rr.task.command, old.command, "必须用原命令");
    assert.equal(rr.task.status, "running", "续跑任务应是 running");
    await waitStatus(mgrB, rr.task.id, ["done"], 15000);

    /* 索引同时包含新旧两条，旧任务状态不被篡改 */
    const idx = JSON.parse(fs.readFileSync(path.join(logDir3, "tasks.json"), "utf-8"));
    assert.ok(idx.some((t) => t.id === r1.task.id && t.status === "interrupted"), "旧任务应保持 interrupted");
    assert.ok(idx.some((t) => t.retriedOf === r1.task.id && t.status === "done"), "新任务应为 done 且串链");

    /* 非 interrupted 状态拒绝续跑，并说明原因 */
    const denied = mgrB.retry(rr.task.id);
    assert.equal(denied.ok, false, "done 任务不能续跑");
    assert.ok(!denied.ok && /只有/.test(denied.error), "拒绝时说明原因");
    const missing = mgrB.retry("bg-nonexistent");
    assert.equal(missing.ok, false, "不存在的 id 应拒绝");
    mgrB.dispose();
    return true;
  } finally {
    fs.rmSync(dir3, { recursive: true, force: true });
  }
});

console.log("");
console.log(fails === 0 ? "后台任务门禁通过" : `${fails} 项失败`);
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.rmSync(workDir, { recursive: true, force: true });
process.exit(fails === 0 ? 0 : 1);
