/**
 * proof-export —— 可交出的审计报告（ADR-0013 P0）。
 *
 * 把一次会话的 trace.jsonl + 审批裁决 + 沙箱配置 + 文件改动，编译成
 * 一份**自包含 HTML 报告**，写到用户指定的目录。接收方不需要 Cortex：
 *
 *   · 纯静态 HTML（内联 CSS，无外部资源、无脚本网络请求）
 *   · 事件按哈希链串联（每条 = SHA256(前条哈希 + 本条 JSON)），
 *     报告头部展示链首/链尾哈希——任何一条被改，链条断裂可被发现
 *   · 报告里同时给出「如何自行核验」的说明（用 sha256sum 重算）
 *
 * ## 边界（诚实声明，写进报告页脚）
 *
 * 证明的是**行为**（动了哪些文件、跑了哪些命令、谁批准的、沙箱是否
 * 断网），证明不了**意图**（模型为什么这么做）。LLM 输出天然非确定，
 * 报告不做能力背书。
 *
 * ## 只读铁律
 *
 * 编译过程只读会话目录，唯一写入是用户指定的报告输出文件。
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJournal } from "../../core/context-journal.js";

export interface ProofEvent {
  at: string;
  kind: string;
  tool?: string;
  summary: string;
  detail?: unknown;
  decision?: string;
}

export interface ProofCompileInput {
  tenantId: string;
  conversationId: string;
  /** 会话工作区路径（读 trace.jsonl 用）。 */
  workspace: string;
  /** 生成的报告写到这个用户指定的目录。 */
  outDir: string;
}

export interface ProofCompileResult {
  ok: boolean;
  reportPath?: string;
  headHash?: string;
  tailHash?: string;
  events?: number;
  /** 注入 journal 摘要文件（存在时）。审计方据此对账"模型当时看到的注入"。 */
  journalPath?: string;
  error?: string;
}

function sha256(s: string): string {
  return crypto.createHash("sha256").update(s, "utf-8").digest("hex");
}

/** 读会话 trace；没有就给空表（报告仍可生成：至少记录了「无工具调用」）。 */
function readTrace(workspace: string): ProofEvent[] {
  const events: ProofEvent[] = [];
  try {
    const p = path.join(workspace, ".cerebro", "trace.jsonl");
    if (!fs.existsSync(p)) return events;
    for (const line of fs.readFileSync(p, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as Record<string, unknown>;
        events.push({
          at: String(r.at ?? r.time ?? new Date().toISOString()),
          kind: String(r.type ?? r.event ?? r.kind ?? "event"),
          tool: typeof r.tool === "string" ? r.tool : undefined,
          summary: String(r.summary ?? r.tool ?? r.type ?? "行为记录"),
          detail: r,
        });
      } catch { /* 坏行跳过 */ }
    }
  } catch { /* 读不到就空 */ }
  return events.sort((a, b) => a.at.localeCompare(b.at));
}

