# ADR-0016 · 用户身份：本机账户为主，云账号可选

- 状态：Proposed（待实现）
- 日期：2026-11-10
- 关联：ADR-0001（进程边界）、`electron/core/profile.ts`（personal / enterprise 双 profile）、
  `electron/core/tool-credentials.ts`（safeStorage 凭据库）、`electron/core/settings-store.ts`

## 一、背景：现在真正的问题不是"缺登录"，是"身份三处不一致"

Cortex 要分发给每个终端用户安装，于是"谁是用户"从可有可无变成第一道门。
但把现状摊开看，登录只是表层——底下有三个各自为政的身份概念：

| 现状 | 载体 | 谁在写 | 后果 |
|---|---|---|---|
| `identity.tenantId` | 进程环境变量 `CEREBRO_TENANT_ID` | 主进程启动时读一次 | 个人用户恒为空串；散落到 9 处做门禁（本次已在 3cc344f 修掉删除/项目/记忆那一批） |
| `settings.tenantId` | `userData/cerebro-settings.json` | 设置页读写 | **默认空串，与上一行不是同一个源**。验证脚本里已写过这个坑：真实租户在主进程 identity，设置里是空的 |
| 工作区目录 `{ws}/<user>/` | 磁盘 | 两处各自拼路径 | 一边空一边有值时，"列表看得见、操作摸不到"这类缺陷反复出现 |

所以本 ADR 的第一件事不是加登录框，而是**把身份收敛成唯一一份**，
并且这份身份必须能表达"多个用户"，因为一台电脑常有家人/同事共用。

### 已选的产品方向（用户 2026-11-10 决策）

1. **本机账户为主 + 云账号可选登录**（不强制联网、不强制注册）
2. **BYOK**：模型 Key 由用户自备，登录不承担计费（`config/models.json` 的
   `apiKey` 本就是 `$CEREBRO_LLM_API_KEY` 占位，钥匙始终在用户手上）
3. **应用内分区**：每账户独立工作区、独立 Keychain 条目、独立记忆

## 二、决策

### 2.1 身份落盘：`users.json`，唯一权威源

```jsonc
// userData/users.json —— 身份的唯一真相，settings.json 不再存 tenantId
{
  "version": 1,
  "activeUserId": "u-01HX...",          // 当前登录账户（空 = 未登录）
  "lastUserId": "u-01HX...",            // 用于登录页预选/记住图标
  "users": [
    {
      "id": "u-01HX...",                // 内部 id，只用 [A-Za-z0-9_-]
      "name": "方政",                    // 显示名，可重名（id 才是键）
      "workspaceKey": "fangzheng",      // 磁盘目录名，取自首次创建时清洗后的 name
      "auth": { "kind": "local", "salt": "...", "hash": "...", "iterations": 210000 },
      "cloud": null,                    // { accountId, email, linkedAt } —— 可选
      "createdAt": "2026-11-10T..."
    }
  ]
}
```

三条硬约束：

- **`settings.json` 里的 `tenantId` 降级为只读兼容字段**。启动时若 `users.json`
  存在，账号体系接管，该字段被忽略并记一条 warning；不存在则走 2.4 的迁移。
- **`workspaceKey` 一旦生成不再变更**。改显示名不搬目录——搬目录会让用户
  升级后"所有会话消失"，这正是 `workspace.ts` 里 `CortexWorkspace` vs
  `CerebroWorkspace` 已经踩过一次的坑。
- **密码不落明文、也不落可逆密文**。只存 `salt + PBKDF2-SHA256(password, 210000)`
  的 hex。进程内用 `crypto.timingSafeEqual` 比对。

### 2.2 分三层，各管各的

