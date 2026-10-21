/**
 * 打包产物验证。
 *
 * ## 为什么"打包成功"不等于"能跑"
 *
 * electron-builder 只要把文件塞进 asar 就会报成功。但运行期需要的东西
 * 可能在 `build.files` 里被漏掉，症状是：出包成功、安装成功、
 * 一启动就报"找不到 config/models.json"。
 *
 * 已经踩过的坑（2026-10-21）：`files` 里没有 `config/models.json`，
 * 而 `start()` 在建 ModelRuntime 时强依赖它 —— 打包版本直接起不来。
 *
 * 所以这里逐个断言"运行必需的条目确实在产物里"，
 * 而不是只看 dmg 文件是否存在。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

let fails = 0;
const check = (label, ok, extra = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const releaseDir = path.resolve("release");
if (!fs.existsSync(releaseDir)) {
  console.error("release/ 不存在 —— 先跑 npm run pack:dmg");
  process.exit(1);
}

const entries = fs.readdirSync(releaseDir);
/**
 * dmg 判定。
 *
 * ⚠️ 不能只看"文件名以 .dmg 结尾"：hdiutil 失败时会留下一个 1-3KB 的残壳，
 * 文件名正常但内容无效。实测踩过：`Cerebro-0.1.0-arm64.dmg` 3KB，
 * `file` 显示 "data" 而不是 "zlib compressed data"。
 *
 * 所以判据是**体积**：带 Chromium 的完整镜像不可能小于 50MB。
 */
const dmg = entries.find((f) => f.endsWith(".dmg") && fs.statSync(path.join(releaseDir, f)).size > 50 * 1024 * 1024);
const anyDmg = entries.find((f) => f.endsWith(".dmg"));
check("产出了有效 dmg（> 50MB，含 Chromium）", Boolean(dmg),
  dmg ? dmg : anyDmg ? `${anyDmg} 存在但体积过小（可能是失败残壳）` : entries.join(","));
if (dmg) {
  const size = fs.statSync(path.join(releaseDir, dmg)).size;
  check("dmg 体积合理", size > 50 * 1024 * 1024, `${(size / 1024 / 1024).toFixed(0)} MB`);
}

// mac 上 unpacked 目录在 release/mac*/ 下，直接查 asar 内容
const macDir = entries.find((f) => f.startsWith("mac"));
if (macDir) {
  const appDir = path.join(releaseDir, macDir);
  const apps = fs.readdirSync(appDir).filter((f) => f.endsWith(".app"));
  check("产出了 .app", apps.length > 0, apps.join(","));

  if (apps.length) {
    const res = path.join(appDir, apps[0], "Contents", "Resources");
    const asarPath = path.join(res, "app.asar");
    check("app.asar 存在", fs.existsSync(asarPath));

    /**
     * 用 npx asar 列出内容。没装 asar CLI 时退回"直接读 asar 头部"，
     * 避免为了验产物再装一个依赖。
     */
    let fileList = [];
    try {
      const out = execFileSync("npx", ["--no-install", "asar", "list", asarPath], {
        encoding: "utf-8",
        timeout: 60_000,
      });
      fileList = out.split("\n").map((s) => s.trim()).filter(Boolean);
    } catch {
      // 退回：asar 的头部是 JSON，包含每个文件路径
      try {
        const buf = fs.readFileSync(asarPath);
        const headerSize = buf.readUInt32LE(12);
        const header = JSON.parse(buf.slice(16, 16 + headerSize).toString("utf-8"));
        const walk = (node, prefix) => {
          for (const [name, meta] of Object.entries(node.files ?? {})) {
            const p = `${prefix}/${name}`;
            fileList.push(p);
            if (meta.files) walk(meta, p);
          }
        };
        walk(header, "");
      } catch (e) {
        console.warn("  无法读取 asar 内容：", e.message);
      }
    }

    // 运行必需的四类条目
    const has = (frag) => fileList.some((f) => f.includes(frag));
    check("asar 内含 dist2（前端产物）", has("/dist2/index.html"), `${fileList.length} 个文件`);
    check("asar 内含 dist-electron/main.js", has("/dist-electron/main.js"));
    check("asar 内含 dist-electron/preload.cjs", has("/dist-electron/preload.cjs"));
    check("asar 内含 electron/bootstrap.cjs", has("/electron/bootstrap.cjs"));
    check("asar 内含 config/models.json（启动强依赖）", has("/config/models.json"));

    // 凭据走 extraResources（asar 外），必须存在但绝不能进 asar
    const envLocalOutside = path.join(res, ".env.local");
    check("extraResources 里有 .env.local（凭据）", fs.existsSync(envLocalOutside),
      envLocalOutside.replace(/^.*Contents/, "…/Contents"));
    check(".env.local 没有被塞进 asar（不进构建产物）", !has("/.env.local"));
  }
} else {
  check("找到 mac 产物目录", false, entries.join(","));
}

console.log(fails === 0 ? "\n打包产物验证通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
