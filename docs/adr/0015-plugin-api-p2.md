# ADR-0015 · Cortex 插件 API P2（进程内插件，受治理）

> 状态：已设计，待实现。前置条件已满足（Cerebro P4-1 已落地 main：f792c79f2）。
> 关联：ADR-0001（进程边界）、归属判定清单（2026-11-08）、core/plugin-manifest.ts（P0/P1）。

## 一、为什么现在做

P0/P1 打通了「manifest 声明 → 三通道装载」（技能目录 / MCP / hooks，全是
shell 与文件级能力）。P2 补最后一层：**进程内 TypeScript 插件**——注册
工具、转换请求、订阅事件。OpenCode 2（80+ 内部插件走同一 API）与 DSH
（cordis 域插件）都验证了这条路的价值；Cortex 的 `extensionFactories`
入口（pi-runtime.ts，Pi 官方 inline extension）也已为自家用过。

## 二、不动摇的三条底线

1. **治理链在插件之外**（与 DSH「无特权内核」相反）。插件注册的每个
   工具回调外面套的顺序与内置工具完全一致：
   `command-semantics → path-guard（若涉路径）→ tool-policy → permission-hook → 执行`。
   插件拿到的 API 面上**不存在**「绕过审批注册工具」的方法。
2. **插件代码只在主进程、只经显式安装**。不引入渲染层加载（ADR-0001），
   不做动态远端拉取。安装 = capability-install 的 `kind: "plugin"`
   （审批卡确认 → 落盘 userData/plugins/<id>/ → 下次启动装载）。
3. **失败隔离**。插件 setup 抛错 / 回调超时（默认 10s）→ 该插件整体
   停用并 audit 记录，主进程与其余插件不受影响。

## 三、API 面（窄，宁缺勿滥）

```ts
// electron/core/plugin-api.ts —— 插件可见的全部世界
export interface CortexPluginContext {
  readonly pluginId: string;
  /** 注册一个工具。自动挂 capability 标签（source: plugin:<id>）。 */
  registerTool(def: {
    name: string;            // 会被加上插件前缀：plugin_<id>_<name>
    description: string;
    parameters: JsonSchema;
    execute(args: unknown, ctx: ToolCallContext): Promise<ToolResult>;
  }): void;
  /** 订阅生命周期事件（白名单同 user-hooks 的 HOOK_EVENTS）。 */
  on(event: HookEvent, handler: (payload: unknown) => Promise<void> | void): void;
  /** 插件私有存储（userData/plugin-store/<id>.json，随插件卸载删除）。 */
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    set<T>(key: string, value: T): Promise<void>;
  };
  /** 只读快照（与 UI 同源，防止插件自建真相）。 */
  readonly snapshot: () => RuntimeSnapshotLite;
}

export function definePlugin(def: {
  setup(ctx: CortexPluginContext): void | Promise<void>;
}): CortexPluginDefinition;
```

刻意**不提供**：改写其他插件/内置工具的 input（转换链只归治理层）、
发 IPC 到渲染层任意通道（渲染只见 `window.cerebro` 窄桥）、访问
`app`/`BrowserWindow`（窗口操作走后续专门的 UI 面板协议，P3）。

## 四、装载流水线（pi-runtime 内）

```
listPlugins(userData/plugins)
  → manifest 校验（P0 逻辑复用）
  → 对声明了 "entry": "./index.js" 的插件：
      createRequire(插件根) 加载其入口 → 沙袋化 ctx（注册表隔离）
      → setup()（10s 超时）→ 收集注册的工具/订阅
  → 每个注册工具包治理链 wrapper（与内置同序）
  → 作为第 5 个 extensionFactory 挂入 DefaultResourceLoader
```

manifest P0 的 `plugin.json` 加一个可选字段 `entry`——没有 `entry` 的
插件维持 P0/P1 语义（纯声明式，零进程内代码），向后完全兼容。

## 五、验收门禁（实现时逐条落地）

- `verify-plugin-api.mjs`：
  1. 插件注册的工具出现在 snapshot 且带 `plugin:<id>` 来源
  2. 工具执行**必然**经过审批链（用审批拒绝用例证明 wrapper 存在）
  3. setup 抛错 → 插件停用、主进程与其它插件存活
  4. 回调超时 10s → 停用 + audit
  5. 插件无法触达 `window.cerebro` 之外的渲染通道（桥面静态断言）
- e2e：临时插件真实装载一轮对话调用其工具

## 六、不做什么（写下来防蔓延）

- 不做热重载（OpenCode 2 的 State/transform 体系解决的是插件开发者
  体验；Cortex 当前无第三方插件生态，收益为零、风险在 preload 教训里）
- 不做 QuickJS/worker 隔离（主进程信任域内、经审批链的插件无需第二套
  沙箱；若未来要跑不可信代码，单独开 ADR）
- 不做 UI 注入（P3 的沙箱 iframe 方案另行设计）
