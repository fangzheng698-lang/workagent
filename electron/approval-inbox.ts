/**
 * 统一审批收件箱 —— 登记表（设计方案 P1）。
 *
 * 这是「哪些会话挂着待决审批」的指针表，不是第二决策权威：
 * 卡与决策永远留在会话内（approval-request → 会话内卡 → resolveApproval），
 * 收件箱只回答「现在有几张卡、分别挂在哪、点哪能去处理」。
 *
 * 生命周期刻意纯内存、不落盘：挂着的审批本来就该随宿主重启消失，
 * 恢复路径（pendingApprovalList + approvalMeta 回填）会把还活着的卡
 * 重新发出来，登记表由事件流自然重建。
 */

export interface InboxEntry {
  /** 会话归属（侧栏同款 id，parkKey 语义）。 */
  convId: string;
  /** 审批 id（与 approval-request 的 id 一致，决策回传的钥匙）。 */
  id: string;
  /** 卡类摘要：command / file / network / scope / other —— 收件箱要能看懂卡是什么。 */
  kind: "scope" | "command" | "file" | "network" | "other";
  /** 一行摘要（target / 命中规则），截断交给渲染层。 */
  title: string;
  /** 登记时刻，渲染层算 age。 */
  at: number;
}

/** 由审批事件推卡类：范围闸 HIT 卡与普通审批同构，靠 scopeProposal 字段区分。 */
function classify(e: { tool?: string; scopeProposal?: unknown }): InboxEntry["kind"] {
  if (e.scopeProposal) return "scope";
  const t = e.tool ?? "";
  if (/^(bash|powershell)$/.test(t)) return "command";
  if (/^(write|edit|patch)/.test(t)) return "file";
  if (/^(fetch|http|browser|net)/.test(t)) return "network";
  return "other";
}

export class ApprovalInboxRegistry {
  /** convId → (审批 id → 条目)。双层 Map 让「清空一个会话」是 O(该会话卡数)。 */
  private byConv = new Map<string, Map<string, InboxEntry>>();

  /** 审批卡挂起：pushFrom 在后台会话过滤**之前**调用（后台卡正是要被捞起来的）。 */
  register(convId: string, e: { id: string; tool?: string; target?: string; scopeProposal?: unknown }): void {
    if (!convId || !e?.id) return;
    let m = this.byConv.get(convId);
    if (!m) {
      m = new Map();
      this.byConv.set(convId, m);
    }
    const title = [e.tool, e.target].filter(Boolean).join(" ").trim() || e.id;
    m.set(e.id, { convId, id: e.id, kind: classify(e), title, at: Date.now() });
  }

  /** 审批被处理（allow/always/deny 任一路径）：同步移除，迟到/重复是 no-op。 */
  remove(convId: string, id: string): void {
    this.byConv.get(convId)?.delete(id);
    if (this.byConv.get(convId)?.size === 0) this.byConv.delete(convId);
  }

  /** 会话整个关掉：清它名下全部登记。 */
  removeConversation(convId: string): void {
    this.byConv.delete(convId);
  }

  /**
   * 事件观察口：main.ts 的 attachProxyEventSinkTo 咽喉点统一调用——
   * 必须挂在 pushFrom 的可见性过滤**之前**（后台会话的审批事件会被
   * `source !== runtime` 丢弃，收件箱正是要捞起这些）。
   * key 是登记键（带项目前缀），这里归一化成侧栏同款 id。
   */
  observe(key: string, e: { type: string; id?: string; tool?: string; target?: string; scopeProposal?: unknown }): void {
    if (e.type !== "approval-request" && e.type !== "approval-resolved") return;
    const convId = key.split("::").pop() || key;
    if (e.type === "approval-request") {
      this.register(convId, e as { id: string; tool?: string; target?: string; scopeProposal?: unknown });
      return;
    }
    if (e.id) this.remove(convId, e.id);
  }

  /** 收件箱快照：按登记序（先挂的先处理），ageMs 渲染层直接用。 */
  list(): Array<InboxEntry & { ageMs: number }> {
    const now = Date.now();
    const out: Array<InboxEntry & { ageMs: number }> = [];
    for (const m of this.byConv.values()) {
      for (const e of m.values()) out.push({ ...e, ageMs: now - e.at });
    }
    return out;
  }

  /**
   * 「全部拒绝」：**逐条**转发 denyFn，每条独立返回结果——审计由
   * resolveApproval 内部各自留痕，这里绝不聚合、绝不做 allowAll。
   * 已被处理掉的条目自然跳过（表里没了），重复点击是幂等空转。
   * 单条抛异常不毁整批：失败条目如实报告 ok:false，其余照常转发。
   */
  async denyAll(
    convId: string,
    denyFn: (convId: string, id: string) => Promise<boolean>,
  ): Promise<Array<{ id: string; ok: boolean }>> {
    const m = this.byConv.get(convId);
    if (!m) return [];
    const ids = [...m.keys()];
    const results = await Promise.all(
      ids.map(async (id) => {
        let ok = false;
        try {
          ok = await denyFn(convId, id);
        } catch {
          ok = false;
        }
        /* 无论成功与否都移除：denyFn 已对该卡做过一次完整决策尝试，
         * 留着只会造成重复转发；失败详情在 resolveApproval 的审计里。 */
        this.remove(convId, id);
        return { id, ok };
      }),
    );
    return results;
  }
}
