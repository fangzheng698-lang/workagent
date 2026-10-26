# 上下文管理与压缩：本机三款智能体 vs Cortex

> 调查时间：2026-10-26
> 方法：读取各自安装包内的真实实现（WorkBuddy `cli/dist/codebuddy-lite-wb.mjs` 9.5MB、
> QClaw `openclaw` 101MB + 官方文档、Claude Code `claude.exe` 217MB 内嵌字符串），
> 不做任何基于印象的推断。凡标注「源码」的均有对应文件行可查。

---

## 一句话结论

**Cortex 的压缩是"单层、事后、被动"；三款产品都是"多层、事前、缓存感知"。**

差距不在摘要质量上（那由模型决定），而在**压缩这件事的架构位置**：
Cortex 把压缩当作"上下文满了以后的一次补救"，三款产品把它当作
"每轮请求前的一次预算分配"。

---

## 一、三种分级策略（这是最大差距）

| 层级 | Claude Code | WorkBuddy | QClaw（openclaw） | **Cortex** |
|---|---|---|---|---|
| **L0 缓存 TTL 修剪** | — | — | 等 TTL 过期→软修剪（留首尾）→硬清除→重置 TTL | ❌ |
| **L1 microcompact / pruning** | microcompact（清旧工具结果） | `performMicrocompact`：清旧工具结果 / 保留最近 N 条 + 每条截断 1500 字符 | `contextPruning: {mode:"cache-ttl", ttl:"5m"}` | ❌ |
| **L2 阈值压缩** | autocompact（可调窗口） | `preMessageCompactPct`（**按百分比**）+ 缓存过期双触发 | 接近上下文上限时触发 | ✅ 唯一一层 |
| **L3 溢出急救** | prompt-too-long 时换入后台预生成的摘要 | `EMERGENCY_AUTO` | 识别 overflow 错误→压缩并重试 | ❌ 会直接失败 |

### 为什么 L1 缺了代价最大

WorkBuddy 的 `performMicrocompact` 源码（`codebuddy-lite-wb.mjs`）：

```js
const cleared = "[Old tool result content cleared by microcompact]";
const TOOLS = new Set(["Read","Bash","Grep","Glob","WebFetch","WebSearch",
                       "Edit","MultiEdit","Write","REPL"]);
// 模式 A（按时间）：清掉 1 小时前的工具结果
// 模式 B（按数量）：保留最近 keepRecent 条，其余每条截断到 maxCharsPerResult=1500
```

关键点：**这一步完全不调用模型**。它只是把旧的工具输出替换成占位符。

而我们上一轮刚量化过：Cortex 的真实会话里，
`write` 调用携带的整份文件正文（35k 字符 × 2）占了 71k 字符中的绝大部分，
另有一个会话 40% 的上下文是 thinking。**这些内容有 90% 以上是"历史垃圾"
——已经用过、不会再用的工具输出。** Cortex 现在必须靠一次完整的 LLM
摘要请求（花掉相当于整段历史的输入 token）才能清掉它们。

QClaw 的文档说得很直接：
> "Pruning trims old tool results from the context before each LLM call.
> It reduces context bloat … without rewriting normal conversation text."

---

## 二、触发时机：事后 vs 事前

| | 触发点 | 后果 |
|---|---|---|
| Claude Code | 每轮 turn start 检查；**阈值到达时后台预生成摘要**，等 prompt-too-long 真的发生时**直接换入** | 用户无等待 |
| WorkBuddy | `PreMessageCompactInterceptor`（`priority = PreMessageCompact`）——**在把用户消息发给 LLM 之前** | 压缩时用户还在打字 |
| QClaw | "triggers normal local compaction before a run" | 同上 |
| **Cortex** | `compaction_end` 事件（已经压完了）+ 手动 `/compact` | 压缩发生在会话中途，用户正在等回复 |

