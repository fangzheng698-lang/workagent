/**
 * bash 工具的超时策略 —— DSH timeout-policy 的 Cortex 移植（借鉴点收尾）。
 *
 * ## 解决什么问题
 *
 * Pi SDK 的 bash schema 向模型承诺 `timeout` 参数（"optional, no default
 * timeout"），但我们的沙箱 exec **把它丢掉了**——模型自报 30s 或 600s
 * 都不生效，实际由 SandboxConfig.timeoutSec（默认 120s）兜底。承诺了
 * 参数却不生效，是 schema 层面对模型的撒谎：模型以为"我给了 600s 就能
 * 跑 600s"，实际 120s 被杀，重试策略全盘落空。
 *
 * 同时，Pi 的"无默认"语义在直连路径（mode=off + fail-open 回落虽已兜底，
 * 但 SDK 内建 exec 在无 timeout 参数时确实无限跑）是死等风险。
 *
 * ## 策略（对齐 DSH timeout-policy + 你的"严禁死等"纪律）
 *
 *   · 模型未报 → 默认 120s（对齐 SandboxConfig.timeoutSec 出厂值）
 *   · 模型自报 → 生效，但钳到 [1, 3600]：上限防"模型报 86400s 跑一天"，
 *     下限防"模型报 0 或负数导致瞬间被杀"
 *   · 非法值（NaN/负数/字符串）→ 落默认，不抛错——参数垃圾不该变成
 *     工具崩溃，让模型看到超时结构化错误即可
 *
 * 超时发生时的产出由执行层负责（exitCode=null + 提示文本已存在）；
 * 本模块只回答一个问题：**这一条命令允许跑多少秒**。
 */

/** 模型未自报 timeout 时的默认值（秒）。与 SandboxConfig.timeoutSec 出厂值一致。 */
export const DEFAULT_BASH_TIMEOUT_SEC = 120;

/** 钳制上限（秒）。3600s = 1 小时：长构建够用，"报个一天"不行。 */
export const MAX_BASH_TIMEOUT_SEC = 3600;

/** 钳制下限（秒）。低于 1s 的命令没有意义，1s 保底防 0/负数。 */
export const MIN_BASH_TIMEOUT_SEC = 1;

/**
 * 解析一次 bash 执行的生效超时（秒）。
 *
 * @param modelTimeout 模型自报的 timeout（bash schema 的可选 number），
 *                     undefined/null = 未自报
 * @param configCeiling 沙箱配置的上限（SandboxConfig.timeoutSec）——
 *                      模型自报**不能突破配置上限**：超时是治理参数，
 *                      模型只可以在治理划定的范围内调宽，不能自己豁免。
 *                      传 0/负数/undefined 表示"配置未设上限"，此时只受
 *                      MAX_BASH_TIMEOUT_SEC 硬顶。
 * @returns 生效秒数（恒 ≥ 1）
 */
export function resolveBashTimeoutSec(
  modelTimeout: number | undefined | null,
  configCeiling: number | undefined | null,
): number {
  // ① 模型自报合法 → 钳到 [1, min(MAX, 配置上限)]（上限有值时取更紧的）
  if (
    typeof modelTimeout === "number"
    && Number.isFinite(modelTimeout)
    && modelTimeout > 0
  ) {
    const hardMax = MAX_BASH_TIMEOUT_SEC;
    const effectiveMax =
      typeof configCeiling === "number" && Number.isFinite(configCeiling) && configCeiling > 0
        ? Math.min(hardMax, configCeiling)
        : hardMax;
    return Math.max(MIN_BASH_TIMEOUT_SEC, Math.min(Math.floor(modelTimeout), effectiveMax));
  }

  // ② 未自报/非法 → 默认 120s，同样不突破配置上限（配置比默认更紧时听配置）
  if (
    typeof configCeiling === "number"
    && Number.isFinite(configCeiling)
    && configCeiling > 0
  ) {
    return Math.max(MIN_BASH_TIMEOUT_SEC, Math.min(DEFAULT_BASH_TIMEOUT_SEC, configCeiling));
  }
  return DEFAULT_BASH_TIMEOUT_SEC;
}

/**
 * 超时结构化错误（对齐 DSH 的 `TOOL_TIMEOUT` 语义）：模型可路由的
 * 错误文本——知道是超时、知道跑了多久、知道该减负还是提上限。
 *
 * 执行层超时后把这段追加进 output 尾部（exitCode=null 已表达失败），
 * 模型读到 code 字样可做机器路由，人读到中文说明可做判断。
 */
export function toolTimeoutNotice(timeoutSec: number, source: "model" | "config" | "default"): string {
  const origin =
    source === "model"
      ? `模型自报 ${timeoutSec}s`
      : source === "config"
        ? `沙箱配置上限 ${timeoutSec}s`
        : `默认 ${timeoutSec}s`;
  return (
    `[TOOL_TIMEOUT] 命令超时被终止（${origin}）。` +
    "处理选项：拆小任务分步跑、缩减输出量（如 head/grep 过滤）、" +
    "或改用后台方式。重复原样重试不会成功。"
  );
}
