/**
 * 撤回流程全链路真实验证 —— 用真实记忆数据验证 user-revoked 真拦截。
 *
 * ## 数据来源与边界
 *
 * 记忆目录按运行时同一条规则解析（CortexWorkspace 优先，CerebroWorkspace
 * 兜底）。真实文件**只读不动**：先记整份 hash，结束时逐一比对；
 * 所有写操作都在 os.tmpdir 的沙箱副本上进行。
 *
 * ## 五个阶段
 *
 *   A  UI 删除路径等价登记（registerRevocation，真实事实文本）
 *   B  萃取拦截：真实管线（parseMemoryDiff → applyMemoryOps）吃一份
 *      含「逐字重写 / 缩短变体 / 拉长变体 / UPDATE 改写成撤回内容 /
 *      无关新事实」的模型 diff —— 前四个必须 user-revoked，
 *      无关那条必须正常落盘
 *   C  手动保存差分：移除=登记、加回=解除；解除后同一条 ADD 恢复放行
 *   D  真实文件守恒 + 真实目录零写入（不该出现 .revocations.json）
 *
 * 任何阶段失败立即退出非零。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

const home = process.env.HOME || "";
const root = [path.join(home, "CortexWorkspace"), path.join(home, "CerebroWorkspace")]
  .find((p) => fs.existsSync(p));
if (!root) {
  console.error("未找到真实工作区（CortexWorkspace / CerebroWorkspace 均不存在）");
  process.exit(1);
}
const realMem = path.join(root, "local", "memory");
if (!fs.existsSync(realMem)) {
  console.error(`真实记忆目录不存在：${realMem}`);
  process.exit(1);
}

const { registerRevocation, clearRevocation, loadRevocations, matchRevocation, applyManualSaveDiff } =
  await import("../dist-electron/plugins/enterprise/memory/memory-revocations.js");
const mo = await import("../dist-electron/memory-ops.js");

let passed = 0;
let failed = 0;
function check(name, cond, detail = "") {
  if (cond) {
    passed += 1;
    console.log(`  ✅ ${name}`);
  } else {
    failed += 1;
    console.error(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/* ── 真实文件清单与 hash 快照 ── */
const realFiles = fs
  .readdirSync(realMem, { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".md"))
  .map((f) => path.join(realMem, f));
const hashOf = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").slice(0, 16);
const beforeHashes = new Map(realFiles.map((p) => [p, hashOf(p)]));
console.log(`真实记忆目录：${realMem}（${realFiles.length} 个 .md，全部只读）`);

