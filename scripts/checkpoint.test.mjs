/**
 * 检查点 / 回退的单元测试。
 *
 * ## 为什么单独一个文件，而不是塞进 unit.test.mjs
 *
 * `unit.test.mjs` 刻意保持零依赖、纯自包含（复制逻辑而不 import），
 * 好让 `node --test` 能直接跑。checkpoint 有 400 多行核心逻辑，复制一份
 * 意味着两份实现迟早漂移 —— 那比没有测试更糟。所以这里用 esbuild 把
 * TS 打成一个临时 ESM 再 import，测的是**真实那一份**。
 *
 * ## 这些用例针对的都是"不会报错但结果错"的地方
 *
 * 回退最怕的不是抛异常，是**静默少删/少还原**：用户以为退回去了，
 * 其实新建的文件还躺在磁盘上。所以重点压在三种文件状态的边界上。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const tmp = path.join(os.tmpdir(), `cp-test-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
await build({
  entryPoints: ["electron/cerebro/checkpoint.ts"],
  bundle: true,
  format: "esm",
  outfile: tmp,
  logLevel: "silent",
});
const cp = await import(`file://${tmp}`);
fs.rmSync(tmp, { force: true });

/* ════════ 一、回退计划：三种文件状态 ════════ */

test("回退计划：本来存在且被改过的文件 → 用快照还原", () => {
  const plan = cp.planRestore([{ path: "/w/a.txt", kind: "file", snapshotPath: "/snap/a-1" }], () => true);
  assert.deepEqual(plan, [{ op: "restore", path: "/w/a.txt", from: "/snap/a-1" }]);
});

test("回退计划：检查点前不存在、之后被新建的文件 → 必须删除", () => {
  /**
   * 这是最容易漏的一种。只写"还原"逻辑的话，新建的文件不在快照里，
   * 回退完它就静静地留着 —— 用户看到的是"什么都没退回去"。
   */
  const plan = cp.planRestore([{ path: "/w/new.txt", kind: "absent" }], () => true);
  assert.deepEqual(plan, [{ op: "delete", path: "/w/new.txt" }]);
});

test("回退计划：标记为 absent 但现在已经不存在 → 跳过（不报错）", () => {
  const plan = cp.planRestore([{ path: "/w/gone.txt", kind: "absent" }], () => false);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].op, "skip");
});

test("回退计划：快照文件丢失 → 跳过并说明原因，不能静默当成已还原", () => {
  const plan = cp.planRestore([{ path: "/w/a.txt", kind: "file" }], () => true);
  assert.equal(plan[0].op, "skip");
  assert.match(plan[0].why, /快照/);
});

test("回退计划：混合三种状态时互不影响", () => {
  const plan = cp.planRestore(
    [
      { path: "/w/modified.txt", kind: "file", snapshotPath: "/snap/m" },
      { path: "/w/created.txt", kind: "absent" },
      { path: "/w/deleted-before.txt", kind: "absent" },
    ],
    (p) => p !== "/w/deleted-before.txt",
  );
  assert.equal(plan.filter((a) => a.op === "restore").length, 1);
  assert.equal(plan.filter((a) => a.op === "delete").length, 1);
  assert.equal(plan.filter((a) => a.op === "skip").length, 1);
});

/* ════════ 二、该不该拍快照 ════════ */

test("快照判定：普通文件要拍", () => {
  assert.equal(
    cp.shouldSnapshot("/w/a.txt", { isAbsolute: true, isFile: true, sizeBytes: 100, capBytes: 1024, insideWorkspace: true }).ok,
    true,
  );
});

test("快照判定：非绝对路径 / 目录 / 超大文件都要拒", () => {
  const base = { isAbsolute: true, isFile: true, sizeBytes: 100, capBytes: 1024, insideWorkspace: true };
  assert.equal(cp.shouldSnapshot("rel/a.txt", { ...base, isAbsolute: false }).ok, false);
  assert.equal(cp.shouldSnapshot("/w/dir", { ...base, isFile: false }).ok, false);
  const big = cp.shouldSnapshot("/w/huge.bin", { ...base, sizeBytes: 9999 });
  assert.equal(big.ok, false);
  assert.match(big.why, /上限/);
});

test("快照判定：上限为 0 表示不限制", () => {
  assert.equal(
    cp.shouldSnapshot("/w/huge.bin", { isAbsolute: true, isFile: true, sizeBytes: 1e12, capBytes: 0, insideWorkspace: true }).ok,
    true,
  );
});

