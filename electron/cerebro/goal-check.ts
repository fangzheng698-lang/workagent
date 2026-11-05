/**
 * 目标模式验证命令执行器（宿主侧）。
 *
 * ## 解决什么
 *
 * 目标模式的验收标准可以带一条验证命令。命令由**宿主**（主进程）执行，
 * 退出码说了算——模型在回复里打的勾对带命令的标准无效。这是"完成判定
 * 不归模型"的最小实现：判定证据是 spawn 的真实退出码，不是模型自述。
 *
 * ## 边界（三条，全部硬约束）
 *
 * 1. **工作目录锁死在会话工作区**。会话工作区是 Cortex 的隔离单元
 *    （sandbox-mounts / per-op 授权都按它划界），验证命令没有理由跑到
 *    工作区外——跑到外面说明标准写错了，按 errored 处理，不执行。
 * 2. **30 秒硬超时**。验证命令是判定，不是任务本体；挂死的验证必须
 *    出结果，否则验收跟踪永远停在"在验"。
 * 3. **最小环境**。不继承用户 shell 的全部环境（里面有 token、代理、
 *    别名）；只给 PATH，让 node/git 这类常规验证命令能跑。
 *
 * ## 结果三态（借 LobeHub verify.ts 的硬规则）
 *
 * 命令**跑完**才有判定权：exit 0 → 达标，非 0 → 未达标。
 * 命令**没跑起来**（spawn 失败 / 超时被杀 / 目录被拒）→ `errored`：
 * 这是"验不了"，不是"未达标"。errored 混进 unmet 的后果在 LobeHub
 * 是踩过坑的——判定失真 + 触发盲修轮。调用方（goal.ts 的
 * evaluateCriterion）据此分派状态。
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse as shellParse } from "shell-quote";

/** 验证命令单次执行上限。30s 覆盖 node/git/测试单文件；全量套件不该当验证命令。 */
const CHECK_TIMEOUT_MS = 30_000;
/** 输出截断：判定证据只要"为什么没过"，不需要全量日志。 */
const OUTPUT_LIMIT = 4 * 1024;

export interface GoalCheckResult {
  /** 进程真实退出码；没能执行时为 null。 */
  exitCode: number | null;
  /** 没能执行 = 验不了（errored），不算未达标。 */
  errored: boolean;
  reason: string;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** 空命令 / 命令含 NUL / 目录被拒等入口拒绝，直接不执行。 */
  rejected?: string;
}

/**
 * 校验并执行一条验证命令。
 *
 * @param command 用户在标准上填的命令字符串（按空格分词，不支持 shell 语法——
 *                有意为之：不经过 shell 就没有 `rm $(…)` 这类注入面）。
 * @param workspace 当前会话工作区（绝对路径）。null = 运行时未启动。
 */
export function runGoalCheck(command: string, workspace: string | null): Promise<GoalCheckResult> {
  const startedAt = Date.now();
  const cmd = String(command ?? "").trim();

  if (!cmd) {
    return Promise.resolve({
      exitCode: null, errored: true, reason: "空命令", stdout: "", stderr: "",
      durationMs: 0, rejected: "empty",
    });
  }
  if (cmd.includes("\0")) {
    return Promise.resolve({
      exitCode: null, errored: true, reason: "命令含非法字符", stdout: "", stderr: "",
      durationMs: 0, rejected: "invalid",
    });
  }
  if (!workspace || !path.isAbsolute(workspace) || !fs.existsSync(workspace)) {
    return Promise.resolve({
      exitCode: null, errored: true, reason: "会话工作区不可用", stdout: "", stderr: "",
      durationMs: 0, rejected: "workspace",
    });
  }

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    /**
     * 用 shell-quote 分词：它正确处理成对引号（`node -e "code"` 的
     * code 是一个参数、不含外层引号），同时**不做任何展开**——
     * `$VAR`、`$(…)`、管道、重定向在它的输出里是 op 对象而非文本。
     *
     * 第一版用 `split(/\s+/)`：`node -e "process.exit(3)"` 被拆成
     * `"process.exit(3)"`（带引号的字面量），node 把它当一个字符串
     * 表达式求值后安静退出 0——e2e 第一次跑就抓出来。经验教训：
     * 验证命令里带引号的 `-e` 脚本是常态，手写分词必然踩错引号语义。
     *
     * 遇到 op（shell 元字符）直接拒绝并 errored：经 shell 展开才有
     * 意思的命令，语义已经超出"一条确定性验证命令"，应让用户写进
     * 脚本文件再引用，而不是这里替 shell 转译。
     */
    const parsed = shellParse(cmd);
    const hasOp = parsed.some((p) => typeof p !== "string");
    if (hasOp || parsed.length === 0) {
      return Promise.resolve({
        exitCode: null, errored: true,
        reason: "命令含 shell 语法（管道/变量/重定向），请写成脚本文件后调用",
        stdout: "", stderr: "", durationMs: Date.now() - startedAt, rejected: "shell-syntax",
      });
    }
    const parts = parsed as string[];
    const child = spawn(parts[0], parts.slice(1), {
      cwd: workspace,
      env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, CHECK_TIMEOUT_MS);

    const finish = (result: Omit<GoalCheckResult, "stdout" | "stderr" | "durationMs">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const clip = (s: string) =>
        Buffer.byteLength(s, "utf8") > OUTPUT_LIMIT
          ? s.slice(0, OUTPUT_LIMIT) + "\n…[输出已截断]"
          : s;
      resolve({
        ...result,
        stdout: clip(stdout),
        stderr: clip(stderr),
        durationMs: Date.now() - startedAt,
      });
    };

    child.stdout?.on("data", (d: Buffer) => {
      if (stdout.length < OUTPUT_LIMIT * 2) stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < OUTPUT_LIMIT * 2) stderr += d.toString("utf8");
    });

    child.on("error", (e) => {
      finish({
        exitCode: null,
        errored: true,
        reason: timedOut ? "超时被杀（30s）" : `无法执行：${e.message}`,
      });
    });

    child.on("close", (code) => {
      if (timedOut) {
        finish({ exitCode: null, errored: true, reason: `超时（${CHECK_TIMEOUT_MS / 1000}s），已终止` });
        return;
      }
      finish({ exitCode: code, errored: false, reason: `退出码 ${code ?? "unknown"}` });
    });
  });
}
