/**
 * 规则级审批的纯逻辑单测。
 *
 * 用 esbuild 打包引入（与 checkpoint.test.mjs 同法），避免 node --test
 * 跑不了 .ts、又不想把逻辑复制一份进测试（复制出来的那份迟早和源码漂）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const out = path.join(os.tmpdir(), `approval-rules-${process.pid}-${Date.now()}.mjs`);
await build({
  entryPoints: ["electron/plugins/enterprise/approval-rules.ts"],
  bundle: true,
  format: "esm",
  outfile: out,
  logLevel: "silent",
  platform: "node",
});
const {
  parseRule,
  parseRules,
  matchesRule,
  decideByRules,
  extractRuleValue,
  normalizeCommand,
  normalizePath,
} = await import(`file://${out}`);
fs.rmSync(out, { force: true });

/* ─────────────────── 解析 ─────────────────── */

test("解析：只有工具名", () => {
  const r = parseRule("deny", "bash");
  assert.equal(r.tool, "bash");
  assert.equal(r.pattern, null);
  assert.equal(r.action, "deny");
});

test("解析：工具名大小写归一", () => {
  assert.equal(parseRule("allow", "Bash")?.tool, "bash");
});

test("解析：前缀模式去掉 :* 标记", () => {
  const r = parseRule("deny", "bash(git push:*)");
  assert.equal(r.tool, "bash");
  assert.equal(r.pattern, "git push");
  assert.equal(r.prefix, true);
});

test("解析：路径模式原样保留", () => {
  const r = parseRule("deny", "read(./.env)");
  assert.equal(r.pattern, "./.env");
  assert.equal(r.prefix, false);
});

test("解析：非法一律返回 null（不能当成 allow）", () => {
  assert.equal(parseRule("maybe", "bash"), null);
  assert.equal(parseRule("allow", ""), null);
  assert.equal(parseRule("allow", "bash("), null);
  assert.equal(parseRule("allow", "bash()"), null);
  assert.equal(parseRule("allow", "有中文"), null);
  assert.equal(parseRule("allow", 123), null);
});

test("解析：扁平与分组两种配置形式都支持", () => {
  const flat = parseRules({ deny: ["bash(git push:*)"], allow: ["bash(git status)"] });
  assert.equal(flat.length, 2);
  assert.equal(flat.every((r) => r.scope === "user"), true);

  const grouped = parseRules({
    user: { allow: ["bash(ls)"] },
    project: { deny: ["bash(rm:*)"] },
  });
  assert.equal(grouped.length, 2);
  assert.equal(grouped.find((r) => r.action === "deny")?.scope, "project");
});

test("解析：配置里的垃圾条目静默丢弃，不影响其他规则", () => {
  const rules = parseRules({ deny: ["bash(rm:*)", null, 42, ""], allow: ["bash(ls)"] });
  assert.equal(rules.length, 2);
});

/* ─────────────────── 匹配 ─────────────────── */

test("匹配：无模式规则只看工具名", () => {
  const r = parseRule("allow", "bash");
  assert.equal(matchesRule(r, "bash", "rm -rf /"), true);
  assert.equal(matchesRule(r, "read", "x"), false);
});

test("匹配：前缀模式命中以该串开头的命令", () => {
  const r = parseRule("deny", "bash(git push:*)");
  assert.equal(matchesRule(r, "bash", "git push"), true);
  assert.equal(matchesRule(r, "bash", "git push origin main"), true);
  assert.equal(matchesRule(r, "bash", "git status"), false);
});

test("匹配：前缀模式不误伤同名开头（git pushx 不该命中）", () => {
  const r = parseRule("deny", "bash(git push:*)");
  assert.equal(matchesRule(r, "bash", "git pushx"), false);
});

test("匹配：多余空白不影响判定", () => {
  const r = parseRule("deny", "bash(git push:*)");
  assert.equal(matchesRule(r, "bash", "git   push   origin"), true);
  assert.equal(normalizeCommand("  a   b  "), "a b");
});

test("匹配：路径 glob 的 ** 可跨目录，* 不可", () => {
  const star = parseRule("deny", "write(src/*.ts)");
  assert.equal(matchesRule(star, "write", "./src/a.ts"), true);
  assert.equal(matchesRule(star, "write", "./src/deep/a.ts"), false);

  const deep = parseRule("deny", "write(src/**)");
  assert.equal(matchesRule(deep, "write", "./src/deep/a.ts"), true);
});

test("匹配：.env 与 .env.local 用 *. 形式区分", () => {
  const exact = parseRule("deny", "read(./.env)");
  assert.equal(matchesRule(exact, "read", "./.env"), true);
  assert.equal(matchesRule(exact, "read", "./.env.local"), false);

  const glob = parseRule("deny", "read(./.env*)");
  assert.equal(matchesRule(glob, "read", "./.env.local"), true);
});

