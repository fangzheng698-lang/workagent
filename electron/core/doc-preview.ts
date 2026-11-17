/**
 * 把 PDF / Office 转成栏内能翻页的图片。
 *
 * 渲染进程不能直接画 pptx。主进程先转成 PDF（Office 走 LibreOffice），
 * 再用 pdftoppm 逐页出 PNG。转换失败只返回原因，不假装预览成功。
 *
 * 产物落在用户缓存目录，按源文件路径和修改时间命名。文件没改过就复用，
 * 避免每次点开都等一轮转换。
 */
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stderr.on("data", (buf) => { stderr += String(buf); });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stderr: stderr.slice(0, 500) });
    });
  });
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

async function pdfToPng(pdf: string, outDir: string): Promise<PagePreviewFail | null> {
  const bin = pdftoppmBin();
  if (!bin) return { ok: false, error: "本机没有 pdftoppm，栏内无法分页预览" };
  const shot = await run(bin, ["-png", "-r", "110", pdf, path.join(outDir, "page")], 30_000);
  if (listPng(outDir).length === 0) {
    return { ok: false, error: shot.stderr || "没有生成预览页" };
  }
  return null;
}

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
  fs.mkdirSync(outDir, { recursive: true });

  let pdf = abs;
  let via = "pdftoppm";
  if (path.extname(abs).toLowerCase() !== ".pdf") {
    const soffice = sofficeBin();
    if (!soffice) return { ok: false, error: "本机没有 LibreOffice，栏内无法预览这个格式" };
    const profile = path.join(outDir, "profile");
    const converted = await run(soffice, [
      "--headless",
      "--norestore",
      "--nolockcheck",
      `-env:UserInstallation=${profile.startsWith("/") ? `file://${profile}` : profile}`,
      "--convert-to", "pdf",
      "--outdir", outDir,
      abs,
    ], 60_000);
    const made = fs.readdirSync(outDir).find((name) => name.toLowerCase().endsWith(".pdf"));
    if (!made) return { ok: false, error: converted.stderr || "文档转换失败，栏内无法预览" };
    pdf = path.join(outDir, made);
    via = "libreoffice";
  }

  const failed = await pdfToPng(pdf, outDir);
  if (failed) return failed;
  return { ok: true, pages: listPng(outDir), via };
}
