/**
 * 拦截规则来源窗。
 *
 * 独立 BrowserWindow，不把当前对话整页换成设置。
 * 内容来自 URL query（主进程打开时编码），这里只展示、不重新裁决。
 */
import { ruleActionLabel, type RuleOrigin, type RuleOriginAction } from "../electron/core/rule-origin.ts";

function readOrigin(): RuleOrigin | null {
  const q = new URLSearchParams(window.location.search);
  const title = q.get("ruleTitle") ?? "";
  const action = q.get("ruleAction");
  const source = q.get("ruleSource") ?? "";
  if (!title || (action !== "ask" && action !== "allow" && action !== "deny") || !source) return null;
  return {
    title,
    action,
    source,
    anchor: q.get("ruleAnchor") ?? "security-center",
    spec: q.get("ruleSpec") || undefined,
    scope: q.get("ruleScope") || undefined,
  };
}

export function RuleOriginWindow() {
  const origin = readOrigin();
  const openSettings = () => {
    if (!origin) return;
    void window.cerebro?.focusRuleOrigin?.({
      anchor: origin.anchor,
      title: origin.title,
    });
  };

  if (!origin) {
    return (
      <div className="rule-origin-window">
        <header>
          <b>拦截规则</b>
          <button type="button" onClick={() => window.close()}>关闭</button>
        </header>
        <p>没有带上规则信息，无法定位来源。</p>
      </div>
    );
  }

  return (
    <div className="rule-origin-window">
      <header>
        <b>拦截规则</b>
        <button type="button" onClick={() => window.close()} aria-label="关闭">关闭</button>
      </header>
      <dl>
        <div>
          <dt>规则</dt>
          <dd>
            <span>{origin.title}</span>
            <em>{ruleActionLabel(origin.action as RuleOriginAction)}</em>
          </dd>
        </div>
        {origin.spec && origin.spec !== origin.title ? (
          <div>
            <dt>原文</dt>
            <dd><code>{origin.spec}</code></dd>
          </div>
        ) : null}
        <div>
          <dt>来源</dt>
          <dd>
            <button type="button" className="rule-origin-source" onClick={openSettings}>
              打开设置：{origin.source}
            </button>
          </dd>
        </div>
      </dl>
      <p>点来源会回到主窗口，并滚到这条规则所在的设置。</p>
    </div>
  );
}
