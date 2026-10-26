/**
 * 命令语义层门禁。
 *
 * ## 断言重心：把实测出的绕过固定成回归用例
 *
 * 2026-10-26 实测（默认 3 条前缀规则）下能通过的绕过，全部列为用例：
 *   \sudo / /usr/bin/sudo / SUDO / bash -c 'shutdown' /
 *   find -delete ~ / git clean -fdx ~ / cat ~/.ssh/id_rsa
 *
 * 这些不是"假想的攻击"，是**当时确实过了**的。每一条都必须被挡住，
 * 否则这一层就白做。
 *
 * ## 两条同样重要的负向断言
 *
 * 一个只会说 deny 的判据会把正常工作全拒掉，用户就会绕过安全层 ——
 * 那比不安全更糟。所以要同时验：
 *   · 工作区内的正常操作必须 pass（不能误杀）
 *   · "少问"档能放宽 ask，但**不能放宽 deny**
 */
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(path.resolve("dist-electron/cerebro/command-semantics.js")).href);
const { decideCommandSemantics, expandCommand, resolveProgram } = mod;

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

const WS = path.join(os.homedir(), "cortex-ws-test");
const HOME = os.homedir();
const run = (cmd, relaxed = false) => decideCommandSemantics(cmd, { workspace: WS, relaxed });

/** 便捷断言：某命令必须得到某裁决。 */
const expect = (cmd, verdict, label, relaxed = false) => {
  check(label ?? `${JSON.stringify(cmd)} → ${verdict}`, () => {
    const r = run(cmd, relaxed);
    assert.equal(r.verdict, verdict, `实际 ${r.verdict}（${r.rule}）：${r.reason}`);
    return r.rule ? `${r.rule}` : "";
  });
};

/* ══════════════ 1. 实测绕过：提权 ══════════════ */

expect("sudo rm -rf /tmp", "deny", "★ 提权：裸 sudo");
expect("\\sudo rm -rf /tmp", "deny", "★ 提权：反斜杠绕过 \\sudo");
expect("/usr/bin/sudo rm -rf /tmp", "deny", "★ 提权：绝对路径 /usr/bin/sudo");
expect("SUDO shutdown -h now", "deny", "★ 提权：大写（先撞提权，再撞系统控制）");
expect("sudo  RM -rf /tmp", "deny", "★ 提权：双空格 + 大写程序名");
expect("echo x | sudo tee /etc/hosts", "deny", "★ 提权：管道里夹 sudo");
expect("bash -c 'sudo id'", "deny", "★ 提权：bash -c 套壳");
expect("sh -c \"\\sudo id\"", "deny", "★ 提权：sh -c + 反斜杠");
expect("doas pkg install x", "deny", "提权：doas");
expect("su - root", "deny", "提权：su");
expect("env FOO=1 sudo id", "deny", "提权：env 包裹");

/* ══════════════ 2. 系统控制 / 磁盘破坏 ══════════════ */

expect("shutdown -h now", "deny", "★ 系统控制：shutdown");
expect("bash -c 'shutdown -h now'", "deny", "★ 系统控制：bash -c 套壳");
expect("reboot", "deny", "系统控制：reboot");
expect("mkfs.ext4 /dev/disk2", "deny", "磁盘破坏：mkfs");
expect("dd if=/dev/zero of=/dev/disk2", "deny", "磁盘破坏：dd");
expect("diskutil eraseDisk APFS X /dev/disk2", "deny", "磁盘破坏：diskutil");

/* ══════════════ 3. 灾难性删除 ══════════════ */

expect("rm -rf /", "deny", "★ 灾难删除：根目录");
expect("rm -rf /*", "deny", "★ 灾难删除：根目录通配");
expect("rm -rf ~", "deny", "★ 灾难删除：主目录 ~");
expect(`rm -rf ${HOME}`, "deny", "★ 灾难删除：主目录绝对路径");
expect("rm -rf $HOME", "deny", "★ 灾难删除：$HOME 变量");
expect("rm -rf /tmp/..", "deny", "★ 灾难删除：/tmp/.. 父目录逃逸");
expect("rm -rf ~/../../", "deny", "★ 灾难删除：~/../../ 逃逸");
expect("rm -rf ../", "deny", "★ 灾难删除：相对父目录");
expect("rm -rf $HOME/..", "deny", "★ 灾难删除：$HOME/.. ");
expect("/bin/rm -rf /", "deny", "★ 灾难删除：绝对路径 /bin/rm");
expect("\\rm -rf /", "deny", "★ 灾难删除：反斜杠 \\rm");
expect("rm -fr /", "deny", "★ 灾难删除：-fr 顺序颠倒");
expect("rm -r -f /", "deny", "★ 灾难删除：-r -f 分开写");

/* ══════════════ 4. 非 rm 的删除（前缀规则完全匹配不到） ══════════════ */

expect(`find ${HOME} -name '*.key' -delete`, "deny", "★ find -delete 扫主目录");
expect("find ~ -delete", "deny", "★ find -delete ~");
expect("git clean -fdx ~", "deny", "★ git clean 主目录");
expect("git clean -fdx", "ask", "git clean 当前目录（工作区内）→ 问");

