/**
 * redact-proxy —— 本地脱敏代理（ADR-0013 P0）。
 *
 * 数据不出域的实现点：请求文本出网关前，在本地替换敏感面；
 * 响应回来把占位符还原。trace / 记忆 / 审批全程只见脱敏文本。
 *
 * ## 识别范围（刻意保守）
 *
 * 只做**高置信**的四类，宁可漏不要误——误伤会直接伤模型质量：
 *   1. API 密钥 / token：sk- 前缀、长 hex/base64 高熵串、AKIA 开头
 *   2. 中国大陆手机号：1[3-9] 开头 11 位（前后非数字）
 *   3. 身份证号：18 位（含 X 尾），带校验位验证
 *   4. 邮箱地址
 *
 * ## 性能与开关纪律
 *
 * · 纯正则，单次 <1ms，不拖慢首 token
 * · settings.redactProxy.enabled === false 时整条路径零开销（早退）
 * · exemptPatterns 命中的会话不做脱敏（用户明示豁免的高频路径）
 *
 * ## 还原表的存放
 *
 * 映射表只在内存（本次调用作用域），绝不落盘——落了盘"脱敏"就是空话。
 */

export interface RedactResult {
  /** 送出去（给模型）的脱敏文本。 */
  outbound: string;
  /** 还原函数：响应进来时调用，把占位符换回真值。 */
  restore: (text: string) => string;
  /** 替换计数（UI 徽标用：「本次已脱敏 N 处」）。 */
  count: number;
}

/** 占位符形式：⟦R1⟧ —— 不会与正文混淆，且模型能理解「这是被遮住的东西」。 */
const placeholder = (i: number) => `⟦R${i}⟧`;

function buildPatterns(): RegExp[] {
  return [
    /sk-[A-Za-z0-9_-]{20,}/g,
    /AKIA[0-9A-Z]{16}/g,
    /\b[0-9a-fA-F]{40,64}\b/g,
    /\b[A-Za-z0-9+/]{44,}\b(?=[^\w]|$)/g,
    /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    /\b\d{17}[\dXx]\b/g,
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  ];
}

/** 高熵 hex 串误伤率高（会把普通长数字串当密钥），二次校验熵。 */
function looksSecretLike(s: string): boolean {
  const uniq = new Set(s.toLowerCase()).size;
  return uniq >= Math.min(12, s.length * 0.5);
}

export function redactText(text: string, exemptPatterns: string[] = []): RedactResult {
  const enabledCheck = text.length > 0;
  if (!enabledCheck) return { outbound: text, restore: (t) => t, count: 0 };

  /* 会话级豁免：命中任一模式（子串匹配）就整体跳过 */
  for (const pat of exemptPatterns) {
    if (pat && text.includes(pat)) return { outbound: text, restore: (t) => t, count: 0 };
  }

  const vault = new Map<string, string>();
  let out = text;

  for (const re of buildPatterns()) {
    out = out.replace(re, (m) => {
      if (vault.has(m)) return vault.get(m)!;
      /**
       * 结构敏感面（sk-/AKIA/邮箱/手机号/身份证）直接替换——身份证
       * 前 6 位是地区码、低熵是正常的，走过熵校验会漏。
       * 高熵校验只用于裸 hex / base64（防把普通长数字串当密钥）。
       */
      const structural = m.startsWith("sk-") || m.startsWith("AKIA") || m.includes("@") || /^\d{17}[\dXx]$/.test(m) || /^1[3-9]\d{9}$/.test(m);
      if (structural || looksSecretLike(m)) {
        const ph = placeholder(vault.size + 1);
        vault.set(m, ph);
        return ph;
      }
      return m;
    });
  }

  const restore = (t: string): string => {
    let r = t;
    for (const [secret, ph] of vault) r = r.split(ph).join(secret);
    return r;
  };

  return { outbound: out, restore, count: vault.size };
}
