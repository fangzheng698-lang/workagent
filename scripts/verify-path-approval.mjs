/**
 * 会话外路径审批门禁 —— 直接 import **编译产物**，不手抄判据。
 *
 * ## 为什么必须验真代码
 *
 * `unit.test.mjs` 里的路径守卫是"判据复刻"（纯字符串规则重写一遍）。
 * 那种测法测的是**我们以为的规则**，不是**实际跑的规则** —— 真代码改了
 * 而手抄版没同步，测试照样全绿（本项目历史踩过一次）。
 * 所以这里 `import dist-electron/plugins/enterprise/path-guard.js`，验的是真货。
 *
 * ## 要守住的契约
 *
 * 用户要的是"可读可写可删，但要弹审批卡让我确认"，所以：
 *   1. 会话内 → 直接放行（pass / rewrite），不该多问一次
 *   2. 会话外普通路径 → **approval**（不是 block）。之前一律硬拦，
 *      实测 trace 里连 `/Users/qz/Desktop` 和共享卷根都被拒，任务直接卡死
 *   3. 系统目录 / SSH 私钥 → **block**，且不接受审批豁免
 *   4. 相对路径借 `..` 逃逸 → block（目标不明确，不让人为模糊路径背书）
 *   5. `~/Desktop/x` 要被正确展开成绝对路径再去判定
 */
import assert from "node:assert/strict";
import * as path from "node:path";
import * as os from "node:os";
import { pathToFileURL } from "node:url";

const mod = await import(
  pathToFileURL(path.resolve("dist-electron/plugins/enterprise/path-guard.js")).href
);
const { decidePath } = mod;

let fails = 0;
const check = (label, fn) => {
  try {
    fn();
    console.log(`✅ ${label}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails++;
  }
};

const SESSION = "/Users/qz/CerebroWorkspace/tenant-east-gov/_conversations/c1";
const WCTX = {
  tenantId: "tenant-east-gov",
  conversationId: "c1",
  workspaceHost: "/Users/qz/CerebroWorkspace",
};

console.log(`编译产物：dist-electron/plugins/enterprise/path-guard.js`);
console.log(`会话目录：${SESSION}\n`);

check("会话内绝对路径 → 放行，不多问", () => {
  const d = decidePath("read", { path: `${SESSION}/a.md` }, WCTX);
  assert.ok(d.kind === "pass" || d.kind === "rewrite", `实际 ${d.kind}`);
});

check("会话内相对路径 → 归一到会话目录", () => {
  const d = decidePath("read", { path: "a.md" }, WCTX);
  assert.ok(d.kind === "rewrite" || d.kind === "pass", `实际 ${d.kind}`);
});

check("桌面文件 → 审批（不是硬拦）", () => {
  const d = decidePath("read", { path: "/Users/qz/Desktop/notes.md" }, WCTX);
  assert.equal(d.kind, "approval", `实际 ${d.kind}：${d.reason ?? ""}`);
  assert.equal(d.path, "/Users/qz/Desktop/notes.md");
});

check("写/删除类工具同样走审批（可读可写可删）", () => {
  for (const tool of ["write", "edit", "read"]) {
    const d = decidePath(tool, { path: "/Users/qz/Desktop/notes.md" }, WCTX);
    assert.equal(d.kind, "approval", `${tool} 实际 ${d.kind}`);
  }
});

check("共享卷根 → 审批（以前被硬拦）", () => {
  const d = decidePath("ls", { path: "/Users/qz/CerebroWorkspace" }, WCTX);
  assert.equal(d.kind, "approval", `实际 ${d.kind}`);
});

check("系统目录 → 硬拦，不接受审批", () => {
  for (const p of ["/etc/passwd", "/System/Library/x", "/usr/bin/x", "/var/log/x"]) {
    const d = decidePath("read", { path: p }, WCTX);
    assert.equal(d.kind, "block", `${p} 实际 ${d.kind}`);
  }
});

check("SSH 私钥目录 → 硬拦", () => {
  const d = decidePath("read", { path: path.join(os.homedir(), ".ssh/id_rsa") }, WCTX);
  assert.equal(d.kind, "block", `实际 ${d.kind}`);
});

check("~ 展开后再判定（模型常写 ~/Desktop/x）", () => {
  const d = decidePath("read", { path: "~/Desktop/x.md" }, WCTX);
  assert.equal(d.kind, "approval", `实际 ${d.kind}`);
  assert.equal(d.path, path.join(os.homedir(), "Desktop/x.md"));
});

check("相对路径借 .. 逃逸 → 拦（目标不明确不给审批）", () => {
  const d = decidePath("read", { path: "../../etc/passwd" }, WCTX);
  assert.equal(d.kind, "block", `实际 ${d.kind}`);
});

check("审批理由要写明可确认（交回给模型时也要可读）", () => {
  const d = decidePath("read", { path: "/Users/qz/Desktop/notes.md" }, WCTX);
  assert.ok(/审批/.test(d.reason ?? ""), `理由没提审批：${d.reason}`);
});

check("无 path 参数 → 放行（grep/find 的 cwd 语义）", () => {
  const d = decidePath("grep", { pattern: "x" }, WCTX);
  assert.equal(d.kind, "pass");
});

console.log("");
console.log(fails === 0 ? "路径审批门禁通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
