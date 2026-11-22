/**
 * 把 PDF / Office 转成栏内能翻页的图片。
 *
 * 渲染进程不能直接画 pptx。主进程先转成 PDF（Office 走 LibreOffice），
 * 再用 pdftoppm 逐页出 PNG。转换失败只返回原因，不假装预览成功。
 *
 * 同一文件重复请求必须合并成一次转换：LibreOffice 共用 profile 时，
 * 第二个 soffice 会立刻退出（stdout/stderr 都为空），旧逻辑会把这个
 * 空退出误判成「转换失败」。这里按缓存 stamp 做进程内去重。
 *
 * 产物落在用户缓存目录，按源文件路径和修改时间命名。文件没改过就复用，
 * 避免每次点开都等一轮转换。
 */
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SOFFICE_TIMEOUT_MS = 60_000;
/** LibreOffice 偶发卡在冷启动（stdout/stderr 全空，直到硬超时才被杀），换一个 profile 重试即可。 */
const SOFFICE_RETRIES = 1;
const PDFTOPPM_TIMEOUT_MS = 30_000;

export interface PagePreview {
  ok: true;
  pages: string[];
  via: string;
}

export interface PagePreviewFail {
  ok: false;
  error: string;
}

/** 与渲染进程 file-preview.ts 的办公格式保持同一份名单。 */
const OFFICE = new Set([
  "ppt", "pptx", "pps", "ppsx", "pot", "potx",
  "doc", "docx", "dot", "dotx", "docm", "dotm", "wps", "wpt", "rtf", "odt",
  "xls", "xlsx", "xlsm", "xlt", "xltx", "xltm", "ods", "et", "ett",
  "odp", "dps", "dpt",
]);

export function canPagePreview(file: string): boolean {
  const ext = path.extname(file).slice(1).toLowerCase();
  return ext === "pdf" || OFFICE.has(ext);
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  ms: number;
}

/**
 * soffice 把转换进度写在 stdout，旧实现只收集 stderr，失败时日志里什么都看不到。
 * 两边都收（截断到 500 字），并记录退出码、耗时和是否超时。
 */
function run(cmd: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const start = Date.now();
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (buf) => { stdout += String(buf); });
    child.stderr.on("data", (buf) => { stderr += String(buf); });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        code: 127,
        stdout: stdout.slice(0, 500),
        stderr: `${stderr}${err.message}`.slice(0, 500),
        timedOut,
        ms: Date.now() - start,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: stdout.slice(0, 500),
        stderr: stderr.slice(0, 500),
        timedOut,
        ms: Date.now() - start,
      });
    });
  });
}

function logRun(stage: string, file: string, result: RunResult): void {
  console.warn(
    `[cortex:doc-preview] stage=${stage} file=${file} code=${result.code} ` +
    `ms=${result.ms} timeout=${result.timedOut} ` +
    `stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}`,
  );
}

function firstExisting(candidates: string[]): string {
  for (const bin of candidates) {
    if (bin && (bin === "pdftoppm" || bin === "soffice" || fs.existsSync(bin))) return bin;
  }
  return "";
}

function sofficeBin(): string {
  return firstExisting([
    process.env.CORTEX_SOFFICE || "",
    "/usr/local/bin/soffice",
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    "soffice",
  ]);
}

function pdftoppmBin(): string {
  return firstExisting([
    process.env.CORTEX_PDFTOPPM || "",
    "/usr/local/bin/pdftoppm",
    "/opt/homebrew/bin/pdftoppm",
    "pdftoppm",
  ]);
}

function stamp(file: string): string {
  const stat = fs.statSync(file);
  return crypto.createHash("sha1").update(`${path.resolve(file)}:${stat.mtimeMs}:${stat.size}`).digest("hex").slice(0, 16);
}

function listPng(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(".png"))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((name) => path.join(dir, name));
}

/** 转换结束后清掉 LibreOffice 的临时 profile 和残留锁/临时文件，只留 PDF 与 PNG。 */
function cleanArtifacts(outDir: string, profile?: string): void {
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
  for (const name of fs.readdirSync(outDir)) {
    if (name.startsWith(".~lock.") || name.endsWith(".tmp")) {
      fs.rmSync(path.join(outDir, name), { force: true });
    }
  }
}