/* ════════ 三、索引：归属不能记错 ════════ */

test("索引：文件必须记到当前检查点名下，不能记到上一个", () => {
  /**
   * 拍快照发生在 tool_call，而"当前是哪个检查点"由 before_agent_start 定。
   * 中间隔着若干工具调用。指针错了会少还原一批文件，且**不报错**。
   */
  const idx = new cp.CheckpointIndex();
  idx.begin("e1", "第一个问题");
  idx.record({ path: "/w/a.txt", kind: "file", snapshotPath: "/s/a" });
  idx.begin("e2", "第二个问题");
  idx.record({ path: "/w/b.txt", kind: "file", snapshotPath: "/s/b" });

  assert.equal(idx.find("e1").files.length, 1);
  assert.equal(idx.find("e1").files[0].path, "/w/a.txt");
  assert.equal(idx.find("e2").files.length, 1);
  assert.equal(idx.find("e2").files[0].path, "/w/b.txt");
});

test("索引：没开检查点时的记录被拒绝（不能落到虚空里）", () => {
  const idx = new cp.CheckpointIndex();
  assert.equal(idx.record({ path: "/w/a.txt", kind: "absent" }), false);
  assert.equal(idx.all().length, 0);
});

test("索引：同一检查点内同一文件多次改动，保留最早的样子", () => {
  /**
   * 一个文件在一轮里常被 edit 多次。回退目标是"这一轮开始时它长什么样"，
   * 所以后到的快照不能覆盖先到的 —— 否则回退到的是中间态。
   */
  const idx = new cp.CheckpointIndex();
  idx.begin("e1", "x");
  assert.equal(idx.record({ path: "/w/a.txt", kind: "file", snapshotPath: "/s/first" }), true);
  assert.equal(idx.record({ path: "/w/a.txt", kind: "file", snapshotPath: "/s/second" }), false);
  assert.equal(idx.find("e1").files[0].snapshotPath, "/s/first");
});

test("索引：超出上限淘汰最旧的", () => {
  const idx = new cp.CheckpointIndex(3);
  for (let i = 1; i <= 5; i++) idx.begin(`e${i}`, `q${i}`);
  assert.deepEqual(idx.all().map((c) => c.entryId), ["e3", "e4", "e5"]);
});

/* ════════ 四、序列化往返 ════════ */

test("序列化：toJSON → fromJSON 无损（含 absent 状态）", () => {
  const idx = new cp.CheckpointIndex();
  idx.begin("e1", "改配置");
  idx.record({ path: "/w/a.txt", kind: "file", snapshotPath: "/s/a" });
  idx.record({ path: "/w/b.txt", kind: "absent" });

  const back = cp.CheckpointIndex.fromJSON(JSON.parse(JSON.stringify(idx.toJSON())));
  assert.deepEqual(back.toJSON(), idx.toJSON());
  /* absent 必须活着过去 —— 它是"该删"的唯一依据 */
  assert.equal(back.find("e1").files.find((f) => f.path === "/w/b.txt").kind, "absent");
});

test("序列化：畸形数据不抛异常（磁盘上的索引可能被手改坏）", () => {
  for (const junk of [null, 42, "x", [null], [{ entryId: "" }], [{ entryId: "ok", files: [{}] }]]) {
    const idx = cp.CheckpointIndex.fromJSON(junk);
    assert.ok(Array.isArray(idx.all()), `输入 ${JSON.stringify(junk)} 应返回可用索引`);
  }
});

/* ════════ 五、标签与范围 ════════ */

test("标签：压缩空白并截断，空消息有兜底文案", () => {
  assert.equal(cp.checkpointLabel("  帮我   改一下\n配置  "), "帮我 改一下 配置");
  assert.equal(cp.checkpointLabel(""), "(空消息)");
  const long = "很长的一句话".repeat(20);
  const lab = cp.checkpointLabel(long, 10);
  assert.ok(lab.length <= 10);
  assert.ok(lab.endsWith("…"));
});

test("回退范围：三种粒度都有中文标签", () => {
  assert.match(cp.scopeLabel("both"), /文件 \+ 对话/);
  assert.match(cp.scopeLabel("code"), /文件/);
  assert.match(cp.scopeLabel("conversation"), /对话/);
});
