/**
 * 审批卡「这条规则从哪来」。
 *
 * WorkBuddy 点「查看拦截规则」会弹出独立窗口，写明规则名和来源路径
 * （安全中心 > 哪一块），而不是把当前对话整页换成设置。
 * 这里只做文案定位，不碰设置、不弹窗。
 */

export type RuleOriginAction = "ask" | "allow" | "deny";

export interface RuleOrigin {
  /** 规则名，如「未匹配文件规则的删除」。 */
  title: string;
  action: RuleOriginAction;
  /** 来源面包屑，如「安全中心 > 数据安全」。 */
  source: string;
  /**
   * 设置页锚点。点「在设置中打开」时滚到这里。
   * 必须和 SettingsPage 里的 data-rule-anchor 一致。
   */
  anchor: string;
  /** 规则原文（policy-rules 的 spec，或安全规则的 pattern）。 */
  spec?: string;
  /** 作用域，仅 policy-rules.json 有。 */
  scope?: string;
}

const ACTION_LABEL: Record<RuleOriginAction, string> = {
  ask: "询问",
  allow: "允许",
  deny: "拒绝",
};

export function ruleActionLabel(action: RuleOriginAction): string {
  return ACTION_LABEL[action];
}

const KIND_ORIGIN: Record<string, Omit<RuleOrigin, "action" | "spec">> = {
  "命令安全": { title: "命令安全", source: "安全中心 > 沙箱安全", anchor: "command-rules" },
  "文件安全": { title: "文件安全", source: "安全中心 > 沙箱安全", anchor: "file-rules" },
  "网络安全": { title: "网络安全", source: "安全中心 > 沙箱安全", anchor: "network-rules" },
  "删除保护": { title: "删除保护", source: "安全中心 > 数据安全", anchor: "delete-protection" },
  "批量删除审计": { title: "批量删除审批", source: "安全中心 > 数据安全", anchor: "batch-delete" },
  "未匹配删除": { title: "未匹配文件规则的删除", source: "安全中心 > 数据安全", anchor: "unmatched-delete" },
  "模型行为审查": { title: "模型行为智能审查", source: "安全中心 > AI 安全防护", anchor: "behavior-review" },
  "敏感保护": { title: "敏感保护", source: "安全中心 > 数据安全", anchor: "sensitive-protection" },
  "注入防护": { title: "工具内容注入防护", source: "安全中心 > AI 安全防护", anchor: "injection-protection" },
  "沙箱提权": { title: "沙箱提权", source: "安全中心 > 沙箱执行", anchor: "sandbox-mode" },
  "命令语义": { title: "命令语义保护", source: "安全中心 > 沙箱安全", anchor: "command-rules" },
};

/** 安全闸发卡：kind 决定来源，reason 里的动作词决定询问/拒绝。 */
export function originFromSecurity(kind: string, reason: string): RuleOrigin {
  const known = KIND_ORIGIN[kind];
  const action: RuleOriginAction = /拒绝|禁止|deny/i.test(reason) ? "deny" : "ask";
  if (known) return { ...known, action };
  return {
    title: kind || "安全中心规则",
    action,
    source: "安全中心",
    anchor: "security-center",
  };
}

/**
 * policy-rules.json 的 spec。
 *
 * `bash(git push:*)` 这种写法来自用户规则文件，不是安全中心开关。
 * 来源必须写文件名，不能假装它是设置页里的某一行。
 */
export function originFromPolicyRule(spec: string, scope?: string): RuleOrigin {
  const tool = spec.split("(")[0]?.trim().toLowerCase() ?? "";
  const fileish = /^(read|write|edit|ls|find|grep|\*)$/.test(tool);
  const netish = tool === "fetch" || tool === "web_fetch";
  return {
    title: spec,
    action: "ask",
    source: scope
      ? `审批规则文件 policy-rules.json（${scope}）`
      : "审批规则文件 policy-rules.json",
    anchor: fileish ? "file-rules" : netish ? "network-rules" : "command-rules",
    spec,
    scope,
  };
}

/** 一张审批卡该指向哪条规则。安全闸优先于 policy-rules，再没有才是兜底。 */
export function explainApprovalOrigin(req: {
  matchedRule?: string;
  interceptKind?: string;
  interceptReason?: string;
  external?: boolean;
  tool?: string;
  parentToolCallId?: string;
}): RuleOrigin {
  if (req.interceptKind) return originFromSecurity(req.interceptKind, req.interceptReason ?? "");
  if (req.matchedRule) return originFromPolicyRule(req.matchedRule);
  return originFromFallback(req);
}

/** 会话外路径、技能删除这类没有命中规则的确认，也要能回答「为什么问我」。 */
export function originFromFallback(input: {
  external?: boolean;
  tool?: string;
  parentToolCallId?: string;
}): RuleOrigin {
  if (input.external) {
    return {
      title: "会话外路径访问",
      action: "ask",
      source: "路径守卫（会话目录之外必须确认）",
      anchor: "security-center",
    };
  }
  if (input.parentToolCallId) {
    return {
      title: "脚本内层调用",
      action: "ask",
      source: "工具策略（父工具代发的调用仍要确认）",
      anchor: "command-rules",
    };
  }
  if (input.tool === "skill_manage") {
    return {
      title: "删除沉淀技能",
      action: "ask",
      source: "技能沉淀（删除必须确认）",
      anchor: "security-center",
    };
  }
  return {
    title: "会话策略要求确认",
    action: "ask",
    source: "安全中心 > 会话自治度",
    anchor: "security-center",
  };
}