async function pdfToPng(pdf: string, outDir: string): Promise<PagePreviewFail | null> {
  const bin = pdftoppmBin();
  if (!bin) return { ok: false, error: "本机没有 pdftoppm，栏内无法分页预览" };
  const shot = await run(bin, ["-png", "-r", "110", pdf, path.join(outDir, "page")], PDFTOPPM_TIMEOUT_MS);
  if (listPng(outDir).length === 0) {
    logRun("pdftoppm", pdf, shot);
    return {
      ok: false,
      error: shot.timedOut ? "预览出图超时，栏内无法预览" : shot.stderr || "没有生成预览页",
    };
  }
  return null;
}

/** 进程内去重：同一 stamp 的请求共享一次转换，避免多个 soffice 抢占同一 profile。 */
const inflight = new Map<string, Promise<PagePreview | PagePreviewFail>>();

/**
 * 转出分页 PNG。同一文件没改过就复用上次的图。
 */
export async function renderPagePreview(file: string): Promise<PagePreview | PagePreviewFail> {
  const abs = path.resolve(file);
  if (!canPagePreview(abs)) return { ok: false, error: "这个格式不转成分页预览" };
  if (!fs.existsSync(abs)) return { ok: false, error: "文件不存在" };
  const outDir = path.join(os.homedir(), ".cache", "cortex-preview", stamp(abs));
  const cached = listPng(outDir);
  if (cached.length > 0) return { ok: true, pages: cached, via: "cache" };

  const pending = inflight.get(outDir);
  if (pending) return pending;
  const task = renderUncached(abs, outDir).finally(() => { inflight.delete(outDir); });
  inflight.set(outDir, task);
  return task;
}

async function renderUncached(abs: string, outDir: string): Promise<PagePreview | PagePreviewFail> {
  fs.mkdirSync(outDir, { recursive: true });
  // 每次转换独立 profile：即使被别的进程绕过去重，soffice 也不会互相接管。
  const profileBase = path.join(outDir, `profile-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  let profile = profileBase;
  try {
    let pdf = abs;
    let via = "pdftoppm";
    if (path.extname(abs).toLowerCase() !== ".pdf") {
      const soffice = sofficeBin();
      if (!soffice) return { ok: false, error: "本机没有 LibreOffice，栏内无法预览这个格式" };
      let made = "";
      for (let attempt = 0; attempt <= SOFFICE_RETRIES; attempt++) {
        const converted = await run(soffice, [
          "--headless",
          "--norestore",
          "--nolockcheck",
          `-env:UserInstallation=${profile.startsWith("/") ? `file://${profile}` : profile}`,
          "--convert-to", "pdf",
          "--outdir", outDir,
          abs,
        ], SOFFICE_TIMEOUT_MS);
        made = fs.readdirSync(outDir).find((name) => name.toLowerCase().endsWith(".pdf")) || "";
        if (made) break;
        logRun("soffice", abs, converted);
        if (!converted.timedOut || attempt === SOFFICE_RETRIES) {
          return {
            ok: false,
            error: converted.timedOut
              ? "文档转换超时，栏内无法预览"
              : converted.stderr || (converted.code === 0
                ? "文档转换没有产出 PDF，栏内无法预览"
                : `文档转换失败（退出码 ${converted.code}），栏内无法预览`),
          };
        }
        console.warn(`[cortex:doc-preview] soffice 冷启动超时，换 profile 重试 (${attempt + 1}/${SOFFICE_RETRIES})`);
        cleanArtifacts(outDir, profile);
        profile = `${profileBase}-r${attempt + 1}`;
      }
      pdf = path.join(outDir, made);
      via = "libreoffice";
    }

    const failed = await pdfToPng(pdf, outDir);
    if (failed) return failed;
    return { ok: true, pages: listPng(outDir), via };
  } finally {
    cleanArtifacts(outDir, profile);
  }
}
