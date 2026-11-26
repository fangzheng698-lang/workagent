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

/** 从环境读超时上限，但始终留一个硬顶，避免误配成无限等待。 */
function envTimeout(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0
    ? Math.min(max, Math.max(min, Math.round(raw)))
    : fallback;
}

/**
 * 转换超时按体积给：固定 60s 会把 15MB / 31 页的 PPTX 误判成「卡住」——
 * 实测同一份文件放宽到 180s 后能正常转出 PDF。小文件 90s 起步，大文件
 * 默认给 10 分钟封顶；可用 CORTEX_SOFFICE_TIMEOUT_CAP_MS 覆盖（硬顶 15 分钟）。
 * 渲染层同时收到阶段进度，不再是空转的「正在生成预览…」。
 */
export function sofficeTimeoutMs(file: string): number {
  const cap = envTimeout("CORTEX_SOFFICE_TIMEOUT_CAP_MS", 600_000, 60_000, 900_000);
  const mb = fs.existsSync(file) ? fs.statSync(file).size / (1024 * 1024) : 0;
  return Math.min(cap, Math.max(90_000, Math.round(45_000 + mb * 9_000)));
}
/** LibreOffice 偶发卡在冷启动（stdout/stderr 全空，直到硬超时才被杀），换一个 profile 重试即可。 */
const SOFFICE_RETRIES = 1;
/** 大文件超时通常是真慢，不是冷启动；再等一轮只会让面板空转更久。 */
const COLDSTART_RETRY_MAX_MB = 4;
/**
 * 出图超时不能照抄 30s：15MB/31 页实测出图正好贴着 30s 完成，
 * 更大的文件会在 PDF 已经转好后被这里误杀。默认 2 分钟，可用环境变量覆盖。
 */
function pdftoppmTimeoutMs(): number {
  return envTimeout("CORTEX_PDFTOPPM_TIMEOUT_MS", 120_000, 30_000, 600_000);
}

/**
 * 15MB/31 页实测：soffice 直接导出首页 PNG 只要 15.6s，且与完整 PDF 转换
 * 并行时互不拖慢。先把它塞给面板，用户不必盯着空进度条等 3 分钟。
 */
function firstPageTimeoutMs(): number {
  return envTimeout("CORTEX_FIRSTPAGE_TIMEOUT_MS", 45_000, 10_000, 120_000);
}

/** 预览栏宽度只有几百像素；72dpi 的 16:9 页面仍有 960px 宽，比 110dpi 省 40% 出图时间。 */
function previewDpi(): number {
  return envTimeout("CORTEX_PREVIEW_DPI", 72, 48, 150);
}

export interface PagePreview {
  ok: true;
  pages: string[];
  via: string;
}

export type DocPreviewStage = "cache" | "first" | "convert" | "retry" | "rasterize" | "failed";

/** 主进程把每一阶段的真实进度推给右侧预览面板，不再让大文件转换变成黑盒。 */
export interface DocPreviewProgress {
  file: string;
  stage: DocPreviewStage;
  label: string;
  elapsedMs: number;
  timeoutMs?: number;
  attempt?: number;
  /** 首页 PNG 缓存路径。面板先画它，完整分页图到了再替换。 */
  preview?: string;
}

