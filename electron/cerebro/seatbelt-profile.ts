/**
 * seatbelt profile 生成器 —— 把 Cortex 的授权模型翻译成 seatbelt 策略文本。
 *
 * ## 对标 WorkBuddy 的什么
 *
 * WorkBuddy 的 `sandbox-center/src/rules/platform_rules.rs` 干的就是这件事：
 * 一份 `deny default` 打底，再把开发工具链需要的路径逐条 allow。
 *
 * ## 三条从实测里得来的硬规则（不是抄来的，是踩出来的）
 *
 * 1. **必须 `deny default` 打底**
 *    细粒度 deny（`file-write-unlink` / `file-read-data`）在
 *    `(allow default)` 之上叠加**完全不生效**。而 `deny process-exec` /
 *    `deny network*` 两种基线都生效 —— 这个不对称正是 WorkBuddy 那些
 *    allow 规则表存在的理由：它必须以 deny default 为底。
 *
 * 2. **路径必须是解析后的真实路径**
 *    `subpath` 匹配的是真实路径。`/tmp` 是 `/private/tmp` 的符号链接，
 *    规则写 `/tmp/x` 对 `/private/tmp/x` 不生效。同理 `/var` →
 *    `/private/var`。生成时必须 realpath，否则规则静默失效。
 *
 * 3. **`file-read*` 必须整体放开**
 *    只放开目标目录会导致连 `/bin/sh` 都加载不起来（dyld 要读系统库），
 *    表现为进程被信号杀掉且**没有任何错误输出**。这是最难查的一种，
 *    因为 stderr 是空的。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { MountRule, SandboxConfig } from "./sandbox-policy.js";

/**
 * 把路径规范成 seatbelt 可匹配的真实路径。
 *
 * 不存在的路径也要给个确定答案（否则规则里出现空串会变成
 * `(subpath "")` —— 语义上是当前目录，非常危险）。
 */
export function realPath(p: string): string {
  const abs = p.startsWith("~/")
    ? path.join(process.env.HOME ?? "/Users", p.slice(2))
    : path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    // 不存在：至少把已知的符号链接前缀换掉（/tmp → /private/tmp）
    return abs.replace(/^\/tmp(?=\/|$)/, "/private/tmp").replace(/^\/var(?=\/|$)/, "/private/var");
  }
}

/** seatbelt 字符串转义：双引号与反斜杠。路径里出现引号极罕见但必须防。 */
function quote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export interface ProfileInput {
  /** 会话工作目录（可读写）。 */
  workspace: string;
  /** 额外挂载（per-op 授权）。 */
  mounts: MountRule[];
  /**
   * 禁止执行的二进制绝对路径（对齐 `forbiddenPrograms`）。
   * 注意这是**内核 exec 层**拦截，复合命令绕不过 —— 与"查命令首词"不同。
   */
  forbiddenPrograms?: string[];
  /** 是否切网（`deny network*`）。false 时不加任何网络规则 = 沿用默认。 */
  denyNetwork?: boolean;
  /** 允许出网的额外说明：seatbelt 不按域名放行，域名裁决交给代理层。 */
  allowNetwork?: boolean;
  /**
   * 工作区内是否允许删除（对齐 `tsbx` 的 `delete` 位）。
   * 默认 true；false 时文件可改不可删。
   */
  workspaceCanDelete?: boolean;
}

/**
 * 生成 profile。
 *
 * 顺序有意为之：先 allow 系统只读、再 allow 工作区、最后 deny 细粒度项。
 * seatbelt 的求值规则是"最后匹配的规则胜出"，所以 **deny 必须放在 allow 之后**。
 */
