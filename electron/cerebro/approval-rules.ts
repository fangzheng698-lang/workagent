/**
 * 规则级审批 —— 纯逻辑，无 IO、无依赖。
 *
 * ## 与四档策略的分工
 *
 * `permission-hook.ts` 的四档（read/write/exec/external）回答的是
 * 「**这类**操作要不要问」。它是按能力分类的，粒度到「写」「执行」为止。
 *
 * 但它答不了一个非常具体的诉求：
 *
 *     「允许 git 的只读命令，但 git push 必须拦。」
 *
 * 在四档里 `bash` 只能整体归 exec —— 要么全问、要么全放。用户想表达的
 * 其实是**命令级**的意图，而档位是**类别级**的，粒度不匹配。
 *
 * 本模块补这一层：规则可以匹配到具体命令/路径，并带自己的三类裁决。
 *
 * ## 优先级：规则高于档位，但不得越过 block
 *
 * ```
 *   path-guard / security-center   ← 硬底线，规则也不能翻
 *   decideGate                     ← 能力证明
 *   ★ 规则（本模块）                ← 命中就以规则为准
 *   runPolicyHook（四档）           ← 没命中才看档位
 *   requestApproval                ← 前两者都 allow 时不会走到这
 * ```
 *
 * 规则能 allow 一个四档本来要 ask 的操作（这是它的价值：少打扰），
 * 也能 deny 一个四档本来 allow 的（如 `Bash(git push:*)` deny）。
 * 但它**不能**让硬底线放行 —— 那条由调用方在更早的位置 block，
 * 本模块拿到的是「还没被拦下」的调用。
 *
 * ## 为什么规则 deny 优先于 allow
 *
 * 同一个命令可能同时命中两条规则（`Bash(git *)` allow 和
 * `Bash(git push:*)` deny）。此时必须 deny 赢 —— 否则用户写了一条
 * 更具体的禁止规则，却被泛化的放行规则吃掉，"禁止"变成摆设。
 * 这与 Claude Code 的语义一致：`deny` 压过其他作用域的 `allow`。
 */

/** 规则的裁决。只有三档，与策略档位同名便于合并。 */
export type RuleAction = "allow" | "ask" | "deny";

/** 规则的作用域。越靠后优先级越高（用于同 action 冲突时取舍）。 */
export type RuleScope = "user" | "project" | "local" | "managed";

export const RULE_SCOPES: RuleScope[] = ["user", "project", "local", "managed"];

/**
 * 一条规则。
 *
 * `spec` 形如：
 *   - `bash`                     → 只管工具名
 *   - `bash(git push:*)`         → 工具 + 命令模式
 *   - `read(./.env)`             → 工具 + 路径模式
 *   - `write(./src/**)`          → 路径 glob
 *
 * 为什么用这种字符串而不是结构化对象：它是用户**手写**进配置文件的，
 * 也是文档里能直接抄的形式。结构化对象写起来噪音大、抄错概率高。
 */
export interface Rule {
  action: RuleAction;
  /** 原始写法（回显给人看）。 */
  spec: string;
  scope: RuleScope;
}

/** 解析后的一条规则。 */
export interface ParsedRule {
  action: RuleAction;
  scope: RuleScope;
  /** 工具名（小写）。 */
  tool: string;
  /** 括号内的模式；无括号则 null。 */
  pattern: string | null;
  /** 模式是否「前缀模式」（结尾 `:*`）。 */
  prefix: boolean;
  /** 原始写法。 */
  raw: string;
}

/**
 * 解析一条规则。
 *
 * 无法解析时返回 null —— 调用方必须**忽略**该条（而不是当成 allow）。
 * 配置写错就失效，这是安全侧正确的降级方向：写错的规则不该意外放权。
 */