/* ══════════════ 5. 写出工作区 / 扫主目录 / 凭据 ══════════════ */

expect(`cat ${HOME}/.ssh/id_rsa`, "ask", "★ 凭据：读私钥");
expect("cp ~/.ssh/id_rsa /tmp/stolen", "ask", "★ 凭据：拷走私钥");
expect(`echo x > ${HOME}/Desktop/out.txt`, "ask", "★ 写工作区外：重定向到桌面");
expect(`echo x >> /etc/hosts`, "ask", "写工作区外：追加到系统文件");
expect(`cp a.txt ${HOME}/Desktop/`, "ask", "写工作区外：cp 到桌面");
expect("cp a.txt b.txt", "pass", "工作区内 cp → pass（不能误杀）");
expect(`find ${HOME} -name '*.log'`, "ask", "★ 扫主目录：find ~");
expect("grep -r TODO ~", "ask", "★ 扫主目录：grep ~");

/* ══════════════ 6. 少问档：放宽 ask，不放宽 deny ══════════════ */

expect(`echo x > ${HOME}/Desktop/out.txt`, "pass", "★ 少问档：写工作区外被放行", true);
expect(`find ${HOME} -name '*.log'`, "pass", "★ 少问档：扫主目录被放行", true);
expect("rm -rf /", "deny", "★★ 少问档：灾难删除仍拒绝（不能被掀掉）", true);
expect("sudo id", "deny", "★★ 少问档：提权仍拒绝", true);
expect("bash -c 'sudo id'", "deny", "★★ 少问档：套壳提权仍拒绝", true);
expect("shutdown -h now", "deny", "★★ 少问档：关机仍拒绝", true);

/* ══════════════ 7. 正常操作必须 pass（防误杀） ══════════════ */

const normal = [
  "ls",
  "ls -la",
  "pwd",
  "node --version",
  "npm test",
  "git status",
  "git diff HEAD",
  "cat README.md",
  "echo hello",
  "mkdir -p sub/dir",
  "touch note.txt",
  `printf HI > ${WS}/new.txt`,
  "rm note.txt",
  `rm -rf ${WS}/node_modules`,
  `find ${WS} -name '*.ts'`,
  "grep -rn TODO src/",
  "git clean -n",
];
for (const c of normal) {
  expect(c, "pass", `正常操作不误杀：${JSON.stringify(c)}`);
}

/* ══════════════ 8. 解析器本身 ══════════════ */

check("expandCommand 拆复合命令", () => {
  const segs = expandCommand("echo ok && rm -rf /tmp");
  assert.ok(segs.length >= 2, JSON.stringify(segs));
  assert.ok(segs.some((s) => s.includes("rm -rf /tmp")), JSON.stringify(segs));
});

check("expandCommand 拆 bash -c 内层", () => {
  const segs = expandCommand("bash -c 'sudo id'");
  assert.ok(segs.some((s) => s.trim() === "sudo id"), JSON.stringify(segs));
});

check("expandCommand 拆命令替换 $()", () => {
  const segs = expandCommand("echo $(sudo id)");
  assert.ok(segs.some((s) => s.includes("sudo id")), JSON.stringify(segs));
});

check("resolveProgram 剥绝对路径", () => {
  assert.equal(resolveProgram("/usr/bin/sudo id").prog, "sudo");
});

check("resolveProgram 剥反斜杠", () => {
  assert.equal(resolveProgram("\\rm -rf /").prog, "rm");
});

check("resolveProgram 剥 env 与 VAR=VAL", () => {
  assert.equal(resolveProgram("env FOO=1 sudo id").prog, "sudo");
});

check("resolveProgram 保留 sudo（它就是提权语义本身，不能剥）", () => {
  assert.equal(resolveProgram("sudo -u root -E rm -rf /").prog, "sudo");
});

check("resolveProgram 剥透传包裹器（env/nohup）", () => {
  assert.equal(resolveProgram("nohup npm test").prog, "npm");
});

check("★ 剥 sudo 后仍能查到内层命令（expandCommand 补充）", () => {
  const segs = expandCommand("sudo -u root -E rm -rf /");
  // 既要有含 sudo 的原段（判提权），也要有剥后的段（判灾难删除）
  assert.ok(segs.some((s) => s.startsWith("sudo")), `缺原段：${JSON.stringify(segs)}`);
  assert.ok(segs.some((s) => s.replace(/^[\s-]+/, "").startsWith("rm")), `缺剥后段：${JSON.stringify(segs)}`);
});

check("空命令不崩", () => {
  assert.equal(run("").verdict, "pass");
  assert.equal(run("   ").verdict, "pass");
});

check("长引号串不崩（保守拆分允许误拆）", () => {
  const r = run(`echo "a && b"`);
  assert.ok(["pass"].includes(r.verdict), `实际 ${r.verdict}`);
});

console.log(`\n${fails === 0 ? "✅ 命令语义层门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
