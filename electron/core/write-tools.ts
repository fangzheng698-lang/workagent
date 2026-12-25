/**
 * 写类工具清单（多会话治理 P3）——单一来源。
 *
 * 消费方：
 *   · main.ts：治理观察口的写冲突黄条（A5 提示）只挂这些工具的审批卡；
 *   · pi-runtime.ts：强制隔离开关（A7 升级为 ask）只拦这些工具。
 * 两处必须同一份清单——提示说"会写"，闸却放行（或反之）都是语义分裂。
 *
 * write/edit/patch/multiedit/apply_patch 是内建文件写工具，工具名即可判定。
 * bash/powershell 命令能不能写没法从工具名判定（路径守卫的老结论：
 * bash 完全在 PATH_TOOLS 之外），用保守启发式（looksLikeWriteCommand）
 * 兜住常见写形态——启发式只往"算写"方向偏（宁可对 `ls` 也问一句，
 * 不漏掉改历史的写）；漏网的写仍有 A5 黄条提示兜底。
 */
export const WRITE_CLASS_TOOLS = /^(bash|powershell|write|edit|patch|multiedit|apply_patch)$/i;

export function isWriteClassTool(tool: string): boolean {
  return WRITE_CLASS_TOOLS.test(tool);
}

/**
 * shell 写命令保守启发式：宁误勿漏。
 * 覆盖：重定向、常见写命令、git 变更历史/同步的子命令、包管理器安装。
 * 不试图完备——语义闸（decideCommandSemantics）管灾难级，这里只把
 * "并行写冲突下值得问一句"的形态捞出来。
 */
const WRITE_CMD_RE = new RegExp(
  [
    // 重定向与文件系统写（>>? 不设 \b：`> out` 的 > 后是空格，\b 会漏）
    ">>?|\\btee\\b|\\btouch\\b|\\bmkdir\\b|\\brm\\b|\\bmv\\b|\\bcp\\b|\\bln\\b",
    "\\bchmod\\b|\\bchown\\b|\\bkill\\b|\\bdd\\b|\\btruncate\\b|\\bunlink\\b|\\brsync\\b|\\bscp\\b",
    "\\bsed\\b[^;|&]*\\s-i\\b|\\bpatch\\b|\\binstall\\b",
    // git：改历史 / 改工作区 / 同步（fetch/pull 会动工作区与 refs）
    "(^|[;&|]\\s*)(git|hg|svn)\\s+(commit|merge|rebase|reset|restore|clean|stash|cherry-pick|revert|am|apply|tag|push|pull|fetch|init|clone|worktree|checkout|switch)\\b",
    // 包管理器：装/删/发布都会写 node_modules、site-packages 或远端
    "(^|[;&|]\\s*)(npm|pnpm|yarn|pip3?|uv|cargo|go|brew)\\s+(install|i|add|remove|rm|uninstall|update|upgrade|publish|link)\\b",
  ].join("|"),
  "i",
);

export function looksLikeWriteCommand(cmd: string): boolean {
  return WRITE_CMD_RE.test(cmd);
}
