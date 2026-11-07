/**
 * 被拒检测门禁（纯逻辑，不依赖任何沙箱能否 apply）。
 *
 * ## 为什么这层必须被锁死
 *
 * `classifyDenial` 只有两种错法，且两种都很贵：
 *
 *   · **假阳性** —— 把普通失败判成"被沙箱拒"，模型于是去申请提权。
 *     提权卡弹多了，用户会条件反射点同意，提权就变成常态。
 *   · **假阴性** —— 真被拒却没识别，模型换写法重试。内核拒绝是
 *     确定性的，重试必然再失败，整轮对话耗在死循环里。
 *
 * 所以这里对每一条签名都做正反双测：该命中的必须命中，
 * 长得像但不该命中的必须不命中（`ENOENT`、语法错误、`command not found`）。
 *
 * ## 跑法
 *
 * 依赖 `dist-electron/cerebro/denial.js`（先 `npm run build:electron`
 * 或任一 electron 侧构建）。与 verify-seatbelt-profile.mjs 同一模式。
 */
import assert from "node:assert/strict";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(
  pathToFileURL(path.resolve("dist-electron/cerebro/denial.js")).href
);
const { classifyDenial, applyDenialRewrite } = mod;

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

const SBX = { mode: "seatbelt", allowNetwork: false, autonomous: false };
const SBX_AUTO = { mode: "seatbelt", allowNetwork: false, autonomous: true };
const DOCKER = { mode: "docker", allowNetwork: false, autonomous: false };
const NET_ON = { mode: "docker", allowNetwork: true, autonomous: false };

/* ───────────── 1. 必须命中：文件类 ───────────── */

check("errno：Operation not permitted 判为文件被拒", () => {
  const d = classifyDenial("cat: /Users/x/.ssh/id_rsa: Operation not permitted\n", 1, SBX);
  assert.equal(d.denied, true);
  assert.equal(d.kind, "file-system");
  assert.equal(d.evidence, "errno");
  return d.marker;
});

check("errno：docker 只读 rootfs 的 Read-only file system", () => {
  const d = classifyDenial("touch: cannot touch '/etc/x': Read-only file system", 1, DOCKER);
  assert.equal(d.denied, true);
  assert.equal(d.kind, "file-system");
});

check("seatbelt 内核日志：抓出动作与路径", () => {
  const d = classifyDenial(
    "zsh: operation not permitted\nSandbox: zsh(4471) deny(1) file-write-create /Users/x/Desktop/a.txt\n",
    1,
    SBX,
  );
  assert.equal(d.denied, true);
  assert.equal(d.evidence, "seatbelt-log");
  /* 路径必须被捞出来 —— 提权范围靠它，不然用户得自己填 */
  assert.equal(d.path, "/Users/x/Desktop/a.txt");
  return d.path;
});

/* ───────────── 2. 必须命中：网络类 ───────────── */

check("DNS：getaddrinfo ENOTFOUND 判为网络被拒", () => {
  const d = classifyDenial("Error: getaddrinfo ENOTFOUND registry.npmjs.org", 1, DOCKER);
  assert.equal(d.denied, true);
  assert.equal(d.kind, "network");
});

check("DNS：EAI_AGAIN 判为网络被拒", () => {
  const d = classifyDenial("npm ERR! network request failed: EAI_AGAIN", 1, SBX);
  assert.equal(d.denied, true);
  assert.equal(d.kind, "network");
});

check("egress 代理的拒绝文案也被识别", () => {
  const d = classifyDenial("curl: (56) blocked-by-allowlist evil.com:443", 1, NET_ON);
  assert.equal(d.denied, true);
  assert.equal(d.kind, "network");
  return d.evidence;
});

/* ───────────── 3. 必须**不**命中：假阳性会带来无谓提权 ───────────── */

check("ENOENT 不是被拒（文件真不存在）", () => {
  const d = classifyDenial("cat: /tmp/nope: No such file or directory", 1, SBX);
  assert.equal(d.denied, false);
});

check("命令不存在不是被拒", () => {
  const d = classifyDenial("zsh: command not found: rg", 127, SBX);
  assert.equal(d.denied, false);
});

check("退出码 0 一律不判（哪怕输出里有 permission 字样）", () => {
  const d = classifyDenial("Permission denied（这是 grep 出来的文本）", 0, SBX);
  assert.equal(d.denied, false);
});

check("mode=off 时不判 —— 那是真系统权限，得让模型看原文", () => {
  const d = classifyDenial("cat: Operation not permitted", 1, { ...SBX, mode: "off" });
  assert.equal(d.denied, false);
});

check("语法错误不是被拒", () => {
  const d = classifyDenial("zsh: parse error near `}'", 1, SBX);
  assert.equal(d.denied, false);
});

/* ───────────── 4. 动作建议分档 ───────────── */

check("网络被拒 → 申请附加权限（不直接要无沙箱）", () => {
  const d = classifyDenial("getaddrinfo EAI_AGAIN", 1, SBX_AUTO);
  assert.equal(d.action, "request-more-permissions");
  return d.action;
});

check("自主档下的文件被拒 → 建议直接提权", () => {
  const d = classifyDenial("Operation not permitted", 1, SBX_AUTO);
  assert.equal(d.action, "escalate-unsandboxed");
});

check("非自主档下的文件被拒 → 先申请附加权限", () => {
  const d = classifyDenial("Operation not permitted", 1, SBX);
  assert.equal(d.action, "request-more-permissions");
});

/* ───────────── 5. 改写文本必须让模型"不再重试同一写法" ───────────── */

check("改写文本明确禁止原样重试", () => {
  const d = classifyDenial("cat: Operation not permitted", 1, SBX);
  assert.ok(d.rewrite.includes("不要"), "缺少禁止重试的措辞");
  assert.ok(/重试必然再失败/.test(d.rewrite), "缺少「重试必然失败」的判断依据");
});

check("改写不吞原文（细节仍需可见）", () => {
  const raw = "cat: operation not permitted";
  const d = classifyDenial(raw, 1, SBX);
  const merged = applyDenialRewrite(raw, d);
  assert.ok(merged.endsWith(raw), "原文必须在改写之后原样保留");
  assert.ok(merged.startsWith(d.rewrite.slice(0, 10)), "改写必须在前");
});

check("未判定为拒绝时 applyDenialRewrite 原样返回", () => {
  const raw = "hello";
  const d = classifyDenial(raw, 0, SBX);
  assert.equal(applyDenialRewrite(raw, d), raw);
});

/* ───────────── 6. 断网时网络被拒的措辞要说清"本来就没网" ───────────── */

check("allowNetwork=false 时措辞点明「当前沙箱没有出网能力」", () => {
  const d = classifyDenial("getaddrinfo EAI_AGAIN", 1, SBX);
  assert.ok(d.rewrite.includes("没有出网能力"), d.rewrite.slice(0, 80));
});

check("allowNetwork=true 时措辞指向白名单而不是「没网」", () => {
  const d = classifyDenial("curl: blocked-by-allowlist", 1, NET_ON);
  assert.ok(d.rewrite.includes("白名单"), d.rewrite.slice(0, 80));
});

console.log(
  fails === 0
    ? `\n全部通过（被拒检测 · 16 项）`
    : `\n${fails} 项失败`,
);
process.exit(fails === 0 ? 0 : 1);
