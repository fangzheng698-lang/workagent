/**
 * 草稿持久化 —— 每个会话记住没发出去的文字。
 *
 * ## 为什么必须有
 *
 * 现在的 `send()` 一开头就 `setPrompt("")`，所以：
 *
 *   · 在设置页点了个文件、切走再回来 → 输了一半的提示词没了
 *   · 运行时没就绪，`send` 提前 return → 文字已经清空，白打了
 *   · 不小心切到别的会话 → 回来是空的
 *
 * 用户不会因为"程序切了个页"就重新组织一段复杂提示词。丢草稿是最
 * 让人恼火的一类缺陷：不是功能缺失，是**已经打好的东西被拿走了**。
 *
 * ## 存在哪
 *
 * `localStorage`，按会话 id 分键。不用主进程配置文件：
 * 草稿是高频变化的临时数据，写文件会产生大量无意义 IO，
 * 而且它不值得进备份。
 *
 * ## 为什么不存到服务端/会话记录里
 *
 * 草稿是**未发生**的输入，不是会话内容。混进历史消息会让"会话有 12 条"
 * 这种计数变得不可信，模型上下文里也不该出现用户没发出去的文字。
 */
/** localStorage 键前缀。 */
const PREFIX = "cortex.draft:";

/** 单个草稿的最大长度（防止误粘贴超大文本把 localStorage 撑爆）。 */
export const MAX_DRAFT_CHARS = 20000;

/** 取键名。空会话 id 用固定占位，保证"新会话草稿"也能存。 */
function keyOf(conversationId: string): string {
  return `${PREFIX}${conversationId || "__new__"}`;
}

/**
 * 读草稿。
 *
 * 所有异常都吞掉返回空串：localStorage 可能被禁用（隐私模式）、
 * 配额已满、内容被手改成非法 JSON。草稿读失败不该让聊天页崩掉 ——
 * 那是"丢了个便利功能"，不是"丢掉整个界面"。
 */
export function loadDraft(conversationId: string): string {
  try {
    const raw = localStorage.getItem(keyOf(conversationId));
    if (!raw) return "";
    return raw;
  } catch {
    return "";
  }
}

/**
 * 写草稿。空内容直接删除键，不留空记录。
 *
 * 为什么不写空串：`localStorage` 里堆几百个空键毫无意义，
 * 而且"有没有草稿"的判断会从 `!= null` 变成 `!== ""`，多一个出错点。
 */
export function saveDraft(conversationId: string, text: string): void {
  try {
    if (!text) {
      localStorage.removeItem(keyOf(conversationId));
      return;
    }
    localStorage.setItem(keyOf(conversationId), text.slice(0, MAX_DRAFT_CHARS));
  } catch {
    /* 配额满 / 被禁用：静默降级，不影响输入 */
  }
}

/**
 * 列出所有有草稿的会话（用于在会话列表上标一个点）。
 *
 * 只读键名，不读内容 —— 内容和这个功能无关，少读就少出错。
 */
export function draftConversationIds(): string[] {
  try {
    const out: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(PREFIX)) continue;
      const id = k.slice(PREFIX.length);
      out.push(id === "__new__" ? "" : id);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 草稿应该在什么时候被清掉。
 *
 * ## 三条规则，缺一条就会出问题
 *
 * 1. **发送成功** → 清。留着会让用户下次进这个会话看到一段已发出去的话。
 * 2. **切会话** → 不清（各存各的）。
 * 3. **发送失败** → 不清，而且要把内容**放回输入框**。
 *
 * 第 3 条最关键：`send()` 现在先清空再发，一旦提前 return（运行时
 * 没就绪），用户打的字就没了。所以「清空」这个动作必须发生在
 * **确认发出之后**，而不是之前。
 *
 * 这个函数只回答"现在该不该清"，不做实际清理 —— 让调用方在
 * 正确的时机调用，逻辑集中在这里便于门禁验证。
 */
export type ClearReason = "sent" | "switched" | "failed" | "typing";

export function shouldClearDraft(reason: ClearReason): boolean {
  return reason === "sent";
}

/**
 * 发送失败后要恢复的草稿内容。
 *
 * 如果失败时用户已经在输入框里打了新内容，**不覆盖** ——
 * 他正在写的是更新的意图，把旧草稿盖回去等于删掉他刚打的字。
 */
export function restoreAfterFailure(
  failedText: string,
  currentInput: string,
): string {
  if (currentInput.trim()) return currentInput;
  return failedText;
}

/** 附件草稿：和文本一样按会话存，但用 JSON。 */
export function loadDraftFiles(conversationId: string): string[] {
  try {
    const raw = localStorage.getItem(`${keyOf(conversationId)}:files`);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function saveDraftFiles(conversationId: string, files: string[]): void {
  try {
    const key = `${keyOf(conversationId)}:files`;
    if (!files.length) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, JSON.stringify(files));
  } catch {
    /* 同上，静默降级 */
  }
}

/**
 * 一条草稿是否值得恢复。
 *
 * 纯空白不值得 —— 恢复出一个空格让输入框看起来"有内容"，
 * 用户会以为是程序出错。
 */
export function isRestorableDraft(text: string): boolean {
  return text.trim().length > 0;
}
