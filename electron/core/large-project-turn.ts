/**
 * 大型项目一轮的磁盘闭环。
 *
 * 运行时里这三步是私有方法。端到端不能靠源码字符串证明它们连在一起，
 * 所以读写、验证、记账收在这里。PiRuntime 只负责把路径传进来。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { prepareInstructionRaw, resolveInstructions, type InstructionsScope } from "./agents-instructions.js";
import {
  checkCompletionGate,
  inferTaskClass,
  matchVerifyRule,
  parseVerifyMap,
  type GateResult,
  type MappedCheck,
} from "../plugins/enterprise/completion-gate.js";
import { runGoalCheck } from "../plugins/enterprise/goal-check.js";

export interface LargeProjectTurnInput {
  projectRoot: string;
  workspace: string;
  editedFiles: string[];
  toolCalls: Array<{ tool: string; ok: boolean }>;
  answer: string;
}

export interface LargeProjectTurnResult {
  requestText: string;
  gate: GateResult;
  ledger: string;
}

function readRaw(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** 与运行时 instructionCandidates 同一份清单。改顺序必须两边一起改。 */
export function projectInstructionInputs(
  projectRoot: string,
  workspace: string,
): Array<{ scope: InstructionsScope; path: string; raw: string }> {
  const files: Array<{ scope: InstructionsScope; path: string }> = [
    { scope: "project", path: path.join(projectRoot, "AGENTS.md") },
    { scope: "invariants", path: path.join(projectRoot, "INVARIANTS.md") },
    { scope: "ledger", path: path.join(workspace, "session-ledger.md") },
  ];
  return files.map((item) => ({
    ...item,
    raw: prepareInstructionRaw(item.scope, readRaw(item.path)),
  }));
}

export async function verifyEditedFiles(
  projectRoot: string,
  editedFiles: string[],
): Promise<Array<{ path: string; check: MappedCheck | null }>> {
  let map = null as ReturnType<typeof parseVerifyMap> | null;
  try {
    map = parseVerifyMap(readRaw(path.join(projectRoot, "verify-map.json")));
  } catch {
    map = { ok: false, reason: "映射不存在" };
  }
  const out: Array<{ path: string; check: MappedCheck | null }> = [];
  for (const file of editedFiles) {
    const rel = file.startsWith(projectRoot) ? path.relative(projectRoot, file) : file;
    const rule = map && map.ok ? matchVerifyRule(rel, map.map) : null;
    if (!rule) {
      out.push({ path: rel, check: null });
      continue;
    }
    const ran = await runGoalCheck(rule.command, projectRoot);
    out.push({
      path: rel,
      check: { command: rule.command, exitCode: ran.exitCode, errored: ran.errored },
    });
  }
  return out;
}

export function ledgerBlock(
  edits: Array<{ path: string; check: MappedCheck | null }>,
  gate: GateResult,
  at = new Date().toISOString(),
): string {
  if (gate.decision !== "fail" && gate.decision !== "unverified") return "";
  const lines = edits
    .filter((e) => !e.check || e.check.errored || e.check.exitCode !== 0)
    .map((e) => `- ${e.path} ${e.check ? `exit=${e.check.exitCode ?? "errored"} ${e.check.command}` : "无对应验证"}`);
  if (lines.length === 0) return "";
  return [`## ${at}`, ...lines, ""].join("\n");
}

/**
 * 一轮：磁盘原文进请求，映射命令的真实退出码决定完成，失败写回会话记录。
 * 不调用模型。模型说「已修好」不能改变这里的判定。
 */
export async function runLargeProjectTurn(input: LargeProjectTurnInput): Promise<LargeProjectTurnResult> {
  const resolved = resolveInstructions(projectInstructionInputs(input.projectRoot, input.workspace));
  const edits = await verifyEditedFiles(input.projectRoot, input.editedFiles);
  const gate = checkCompletionGate({
    taskClass: inferTaskClass(input.toolCalls),
    toolCalls: input.toolCalls,
    answer: input.answer,
    selfReview: { confidence: 0.2, verdict: "flag", issues: ["疑似笔误"] },
    aborted: false,
    edits,
  });
  const block = ledgerBlock(edits, gate);
  const ledgerPath = path.join(input.workspace, "session-ledger.md");
  if (block) {
    fs.mkdirSync(input.workspace, { recursive: true });
    fs.appendFileSync(ledgerPath, block, "utf8");
  }
  return { requestText: resolved.text, gate, ledger: readRaw(ledgerPath) };
}
