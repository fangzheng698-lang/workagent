/**
 * 对话结构测试挂载页（不参与打包，只由 `scripts/e2e-turn.mjs` 用 esbuild 构建）。
 *
 * ## 为什么单独做一个挂载页
 *
 * 直接跑整个 App 需要模拟 70+ 个桥接方法、完整 settings/snapshot 结构，
 * 任何一处缺失都会在挂载期抛错、整页白屏 —— 那是"测 App 外壳"，不是
 * "测对话结构"。失败的报错会指向桥接字段，把真正的 UI 缺陷盖住。
 *
 * 这里只挂 `TurnView`（**真实组件，不是复制品**），喂真实形状的 ChatBlock，
 * 断言的全是对话结构本身：折叠体数量、答案位置、折叠行为、编辑聚合。
 *
 * 数据由 `?case=xxx` 选择，方便一个页面覆盖多种轮次形态。
 */
import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { TurnView } from "../src/TurnView";
import { BlockView } from "../src/components";
import { groupTurns } from "../src/turn-group";
import { emptyDisclosureState, type DisclosureState } from "../src/disclosure-choice";
import type { ChatBlock } from "../src/usePiRuntime";
import "../src/styles.css";

const at = (n: number) => 1_700_000_000_000 + n * 1000;

const user = (id: string, text: string, t: number): ChatBlock =>
  ({ id, kind: "user", text, at: t });
const asst = (id: string, text: string, t: number): ChatBlock =>
  ({ id, kind: "assistant", text, at: t });
const think = (id: string, text: string, t: number, done = true): ChatBlock =>
  ({ id, kind: "thinking", text, done, at: t });
const tool = (
  id: string, name: string, arg: string, t: number, extra: Record<string, unknown> = {},
): ChatBlock => ({
  id, kind: "tool", at: t,
  call: { callId: id, tool: name, arg, phase: "ok", ...extra },
});
const notice = (id: string, text: string, t: number): ChatBlock =>
  ({ id, kind: "notice", text, at: t });

/**
 * 用例定义。每个用例是 **[blocks, live, aborted, showThinking]**。
 */
