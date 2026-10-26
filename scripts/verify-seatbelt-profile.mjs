/**
 * seatbelt profile 生成器门禁（纯逻辑，不依赖能否 apply）。
 *
 * 这层之所以要单独测：profile 生成错了，沙盒**要么形同虚设、要么把
 * 正常操作全拒掉**，而两种情况都不会报错 —— 前者更危险。
 *
 * 断言重心是三条实测得来的硬规则：
 *   1. `deny default` 必须在最前（细粒度 deny 只在它之下生效）
 *   2. 路径必须是真实路径（`/tmp` → `/private/tmp`，否则规则静默失效）
 *   3. 读必须整体放开（否则连 shell 都起不来，且无 stderr）
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(path.resolve("dist-electron/cerebro/seatbelt-profile.js")).href);
const { buildProfile, buildProfileFromConfig, realPath } = mod;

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

const WS = "/private/tmp/cortex-prof-ws";

check("★ 基线必须是 deny default，且在最前", () => {
  const p = buildProfile({ workspace: WS, mounts: [] });
  const lines = p.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith(";;"));
  assert.equal(lines[0], "(version 1)");
  assert.equal(lines[1], "(deny default)", `实际第 2 行：${lines[1]}`);
  // 不允许出现 allow default（会让所有细粒度 deny 失效）
  assert.ok(!p.includes("(allow default)"), "出现了 (allow default)，细粒度 deny 会全部失效");
});

check("★ 文件读必须整体放开（否则 shell 起不来且无 stderr）", () => {
  const p = buildProfile({ workspace: WS, mounts: [] });
  assert.ok(p.includes("(allow file-read*)"), "缺 (allow file-read*)，进程会被信号杀掉");
});

check("★ 工作区路径被转成真实路径", () => {
  const p = buildProfile({ workspace: "/tmp/prof-ws-test", mounts: [] });
  assert.ok(p.includes("/private/tmp/prof-ws-test"), `未规范化：${p}`);
  assert.ok(!p.includes('" /tmp/'), "留下了未规范化的 /tmp 路径");
});

check("★ 符号链接：/tmp 映射到 /private/tmp", () => {
  assert.equal(realPath("/tmp"), "/private/tmp");
  assert.equal(realPath("/tmp/abc"), "/private/tmp/abc");
});

check("挂载：读写删全给 → allow file-write*", () => {
  const d = fs.mkdtempSync("/private/tmp/cortex-prof-rw-");
  const p = buildProfile({
    workspace: WS,
    mounts: [{ path: d, read: true, write: true, delete: true }],
  });
  assert.ok(p.includes(`(allow file-write* (subpath "${d}"))`), p);
  fs.rmSync(d, { recursive: true, force: true });
});

check("★ 挂载：可写不可删 → 不放开写（保守一侧）", () => {
  const d = fs.mkdtempSync("/private/tmp/cortex-prof-wn-");
  const p = buildProfile({
    workspace: WS,
    mounts: [{ path: d, read: true, write: true, delete: false }],
  });
  assert.ok(!p.includes(`(allow file-write* (subpath "${d}"))`), "授予了写权限，但用户只给写没给删");
  assert.ok(p.includes("只读"), "缺少只读说明");
  fs.rmSync(d, { recursive: true, force: true });
});

check("挂载：只给读 → 只读，且不出现写规则", () => {
  const d = fs.mkdtempSync("/private/tmp/cortex-prof-ro-");
  const p = buildProfile({ workspace: WS, mounts: [{ path: d, read: true, write: false, delete: false }] });
  assert.ok(!p.includes(`(subpath "${d}"))`), "只读挂载不该出现任何 subpath 规则");
  fs.rmSync(d, { recursive: true, force: true });
});

check("挂载：连读都不给 → 完全跳过", () => {
  const d = fs.mkdtempSync("/private/tmp/cortex-prof-nr-");
  const p = buildProfile({ workspace: WS, mounts: [{ path: d, read: false, write: true, delete: true }] });
  assert.ok(!p.includes(d), "未授予读，却出现在 profile 里");
  fs.rmSync(d, { recursive: true, force: true });
});

check("★ 禁止执行：deny 在 allow process* 之后（后写者胜）", () => {
  const p = buildProfile({ workspace: WS, mounts: [], forbiddenPrograms: ["/bin/cat"] });
  const allowIdx = p.indexOf("(allow process*)");
  const denyIdx = p.indexOf('(deny process-exec (literal "/bin/cat"))');
  assert.ok(allowIdx >= 0, "缺 allow process*");
  assert.ok(denyIdx > allowIdx, "deny 必须写在 allow 之后，否则被覆盖");
});

check("禁止执行：多个程序逐个生成", () => {
  const p = buildProfile({ workspace: WS, mounts: [], forbiddenPrograms: ["/bin/cat", "/usr/bin/curl"] });
  assert.ok(p.includes('(deny process-exec (literal "/bin/cat"))'));
  assert.ok(p.includes('(deny process-exec (literal "/usr/bin/curl"))'));
});

check("禁网：denyNetwork=true → 出现 deny network*", () => {
  const p = buildProfile({ workspace: WS, mounts: [], denyNetwork: true });
  assert.ok(p.includes("(deny network*)"));
});

check("★ 给网：不出现 deny network*（域名裁决交给代理层）", () => {
  const p = buildProfile({ workspace: WS, mounts: [], denyNetwork: false, allowNetwork: true });
  assert.ok(!p.includes("(deny network*)"), "给了网却仍断网");
});

check("★ 敏感路径必须有 deny（读全开之上必须兜住）", () => {
  const p = buildProfile({ workspace: WS, mounts: [] });
  assert.ok(p.includes("(deny file-read*"), "缺少敏感路径 deny —— 读全开等于所有凭据都暴露");
  // 至少覆盖 ssh 与 aws 这两类高频凭据
  assert.match(p, /\.ssh/, "缺 .ssh 保护");
  assert.ok(/aws|\.netrc|\.npmrc/.test(p), "缺少云凭据类保护");
});

check("★ 敏感路径 deny 必须写在 file-read* 之后（后写者胜）", () => {
  const p = buildProfile({ workspace: WS, mounts: [] });
  const allowIdx = p.indexOf("(allow file-read*)");
  const denyIdx = p.indexOf("(deny file-read*");
  assert.ok(allowIdx >= 0 && denyIdx > allowIdx, `顺序错：allow=${allowIdx} deny=${denyIdx}`);
});

check("工作区默认可删（不产生 unlink deny）", () => {
  const p = buildProfile({ workspace: WS, mounts: [] });
  assert.ok(!p.includes("(deny file-write-unlink"), p);
});

check("工作区不可删：workspaceCanDelete=false 时产生 unlink deny", () => {
  const p = buildProfile({ workspace: WS, mounts: [], workspaceCanDelete: false });
  assert.ok(p.includes("(deny file-write-unlink (subpath"), p);
});

check("路径含引号时正确转义", () => {
  const p = buildProfile({ workspace: '/private/tmp/we"ird', mounts: [] });
  assert.ok(p.includes('\\"ird'), `转义缺失：${p}`);
});

check("空路径不会产生 (subpath \"\")（语义上是当前目录，极危险）", () => {
  const p = buildProfile({ workspace: WS, mounts: [{ path: "", read: true, write: true, delete: true }] });
  assert.ok(!p.includes('(subpath "")'), "出现了空 subpath");
});

check("从 SandboxConfig 生成：allowNetwork=false → 断网", () => {
  const cfg = {
    mode: "docker", image: "x", shell: "sh", allowNetwork: false,
    egress: { enabled: false, default: "deny", rules: [] },
    mounts: [], process: { enabled: false, allowed: [], denied: [] },
    memoryMB: 512, cpus: 1, pidsLimit: 64, timeoutSec: 30, failClosed: true,
  };
  const p = buildProfileFromConfig(WS, cfg);
  assert.ok(p.includes("(deny network*)"), p);
});

check("从 SandboxConfig 生成：allowNetwork=true → 不断网", () => {
  const cfg = {
    mode: "docker", image: "x", shell: "sh", allowNetwork: true,
    egress: { enabled: true, default: "deny", rules: [] },
    mounts: [], process: { enabled: false, allowed: [], denied: [] },
    memoryMB: 512, cpus: 1, pidsLimit: 64, timeoutSec: 30, failClosed: true,
  };
  const p = buildProfileFromConfig(WS, cfg);
  assert.ok(!p.includes("(deny network*)"), p);
});

check("生成的 profile 能被 seatbelt 解析（语法自检）", () => {
  /**
   * 语法错会让 `sandbox_init` 返回 126，且报错里带 `unbound variable`。
   * 这里只能做静态检查（能否 apply 取决于环境），但能挡住低级错误。
   */
  const p = buildProfile({
    workspace: WS,
    mounts: [],
    forbiddenPrograms: ["/bin/cat"],
    denyNetwork: true,
  });
  // 括号必须平衡
  let depth = 0;
  for (const ch of p.replace(/;;.*$/gm, "")) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    assert.ok(depth >= 0, "括号提前闭合");
  }
  assert.equal(depth, 0, `括号不平衡：${depth}`);
});

console.log(`\n${fails === 0 ? "✅ profile 生成器门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