| 层 | 放什么 | 隔离粒度 |
|---|---|---|
| **userData 根**（共享） | `users.json`、`window-state.json`、Chromium 缓存 | 不隔离：进程级设施，与"是谁"无关 |
| **userData/accounts/\<id\>/**（每账户） | `cerebro-settings.json`（含 BYOK 的 gateway/apiKey）、`checkpoints/`、`backups/`、`schedules.json` | 每账户一个目录，凭据与记忆不串 |
| **`{ws}/<workspaceKey>/**`（每账户） | `_conversations/`、`_projects.json`、`memory/`、`diary/` | 每账户一个用户目录，跨账户读不到 |

**这是本 ADR 最重要的设计决定**：不做"一个目录里多租户分区"，
而是**账户切换 = 换 userData 子目录 + 换 workspaceKey**。
理由：现有代码里所有路径（`sessionWorkspace`、`projectRootOf`、`memoryPath`）
都已经按"用户目录一层"设计好了，只是那一层现在叫 tenant、值恒为空。
把账户 id 直接填进那一层，**不需要改路径算法**，只需把"从哪取这个值"统一到 `users.json`。

### 2.3 登录（本机）

```
首次启动
  └─ users.json 不存在 → 欢迎页："创建本机账户"（名字 + 密码 + 确认密码）
        ├─ 密码规则：≥ 8 位，不做复杂度强制（本地工具，强制会逼用户设 12345678）
        └─ 建目录 → 写 users.json → 直接进入（不要求再输一次）

再次启动（有 activeUserId）
  └─ 锁屏页：头像/名字 + 密码框
        ├─ 正确 → 进入
        └─ 错误 → 提示"密码不正确"，5 次后指数退避（1s → 2s → 4s…，上限 60s）

切换用户
  └─ 侧栏底部"切换账户" → 回锁屏页，可选其他账户或新建
```

**不加"跳过登录"**。理由：如果允许跳过，分区就形同虚设——
第二个用户点跳过就直接进了第一个人的数据。要么不分区，要么必须过这一关。

### 2.4 存量用户迁移（一次，幂等，可回滚）

现有用户已经在 `local/` 下有大量会话，**绝不能让他们升级后看到空白**。

```
启动时：users.json 不存在 且 检测到存量数据（settings.json 存在 或 {ws}/local 非空）
  → 不弹注册页，弹"认领本机数据"：输入名字 + 密码
  → 创建账户，workspaceKey 固定写 "local"（复用现有目录，不搬一个字节）
  → 迁移完成，打标记 users.json.migratedFrom = "single-user"
```

**为什么 `workspaceKey = "local"` 而不是新名字**：存量会话全在 `{ws}/local/` 下。
新账户换个目录名，用户就会觉得"我的历史对话没了"。宁可目录名与新账户名不一致，
也不要搬动几十 GB 的会话与产物。新账户（迁移之后建的）才用自己的名字。

回滚：删掉 `users.json` 即回到单用户模式，`local/` 数据毫发无损。

### 2.5 云账号：可选，且**不参与启动门禁**

云登录做三件事，且每件都不能阻塞本地使用：

| 能力 | 失败时 |
|---|---|
| 跨设备同步（记忆、专家配置、自定义模型列表） | 跳过同步，本地照常写；下次登录补传（按 `updatedAt` 后写赢） |
| 许可校验（付费版） | **默认不接**。若将来接，必须"离线宽限期 ≥ 14 天"，绝不因断网锁功能 |
| 设备列表 / 远程下线 | 只读展示，不阻塞 |

**明文不上去**：API Key 永不上云。同步包里只允许"模型 id + baseUrl + 引用名"，
真正的 Key 留在本机 Keychain，云端只存一个 `keyRef`（换机时提示重新填）。

登录方式：**邮箱 + 验证码**（不做密码，减少一套找回流程），
另提供 GitHub / 微信 OAuth。token 走 `safeStorage` 加密后落 `userData/accounts/<id>/cloud-token.bin`，
过期静默刷新，刷新失败只降级为"未同步"，不弹模态框打断用户。

### 2.6 一处必须改的旧假设：`tenantId` 语义

`profile.ts` 现在用"`CEREBRO_TENANT_ID` 在场 ⇒ enterprise"判断 profile。
账户体系上线后，个人账户也会有非空的用户标识，**这个判据会误把个人用户判成企业部署**。
改法：profile 只由 `CEREBRO_PROFILE` 决定，`CEREBRO_TENANT_ID` 仅在企业 profile 下生效；
个人账户标识存在独立的 `accountId` 字段，不写进 `tenantId`。
（这是本次 3cc344f 之后必须紧接着做的一步，否则两个概念会互相污染。）

## 三、后果

**正面**

- 一台机器多用户可用，且**数据真的隔离**（目录级，不是靠 UI 隐藏）
- BYOK 不变：登录不引入计费与额度服务，服务端只需"可选同步"这一小块
- 存量用户零数据移动（`workspaceKey = "local"`），升级不恐慌
- 路径算法不用重写：账户 id 直接填进已有的"用户目录一层"

**负面 / 约束**

- **密码忘了 = 数据打不开**。本地账户没有"找回密码"服务端。
  缓解：创建时强提示"记不住就写下来"；设置页提供"导出恢复码"
  （一次性 `users.json` 中该账户条目的重置令牌，写在本机文件里由用户自存）。
  明确不做"安全问题重置"——那是把安全性降级成"知道我妈姓什么"。
- **`{ws}/local/` 目录名与新账户名不一致**（迁移遗留）。UI 上要能解释：
  设置页显示"数据目录：local（升级前已有数据）"。
- **多窗口是独立进程**（`spawn(process.execPath)` 开的独立窗口）。
  账户状态在 `users.json`，需要主进程在每次开窗前重读，避免两窗口一边已切换
  一边还在旧账户上写。加一条 `users.json` 的 mtime 校验即可。
- **Chromium 的 localStorage 不按账户隔离**（同一 userData）。所以会话草稿、
  侧栏折叠状态这类渲染层状态要显式按 `accountId` 加前缀，不能裸存。

## 四、落地顺序（每步都能独立验收）

| 阶段 | 内容 | 门禁 |
|---|---|---|
| P0 | `electron/core/accounts.ts`：users.json 读写 + PBKDF2 + `userKey()` 唯一来源；`settings.tenantId` 降级 | `verify-accounts`（纯函数：哈希/校验/清洗/坏文件不崩） |
| P1 | 主进程接入：登录态决定 `tenantId` 与 `userData` 子目录；存量迁移 | `verify-account-migrate`（造存量数据 → 认领 → 会话列表非空） |
| P2 | 登录/锁屏/切换 UI（`src/pages/LoginPage.tsx`） | `verify-account-ui`（真 Electron：错误密码进不去、正确密码进主界面） |
| P3 | 隔离验证：A 建会话 → 切 B → 列表为空 → 切回 A → 还在 | `verify-account-isolation`（**这条是核心承诺**，不绿不许发版） |
| P4 | 云账号（可选）：邮箱验证码 + 记忆同步 | `verify-cloud-sync`（断网时本地功能全绿） |

P0–P3 不需要任何服务端。P4 才需要，且 P4 失败不影响前四步的价值。

## 五、不做的事（明确排除）

- **不做"跳过登录"**（会让分区失效，见 2.3）
- **不做安全问题找回**（安全降级）
- **不把 API Key 上云**（BYOK 的核心是钥匙只在用户手上）
- **不做强联网启动校验**（本地 agent 断网必须能用）
- **不强制密码复杂度**（本地工具，强制只会催生 `12345678`）

## 佐证

- `electron/core/profile.ts`（profile 判据需按 2.6 调整）
- `electron/core/workspace.ts` 的 `sessionWorkspace()` ⓪ 分支（个人落点 `local/`）
- `electron/pi-runtime.ts` 的 `userKey()`（3cc344f 引入，本轮账户 id 将直接接管它）
- `electron/core/tool-credentials.ts`（safeStorage 封装可直接复用于 cloud token）
- `electron/main.ts:512-526`（多窗口 spawn 与 `dist2/index.html` 加载点）
