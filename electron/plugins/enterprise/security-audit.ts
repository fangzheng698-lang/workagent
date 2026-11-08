/**
 * 安全中心审计存储 —— JSONL 落盘（userData/security-audit.jsonl）。
 *
 * ## 为什么不是 JSON 数组
 *
 * 审计是**追加为主**的流：每次工具调用都可能写一条。JSON 数组要
 * 读全文→改→写回，一次并发写就是丢数据；JSONL 只 append，崩溃也
 * 最多丢最后一行。读取时倒序截取即可。
 *
 * ## 为什么有容量上限
 *
 * 审计文件会无限增长（一次长会话几百条），上限滚动：超过硬上限时
 * 保留最近 KEEP 条。丢最旧的不理想，但"审计把磁盘写爆"更糟 ——
 * WorkBuddy 的审计中心同样是"记录 + 清空"语义，不是永久归档。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { SecurityAuditEntry } from "../../core/security-center.js";

const AUDIT_FILE = "security-audit.jsonl";
/** 超过 HARD_LIMIT 条时滚动保留最近 KEEP 条。 */
const KEEP = 5000;
const HARD_LIMIT = 6000;

function auditPath(userData: string): string {
  return path.join(userData, AUDIT_FILE);
}

function readAll(userData: string): SecurityAuditEntry[] {
  const p = auditPath(userData);
  if (!fs.existsSync(p)) return [];
  try {
    return fs.readFileSync(p, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => {
        try {
          return JSON.parse(l) as SecurityAuditEntry;
        } catch {
          return null; // 半行（崩溃残留）跳过，不炸整个列表
        }
      })
      .filter((x): x is SecurityAuditEntry => x !== null);
  } catch (e) {
    console.warn(`[security-audit] 读取失败：${(e as Error).message}`);
    return [];
  }
}

/** 追加一条审计。写失败只告警不抛 —— 审计不能反过来阻断工具调用。 */
export function appendSecurityAudit(userData: string, entry: SecurityAuditEntry): void {
  if (!userData) return;
  try {
    fs.mkdirSync(userData, { recursive: true });
    const p = auditPath(userData);
    const count = countLines(p);
    if (count > HARD_LIMIT) rotate(p);
    fs.appendFileSync(p, `${JSON.stringify(entry)}\n`);
  } catch (e) {
    console.warn(`[security-audit] 写入失败：${(e as Error).message}`);
  }
}

function countLines(p: string): number {
  try {
    const data = fs.readFileSync(p, "utf8");
    let n = 0;
    for (let i = 0; i < data.length; i++) if (data.charCodeAt(i) === 10) n++;
    return n;
  } catch {
    return 0;
  }
}

/** 滚动：只保留最近 KEEP 条（原子替换，避免中途读到半个文件）。 */
function rotate(p: string): void {
  try {
    const lines = fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim() !== "");
    const keep = lines.slice(-KEEP);
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, keep.join("\n") + "\n");
    fs.renameSync(tmp, p);
  } catch (e) {
    console.warn(`[security-audit] 滚动失败：${(e as Error).message}`);
  }
}

/** 最近 N 条（新→旧）。 */
export function listSecurityAudit(userData: string, limit = 50): SecurityAuditEntry[] {
  const all = readAll(userData);
  return all.slice(-limit).reverse();
}

/** 清空记录。返回是否真的删了文件（无文件=没东西可清，不算失败）。 */
export function clearSecurityAudit(userData: string): boolean {
  const p = auditPath(userData);
  try {
    if (fs.existsSync(p)) {
      fs.rmSync(p);
      return true;
    }
    return false;
  } catch (e) {
    console.warn(`[security-audit] 清空失败：${(e as Error).message}`);
    return false;
  }
}

/**
 * 导出日志：复制为带时间戳的 .jsonl 快照，返回导出路径。
 * 导出是**复制**不是移动 —— 原审计继续追加，导出的是当下时刻的快照。
 */
export function exportSecurityAudit(userData: string): string | null {
  const src = auditPath(userData);
  if (!fs.existsSync(src)) return null;
  try {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const dest = path.join(userData, `security-audit-export-${stamp}.jsonl`);
    fs.copyFileSync(src, dest);
    return dest;
  } catch (e) {
    console.warn(`[security-audit] 导出失败：${(e as Error).message}`);
    return null;
  }
}

/** 备份/审计数据目录（打开目录按钮用）。 */
export function securityDataDir(userData: string, tenantId?: string): string {
  const tenant = tenantId ? tenantId.replace(/[^a-zA-Z0-9_-]/g, "_") : "default";
  return path.join(userData, "backups", tenant);
}