test("匹配：有模式但调用没给值 → 不命中（落到档位去问人）", () => {
  const r = parseRule("allow", "bash(git status)");
  assert.equal(matchesRule(r, "bash", null), false);
});

test("匹配：通配工具名 *", () => {
  const r = parseRule("deny", "*(./secrets.json)");
  assert.equal(matchesRule(r, "read", "./secrets.json"), true);
  assert.equal(matchesRule(r, "write", "./secrets.json"), true);
});

test("匹配：绝对路径按 cwd 相对化后也能命中（否则规则形同虚设）", () => {
  const r = parseRule("deny", "read(./.env)");
  /* 工具实际传的是绝对路径 —— 不给 cwd 时匹配不上，这是预期的降级 */
  assert.equal(matchesRule(r, "read", "/Users/x/proj/.env"), false);
  /* 给了 cwd 就该命中 */
  assert.equal(matchesRule(r, "read", "/Users/x/proj/.env", "/Users/x/proj"), true);
  /* 不在 cwd 下的绝对路径不该被这条规则吃掉 */
  assert.equal(matchesRule(r, "read", "/Users/x/other/.env", "/Users/x/proj"), false);
});

test("匹配：cwd 带尾斜杠也能正确相对化", () => {
  const r = parseRule("deny", "read(./.env)");
  assert.equal(matchesRule(r, "read", "/a/b/.env", "/a/b/"), true);
});

test("裁决：路径规则在给了 cwd 时拦住绝对路径", () => {
  const rules = parseRules({ deny: ["read(./.env)"] });
  const v = decideByRules(rules, "read", "/w/.env", "/w");
  assert.equal(v.action, "deny");
});

/* ─────────────────── 裁决优先级 ─────────────────── */

test("裁决：deny 压过 allow（更具体的禁止不能被泛化放行吃掉）", () => {
  const rules = parseRules({ allow: ["bash(git *)"], deny: ["bash(git push:*)"] });
  const v = decideByRules(rules, "bash", "git push origin main");
  assert.equal(v.action, "deny");
  assert.equal(v.rule.raw, "bash(git push:*)");
});

test("裁决：没命中任何规则返回 null（继续走四档）", () => {
  const rules = parseRules({ allow: ["bash(git status)"] });
  assert.equal(decideByRules(rules, "bash", "npm install"), null);
});

test("裁决：ask 压过 allow", () => {
  const rules = parseRules({ allow: ["bash(git:*)"], ask: ["bash(git push:*)"] });
  assert.equal(decideByRules(rules, "bash", "git push").action, "ask");
});

test("裁决：同 action 时 managed 作用域赢", () => {
  const rules = parseRules({
    user: { allow: ["bash(ls)"] },
    managed: { deny: ["bash(ls)"] },
  });
  const v = decideByRules(rules, "bash", "ls");
  assert.equal(v.action, "deny");
  assert.equal(v.rule.scope, "managed");
});

test("典型诉求：允许 git 只读、拦住 push", () => {
  const rules = parseRules({
    allow: ["bash(git status)", "bash(git diff:*)", "bash(git log:*)"],
    deny: ["bash(git push:*)", "bash(git reset --hard:*)"],
  });
  assert.equal(decideByRules(rules, "bash", "git status").action, "allow");
  assert.equal(decideByRules(rules, "bash", "git log --oneline -5").action, "allow");
  assert.equal(decideByRules(rules, "bash", "git push origin main").action, "deny");
  assert.equal(decideByRules(rules, "bash", "git reset --hard HEAD~3").action, "deny");
  /* 未覆盖的命令交给四档，不该被规则意外放行 */
  assert.equal(decideByRules(rules, "bash", "rm -rf build"), null);
});

/* ─────────────────── 载荷提取 ─────────────────── */

test("载荷：bash 取 command 字段", () => {
  assert.equal(extractRuleValue("bash", { command: "git push" }), "git push");
  assert.equal(extractRuleValue("powershell", { command: "Get-ChildItem" }), "Get-ChildItem");
});

test("载荷：文件类取路径字段", () => {
  assert.equal(extractRuleValue("write", { path: "./a.ts" }), "./a.ts");
  assert.equal(extractRuleValue("read", { file_path: "./b.ts" }), "./b.ts");
});

test("载荷：取不到返回 null", () => {
  assert.equal(extractRuleValue("bash", {}), null);
  assert.equal(extractRuleValue("write", null), null);
});

test("路径归一：去掉 ./ 并统一分隔符", () => {
  assert.equal(normalizePath("./src/a.ts"), "src/a.ts");
  assert.equal(normalizePath("src\\a.ts"), "src/a.ts");
});