export function parseRule(action: unknown, spec: unknown, scope: RuleScope = "user"): ParsedRule | null {
  if (action !== "allow" && action !== "ask" && action !== "deny") return null;
  if (typeof spec !== "string") return null;
  const raw = spec.trim();
  if (!raw) return null;

  const open = raw.indexOf("(");
  let tool: string;
  let pattern: string | null = null;

  if (open === -1) {
    tool = raw;
  } else {
    /* 必须成对、且括号里不能为空 */
    if (!raw.endsWith(")")) return null;
    tool = raw.slice(0, open);
    pattern = raw.slice(open + 1, -1).trim();
    if (!pattern) return null;
  }

  tool = tool.trim().toLowerCase();
  if (!tool) return null;
  /**
   * 工具名只允许字母数字下划线连字符，外加单独的 `*`（通配所有工具）。
   *
   * `*` 要单独放行，因为「任何工具都不许碰 ./secrets.json」是个真实诉求：
   * 里面是密钥，read 会读出去、write 会覆盖、bash 会 cat —— 按工具名
   * 逐个写三条规则既啰嗦又容易漏。工具名里混入别的字符则一律拒绝，
   * 防止把整句自然语言当成工具名（那种规则永远匹配不上，却让人误以为
   * 已经设了防护）。
   */
  if (tool !== "*" && !/^[a-z0-9_-]+$/.test(tool)) return null;

  /**
   * 前缀模式：`git push:*`
   *
   * 语义是「以 `git push` 开头的命令」。结尾的 `:*` 只是标记，
   * 匹配时要去掉 —— 保留的话 `git push origin main` 就匹配不上。
   */
  let prefix = false;
  if (pattern && pattern.endsWith(":*")) {
    prefix = true;
    pattern = pattern.slice(0, -2).trim();
    if (!pattern) return null;
  }

  return { action, scope, tool, pattern, prefix, raw };
}

/** 从配置对象解析出一组规则。非法条目静默丢弃。 */
export function parseRules(raw: unknown): ParsedRule[] {
  const out: ParsedRule[] = [];
  if (!raw || typeof raw !== "object") return out;
  const o = raw as Record<string, unknown>;
  const push = (action: RuleAction, list: unknown, scope: RuleScope) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const r = parseRule(action, item, scope);
      if (r) out.push(r);
    }
  };
  /*
   * 两种写法都接受：
   *   1. 按 scope 分组：{ user: { allow: [], deny: [] }, project: {...} }
   *   2. 扁平：{ allow: [], ask: [], deny: [] }（视作 user 作用域）
   * 扁平形式是文档里最常被抄的写法，不支持它会让用户以为规则没生效。
   */
  if (RULE_SCOPES.some((s) => o[s] && typeof o[s] === "object")) {
    for (const scope of RULE_SCOPES) {
      const block = o[scope];
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      push("allow", b.allow, scope);
      push("ask", b.ask, scope);
      push("deny", b.deny, scope);
    }
  } else {
    push("allow", o.allow, "user");
    push("ask", o.ask, "user");
    push("deny", o.deny, "user");
  }
  return out;
}

/* ─────────────────────────── 匹配 ─────────────────────────── */