WorkBuddy 源码里这个 interceptor 的命名 `pre_message_compact_interceptor`
和它的优先级常量 `S.PreMessageCompact` 都表明：这是请求管线上的一站，
不是事后的补救。

**Cortex 的 `recallAfterCompaction`（压缩后重读文件）本质上是在补这个差值**
—— 因为压缩发生在途中，刚压完就得赶紧把文件读回来。而三款产品里
只有 QClaw 有类似机制（memory flush），且是"压缩前让 agent 先存笔记"，
方向相反：**事前保存，而不是事后补救**。

---

## 三、阈值口径

| | 口径 | 原文 |
|---|---|---|
| WorkBuddy | **百分比**（`preMessageCompactPct`），默认 `0.8` | `E = pct/100 ?? 0.8` |
| Claude Code | 百分比 + `autoCompactWindow` 覆盖 | `resolveCompactTriggerAt` |
| QClaw | 窗口上限 + `keepRecentTokens` | 文档 |
| **Cortex** | **绝对 token**（`reserveTokens: 16384`，本轮已改为按窗口缩放 → 87.2%） | 本轮改的 |

Cortex 这轮已经修到"按窗口缩放、比例稳定 87.2%"，方向上对齐了。
但 WorkBuddy 把百分比做成了**用户可配置项**并通过 ACP 协议下发：

```js
configId: "preMessageCompactPct"   // 走 session/set_config_option
// 0 = 关闭自动压缩
```

而 Cortex 的阈值是**代码里的常量**，用户改不了（连 `SettingsManager.inMemory`
都是按窗口算的派生值）。这是产品能力差距，不是技术差距。

---

## 四、防退化保护（Cortex 完全没有）

WorkBuddy 源码里这一行是我最意外的发现：

```js
if (!HistoryUtils.hasMeaningfulNewHistorySinceLastCompact(i.history ?? []))
  return void this.logger.info(
    "[PreMessageCompact] Skipping: no meaningful new content since last compact " +
    "(tokens=${O}/${P}, would produce a degenerate summary, see issue #34798)");
```

翻译：**如果上次压缩之后没有实质新内容，就不要压** —— 因为那会产出一个
"退化摘要"（把同一个摘要再摘一遍，信息量单调递减）。

这一条对应我们的真实困境：Cortex 现在 97 个会话里只有 4 个够压，
剩下 93 个一旦用户点了 `/compact`，会直接报 `"Nothing to compact"`。
而 WorkBuddy 面对同样情况是**静默跳过**，不报错、不打扰。

Claude Code 也有同类保护：`session memory` + 只有"有意义的新内容"才触发。

---

## 五、缓存感知（Cortex 完全没有）

这是三款产品最一致、Cortex 最空白的一块。

**QClaw 的整体设计就是围绕缓存 TTL 展开的**：
> "Wait for the cache TTL to expire (default 5 minutes) … Reset the TTL so
> follow-up requests reuse the fresh cache."
> "Pruning is especially valuable for Anthropic prompt caching. After the cache
> TTL expires, the next request re-caches the full prompt."

**Claude Code** 用缓存状态作为第二触发条件：
```js
// 缓存已过期（距上次响应 >= TTL）且 token 已过半 → 也触发压缩
q = !thresholdEnabled && cacheExpired && O >= cacheExpiryTokenThreshold
```

**WorkBuddy** 区分两种触发原因并分别记录：
```js
let G = L ? "threshold" : "cache-expired";   // 双触发
```

**Cortex**：只在 `compaction-payoff.ts` 里**读取** `cacheRead / cacheWrite`
作为成本项之一。也就是说：**我们知道缓存花了多少钱，但从不利用缓存**。

实际影响：Cortex 每次压缩都在**中途**改变 prompt 前缀，这必然导致
prompt cache 全部失效、下一轮要重新 cache 整段上下文。而 QClaw 的做法是
**只在 TTL 已经过期时才修剪**（反正缓存已经没了，不浪费），
修剪完**重置 TTL**，让后续请求复用新缓存。

