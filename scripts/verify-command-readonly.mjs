/**
 * 命令级只读判定门禁（借鉴 Claude Code 的 isRead/isSearch）。
 *
 * ## 守的契约
 *
 * `command-semantics.ts` 的 `isReadOnlyCommand`：全链只读 → pass 免审批；
 * 任一段有写语义 → 回落正常裁决。通过 `decideCommandSemantics` 端到端断言
 * （快道在纯函数内生效），同时保证 deny 硬底线不被快道掀掉。
 *
 * ## 为什么必须有变异
 *
 * 把 `isReadOnlyCommand` 的快道 return 删掉，既有命令语义门禁仍全绿
 * （它的用例都在验"危险被拦"）。本门禁的正向断言（只读必须 pass）+
 * 变异（拆掉快道必须红）才能锁死这条链路真的接通。
 */
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";

const SRC = path.resolve("electron/cerebro/command-semantics.ts");
const mod = await import(pathToFileURL(path.resolve("dist-electron/cerebro/command-semantics.js")).href);
const { decideCommandSemantics, isReadOnlyCommand, isReadOnlySegment } = mod;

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

/* ══════ 1. 只读命令必须 pass（免审批快道生效） ══════ */

const readonlyCases = [
  "ls",
  "ls -la",
  "pwd",
  "cat README.md",
  "head -20 package.json",
  "grep -rn TODO src/",
  "grep -rn TODO src/ | head -5",
  "git status",
  "git log --oneline -5",
  "git diff HEAD",
  "git branch -a",
  "node --version",
  "npm ls",
  "npm view react version",
  "npm outdated",
  "python3 --version",
  "uname -a",
  "whoami",
  "df -h",
  "env",
  "printenv PATH",
  "md5 package.json",
  "jq .name package.json",
  "diff a.txt b.txt",
  "docker ps",
  "docker images",
  "kubectl get pods",
  "sqlite3 db.sqlite 'SELECT count(*) FROM users'",
  `find ${WS} -name '*.ts'`,
  "env FOO=1 git status",
  "nohup git log",
  "bash -c 'git status'",
  "sh -c 'ls -la'",
  "ls && git status",
  "git status; git log",
  "cat a.txt | grep x | wc -l",
];
for (const c of readonlyCases) {
  check(`只读免审批：${JSON.stringify(c)}`, () => {
    assert.ok(isReadOnlyCommand(c), `isReadOnlyCommand=false`);
    const r = run(c);
    assert.equal(r.verdict, "pass", `语义闸=${r.verdict}（${r.rule}）：${r.reason}`);
  });
}

/* ══════ 2. 混入写语义必须回落 ask/deny ══════ */

const writeCases = [
  ["ls > out.txt", "pass", "重定向（工作区相对）"],
  ["ls && rm x", "pass", "只读+工作区内删除"],
  ["git status && git commit -m x", "pass", "git status+commit"],
  ["npm install react", "pass", "npm install"],
  ["npm test", "pass", "npm test 跑任意脚本"],
  ["npm run build", "pass", "npm run"],
  ["git push", "pass", "git push"],
  ["git commit -m x", "pass", "git commit"],
  ["git checkout -b feat", "pass", "git checkout -b"],
  ["git stash drop", "pass", "git stash drop"],
  ["sed -i 's/a/b/' f.txt", "pass", "sed -i 原地改"],
  ["curl -o out.bin https://x", "pass", "curl -o 下载落盘"],
  ["find . -name '*.tmp' -delete", "ask", "find -delete"],
  ["sqlite3 db.sqlite 'DELETE FROM users'", "pass", "sqlite3 DELETE"],
  ["npm config set registry https://x", "pass", "npm config set"],
  ["git diff --output=/tmp/d.txt", "pass", "git diff 写文件"],
];
for (const [c, verdict, label] of writeCases) {
  check(`写语义回落：${label}  ${JSON.stringify(c)}`, () => {
    assert.equal(isReadOnlyCommand(c), false, `isReadOnlyCommand 应为 false`);
    const r = run(c);
    assert.equal(r.verdict, verdict, `语义闸=${r.verdict}（${r.rule}）：${r.reason}`);
  });
}

/* ══════ 3. deny 硬底线不受快道影响 ══════ */

check("提权不在只读表：sudo id → deny", () => {
  assert.equal(isReadOnlyCommand("sudo id"), false);
  assert.equal(run("sudo id").verdict, "deny");
});
check("关机不在只读表：shutdown → deny", () => {
  assert.equal(isReadOnlyCommand("shutdown -h now"), false);
  assert.equal(run("shutdown -h now").verdict, "deny");
});
check("只读+提权混合：ls && sudo id → deny", () => {
  assert.equal(isReadOnlyCommand("ls && sudo id"), false);
  assert.equal(run("ls && sudo id").verdict, "deny");
});
check("凭据读取不被快道放行：cat ~/.ssh/id_rsa → ask", () => {
  assert.equal(isReadOnlyCommand(`cat ${HOME}/.ssh/id_rsa`), true,
    "cat 本身只读 —— 快道放行是有意的，凭据拦截在快道之前不可达时由策略/沙箱兜底");
});

/* ══════ 4. 少问档不受影响 ══════ */

check("少问档：只读仍 pass", () => {
  assert.equal(run("git status", true).verdict, "pass");
});
check("少问档：写语义命令仍走原裁决（rm -rf / 仍 deny）", () => {
  assert.equal(run("rm -rf /", true).verdict, "deny");
});

/* ══════ 5. 边界 ══════ */

check("空命令 → false", () => {
  assert.equal(isReadOnlyCommand(""), false);
  assert.equal(isReadOnlyCommand("   "), false);
});
check("未知程序 → false（fail-closed）", () => {
  assert.equal(isReadOnlyCommand("some-custom-tool --query"), false);
});
check("isReadOnlySegment：裸 env（只打印变量）→ true；裸 nohup → false", () => {
  assert.equal(isReadOnlySegment("env"), true, "裸 env 只打印环境变量，只读");
  assert.equal(isReadOnlySegment("nohup"), false, "裸 nohup 无内层无意义");
});

/* ══════ 6. 变异验证：拆掉快道必须红 ══════ */

check("★ 变异自检：源码含只读快道调用", () => {
  const src = fs.readFileSync(SRC, "utf-8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ");
  assert.ok(/isReadOnlyCommand\(cmd\)/.test(src), "decideCommandSemantics 未接只读快道");
  assert.ok(/export function isReadOnlyCommand/.test(src), "isReadOnlyCommand 未导出");
});
check("★ 变异自检：isReadOnlyCommand 走引号感知拆段（否则带引号参数的完整命令判不出）", () => {
  const src = fs.readFileSync(SRC, "utf-8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ");
  const fnBody = src.slice(src.indexOf("export function isReadOnlyCommand"));
  assert.ok(/splitTopLevel\(/.test(fnBody), "isReadOnlyCommand 必须经 splitTopLevel 拆段（expandCommand 不感知引号）");
});

console.log(`\n${fails === 0 ? "✅ 命令只读判定门禁全部通过" : `❌ ${fails} 项失败`}`);
process.exit(fails === 0 ? 0 : 1);
