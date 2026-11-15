/**
 * 多会话并行还没对齐的四项：会话级 worktree、浏览器按会话记当前页、
 * worker 池不再默认 2、活会话上限不再是 12。
 *
 * worktree 用真 git。接线用剥注释后的源码断言，避免被注释骗过。
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

let fails = 0;
const check = (label, fn) => {
  try {
    const note = fn();
    console.log(`✅ ${label}${note ? `  ${note}` : ""}`);
  } catch (e) {
    console.log(`❌ ${label}  ${e.message}`);
    fails += 1;
  }
};

const strip = (file) => fs.readFileSync(file, "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/\/\/.*$/gm, " ");

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf-8" });
const wt = await import(pathToFileURL(path.resolve("dist-electron/core/worktree.js")).href);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "verify-session-iso-"));
const repo = path.join(root, "repo");
fs.mkdirSync(repo);
git(["init", "-q"], repo);
git(["config", "user.email", "gate@cortex.local"], repo);
git(["config", "user.name", "gate"], repo);
fs.writeFileSync(path.join(repo, "config.ts"), "export const a = 1;\n");
git(["add", "."], repo);
git(["commit", "-qm", "init"], repo);

check("两条会话拿到不同 worktree，都不等于用户正在看的树", () => {
  const a = wt.ensureSessionWorktree(repo, "task-a");
  const b = wt.ensureSessionWorktree(repo, "task-b");
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.notEqual(a.worktree.path, b.worktree.path);
  assert.notEqual(a.worktree.path, repo);
  assert.notEqual(b.worktree.path, repo);
  assert.ok(fs.existsSync(path.join(a.worktree.path, "config.ts")));
  assert.ok(fs.existsSync(path.join(b.worktree.path, "config.ts")));
});

check("同键再进复用原目录，不另开一棵空树", () => {
  const again = wt.ensureSessionWorktree(repo, "task-a");
  assert.equal(again.ok, true);
  assert.equal(again.worktree.reused, true);
});

check("已批准的写被改写进本会话 worktree，用户的树不被改", () => {
  const a = wt.ensureSessionWorktree(repo, "task-a");
  const target = path.join(repo, "config.ts");
  const landed = wt.rewriteIntoSessionWorktree(target, [a.worktree]);
  assert.equal(fs.realpathSync(landed), fs.realpathSync(path.join(a.worktree.path, "config.ts")));
  fs.writeFileSync(landed, "export const a = 2;\n");
  assert.equal(fs.readFileSync(target, "utf8"), "export const a = 1;\n");
});

check("非 git 目录的写落到本会话旁路，用户原件不动", () => {
  const plain = path.join(root, "plain");
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, "note.txt"), "original\n");
  const a = wt.ensureSessionOverlay(plain, "task-a");
  const b = wt.ensureSessionOverlay(plain, "task-b");
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.notEqual(a.overlay.path, b.overlay.path);
  const landed = wt.rewriteIntoSessionOverlay(path.join(plain, "note.txt"), [a.overlay], "edit");
  assert.notEqual(path.resolve(landed), path.resolve(path.join(plain, "note.txt")));
  fs.writeFileSync(landed, "session-a\n");
  assert.equal(fs.readFileSync(path.join(plain, "note.txt"), "utf8"), "original\n");
  assert.equal(fs.readFileSync(landed, "utf8"), "session-a\n");
});

check("源码把已批准的写送进本会话副本，不再写回原路径", () => {
  const src = strip("electron/pi-runtime.ts");
  assert.match(src, /const landed = isolated\.path;/);
  assert.match(src, /input\.path = landed;/);
  assert.match(src, /ensureSessionWorktree\(root, this\.opts\.conversationId\)/);
  assert.match(src, /ensureSessionOverlay\(root, this\.opts\.conversationId\)/);
  assert.match(src, /rewriteIntoSessionOverlay\(target, \[overlay\], toolName\)/);
});

check("浏览器按会话记当前页，切走只换可见 view", () => {
  const src = strip("electron/core/browser/browser-host.ts");
  const main = strip("electron/main.ts");
  assert.match(src, /activeByThread = new Map/);
  assert.match(src, /focusThread\(threadId: string\)/);
  assert.match(main, /host\.focusThread\(ctx\.threadId\)/);
  assert.match(main, /host\.activeTab\(ctx\.threadId\)/);
  assert.match(src, /agentBrowserPartition\(`thread:\$\{threadId\}`\)/);
});

check("宿主启动把 worker 池至少开到 8，不再留 SDK 默认 2", () => {
  const src = strip("electron/session-spawn.ts");
  assert.match(src, /PI_CODEMODE_MAX_WORKERS/);
  assert.match(src, /Math\.max\(8/);
});

check("活会话上限是 64，宿主崩溃会按清单恢复", () => {
  const src = strip("electron/main.ts");
  assert.match(src, /const MAX_SESSION_HOSTS = 64;/);
  assert.match(src, /scheduleHostRecovery\(/);
  assert.match(src, /drainHostRecovery/);
  assert.match(src, /runtimeForConversation\(targetId\)/);
  /*
   * 不能去匹配注释里的说明：本文件先 strip 掉块注释。
   * 要证的是查找本身会扫 sessionHosts，切走的会话才不会被说成没启动。
   */
  const lookup = src.slice(src.indexOf("function runtimeForConversation"));
  assert.match(lookup, /for \(const \[key, rt\] of sessionHosts\.entries\(\)\)/);
  assert.match(lookup, /registeredKeyMatches\(key, id\)/);
  const lookupHead = lookup.slice(0, lookup.indexOf("const matches"));
  assert.match(lookupHead, /sessionHosts\.entries\(\)/);
  assert.doesNotMatch(lookupHead, /if \(matches\(runtime\)\)/);
  assert.match(src, /e2e-crash-host/);
});

check("切走的代理在 ready 到达前就带着自己的会话键", () => {
  const src = strip("electron/runtime-proxy.ts");
  assert.match(src, /conversationKey: id/);
  assert.match(src, /conversationKey: pinned/);
  assert.match(src, /sharedExit/);
  assert.match(src, /msg\.id !== id && msg\.t !== "fatal"/);
  assert.doesNotMatch(src, /sharedExit && msg\.id/);
});

check("忙会话再发会排队，不抛 already processing", () => {
  const src = strip("electron/pi-runtime.ts");
  assert.match(src, /streamingBehavior: "followUp"/);
});

check("一条会话的异常只拆这一条，seatbelt 回主进程", () => {
  const host = strip("electron/session-host.ts");
  const proxy = strip("electron/runtime-proxy.ts");
  const sandbox = strip("electron/core/sandbox-exec.ts");
  assert.match(host, /这条会话异常，已从宿主拆出/);
  assert.match(host, /t: "seatbelt"/);
  assert.match(proxy, /seatbelt-result/);
  assert.match(sandbox, /CEREBRO_SESSION_HOST/);
  assert.match(sandbox, /requestHostSeatbelt/);
});

fs.rmSync(root, { recursive: true, force: true });
process.exit(fails === 0 ? 0 : 1);