这是一个纯粹的成本问题，不是功能问题 —— 但成本直接决定了
"压缩太频繁"是不是真的可以接受。

---

## 六、切点与保留策略

| | 切点规则 | 特色 |
|---|---|---|
| QClaw | **绝不拆散 tool call 与它的 toolResult**（切点落在工具块内就移动边界） | 保留结构完整性 |
| Claude Code | `compactMetadata.preservedMessages.anchorUuid` / `preservedSegment` | **可精确指定保留哪些消息** |
| WorkBuddy | `keepRecent` + 每条 `maxCharsPerResult` | 数量与长度双重上限 |
| **Cortex** | `keepRecentTokens` 从尾部反向累加，只切在 user/assistant 上 | 已对齐，但没有"锚点保留" |

Cortex 的切点逻辑（本轮我在 `compression-loss.ts` 里复刻验证过）与 SDK 一致：
`isCutPointMessage` 排除 toolResult，所以不会拆散配对 —— 这条和 QClaw 是等价的。

差距在**"锚定保留"**：Claude Code 能让用户/程序指定"这几条消息不要动"
（`anchorUuid`）。Cortex 只能靠"最近的 N 个 token 不动"，而真实会话里
"最关键的验收标准"往往是**很早的一条 user 消息**，按 token 位置保留必然保不住。
这正是我们上一轮压缩指令里要求"验收标准逐字保留"要硬扛的问题 ——
**用提示词弥补机制缺失**。

---

## 七、可观测性 —— Cortex 这一块反而领先

必须公平地说：**在"压缩到底值不值"这件事上，Cortex 做得比这三款都多。**

| 能力 | Claude Code | WorkBuddy | QClaw | Cortex |
|---|---|---|---|---|
| 压缩次数计数 | ✅ `/status` | ✅ 日志 | ✅ | ✅ |
| 压缩前后 token | ✅ | ✅ | ✅ | ✅ |
| **摘要请求成本** | ❌ | ❌ | ❌ | ✅（本轮） |
| **逐类信息损失核算** | ❌ | ❌ | ❌ | ✅（本轮） |
| **净收益 + 趋势判断** | ❌ | ❌ | ❌ | ✅ |
| 生命周期钩子 | `PreCompact`/`PostCompact` | — | `before_compaction`/`after_compaction` | ⚠️ 只有 `session_before_compact`（内部用） |

Claude Code 甚至有专门的缓存健康度指标（`expected_rebuilds` / `misses` /
`recache_tokens_if_cold`），但那是**缓存**维度，不是压缩收益维度。

这一块是 Cortex 唯一系统性领先的地方，也是上一轮工作的价值所在 ——
**它让我们能判断"该不该加 L1/L2"，而不是凭感觉加**。

---

## 八、Cortex 的差距清单（按性价比排序）

### P0：轻量清理层（microcompact / pruning）
- **现状**：无。唯一的减量手段是一次完整的 LLM 摘要请求。
- **代价**：真实数据里 90%+ 的历史体积是已用过的工具输出和 thinking。
- **收益**：绝大多数情况下**根本不需要走到 L2 摘要**，省下的不只是空间，
  还有摘要请求本身的开销（我们刚测出它常常吃掉腾出量的 50%+）。
- **实现要点**（照 WorkBuddy 的真实做法）：
  1. 只动 `toolResult` 与 thinking，**不碰 user / assistant 文本**；
  2. 保留最近 N 条（WorkBuddy 用 `keepRecent=5` 做强制模式）；
  3. 保留首尾、中间插 `...`（QClaw 的 soft-trim）；
  4. 超过 `maxCharsPerResult`（1500）的截断；
  5. **纯内存操作，不写盘**（QClaw 明确 "in-memory only"）。
- **不需要新依赖**，一堆字符串操作。

