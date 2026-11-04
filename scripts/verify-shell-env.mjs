/**
 * 登录 shell 环境注入。
 *
 * Dock 拉起的 Electron 只有 /usr/bin:/bin。终端里的 pandoc 在
 * ~/.local/bin 或 /usr/local/bin。bash 继承主进程 PATH，
 * 找不到就报缺命令，模型再去修环境。
 *
 * 这里不写死 pandoc 的绝对路径。验三件事：
 *   1. env 转储解析丢掉启动横幅，且不回灌 HOME
 *   2. 失败时把常见目录补到短 PATH 前面
 *   3. 主进程在开窗口前调用加载器；本机短 PATH 灌入后能找到 pandoc
 */
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/gm, " ");

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const tmp = path.join(os.tmpdir(), `verify-shell-env-${Date.now()}.mjs`);
await build({
  absWorkingDir: root,
  entryPoints: ["electron/cerebro/shell-env.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: tmp,
  logLevel: "silent",
});
const mod = await import(`file://${tmp}?t=${Date.now()}`);
fs.rmSync(tmp, { force: true });

const dumped = mod.parseEnvDump([
  "zsh: greeting",
  "__ENV_START__",
  "HOME=/should-not-apply",
  "USER=root",
  "PATH=/usr/local/bin:/Users/qz/.local/bin:/usr/bin:/bin",
  "LANG=zh_CN.UTF-8",
  "VITE_DEV=1",
  "not a var",
].join("\n"));
check("横幅不进环境", dumped.PATH?.startsWith("/usr/local/bin") === true);
check("HOME / USER 不回灌", dumped.HOME === undefined && dumped.USER === undefined);
check("VITE_ 不回灌", dumped.VITE_DEV === undefined);
check("普通变量保留", dumped.LANG === "zh_CN.UTF-8");

const merged = mod.mergePathFront("/usr/bin:/bin:/usr/sbin:/sbin", [
  "/usr/local/bin",
  "/usr/bin",
  `${os.homedir()}/.local/bin`,
]);
check("短 PATH 前面补上本机目录", merged.startsWith("/usr/local/bin:"));
check("原有目录仍在且不重复", merged.includes(":/usr/bin:") && merged.split(":").filter((d) => d === "/usr/bin").length === 1);

const main = strip(fs.readFileSync(path.join(root, "electron/main.ts"), "utf8"));
const hook = main.slice(main.indexOf("app.whenReady()"));
check("开窗口前加载登录 shell 环境", hook.includes("await loadLoginShellEnv()"));
check(
  "环境加载早于读设置",
  hook.indexOf("await loadLoginShellEnv()") >= 0
    && hook.indexOf("await loadLoginShellEnv()") < hook.indexOf("migrateLegacyUserData()"),
);

const runtime = strip(fs.readFileSync(path.join(root, "electron/pi-runtime.ts"), "utf8"));
check("不再用办公拦截层禁止模型找命令", !runtime.includes("officeBypassReason"));

if (process.platform === "darwin") {
  const loginPandoc = execFileSync(process.env.SHELL || "/bin/zsh", ["-l", "-c", "which pandoc"], {
    encoding: "utf8",
    timeout: 8_000,
    env: {
      HOME: os.homedir(),
      USER: process.env.USER,
      SHELL: process.env.SHELL || "/bin/zsh",
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      TERM: "xterm-256color",
    },
  }).trim();
  const env = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: os.homedir(),
    USER: process.env.USER,
    SHELL: process.env.SHELL || "/bin/zsh",
    TMPDIR: os.tmpdir(),
  };
  const report = await mod.loadLoginShellEnv(env);
  const found = env.PATH.split(":").some((dir) => fs.existsSync(path.join(dir, "pandoc")));
  check(
    "短 PATH 灌入后能找到登录 shell 里的 pandoc",
    report.source !== "skipped" && found && loginPandoc.endsWith("/pandoc"),
    `source=${report.source} login=${loginPandoc}`,
  );
  check("灌入时没有改掉 HOME", env.HOME === os.homedir());
}

if (fails) {
  console.log(`\n${fails} 项失败`);
  process.exit(1);
}
console.log("\nshell-env 门禁通过");
assert.equal(fails, 0);