export type DocPreviewProgressFn = (progress: DocPreviewProgress) => void;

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
function run(
  cmd: string,
  args: string[],
  timeoutMs: number,
  onHeartbeat?: (elapsedMs: number) => void,
): Promise<RunResult> {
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
    /* 每秒一次心跳，面板才能画出「已用 42 秒 / 上限 180 秒」的进度条。 */
    const pulse = onHeartbeat
      ? setInterval(() => onHeartbeat(Date.now() - start), 1_000)
      : undefined;
    const finish = (result: RunResult) => {
      clearTimeout(timer);
      if (pulse) clearInterval(pulse);
      resolve(result);
    };
    child.stdout.on("data", (buf) => { stdout += String(buf); });
    child.stderr.on("data", (buf) => { stderr += String(buf); });
    child.on("error", (err) => {
      finish({
        code: 127,
        stdout: stdout.slice(0, 500),
        stderr: `${stderr}${err.message}`.slice(0, 500),
        timedOut,
        ms: Date.now() - start,
      });
    });
    child.on("close", (code) => {
      finish({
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
  const shot = await run(bin, ["-png", "-r", String(previewDpi()), pdf, path.join(outDir, "page")], pdftoppmTimeoutMs());
  if (listPng(outDir).length === 0) {
    logRun("pdftoppm", pdf, shot);
    return {
      ok: false,
      error: shot.timedOut ? "预览出图超时，栏内无法预览" : shot.stderr || "没有生成预览页",
    };
  }
  return null;
}

function firstPreviewDir(outDir: string): string {
  return path.join(outDir, "first");
}

/**
 * 并行跑一次「只导首页」的 PNG。它不和完整转换抢 profile，也不写 outDir 顶层，
 * 否则 listPng 会把首页当成第 32 页。失败就静默：完整转换照常走。
 */
async function firstPagePreview(
  abs: string,
  outDir: string,
  emit: (stage: DocPreviewStage, label: string, extra?: Partial<DocPreviewProgress>) => void,
): Promise<void> {
  const dir = firstPreviewDir(outDir);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${path.basename(abs, path.extname(abs))}.png`);
  if (fs.existsSync(target)) {
    emit("first", "首页已就绪，正在生成完整预览…", { preview: target });
    return;
  }
  const soffice = sofficeBin();
  if (!soffice) return;
  const profile = path.join(dir, `profile-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  const converted = await run(soffice, [
    "--headless",
    "--norestore",
    "--nolockcheck",
    `-env:UserInstallation=${profile.startsWith("/") ? `file://${profile}` : profile}`,
    "--convert-to", "png",
    "--outdir", dir,
    abs,
  ], firstPageTimeoutMs());
  if (fs.existsSync(target)) {
    emit("first", "首页已就绪，正在生成完整预览…", { preview: target });
    return;
  }
  logRun("first-page", abs, converted);
}

/** 进程内去重：同一 stamp 的请求共享一次转换，避免多个 soffice 抢占同一 profile。 */
const inflight = new Map<string, Promise<PagePreview | PagePreviewFail>>();

/**
 * 转出分页 PNG。同一文件没改过就复用上次的图。
 */
export async function renderPagePreview(
  file: string,
  onProgress?: DocPreviewProgressFn,
): Promise<PagePreview | PagePreviewFail> {
  const abs = path.resolve(file);
  const startedAt = Date.now();
  const emit = (stage: DocPreviewStage, label: string, extra: Partial<DocPreviewProgress> = {}) => {
    onProgress?.({ file: abs, stage, label, elapsedMs: Date.now() - startedAt, ...extra });
  };
  if (!canPagePreview(abs)) return { ok: false, error: "这个格式不转成分页预览" };
  if (!fs.existsSync(abs)) return { ok: false, error: "文件不存在" };
  const outDir = path.join(os.homedir(), ".cache", "cortex-preview", stamp(abs));
  const cached = listPng(outDir);
  if (cached.length > 0) {
    emit("cache", "命中缓存，正在读取预览页…");
    return { ok: true, pages: cached, via: "cache" };
  }

  const pending = inflight.get(outDir);
  if (pending) return pending;
  const task = renderUncached(abs, outDir, emit).finally(() => { inflight.delete(outDir); });
  inflight.set(outDir, task);
  return task;
}

async function renderUncached(
  abs: string,
  outDir: string,
  emit: (stage: DocPreviewStage, label: string, extra?: Partial<DocPreviewProgress>) => void,
): Promise<PagePreview | PagePreviewFail> {
  fs.mkdirSync(outDir, { recursive: true });
  // 每次转换独立 profile：即使被别的进程绕过去重，soffice 也不会互相接管。
  const profileBase = path.join(outDir, `profile-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  let profile = profileBase;
  let firstTask: Promise<void> = Promise.resolve();
  try {
    let pdf = abs;
    let via = "pdftoppm";
    if (path.extname(abs).toLowerCase() !== ".pdf") {
      const soffice = sofficeBin();
      if (!soffice) {
        emit("failed", "本机没有 LibreOffice，栏内无法预览这个格式");
        return { ok: false, error: "本机没有 LibreOffice，栏内无法预览这个格式" };
      }
      /* 首页与完整 PDF 并行：独立 profile / 独立目录，实测互不拖慢。 */
      firstTask = firstPagePreview(abs, outDir, emit);
      const timeoutMs = sofficeTimeoutMs(abs);
      const mb = fs.statSync(abs).size / (1024 * 1024);
      let made = "";
      for (let attempt = 0; attempt <= SOFFICE_RETRIES; attempt++) {
        const attemptNo = attempt + 1;
        const label = `正在转换为 PDF…（第 ${attemptNo} 次）`;
        emit("convert", label, { attempt: attemptNo, timeoutMs });
        const converted = await run(soffice, [
          "--headless",
          "--norestore",
          "--nolockcheck",
          `-env:UserInstallation=${profile.startsWith("/") ? `file://${profile}` : profile}`,
          "--convert-to", "pdf",
          "--outdir", outDir,
          abs,
        ], timeoutMs, () => emit("convert", label, { attempt: attemptNo, timeoutMs }));
        made = fs.readdirSync(outDir).find((name) => name.toLowerCase().endsWith(".pdf")) || "";
        if (made) break;
        logRun("soffice", abs, converted);
        const failure: PagePreviewFail = {
          ok: false,
          error: converted.timedOut
            ? "文档转换超时，栏内无法预览"
            : converted.stderr || (converted.code === 0
              ? "文档转换没有产出 PDF，栏内无法预览"
              : `文档转换失败（退出码 ${converted.code}），栏内无法预览`),
        };
        /* 大文件超时 = 真慢，不再重试；只有小文件的冷启动卡死才值得换 profile。 */
        const retryable = converted.timedOut && mb <= COLDSTART_RETRY_MAX_MB && attempt < SOFFICE_RETRIES;
        if (!retryable) {
          emit("failed", failure.error);
          return failure;
        }
        emit("retry", `转换超时，换一个配置重试（第 ${attempt + 2} 次）`, { attempt: attempt + 2, timeoutMs });
        console.warn(`[cortex:doc-preview] soffice 冷启动超时，换 profile 重试 (${attempt + 1}/${SOFFICE_RETRIES})`);
        cleanArtifacts(outDir, profile);
        profile = `${profileBase}-r${attempt + 1}`;
      }
      pdf = path.join(outDir, made);
      via = "libreoffice";
    }

    emit("rasterize", "正在生成预览页…");
    const failed = await pdfToPng(pdf, outDir);
    if (failed) {
      emit("failed", failed.error);
      return failed;
    }
    return { ok: true, pages: listPng(outDir), via };
  } finally {
    /* 首页任务可能与完整转换同时跑；等它收尾再清目录，避免杀掉正在用的 profile。 */
    await firstTask.catch(() => {});
    fs.rmSync(firstPreviewDir(outDir), { recursive: true, force: true });
    cleanArtifacts(outDir, profile);
  }
}
