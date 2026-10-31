/**
 * 安装类接口的双状态契约 —— 借鉴 DeepSeek Harness plugin-manager。
 *
 * ## 要治的病
 *
 * "装好了但没生效"是安装类功能最典型的静默缺陷：落盘成功（文件在
 * 磁盘上）≠ 运行时生效（ResourceLoader 重建过、模型真能调用）。
 * 只返回 ok:true 会把两件事混为一谈 —— 用户看到"已安装"，会话里
 * 却调不出新技能，第一反应是"功能坏了"。
 *
 * ## DSH 的契约（原样借鉴）
 *
 *   changed: true + application: 'restart-required' = 写成功但没生效
 *   —— 持久化结果与**独立观测的**生效结果分开（源码注释原文）。
 *
 * 落到 Cortex 的映射：
 *   changed        文件是否真的落盘
 *   application    applied（reload 成功，本会话即可用）
 *                  restart-required（reload 失败，重启后生效）
 *                  failed（连落盘都没成）
 *
 * ## 配套：写后必须回读
 *
 * 不信自己的写操作：落盘后重新读盘比对，读不回来报 failed，
 * 而不是 ok。DSH 的 setPluginEnabled 四步（查在 → 写盘 → reload →
 * 重新 list 比对）最后一步就是这个。
 */

export type InstallApplication = "applied" | "restart-required" | "failed";

export interface InstallOutcome {
  /** 落盘是否成功。false 时 application 恒为 failed。 */
  changed: boolean;
  /** 生效状态：与 changed 独立观测，不互相推断。 */
  application: InstallApplication;
  /** 人可读的说明（UI 直接展示，含"为什么没生效"）。 */
  detail: string;
}

/**
 * 从"落盘结果 + reload 结果"合成双状态。
 *
 * 这是唯一的合成点：installSkill / installSkillFrom / uninstallSkill
 * 都走它，口径不会漂移。
 */
export function composeInstallOutcome(
  write: { ok: boolean; error?: string },
  reload: { ok: boolean; error?: string } | null,
): InstallOutcome {
  if (!write.ok) {
    return {
      changed: false,
      application: "failed",
      detail: write.error ?? "落盘失败",
    };
  }
  if (!reload || reload.ok) {
    return {
      changed: true,
      application: "applied",
      detail: "已落盘并加载，本会话即可使用",
    };
  }
  return {
    changed: true,
    application: "restart-required",
    detail: `已落盘但热加载失败（${reload.error ?? "未知原因"}），重启应用后生效`,
  };
}

/**
 * 写后回读：文件真的在盘上、且内容一致才算落盘成功。
 *
 * 只检查"存在"不够 —— rename 竞态或磁盘满可能留下半个文件。
 * 内容比对用长度 + 前缀（完整比对对 MB 级 SKILL.md 过重，
 * 而截断损坏几乎必然改变长度）。
 */
export function verifyWrittenFile(
  file: string,
  expected: string,
  readFile: (p: string) => string | null,
): boolean {
  const actual = readFile(file);
  if (actual == null) return false;
  if (actual.length !== expected.length) return false;
  return actual.slice(0, 4096) === expected.slice(0, 4096);
}
