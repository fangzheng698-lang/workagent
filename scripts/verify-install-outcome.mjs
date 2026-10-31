/**
 * 安装双状态契约门禁（changed / application 分离）。
 *
 * ## 守的契约（DSH plugin-manager 的核心一课）
 *
 * 落盘（changed）与生效（application）是**独立观测**的两个结果：
 *   changed:true + application:"restart-required" = 写成功但没生效
 * 合成必须走 composeInstallOutcome 单点，写后必须回读。
 *
 * ## 变异
 *
 * 合成点如果允许调用方各自拼（ok:true 就报 applied），restart-required
 * 会被吞掉 —— 本门禁的"reload 失败必须可见"用例锁住它。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(path.resolve("dist-electron/cerebro/install-outcome.js")).href);
const { composeInstallOutcome, verifyWrittenFile } = mod;

let fails = 0;
const check = (label, fn) => {
  try {
    const note = fn();
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

/* ══════ 1. composeInstallOutcome 的四种组合 ══════ */

check("写失败 → failed（changed:false）", () => {
  const r = composeInstallOutcome({ ok: false, error: "磁盘满" }, { ok: true });
  assert.deepEqual(r, { changed: false, application: "failed", detail: "磁盘满" });
});
check("写成功 + reload 成功 → applied", () => {
  const r = composeInstallOutcome({ ok: true }, { ok: true });
  assert.equal(r.changed, true);
  assert.equal(r.application, "applied");
});
check("★ 写成功 + reload 失败 → restart-required（不能吞）", () => {
  const r = composeInstallOutcome({ ok: true }, { ok: false, error: "扩展未就绪" });
  assert.equal(r.changed, true);
  assert.equal(r.application, "restart-required");
  assert.match(r.detail, /重启/);
  assert.match(r.detail, /扩展未就绪/);
});
check("reload 为 null（未接运行时）→ applied（文件在即生效，重启后也生效）", () => {
  const r = composeInstallOutcome({ ok: true }, null);
  assert.equal(r.application, "applied");
});

/* ══════ 2. verifyWrittenFile ══════ */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verify-install-outcome-"));
const file = path.join(tmp, "SKILL.md");
const content = "---\nname: x\ndescription: d\n---\n\nbody line\n".repeat(200);

check("回读一致 → true", () => {
  fs.writeFileSync(file, content);
  assert.equal(verifyWrittenFile(file, content, (p) => fs.readFileSync(p, "utf-8")), true);
});
check("回读缺失 → false", () => {
  assert.equal(verifyWrittenFile(path.join(tmp, "nope.md"), content, () => null), false);
});
check("回读截断（长度变）→ false", () => {
  fs.writeFileSync(file, content.slice(0, content.length - 5));
  assert.equal(verifyWrittenFile(file, content, (p) => fs.readFileSync(p, "utf-8")), false);
});
check("回读长度同但前缀异 → false", () => {
  fs.writeFileSync(file, "X" + content.slice(1));
  assert.equal(verifyWrittenFile(file, content, (p) => fs.readFileSync(p, "utf-8")), false);
});
fs.rmSync(tmp, { recursive: true, force: true });

/* ══════ 3. 接线（源码级） ══════ */

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");
const rt = strip(fs.readFileSync("electron/pi-runtime.ts", "utf-8"));

check("★ 接线：installSkillFrom 走 composeInstallOutcome", () => {
  assert.ok(/composeInstallOutcome\(\{ ok: true \}, hot\)/.test(rt), "安装未走合成点");
});
check("★ 接线：installSkillFrom 写后回读", () => {
  assert.ok(/verifyWrittenFile\(r\.file, markdown,/.test(rt), "写后未回读");
});
check("★ 接线：uninstallSkill 也带双状态", () => {
  const start = rt.indexOf("async uninstallSkill");
  const body = rt.slice(start, start + 1500);
  assert.ok(/composeInstallOutcome/.test(body), "卸载未带双状态");
});

console.log(`\n${fails === 0 ? "✅ 安装双状态门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