const CASES: Record<string, () => {
  blocks: ChatBlock[];
  live?: boolean;
  aborted?: boolean;
  showThinking?: boolean;
}> = {
  /** 长轮次：思考 + 5 次工具（含 2 次连续 edit）+ 答案。默认应收起。 */
  "long-turn": () => ({
    blocks: [
      user("u1", "帮我看看这个仓库的构建为什么失败", at(0)),
      think("k1", "用户想让我查构建失败。先读 package.json 确认脚本。", at(1)),
      tool("t1", "read", "package.json", at(2), { result: '{"scripts":{"build":"tsc -b"}}' }),
      tool("t2", "bash", "npm run build", at(3), {
        phase: "error", error: "EPIPE: 命令被沙箱拦截",
      }),
      tool("t3", "grep", "safe-delete", at(4), { result: "vite.config.ts:12" }),
      tool("t4", "edit", "vite.config.ts", at(5), { diffStat: { added: 3, removed: 1 } }),
      tool("t5", "edit", "vite.config.ts", at(6), { diffStat: { added: 1, removed: 0 } }),
      asst("a1", "找到原因了：vite 清 dist 时被 safe-delete shim 拦住。", at(7)),
    ],
  }),

  /** 短轮次：2 步。默认应展开。 */
  "short-turn": () => ({
    blocks: [
      user("u1", "目录里有什么", at(0)),
      think("k1", "这轮很短。", at(1)),
      tool("t1", "ls", ".", at(2), { result: "a b c" }),
      asst("a1", "目录里有三个文件。", at(3)),
    ],
  }),

  /** 纯工具轮次：没有答案。折叠体必须仍然可见（失败不能被藏）。 */
  "tool-only": () => ({
    blocks: [
      user("u1", "跑一下构建", at(0)),
      tool("t1", "bash", "npm run build", at(1), { phase: "error", error: "失败" }),
    ],
  }),

  /** 带 diff 的 edit：验证改动视图真的渲染出增删行。 */
  "with-diff": () => ({
    blocks: [
      user("u1", "把常量改一下", at(0)),
      tool("t1", "edit", "src/app.ts", at(1), {
        result: "已写入 src/app.ts",
        diffStat: { added: 2, removed: 1 },
        diff: [
          "diff --git a/src/app.ts b/src/app.ts",
          "index 3f2a1b..8b1c2d 100644",
          "--- a/src/app.ts",
          "+++ b/src/app.ts",
          "@@ -1,4 +1,5 @@ function main() {",
          ' import x from "x";',
          "-const a = 1;",
          "+const a = 2;",
          "+const b = 3;",
          " export default a;",
        ].join("\n"),
      }),
      asst("a1", "改好了。", at(2)),
    ],
  }),

  /** diff 被裁剪：必须如实说"还有 N 行未显示"。 */
  "diff-truncated": () => ({
    blocks: [
      user("u1", "大改", at(0)),
      tool("t1", "edit", "big.ts", at(1), {
        result: "ok",
        diffTruncated: true,
        diffTotalLines: 900,
        diff: ["--- a/big.ts", "+++ b/big.ts", "@@ -1,2 +1,3 @@", " a", "+b"].join("\n"),
      }),
      asst("a1", "完成。", at(2)),
    ],
  }),

  /** 失败但有答案：失败状态要体现，答案不能被藏。 */
  "failed-with-answer": () => ({
    blocks: [
      user("u1", "试试能不能读 /etc/passwd", at(0)),
      tool("t1", "read", "/etc/passwd", at(1), {
        phase: "error", blocked: { requested: "/etc/passwd", reason: "卷外绝对路径" },
      }),
      asst("a1", "被路径守卫拦下了，理由如上。", at(2)),
    ],
  }),

  /** notice 混在过程里：必须留在折叠体外面。 */
  "with-notice": () => ({
    blocks: [
      user("u1", "查一下", at(0)),
      tool("t1", "grep", "foo", at(1), { result: "x" }),
      notice("n1", "多 Agent 协作完成：2/3 成功", at(2)),
      asst("a1", "结果如上。", at(3)),
    ],
  }),

  /** 两轮：验证 turn 边界 + 折叠状态互不影响。 */
  "two-turns": () => ({
    blocks: [
      user("u1", "第一个问题", at(0)),
      think("k1", "想一", at(1)),
      tool("t1", "read", "a.md", at(2), { result: "a" }),
      tool("t2", "read", "b.md", at(3), { result: "b" }),
      tool("t3", "read", "c.md", at(4), { result: "c" }),
      tool("t4", "read", "d.md", at(5), { result: "d" }),
      tool("t5", "read", "e.md", at(6), { result: "e" }),
      asst("a1", "第一个回答。", at(7)),
      user("u2", "第二个问题", at(8)),
      think("k2", "想二", at(9)),
      tool("t6", "ls", ".", at(10), { result: "x" }),
      asst("a2", "第二个回答。", at(11)),
    ],
  }),

  /** 首屏之前/对话中间的顶层块：压缩分界行等。 */
  "with-compaction": () => ({
    blocks: [
      user("u1", "第一个问题", at(0)),
      tool("t1", "read", "a.md", at(1), { result: "a" }),
      asst("a1", "第一个回答。", at(2)),
      { id: "cp1", kind: "compaction", text: "上下文已压缩：8000 → 2000 tok", at: 3 },
      user("u2", "第二个问题", at(4)),
      tool("t2", "bash", "ls", at(5), { result: "x" }),
      asst("a2", "第二个回答。", at(6)),
    ],
  }),

  /** 压缩进行中：不该画成分界。 */
  "compaction-running": () => ({
    blocks: [
      user("u1", "问题", at(0)),
      asst("a1", "回答。", at(1)),
      { id: "cp1", kind: "compaction", text: "上下文压缩中（手动触发）…", at: 2 },
    ],
  }),

  /**
   * ★ 答案之后又发命令（截图里那个真实形态）。
   *
   * 旧分组把这条 python 命令塞进 `body`，于是它渲染在答案**上方** ——
   * 用户看到"正在执行"压在"我先把第 2 步做完"上面，像因果倒置。
   * 修好后它属于 `trailing`，必须出现在答案下方，且仍然显示"正在执行"。
   */
  "answer-then-tool": () => ({
    blocks: [
      user("u1", "把这份 PDF 转成文本", at(0)),
      asst("a1", "我先把不需要审批的第 2 步做完，再检查 venv 里有没有 PDF 库。", at(1)),
      tool("t1", "bash", "python - <<'EOF'", at(2), { phase: "running" }),
    ],
    live: true,
  }),

  /** 答案前后都有过程：两个折叠体并存，各自的工具不能串位。 */
  "answer-between-tools": () => ({
    blocks: [
      user("u1", "查构建", at(0)),
      think("k1", "先读配置", at(1)),
      tool("t1", "read", "package.json", at(2), { result: "{}" }),
      asst("a1", "配置没问题，我再跑一次构建确认。", at(3)),
      tool("t2", "bash", "npm run build", at(4), { phase: "error", error: "EPIPE" }),
    ],
  }),

  /** showThinking=false：已完成的推理不渲染行，但仍算"有过程"。 */
  "thinking-off": () => ({
    blocks: [
      user("u1", "简单问题", at(0)),
      think("k1", "一段很长的推理会被藏起来。", at(1)),
      tool("t1", "read", "a.md", at(2), { result: "a" }),
      asst("a1", "答案。", at(3)),
    ],
    showThinking: false,
  }),
};