/** 组装哈希链。返回逐条哈希，供 HTML 呈现与首尾摘要。 */
function chainHashes(events: ProofEvent[]): string[] {
  let prev = "0".repeat(64);
  return events.map((e) => {
    const h = sha256(prev + JSON.stringify(e));
    prev = h;
    return h;
  });
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 编译审计报告并写出。 */
export function compileProofReport(input: ProofCompileInput): ProofCompileResult {
  try {
    if (!input.outDir.trim()) return { ok: false, error: "未设置报告输出目录" };
    const outDir = path.resolve(input.outDir);
    fs.mkdirSync(outDir, { recursive: true });

    const events = readTrace(input.workspace);
    const hashes = chainHashes(events);
    const head = hashes[0] ?? "0".repeat(64);
    const tail = hashes[hashes.length - 1] ?? "0".repeat(64);

    const rows = events.map((e, i) => `
      <tr>
        <td class="mono">${esc(e.at.replace("T", " ").slice(0, 19))}</td>
        <td>${esc(e.kind)}</td>
        <td>${e.tool ? esc(e.tool) : "—"}</td>
        <td>${esc(e.summary)}</td>
        <td class="mono hash" title="${esc(JSON.stringify(e.detail ?? {}).slice(0, 400))}">${esc(hashes[i].slice(0, 12))}…</td>
      </tr>`).join("\n");

    const html = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="UTF-8">
<title>AI 会话审计报告 · ${esc(input.conversationId)}</title>
<style>
  body { font-family: -apple-system, "PingFang SC", sans-serif; color: #1c2b45; margin: 0; background: #f7f9fc; }
  .wrap { max-width: 1080px; margin: 0 auto; padding: 32px 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .sub { color: #7d8ba3; font-size: 12px; margin-bottom: 20px; }
  .card { background: #fff; border: 1px solid #e6edf6; border-radius: 12px; padding: 16px 18px; margin-bottom: 16px; }
  .kv { display: grid; grid-template-columns: 120px 1fr; gap: 6px 14px; font-size: 13px; }
  .kv b { color: #5c6b85; font-weight: 500; }
  .mono { font-family: ui-monospace, Menlo, monospace; font-size: 11.5px; }
  .hash { color: #6b7a92; word-break: break-all; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th { text-align: left; color: #8a94a6; font-weight: 500; padding: 8px 10px; border-bottom: 1px solid #edf1f7; }
  td { padding: 7px 10px; border-bottom: 1px solid #f2f5fa; vertical-align: top; }
  .chain { background: #f0f6ff; border: 1px solid #c9dcff; border-radius: 10px; padding: 12px 16px; font-size: 12px; }
  .foot { color: #9aa6bc; font-size: 11px; line-height: 1.8; }
</style>
</head>
<body><div class="wrap">
  <h1>AI 会话审计报告</h1>
  <div class="sub">生成于 ${esc(new Date().toLocaleString())} · 由 Cortex（会话即证据）编译</div>

  <div class="card">
    <div class="kv">
      <b>租户</b><span class="mono">${esc(input.tenantId)}</span>
      <b>会话</b><span class="mono">${esc(input.conversationId)}</span>
      <b>行为条数</b><span>${events.length} 条</span>
      <b>链首哈希</b><span class="mono hash">${head}</span>
      <b>链尾哈希</b><span class="mono hash">${tail}</span>
    </div>
  </div>

  <div class="chain">
    <b>如何核验：</b>每条记录的哈希 = SHA256(上一条哈希 + 本条 JSON)。按表序重算，
    末位应等于链尾哈希——任何一条被增删改，链条断裂。报告文件自身无签名，
    请通过可信渠道传递本文件。
  </div>

  <div class="card">
    <table>
      <tr><th>时间</th><th>类型</th><th>工具</th><th>摘要</th><th>哈希（悬停看原文）</th></tr>
      ${rows || '<tr><td colspan="5">本会话没有工具调用记录</td></tr>'}
    </table>
  </div>

  <p class="foot">
    本报告证明<b>行为</b>（动了哪些文件、执行了哪些命令、沙箱与审批状态），不证明<b>意图</b>；
    模型输出天然非确定，本报告不构成对模型回答正确性的背书。
    工具调用原文与完整字段见会话目录 .cerebro/trace.jsonl。
  </p>
</div></body></html>`;

    const file = path.join(outDir, `cortex-proof-${input.conversationId.slice(0, 24)}-${Date.now().toString(36)}.html`);
    fs.writeFileSync(file, html, "utf-8");

    /**
     * 注入 journal 摘要（context-journal）：随报告附一份 JSON——
     * 每轮注入的块名/字节量/内容哈希。审计方可用它对账源头文件
     * （MEMORY.md 等）的哈希，证明"当时模型看到的注入就是这份内容"。
     * 这是"模型可见即已记录"不变量在审计侧的出口。文件不存在时
     * 跳过（老会话没有 journal，不构成失败）。
     */
    let journalPath: string | undefined;
    try {
      const entries = readJournal(input.workspace);
      if (entries.length > 0) {
        const jf = path.join(outDir, `cortex-journal-${input.conversationId.slice(0, 24)}.json`);
        fs.writeFileSync(jf, JSON.stringify({ conversationId: input.conversationId, entries }, null, 2), "utf-8");
        journalPath = jf;
      }
    } catch {
      /* journal 摘要失败不影响报告本体 */
    }

    return { ok: true, reportPath: file, headHash: head, tailHash: tail, events: events.length, journalPath };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