export function buildProfile(input: ProfileInput): string {
  const ws = realPath(input.workspace);
  const lines: string[] = [
    "(version 1)",
    ";; 基线：默认全拒。这是细粒度 deny 能生效的前提。",
    "(deny default)",
    "",
    ";; 进程执行需要（否则连 shell 都起不来）",
    "(allow process*)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "",
    ";; 读：整体放开。",
    ";; 只放开目标目录的话，dyld 加载系统库会被拒 —— 进程被信号杀掉且",
    ";; stderr 为空，是最难定位的一类失败。读的收敛靠 deny 兜（见下）。",
    "(allow file-read*)",
    "",
    `;; 工作区可读写删`,
    `(allow file-write* (subpath ${quote(ws)}))`,
  ];

  /**
   * 工作区的删除是否放行。
   *
   * 默认放行（工作区就是给人干活的地方，不能删等于没法用）。
   * 但配置里可以关掉 —— 关掉后对齐 `tsbx` 的 `delete=deny`：
   * 文件可改不可删，适合"只让 AI 改内容、不许它清理文件"的场景。
   */
  if (input.workspaceCanDelete === false) {
    lines.push(`(deny file-write-unlink (subpath ${quote(ws)}))`);
  }

  /**
   * 双写原始形式。
   *
   * `subpath` 匹配的是**解析后的真实路径**，而调用方传进来的 workspace
   * 可能含符号链接（如 `/tmp/...` 或会话根下的 `_conversations` 链）。
   * 只写 realpath 一种形式时，只要有一处没解析到，写权限就会静默失效
   * （实测：`w=1`，但没有任何错误提示，因为它只是被拒了）。
   *
   * 两种形式都写，代价是多一行规则，收益是路径形态不再影响结果。
   */
  const raw = path.resolve(input.workspace);
  if (raw !== ws) {
    lines.push(`(allow file-write* (subpath ${quote(raw)}))`);
  }

  for (const m of input.mounts ?? []) {
    const src = realPath(m.path);
    if (m.read === false) continue; // 不给读 = 不挂载（语义上就不该出现）
    // 写与删同属目录项变更：只有两者都授予才放开写，否则只读。
    if (m.write === true && m.delete === true) {
      lines.push(`(allow file-write* (subpath ${quote(src)}))`);
    } else {
      lines.push(`;; ${src}：只读（写=${m.write} 删=${m.delete}）`);
    }
  }

  lines.push("", ";; 禁止执行的程序（内核 exec 层，复合命令绕不过）");
  for (const bin of input.forbiddenPrograms ?? []) {
    if (!bin) continue;
    lines.push(`(deny process-exec (literal ${quote(bin)}))`);
  }

  /**
   * ★ 敏感路径兜底 deny。
   *
   * 上面 `(allow file-read*)` 是为了让 shell/dyld 能加载系统库 —— 但它是
   * 全开的，因此**所有**文件都可读，包括 ~/.ssh / ~/.aws 这些凭据。
   * 只在"读全开"之上用 deny 掐掉危险路径。
   *
   * 为什么不能改成"只 allow 需要的目录"：实测那样连 `/bin/sh` 都起不来
   * （dyld 要读系统库，失败时进程被信号杀掉且 **stderr 为空**），
   * 是最难定位的一类故障。所以采取"宽 allow + 精确 deny"。
   *
   * 顺带一提：细粒度 deny 只在 `deny default` 基线生效，
   * 这里基线正确，所以这些 deny 是有效的（实测验证过）。
   */
  const SENSITIVE = [
    ".ssh", ".gnupg", ".aws", ".kube", ".docker/config.json",
    ".npmrc", ".netrc", ".git-credentials", ".config/gh",
    "Library/Keychains", "Library/Cookies",
  ];
  const home = process.env.HOME ?? "";
  if (home) {
    lines.push("", ";; 敏感路径：即使读全开也必须挡住的凭据");
    for (const rel of SENSITIVE) {
      const p = path.join(home, rel);
      lines.push(`(deny file-read* (subpath ${quote(p)}))`);
    }
  }

  if (input.denyNetwork) {
    lines.push("", ";; 断网（含非代理感知的裸 socket）");
    lines.push("(deny network*)");
  }

  return lines.join("\n") + "\n";
}

/**
 * 从沙箱配置直接生成 profile。
 *
 * `allowNetwork` 与 `denyNetwork` 是互斥的两种姿态：给了网络就不加
 * `deny network*`（域名裁决由 egress 代理在 TCP 层做）；没给就整段断掉。
 */
export function buildProfileFromConfig(
  workspace: string,
  cfg: SandboxConfig,
  forbidden: string[] = [],
): string {
  return buildProfile({
    workspace,
    mounts: cfg.mounts ?? [],
    forbiddenPrograms: forbidden,
    denyNetwork: !cfg.allowNetwork,
    allowNetwork: cfg.allowNetwork,
    /**
     * 工作区删除权限跟随"是否全授权"：
     * `allowNetwork` 无关，看 mount 的语义 —— 但工作区本身没有 per-op
     * 配置项，所以沿用"能写就能删"的默认，与 Docker 的 :rw 对齐。
     */
    workspaceCanDelete: true,
  });
}
