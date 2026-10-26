# ADR-0003 门禁即契约：verify 脚本 + esbuild 实跑 + 源码级接线断言

- 状态：Accepted
- 日期：2026-10
- 决策人：Cerebro 平台团队

## 背景

渲染快照测试「改个 class 就红」，噪音大于收益；而纯逻辑（密度分档、路径守卫、队列边界、门禁三道闸）容易写错又不报错。需要一种**零框架依赖、能真跑逻辑、还能锁定源码接线**的轻量门禁。

## 决策

- 每个功能配一个独立 `scripts/verify-<feature>.mjs`（Node 脚本，自己 `assert`，不引入测试框架）。
- 纯逻辑模块：用 `esbuild` 把 TS 打包成临时 `.mjs` 后 `import` **真跑**，断言真实返回值。
- **源码级接线断言必须先 `stripComments` 再正则匹配**——注释 / 字符串里的同名符号会让断言恒真（已踩坑：`rehype-sanitize` 出现在注释里导致 `hasSanitize` 永远为真）。
- **不写渲染快照测试**；重型门禁（起真实 Electron 窗口）必须串行跑，避免抢实例。

## 后果

- 正面：门禁是「契约」而非文档——功能被静默回退时门禁先红；零框架依赖、可分段重跑。
- 负面 / 约束：门禁本身要维护；stripComments 必须覆盖 `/* */` 与 `//` 两种；重型门禁在沙箱里偶发 SIGTERM，需重试而非当失败。

## 佐证

- `scripts/verify-density.mjs`（esbuild 加载 + 三档 `planDensityGroups` 真跑）
- `scripts/verify-queue.mjs` / `verify-draft.mjs` / `verify-input-history.mjs`
- `package.json` 的 `gate`（串联 ~50+ 个 verify）
- `docs/architecture.md` §门禁（e2e 避免恒真断言）