### P0：防退化摘要
- **现状**：无。上次压缩后无新内容仍会尝试压缩。
- **代价**：产生信息量单调递减的退化摘要；93/97 个会话点了就报错。
- **实现**：一个纯函数 `hasMeaningfulNewHistory(entries, lastCompactAt)`，
  判据可以是"压缩后是否有新的 user 消息 或 新的 assistant 回复"。
- **成本极低**，半小时。

### P1：缓存 TTL 感知
- **现状**：只读统计，不利用。
- **代价**：每次压缩都让 prompt cache 全废，下一轮重新 cache 全额。
- **实现**：记录上次响应时间 + usage 里的 cache 字段，判断 TTL 是否已过期；
  修剪/压缩**优先在 TTL 已过期时做**，做完重置计时。
- **依赖**：需要知道 provider 的 TTL（Anthropic 5 分钟 / 1 小时）。
  我们的网关是 OpenAI 兼容，需要先确认它是否支持 `cache_control`。

### P1：阈值可配置
- **现状**：常量（本轮改为按窗口缩放，仍是常量比例）。
- **差距**：WorkBuddy/QClaw 都是用户可配并能在运行期下发。
- **实现**：把 `planCompactionSettings` 的比例参数暴露到设置，
  复用已有的 `SettingsManager.inMemory` 注入路径。

### P2：后台预生成摘要
- **现状**：压缩发生在会话中途，用户等待。
- **实现**：阈值到 80% 时后台跑一次摘要生成，存着；
  等真的 overflow 时直接换入。Claude Code 明确这么做：
  > "The summary was generated in the background at the autocompact threshold
  > and swapped in when prompt-too-long fired"

### P2：锚定保留
- **现状**：只能按 token 位置保留。
- **实现**：允许标记"这条不要压"（对应 Claude Code 的 `anchorUuid`）。
  对我们的场景：首次任务陈述、验收标准这类消息应该永久锚定。

### P3：压缩前 memory flush
- QClaw 的做法："Before compacting, OpenClaw automatically reminds the agent
  to save important notes to memory files."
- Cortex 已有记忆体系（语义层 + 画像层 + 逐条确认），
  **可以在 `session_before_compact` 里挂一次轻量萃取**——那个钩子我们已经装了。

---

## 九、一项需要澄清的事实

我上一轮说过"压缩功能整个不可用（网关拒摘要）"，**这个结论是错的**，
本文件不重复那个错误。实测：

```
POST /chat/completions  →  HTTP 200
69438 字符待压文本 → 返回结构化中文摘要
usage: prompt 37262 / completion 435
```

30 次失败的真实原因统一是 `prepareCompaction` 返回 null：
97 个会话**只有 4 个**超过 `keepRecentTokens=20000`，中位数仅 84 token。
即 **Cortex 的压缩不是"坏了"，而是"几乎没机会触发"**。

这反过来强化了 P0 的判断：**绝大多数会话根本不需要 L2 摘要**，
它们需要的是 L1 —— 而 L1 我们现在没有，所以只能要么不压，要么压不动。

---

## 十、如果只做一件事

**做 L1（轻量清理），并让它在每轮请求前跑。**

理由：
1. 它不调用模型，成本近乎为零，不存在"压缩反而更贵"的悖论（我们已量化过
   摘要成本常常超过腾出量）；
2. 它能让 93 个"太小压不动"的会话也受益 —— 因为它们真正的问题不是
   需要摘要，而是工具输出在无谓膨胀；
3. 它让 L2 摘要从"唯一手段"退回"兜底手段"，压缩频率自然下降，
   缓存失效次数也随之下降；
4. 它是唯一一个**不需要新依赖、不需要等外部条件**就能落地的改进。

做完 L1 之后，用已有的净收益度量观察 2 周，再决定 P1/P2 是否值得做。
在有了度量之后继续凭感觉加层级，就是我上一轮批评过的"增加跑不通的表面积"。
