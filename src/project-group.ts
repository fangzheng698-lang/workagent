/**
 * 会话 → 项目的分组（渲染层）。
 *
 * ## 为什么渲染层还要一份（不与主进程共用）
 *
 * 进程边界：`electron/core/project-model.ts` 用的是 `node:path`
 * 与主进程上下文，渲染层不能 import（见 ADR 0001）。
 * 所以这里必须**独立实现同一套判据**，并由门禁交叉核对两边一致 ——
 * 两边漂移的症状很隐蔽：侧栏把项目内的会话显示在「最近会话」里，
 * 而点进去实际落在项目目录，用户会以为"分组随机"。
 *
 * ## 判据不是"查表"，是看路径
 *
 * 会话目录真实位置就在磁盘上：
 *
 *     {ws}/{tenant}/_conversations/{conv}                    ← 未归属
 *     {ws}/{tenant}/_projects/{pid}/_conversations/{conv}    ← 项目内
 *
 * 以路径为准意味着"用户在 Finder 里挪一下目录，分组就跟着变"，
 * 不需要维护一份容易腐坏的归属表。
 */

/**
 * 项目目录名直接引用主进程常量（原来在这里抄了一份字面量，靠门禁核对）。
 * project-model 只依赖 node:path 与这个常量，渲染层可以直接 import，
 * 于是「同一 id 两份目录」的判定与主进程共用同一套路径结构。
 *
 * ⚠️ 必须 **import 后再 export**：直接写 `export { PROJECTS_DIRNAME }`
 * 而没有对应的 import 语句，打包后会变成「引用一个不存在的绑定」，
 * 运行时 `ReferenceError: PROJECTS_DIRNAME is not defined`，整页白屏。
 */
export { PROJECTS_DIRNAME } from "../electron/core/project-model";
/* 本文件内部（marker 拼接）也要用这个值，再单独 import 一次 */
import { PROJECTS_DIRNAME } from "../electron/core/project-model";

/**
 * 隐式会话目录名。
 *
 * 为什么渲染层要知道它：`{tenant}/_projects/_conversations/c5` 这种路径
 * 不存在真实项目（`_conversations` 是目录名，不是项目 id），但按"取
 * marker 后第一段"会把它当成项目 `_conversations`。主进程那边同样会
 * 落到这个歧义上 —— 两边的拒绝规则必须一致，否则侧栏会把一个不存在的
 * 项目显示成有会话。
 */
const IMPLICIT_CONV_DIR = "_conversations";

/**
 * 从会话目录路径反推项目 id。
 *
 * 抽成独立函数（而不是内联在分组里）的原因：侧栏与项目页都要用它
 * 判断"这个会话属于哪个项目"，两处各写一份必然漂移。
 */
export function projectIdFromPath(tenantId: string, convPath: string): string | null {
  if (!convPath) return null;
  /* 统一分隔符：Windows 的 path 可能带反斜杠 */
  const norm = String(convPath).replace(/\\/g, "/").replace(/\/+$/, "");
  /**
   * marker 不带租户段。
   *
   * 旧写法是 `/{tenant}/_projects/`，而渲染层的 tenantId 取自
   * settings.tenantId —— 那个字段默认是空串（真实租户在主进程 identity
   * 里，设置页没填过就一直空）。结果是：**路径明明在项目目录里，分组
   * 一律判成未归属**，项目展开写着"还没有会话"，会话全堆在「最近会话」。
   * 实测：`_projects/pmvoz7wvp-e3rk/_conversations/` 下有 3 个会话，
   * 侧栏一个都没显示。
   *
   * `_projects/{id}/_conversations/` 这段结构本身就足够定位项目，
   * 不需要租户名参与。租户参数保留是为了和主进程签名一致（调用方都传），
   * 但不再作为判据。
   */
  const marker = `/${PROJECTS_DIRNAME}/`;
  const at = norm.lastIndexOf(marker);
  if (at < 0) return null;
  void tenantId;
  const rest = norm.slice(at + marker.length).split("/")[0];
  /**
   * 两个必要条件：
   *   1. `_conversations` 是目录名不是项目 id —— 排除
   *   2. 字符集与主进程的 id 规范一致（只允许 [A-Za-z0-9_-]，不允许点）
   */
  if (!rest || rest === IMPLICIT_CONV_DIR) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(rest)) return null;
  return rest;
}

export interface ProjectGroups<T> {
  /** 项目 id → 会话（保持输入顺序）。 */
  byProject: Map<string, T[]>;
  /** 不属于任何项目的会话。 */
  loose: T[];
}

/**
 * 按项目分组，**保持输入顺序**。
 *
 * 顺序很重要：调用方已经按"固定置顶 + 更新时间倒序"排过序，
 * 这里重排会把用户的固定操作冲掉。分组是纯粹的视图层切分。
 */
export function groupByProjectPath<T>(
  tenantId: string,
  convs: T[],
  pathOf: (c: T) => string,
): ProjectGroups<T> {
  const byProject = new Map<string, T[]>();
  const loose: T[] = [];
  for (const c of convs) {
    const pid = projectIdFromPath(tenantId, pathOf(c));
    if (!pid) {
      loose.push(c);
      continue;
    }
    const arr = byProject.get(pid);
    if (arr) arr.push(c);
    else byProject.set(pid, [c]);
  }
  return { byProject, loose };
}
