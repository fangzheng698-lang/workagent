/**
 * 专家成长 —— 技能跟着当前专家走。
 *
 * qclaw 的专家有自己的 skills 名单：对话里新长出来的技能写进这个专家，
 * 不进公共池，也不会被别的专家自动看见。
 *
 * Cortex 原来只有「域」过滤：没标 domain 的技能归 general，所有专家都能看见。
 * 任务里 skill_manage 写进公共技能库，专家页只显示域标签，所以用户看不到
 * 「这个专家在这次任务里长出了什么」。
 *
 * 这里只做归属判定，不写盘。写盘在 runtime 落技能之后、设置归一化之前。
 */

export interface ExpertGrowthPreset {
  id: string;
  name: string;
  ownedSkills?: string[];
}

/** 技能目录名：小写、数字、连字符。中文名不能当目录。 */
export function normalizeOwnedSkillName(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/**
 * 这一轮技能该挂到哪个专家。
 *
 * 会话绑定优先于「当前选中的专家」。切走再回来，绑定还在，
 * 技能不能跟到后来随手点开的另一个专家身上。
 * 没有绑定、也没有选中，就不挂——不能把公共技能悄悄塞进某个内置专家。
 */
export function expertIdForGrowth(
  conversationAgents: Record<string, string> | undefined,
  conversationId: string,
  activeAgentId: string,
): string {
  const bound = String(conversationAgents?.[conversationId] ?? "").trim();
  if (bound) return bound;
  return String(activeAgentId ?? "").trim();
}

/** 把技能名追加到专家的 ownedSkills。已有则不动。专家不存在返回 null。 */
export function attachSkillToExpert<T extends ExpertGrowthPreset>(
  agents: T[],
  expertId: string,
  skillName: string,
): { agents: T[]; attached: boolean; expertName: string } | null {
  const name = normalizeOwnedSkillName(skillName);
  const id = String(expertId ?? "").trim();
  if (!name || !id) return null;
  const hit = agents.find((a) => a.id === id);
  if (!hit) return null;
  const owned = Array.isArray(hit.ownedSkills) ? hit.ownedSkills : [];
  if (owned.includes(name)) {
    return { agents, attached: false, expertName: hit.name };
  }
  return {
    agents: agents.map((a) => a.id === id ? { ...a, ownedSkills: [...owned, name] } : a),
    attached: true,
    expertName: hit.name,
  };
}
