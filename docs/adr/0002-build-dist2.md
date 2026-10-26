# ADR-0002 构建产物输出到 `dist2` + 良性「失败」

- 状态：Accepted
- 日期：2026-10
- 决策人：Cerebro 平台团队

## 背景

早期构建产物目录与 Electron 打包 `files` 指向不一致，且沙箱环境会在构建末尾拦截清理步骤，让脚本「报错退出」但产物其实已生成。若门禁/人依赖退出码判断是否构建成功，会误判。

## 决策

- UI 构建脚本 `scripts/build-ui.mjs` 输出到 **`dist2/`**（不是 `dist/`）；Electron 打包 `build.files` 也指向 `dist2`。
- 约定：**构建脚本的非零退出码不可信**。判断构建成功看产物新鲜度——
  `ls -la dist2/assets/` 的时间戳，或 `grep` 新代码是否进了 bundle。
- 完整构建 `npm run build` = `tsc -b` + `fix-preload` + `build-ui`。

## 后果

- 正面：产物目录单一可信；不被沙箱清理拦截误判；与打包配置对齐。
- 负面 / 约束：所有「构建后验产物」的逻辑（打包校验 `verify-package.mjs`、e2e 前置检查）都必须查 `dist2`，不能查 `dist`。新人易踩「构建报错了是不是没编出来」的坑——以产物为准。

## 佐证

- `scripts/build-ui.mjs`
- `package.json` 的 `build` / `build:ui` / `build.files`
- `docs/architecture.md` §四（构建与门禁说明）