/* 沙箱：复制真实事实文件 */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-revoc-e2e-"));
for (const p of realFiles) {
  const rel = path.relative(realMem, p);
  const dst = path.join(sandbox, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(p, dst);
}

/* 撤回对象：真实记忆里的一条用户偏好（非敏感，可全文打印）。
 * 跨文件定位（域文件 / USER.md 都可能是家），layer 按所属文件决定：
 * USER.md 是 user 层，其余按 semantic 处理 —— 与运行时的落盘语义一致。 */
let target = null;
let targetFile = null;
let targetLayer = "semantic";
for (const p of realFiles) {
  const rel = path.relative(realMem, p);
  const dst = path.join(sandbox, rel);
  const bs = mo.splitBullets(fs.readFileSync(p, "utf8")).bullets;
  const hit = bs.find((b) => b.includes("贴全文原文"));
  if (hit) {
    target = hit;
    targetFile = dst;
    targetLayer = rel === "USER.md" ? "user" : "semantic";
    break;
  }
}
if (!target) {
  console.error("真实记忆中未找到预期事实（贴全文原文），请人工确认数据形态");
  process.exit(1);
}
console.log(`撤回对象（真实事实）：${target}`);
console.log(`所在文件：${path.relative(realMem, targetFile)}（${targetLayer} 层）`);
const normFull = target.replace(/[\s\p{P}\p{S}]/gu, "");

/* ── 阶段 A：UI 删除路径等价登记 ── */
console.log("\n阶段 A：UI 删除路径等价登记");
const reg = registerRevocation(sandbox, target, "ui-delete");
check("registerRevocation 落盘成功", reg.ok);
check("exact 命中（原文）", matchRevocation(target, loadRevocations(sandbox).revoked)?.kind === "exact");
const punctVariant = target.replace("。", "，").replace("，", "。");
check("exact 命中（标点互换变体）", matchRevocation(punctVariant, loadRevocations(sandbox).revoked)?.kind === "exact");

/* 模拟删除后的文件状态：事实已不在文件里 */
const fileText = fs.readFileSync(targetFile, "utf8");
const fileBullets = mo.splitBullets(fileText).bullets;
const afterDelete = fileBullets.filter((b) => b !== target).map((b) => `- ${b}`).join("\n") + "\n";
fs.writeFileSync(targetFile, afterDelete, "utf8");

/* ── 阶段 B：真实管线拦截 ── */
console.log("\n阶段 B：萃取管线拦截（parseMemoryDiff → applyMemoryOps，真实链路）");
const unrelated = "构建产物必须走 npm run build:ui 命令才会落 dist2 目录";
/**
 * 变体的形态由匹配规则决定：归一化互为包含。
 * 拉长变体 = 原句 + 追加语（新归一化 ⊇ 旧归一化）；
 * 缩短变体 = 归一化前缀截断（新归一化 ⊆ 旧归一化）。
 * 换词序/换措辞的非包含改写不在 variant 拦截范围（已知边界）。
 */
const extended = `${target}这是硬性要求`;
const shortened = normFull.slice(0, 15);
/* 真实文件里另一条事实，做无关 UPDATE 的改写目标（target 必须能在文件里解析到） */
const otherBullet = fileBullets.find((b) => b !== target && b.includes("样张")) ?? fileBullets.find((b) => b !== target);
const otherRewrite = otherBullet.replace(/。$/, "，细则从简。");
const modelDiff = [
  `ADD semantic: ${target}`,                                       // 逐字重写
  `ADD semantic: ${extended}`,                                     // 拉长变体
  `ADD semantic: ${shortened}`,                                    // 缩短变体
  `ADD semantic: ${unrelated}`,                                    // 无关新事实（应放行）
  `UPDATE semantic: 0=${target}`,                                     // 把现存条目改写成撤回内容（应拦）
  `UPDATE semantic: 0=${otherRewrite}`,                               // 无关更新（应放行）
].join("\n");
const ops = mo.parseMemoryDiff(modelDiff).map((op) => ({ ...op, layer: targetLayer }));
check("parseMemoryDiff 解析出 6 条操作", ops.length === 6, `实际 ${ops.length}`);
const revokedNow = loadRevocations(sandbox).revoked;
const res = mo.applyMemoryOps(afterDelete, ops, targetLayer, revokedNow);
const revokedSkips = res.skipped.filter((s) => s.reason === "user-revoked");
check("user-revoked 拦截 4 条（逐字/拉长/缩短/UPDATE 改写）",
  revokedSkips.length === 4, `实际 ${revokedSkips.length}：${JSON.stringify(res.skipped.map((s) => [s.op, s.reason]))}`);
check("无关新事实正常落盘", res.applied.some((op) => op.text === unrelated));
check("无关 UPDATE 正常落盘", res.applied.some((op) => op.text === otherRewrite));
check("最终文本不含撤回事实（逐字）", !res.text.includes(target));
check("最终文本不含撤回事实（归一化扫描）",
  !mo.splitBullets(res.text).bullets.some((b) => b.replace(/[\s\p{P}\p{S}]/gu, "").includes(normFull.slice(0, 10))));

/* ── 阶段 C：手动保存差分（移除=登记，加回=解除） ── */
console.log("\n阶段 C：手动保存差分 roundtrip");
const before = [...fileBullets];
const after = fileBullets.filter((b) => b !== target);
const diff = applyManualSaveDiff(sandbox, before, after);
check("移除一条 → 差分登记 +1", diff.revoked === 1, `实际 ${diff.revoked}`);
check("登记后模型 ADD 同一条被拒",
  mo.applyMemoryOps(afterDelete, [{ op: "ADD", layer: targetLayer, text: target }], targetLayer, loadRevocations(sandbox).revoked)
    .skipped.every((s) => s.reason === "user-revoked"));
const restore = applyManualSaveDiff(sandbox, after, before);
check("加回一条 → 差分解除登记", restore.cleared === 1, `实际 ${restore.cleared}`);
const afterClear = loadRevocations(sandbox).revoked;
check("解除后 matchRevocation 不再命中", matchRevocation(target, afterClear) === null);
check("解除后模型 ADD 同一条恢复放行",
  mo.applyMemoryOps(afterDelete, [{ op: "ADD", layer: targetLayer, text: target }], targetLayer, afterClear)
    .applied.length === 1);

/* ── 阶段 E：variant 误伤护栏（否定翻转 vs 附加否定从句） ── */
console.log("\n阶段 E：variant 误伤护栏");
const at = new Date().toISOString();
const negZh = { fpneg: { text: target, at, source: "ui-delete" } };
check("真实事实的否定改写不被误拦",
  matchRevocation(`不要${target}`, negZh) === null);
const negEn = "use npm run build:ui to rebuild dist2";
const negEnReg = { fpen: { text: negEn, at, source: "ui-delete" } };
check("英文否定翻转放行（do not use X）",
  matchRevocation("do not use npm run build:ui to rebuild dist2 in ci", negEnReg) === null);
check("英文肯定变体仍拦（please use X）",
  matchRevocation("please use npm run build:ui to rebuild dist2 now", negEnReg) !== null);
check("附加否定从句仍拦（X, do not only change source）",
  matchRevocation(`${negEn}, do not only change source`, negEnReg) !== null);
check("note/normal 中的 no/not 不算否定词",
  matchRevocation(`note that ${negEn} works`, negEnReg) !== null);

/* ── 阶段 D：真实文件守恒 ── */
console.log("\n阶段 D：真实文件守恒");
for (const [p, h] of beforeHashes) {
  check(`未动真实文件 ${path.relative(realMem, p)}`, fs.existsSync(p) && hashOf(p) === h);
}
check("真实记忆目录零写入（无 .revocations.json）", !fs.existsSync(path.join(realMem, ".revocations.json")));

fs.rmSync(sandbox, { recursive: true, force: true });
console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
