/**
 * 自动备份 —— 每次文件修改之前把原文件留副本（对齐 WorkBuddy「自动备份」）。
 *
 * ## 语义（与 WorkBuddy 一致）
 *
 *   · 触发点：write / edit 工具**执行前**（改的是"将被覆盖/修改"的原文件）
 *   · 单文件上限：超过不备份，原样执行（备份一个 500MB 的文件比丢它更伤）
 *   · 总量上限：超出后**淘汰最旧**的备份，而不是拒绝执行
 *   · 不存在 / 目录 / 空路径 → 不备份（新文件没有"原来的样子"可保）
 *
 * ## 目录结构
 *
 *   userData/backups/<tenant>/<yyyy-mm-dd>/<hhmmss>-<basename>
 *
 * 按租户隔离：与工作区同一套身份边界，导出/清理都能按租户走。
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface BackupOutcome {
  /** 是否真的备份了。false 时 reason 说明为什么。 */
  backed: boolean;
  backupPath?: string;
  reason?: string;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 备份根目录（tenant 已在调用方消毒）。 */
export function backupRoot(userData: string, tenantId: string): string {
  const tenant = tenantId ? tenantId.replace(/[^a-zA-Z0-9_-]/g, "_") || "default" : "default";
  return path.join(userData, "backups", tenant);
}

/**
 * 备份单个文件（同步：备份必须在工具执行前完成，异步会引入竞态）。
 *
 * 失败策略：**备份失败不阻断执行**（fail-open）——阻断会让 agent 的
 * 正常工作被一个磁盘错误卡死，而备份的定位是"尽量保一份"，不是强一致。
 * 失败会返回原因，由调用方决定是否留痕。
 */
export function backupFileBeforeModify(
  userData: string,
  opts: { tenantId: string; filePath: string; fileCapMB: number; totalCapMB: number },
): BackupOutcome {
  const p = opts.filePath;
  if (!p || !path.isAbsolute(p)) return { backed: false, reason: "非绝对路径" };
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    return { backed: false, reason: "文件不存在（新建文件无需备份）" };
  }
  if (!st.isFile()) return { backed: false, reason: "目标是目录" };
  const cap = Math.max(0, opts.fileCapMB) * 1024 * 1024;
  if (cap > 0 && st.size > cap) {
    return { backed: false, reason: `文件 ${(st.size / 1024 / 1024).toFixed(1)}MB 超过单文件上限 ${opts.fileCapMB}MB` };
  }

  const root = backupRoot(userData, opts.tenantId);
  const d = new Date();
  const dayDir = path.join(root, `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  const name = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${path.basename(p)}`;
  const dest = path.join(dayDir, name);
  try {
    fs.mkdirSync(dayDir, { recursive: true });
    fs.copyFileSync(p, dest);
    enforceTotalCap(root, Math.max(0, opts.totalCapMB) * 1024 * 1024);
    return { backed: true, backupPath: dest };
  } catch (e) {
    return { backed: false, reason: `备份失败：${(e as Error).message}` };
  }
}

/** 总量上限：超限淘汰最旧（按 mtime）。备份目录内部删除，不碰用户文件。 */
export function enforceTotalCap(root: string, totalCap: number): void {
  if (totalCap <= 0 || !fs.existsSync(root)) return;
  const files: Array<{ p: string; size: number; mtime: number }> = [];
  const walk = (dir: string) => {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const full = path.join(dir, it.name);
      if (it.isDirectory()) walk(full);
      else if (it.isFile()) {
        try {
          const st = fs.statSync(full);
          files.push({ p: full, size: st.size, mtime: st.mtimeMs });
        } catch {
          /* 竞态删除跳过 */
        }
      }
    }
  };
  walk(root);
  let total = files.reduce((s, f) => s + f.size, 0);
  if (total <= totalCap) return;
  files.sort((a, b) => a.mtime - b.mtime); // 最旧优先
  for (const f of files) {
    if (total <= totalCap) break;
    try {
      fs.rmSync(f.p);
      total -= f.size;
    } catch {
      /* 删不掉就留着，下一轮再试 */
    }
  }
}