function Harness() {
  const name = new URLSearchParams(location.search).get("case") ?? "long-turn";
  const spec = (CASES[name] ?? CASES["long-turn"])();
  const [disclosure, setDisclosure] = useState<DisclosureState>(emptyDisclosureState);
  const groups = useMemo(() => groupTurns(spec.blocks), [spec.blocks]);

  /**
   * 操作栏只在 `?actions=1` 时挂上。
   *
   * 默认不挂：多数用例验的是折叠与结构，多一行按钮会让选择器变复杂。
   * 需要验操作栏时显式打开 —— 也让"不传 actions 就不渲染按钮"这条
   * 契约本身被覆盖到。
   */
  const withActions = new URLSearchParams(location.search).get("actions") === "1";
  const densityParam = new URLSearchParams(location.search).get("density");
  const turnTotal = groups.filter((g) => g.kind === "turn").length;
  let seen = -1;

  /** 记录点击，供 e2e 断言"动作确实被上报了"。 */
  const log = (what: string) => {
    (window as unknown as { __acted?: string[] }).__acted ??= [];
    (window as unknown as { __acted: string[] }).__acted.push(what);
  };

  const actions = withActions
    ? {
        onCopy: (text: string) => log(`copy:${text.slice(0, 20)}`),
        onRegenerate: (t: { turnId: string }) => log(`regen:${t.turnId}`),
        onBranch: (t: { turnId: string }, entryId: string) => log(`branch:${t.turnId}:${entryId}`),
        /** 第一轮给假 entryId（模拟"中间轮可分叉"），最后一轮不给。 */
        entryIdOf: (t: { turnId: string }) => (t.turnId === "u1" && turnTotal > 1 ? `entry-${t.turnId}` : undefined),
        /** 按真实位置算后续轮数。 */
        laterTurnsOf: (t: { turnId: string }) => {
          const idx = groups.findIndex((g) => g.kind === "turn" && g.turnId === t.turnId);
          return Math.max(0, turnTotal - 1 - idx);
        },
      }
    : undefined;

  return (
    <div className="app-shell" style={{ display: "block", height: "auto", minHeight: 0 }}>
      <div className="chat-page conversation-page" style={{ padding: 20 }}>
        <div className="conversation" role="log" aria-live="polite">
          {groups.map((g, i) => {
            /**
             * 顶层块（压缩分界线等）**必须真的渲染**，不能跳过。
             *
             * 早先这里 `return null` 把它们过滤掉了 —— 那会让 e2e
             * 「分界线不在任何 turn 内部」这一条形同虚设（页面上压根
             * 没有分界线，断言"不在 turn 里"当然通过）。
             */
            if (g.kind === "block") {
              return (
                <div key={g.key} data-block-id={g.block.id}>
                  <BlockView b={g.block} />
                </div>
              );
            }
            seen += 1;
            return (
              <TurnView
                key={g.key}
                turn={g}
                live={Boolean(spec.live) && i === groups.length - 1}
                aborted={Boolean(spec.aborted)}
                showThinking={spec.showThinking !== false}
                disclosure={disclosure}
                onDisclosureChange={setDisclosure}
                actions={actions}
                density={densityParam ? (densityParam as never) : undefined}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
