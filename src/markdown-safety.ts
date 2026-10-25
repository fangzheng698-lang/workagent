/**
 * Markdown 输出的 URL 安全策略 —— 纯逻辑，门禁直接验证。
 *
 * ## 当前的准确处境（不要夸大，也不要轻描淡写）
 *
 * Cortex **没有**引 `rehype-raw`，所以模型输出里的 HTML 标签会被
 * react-markdown 直接丢弃 —— 这一层现在是安全的。
 *
 * 但"安全"依赖的是一个**容易被删掉的配置**：任何人为了"支持 HTML 输出"
 * 加一行 `rehypePlugins={[rehypeRaw]}`，注入面立刻打开。而且打开时
 * 不会有任何测试报警。
 *
 * ## 真正能立刻防住的是什么
 *
 * react-markdown 会渲染 `[文字](javascript:...)` 这种链接。点击即执行。
 * 这在**当前配置下就是可用的**，不是潜在问题：
 *
 *   · `[点我](javascript:alert(document.cookie))`
 *   · `![图](javascript:...)`
 *   · `[点我](data:text/html;base64,...)` —— data: 里的 HTML 会在新窗口执行
 *
 * 所以这里做两件事：
 *   1. `safeUrlTransform` —— 白名单协议，其余一律置空
 *   2. `sanitizePolicyNote` —— 把"引入 raw 前必须配 sanitize"写成代码里的
 *      断言点，让后来者无法假装不知道
 */

/**
 * 允许的协议白名单。
 *
 * ## 为什么白名单而不是黑名单
 *
 * 黑名单（禁 `javascript:`、`data:`、`vbscript:`）永远列不全：
 * 还有 `file:`、`blob:`、大小写变体、`java\tscript:`（含控制字符）、
 * HTML 实体编码等。白名单只有"这几类放行，其余不放"一条规则，
 * 漏不掉。
 *
 * `mailto` 与 `tel` 放行是因为它们不执行代码；`data:` 不放行 ——
 * `data:text/html` 是真实的执行面。
 */
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

/**
 * 判断一个 URL 是否安全。
 *
 * ## 相对路径必须放行
 *
 * `./docs/a.md`、`/api/x`、`#anchor` 这些没有协议，`new URL()` 在
 * 没有 base 时会抛错。它们不会执行代码，全部放行 —— 拦掉它们只会
 * 让正常的相对链接失效。
 *
 * ## 关于控制字符
 *
 * `java\tscript:alert(1)` 在某些浏览器里会被当作 `javascript:`。
 * 所以先剥掉所有控制字符与空白再判断协议。
 */
export function isSafeUrl(raw: string): boolean {
  const url = (raw ?? "").trim();
  if (!url) return false;

  /**
   * 剥掉控制字符（0x00-0x1F）和空白后看协议。
   * 这类字符是绕过黑名单的经典手法。
   */
  const normalized = url.replace(/[\u0000-\u0020\u007f]/g, "").toLowerCase();

  /**
   * 相对路径 / 锚点 / 查询串：没有 `scheme:` 前缀。
   *
   * 判据：第一个 `:` 出现在第一个 `/` `?` `#` 之后，或者根本没有 `:`。
   * 这样 `./a:b/c` 这类合法相对路径不会被误判成协议。
   */
  const colon = normalized.indexOf(":");
  const slash = normalized.search(/[/?#]/);
  if (colon < 0 || (slash >= 0 && slash < colon)) return true;

  const scheme = normalized.slice(0, colon + 1);
  return ALLOWED_PROTOCOLS.has(scheme);
}

/**
 * react-markdown 的 `urlTransform` 实现。
 *
 * 契约：返回空串表示"丢弃这个 URL"（react-markdown 会渲染成无 href
 * 的链接/无 src 的图片，不会变成坏链）。
 *
 * ## 为什么返回空串而不是返回原样
 *
 * 返回原样等于没做检查。返回空串让危险链接变成一个不可点的文字，
 * 既保住了"这里本来有个链接"的信息（用户知道作者想指个地方），
 * 又消除了点击即执行的风险。
 */
export function safeUrlTransform(url: string): string {
  return isSafeUrl(url) ? url : "";
}

/**
 * 引入 `rehype-raw` 前必须先满足的条件。
 *
 * ## 这个函数存在的意义
 *
 * 它本身不做任何事。它是一份**可被门禁检查的声明**：
 * `verify:turn` 会断言"源码里没有 rehype-raw；万一有了，必须同时有
 * rehype-sanitize"。这样"为了支持 HTML 顺手加一行"会在门禁处被拦下，
 * 而不是等到有人被钓鱼。
 *
 * 返回当前是否满足"可以安全引入 raw"。
 */
export function canEnableRawHtml(hasSanitize: boolean): boolean {
  return hasSanitize;
}

/**
 * 一段 Markdown 里是否含需要 sanitize 才敢渲染的原始 HTML。
 *
 * 用于**在引入 raw 之前**评估风险面：如果实测下来模型几乎不输出 HTML，
 * 那"支持 HTML"这个需求本身可能就不成立，不需要冒那个险。
 */
export function containsRawHtml(md: string): boolean {
  /**
   * 粗略判据：行内出现 `<tag ...>` 或 `</tag>`。
   * 会误判代码块里的标签，但只用于统计，不用于放行判断。
   */
  return /<\/?[a-z][a-z0-9-]*(\s[^>]*)?>/i.test(md);
}