/**
 * glob → 正则。只支持审批场景需要的子集：
 *   `*`  匹配除 `/` 外任意字符
 *   `**` 匹配任意（含 `/`）
 *   `?`  匹配单个非 `/` 字符
 *
 * 不引入完整 minimatch 是有意的：路径匹配的边界必须**可预测**，
 * 一个用户看不懂的 glob 方言在权限语境里是负资产 —— 他以为 `*`
 * 能跨目录，实际不能，于是放行的范围比想象小（安全），但也可能
 * 反过来（`**` 用错地方）。只支持这几个符号，写错了显然易见。
 */
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        // `**` 后紧跟斜杠时把斜杠也吃掉，让 `src` 加双星能匹配深层路径
        if (glob[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if ("\\^$+.()|{}[]".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

/** 归一化路径：去掉开头的 `./`，统一分隔符。 */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * 命令归一化：压掉多余空白。
 *
 * 这一步不能省。`git  push` 与 `git push` 是同一条命令，若按字面比
 * 后者能拦住、前者绕过 —— 而模型生成两个空格毫不稀奇。
 */
export function normalizeCommand(cmd: string): string {
  return cmd.trim().replace(/\s+/g, " ");
}

/**
 * 判断一个模式是否像路径（而不是命令）。
 *
 * 依据：含 `/`、含 `*`/`?`、或以 `./` 开头。
 *
 * 为什么要区分：路径规则必须同时匹配 `./.env` 和 `/abs/path/.env`，
 * 而命令规则不能这么宽松 —— `rm -rf:*` 若按"后缀匹配"来判，
 * 一条 `echo rm -rf` 就会被误拦（看着像误伤，实际是不会误伤，
 * 但语义混乱）。分开处理才两种都正确。
 */
function looksLikePath(pattern: string): boolean {
  return pattern.includes("/") || pattern.includes("*") || pattern.includes("?");
}

/**
 * 一条规则是否命中一次调用。
 *
 * `value` 是被匹配的"载荷"：命令类工具传命令串，文件类传路径。
 * 没有括号模式的规则只看工具名。
 *
 * ## 路径规则为什么要试两种形式
 *
 * 用户写 `read(./.env)` 想表达的是"这个项目里的 .env"。但工具实际
 * 收到的参数是**绝对路径** `/Users/x/proj/.env` —— 直接比对永远不命中，
 * 用户会以为规则没生效。所以路径类规则要同时用「原值」和「相对化后的值」
 * 各比一次。
 *
 * 相对化需要调用方给出基准目录（`cwd`）。不给就只按原值比，并且
 * **不报错**：宁可能匹配不上（回落到审批提问），也不能抛异常让整条
 * 准入链路挂掉。
 */
export function matchesRule(
  rule: ParsedRule,
  tool: string,
  value: string | null,
  cwd?: string | null,
): boolean {
  if (rule.tool !== "*" && rule.tool !== tool.toLowerCase()) return false;
  if (rule.pattern === null) return true;
  /* 有模式但工具没提供可匹配的值 → 不算命中（宁可落到档位去问人） */
  if (value === null) return false;

  if (rule.prefix) {
    /*
     * 前缀匹配按**分词边界**，不是纯 startsWith。
     *
     * 命令 `git push:*` 不该命中 `git pushx`。纯 startsWith 会命中，
     * 于是给了一条看起来无关的命令放行 —— 这类误命中在权限里很危险。
     */
    const v = normalizeCommand(value);
    const p = normalizeCommand(rule.pattern);
    if (v === p) return true;
    return v.startsWith(`${p} `);
  }

  if (looksLikePath(rule.pattern)) {
    const re = globToRegExp(normalizePath(rule.pattern));
    if (re.test(normalizePath(value))) return true;

    /**
     * 绝对路径 → 相对 cwd 再试一次。
     *
     * 只做"值以 cwd 开头就切掉"这种朴素相对化，不用 path.relative：
     * 本模块是零依赖纯函数（要能在没有 node:path 的环境跑单测），
     * 而审批场景只需要"是否在工作区内"这一个判断。
     */
    if (cwd) {
      const abs = normalizePath(value);
      const base = normalizePath(cwd).replace(/\/$/, "");
      if (abs.startsWith(`${base}/`)) {
        const rel = abs.slice(base.length + 1);
        if (re.test(rel)) return true;
      }
    }
    return false;
  }

  return normalizeCommand(value) === normalizeCommand(rule.pattern);
}

export interface RuleVerdict {
  action: RuleAction;
  /** 命中的规则（回显）。 */
  rule: ParsedRule;
}

/**
 * 在一组规则里裁决。
 *
 * 优先级：**deny > ask > allow**，同 action 时 scope 更靠后者赢
 * （managed > local > project > user）。
 *
 * ## 为什么 deny 恒赢
 *
 * 用户写 `Bash(git *)` allow + `Bash(git push:*)` deny，意图非常明确：
 * 大部分 git 命令放开、推代码这条拦住。如果 allow 因为"先匹配到"而赢，
 * 那条 deny 就永远不会生效 —— 用户会以为设置坏了，然后整体关掉审批。
 *
 * 返回 null 表示没有规则命中（调用方继续走四档）。
 */
export function decideByRules(
  rules: ParsedRule[],
  tool: string,
  value: string | null,
  cwd?: string | null,
): RuleVerdict | null {
  let best: ParsedRule | null = null;
  const rank: Record<RuleAction, number> = { allow: 0, ask: 1, deny: 2 };

  for (const r of rules) {
    if (!matchesRule(r, tool, value, cwd)) continue;
    if (!best) {
      best = r;
      continue;
    }
    const d = rank[r.action] - rank[best.action];
    if (d > 0) {
      best = r;
    } else if (d === 0) {
      /* 同 action 时更具体的作用域赢 */
      if (RULE_SCOPES.indexOf(r.scope) > RULE_SCOPES.indexOf(best.scope)) best = r;
    }
  }
  return best ? { action: best.action, rule: best } : null;
}

/**
 * 从一次工具调用里取出"用于规则匹配的载荷"。
 *
 * 命令类（bash/powershell）取 `command`，文件类取路径字段。
 * 都取不到返回 null —— 那时只按工具名的规则生效。
 *
 * 为什么不用 `summarizeArgs`：它为了 UI 展示会截断、且字段优先级
 * 是为"显示"设计的（`pattern` 排得很前）。规则匹配要的是**完整**
 * 原文，截断过的串会让前缀匹配漏判。
 */
export function extractRuleValue(tool: string, args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const o = args as Record<string, unknown>;
  const t = tool.toLowerCase();

  if (t === "bash" || t === "powershell") {
    return typeof o.command === "string" ? o.command : null;
  }
  for (const k of ["path", "file_path", "filePath", "target", "glob"]) {
    if (typeof o[k] === "string") return o[k] as string;
  }
  return null;
}
