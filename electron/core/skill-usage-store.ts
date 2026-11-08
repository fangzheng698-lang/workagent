/**
 * 技能使用信号存储 —— append-only jsonl，与 OutcomeStore 同构但**独立文件**。
 *
 * ## 为什么单独一个文件，不复用 outcomes.jsonl
 *
 * 两者的**消费方式**不同：outcomes 是"这一轮做得怎么样"的结论，读者是
 * 界面上的结论条与人；skill-usage 是"技能库该怎么淘汰"的统计原料，
 * 读者是淘汰判定与设置页。
 *
 * 混在一起的坏处很具体：淘汰统计要按技能名聚合**全部历史**，
 * 得在几千条混合记录里反复过滤；而轮转（只留最近 N 条）会静默
 * 截断历史 —— 一个技能半年前用过 20 次，轮转后变成"从未命中"，
 * 于是被判死重。这个错误不会报错，只会悄悄建议删掉有用的技能。
 *
 * ## 落盘位置
 *
 * `<workspace>/.cerebro/skill-usage.jsonl`，按会话落盘（与 outcomes 一致）。
 *
 * 注意：技能库本身是**跨会话**资产（`agent/skills/` 全局），所以严格说
 * 统计也该跨会话聚合。当前按会话存是折中 —— 单会话内的"零命中"不足以
 * 判死重，所以 findPruneCandidates 的 staleDays 默认给到 30 天，
 * 并要求至少一次真实命中才谈有效性。跨会话聚合是后续优化点，
 * 记在这里以免遗忘。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { accumulateUsage, aggregateHitRecords, type SkillHitRecord, type SkillUsage } from "./skill-usage.js";

/** 存储上限：超过就只保留最近 N 条（与 outcomes 同量级）。 */
const MAX_LINES = 8_000;
/** 聚合时单个文件最多读这么多字节（防异常大文件拖慢启动）。 */
const MAX_READ_BYTES = 4 * 1024 * 1024;

/**
 * 技能使用统计。
 *
 * ## 两个作用域，必须分清
 *
 * | 作用域 | 位置 | 用途 |
 * |---|---|---|
 * | **写入** | `<workspace>/.cerebro/skill-usage.jsonl` | 本会话的命中流水（append-only 事实） |
 * | **读取** | `aggregate()` 扫全部会话 + 全局文件 | 淘汰判定的依据（跨会话统计） |
 *
 * 为什么写会话、读全局：
 *   · 写会话：命中是"这个会话里发生的事"，与 trace/outcomes 同一粒度，
 *     排查时能对上号，也不会多进程并发写同一文件；
 *   · 读全局：技能库是全局资产，淘汰决策必须看全部历史。按单会话统计
 *     会让"30 天未使用"必然成立（新会话没有历史），淘汰建议基本是错的。
 *
 * ## 全局文件（`globalFile`）存在的理由
 *
 * 会话会被删除、清理、导出搬走。一旦会话目录没了，它的命中历史就消失，
 * 结论随之翻转（"用过 20 次"变成"从未用过"）。全局文件由启动时的
 * `aggregate()` 回写一份**汇总**，让历史能活过会话删除。
 */
export class SkillUsageStore {
  private readonly file: string;
  /** 全局汇总文件（跨会话历史，随租户走 —— 见 aggregate 的注释）。 */
  private readonly globalFile: string;
  /** 内存态累计（本会话）。 */
  private usages = new Map<string, SkillUsage>();
  /** 会话内轮次（用于把命中关联到门禁结论）。 */
  private turn = 0;

  /**
   * @param workspace  会话工作区（写入落点）
   * @param globalDir  全局数据目录（`userData`）；未传则关闭跨会话聚合
   */
  constructor(workspace: string, globalDir?: string) {
    this.file = path.join(workspace, ".cerebro", "skill-usage.jsonl");
    this.globalFile = globalDir ? path.join(globalDir, "skill-usage-global.json") : "";
    this.restore();
  }

  /**
   * 启动恢复：从历史 jsonl 重建统计。
   *
   * 为什么必须恢复：否则每次重启都从零开始，"30 天未命中"永远不成立
   * （因为计数总是新的）—— 淘汰机制等于摆设。
   */
  private restore(): void {
    try {
      if (!fs.existsSync(this.file)) return;
      const lines = fs.readFileSync(this.file, "utf8").split("\n").filter((l) => l.trim());
      for (const line of lines) {
        try {
          const r = JSON.parse(line) as SkillHitRecord;
          if (!r?.name) continue;
          const prev = this.usages.get(r.name);
          this.usages.set(r.name, accumulateUsage(prev, r.name, r.at));
          if (typeof r.turn === "number" && r.turn > this.turn) this.turn = r.turn;
        } catch {
          // 坏行跳过：一行坏了不该让整份统计报废
        }
      }
    } catch (e) {
      console.warn(`[skill-usage] 恢复失败（fail-open）：${(e as Error).message}`);
    }
  }

  /** 进入新一轮（与 OutcomeStore 的轮次独立，不共享编号）。 */
  nextTurn(): number {
    this.turn++;
    return this.turn;
  }

  get currentTurn(): number {
    return this.turn;
  }

  /** 记一次真实命中（模型 read 了某个技能的 SKILL.md）。 */
  recordHit(name: string, hitPath: string, domains: string[]): void {
    const at = new Date().toISOString();
    const rec: SkillHitRecord = { at, turn: this.turn, name, path: hitPath, domains: [...domains] };
    this.usages.set(name, accumulateUsage(this.usages.get(name), name, at));
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify(rec)}\n`, "utf8");
      this.rotateIfNeeded();
    } catch (e) {
      console.warn(`[skill-usage] 写入失败（fail-open）：${(e as Error).message}`);
    }
  }

  /**
   * 给本轮的命中打上"结果标签"（有效性 / 证伪信号）。
   *
   * ## 为什么单独一步，而不是命中时就知道结果
   *
   * 命中发生在轮次开始时（模型先读技能再干活），而结果要等门禁跑完。
   * 所以只能"先记命中、后补结果"。
   *
   * 同一轮命中多个技能时，这一轮的结果算给每一个 —— 无法归因到单个技能，
   * 但"用了它之后这一轮成功了/失败了"本身就是有用的粗信号。
   */
  labelTurnOutcome(opts: {
    names: string[];
    /** 门禁结论。只接受 pass/fail —— skip（无可验证产出）不该打标。 */
    verdict: "pass" | "fail";
    /** 本轮是否有失败的工具调用（证伪信号）。 */
    hadFailedTool: boolean;
  }): void {
    for (const name of opts.names) {
      const u = this.usages.get(name);
      if (!u) continue;
      const next: SkillUsage = { ...u };
      if (opts.verdict === "pass") next.passAfterHit++;
      else next.failAfterHit++;
      if (opts.hadFailedTool) next.contradicted++;
      this.usages.set(name, next);
    }
    /**
     * 结果标签**只留在内存**，不落盘。
     *
     * 理由：jsonl 是命中流水（append-only 事实），结果标签是派生统计。
     * 把派生值也写进流水，重启恢复时会重复累加（现在 restore 只认
     * SkillHitRecord，多写一类记录就要写两套恢复逻辑）。
     * 代价是重启后 pass/fail 计数归零 —— 但命中数与 lastHitAt 保留，
     * 淘汰判定主要靠这两个，可以接受。
     */
  }

  /** 当前统计快照（**仅本会话**；淘汰判定要用 aggregate）。 */
  snapshot(): SkillUsage[] {
    return [...this.usages.values()].map((u) => ({ ...u }));
  }

  /**
   * 跨会话聚合：扫全部会话的命中流水 + 全局汇总，合并成一份统计。
   *
   * ## 为什么扫目录而不是逐会话打开
   *
   * Pi Runtime 一次只服务一个会话，其他会话的文件只能靠路径推断。
   * 会话目录布局在 `workspace.ts` 里定死（`_conversations/<id>/`），
   * 所以从当前 workspace 上溯两级即可拿到同一租户的全部会话 ——
   * 不用读任何会话的元数据。
   *
   * ## 性能约束（为什么要有 MAX_READ_BYTES 和上限计数）
   *
   * 实测本机 334 个会话目录。若每个都读全量 JSONL，启动会明显变慢；
   * 而绝大多数会话根本没有 skill-usage.jsonl（功能新加）。
   * 所以：
   *   · 先 `existsSync` 过滤，没文件的直接跳过（334 次 stat，毫秒级）；
   *   · 单文件超过 4MB 只读尾部（老记录价值低，最近命中才是判定依据）；
   *   · 最多扫 500 个会话，防止异常环境把启动拖死。
   *
   * ## 名字归一的落点
   *
   * `aliases` 由调用方传入（frontmatter 名 → 目录名）。不归一会让
   * "统计里叫 A、清单里叫 B"的技能被判成零命中 —— 详见
   * aggregateHitRecords 的注释。
   */
  aggregate(aliases: Record<string, string> = {}): {
    usages: SkillUsage[];
    /** 参与聚合的会话数（有命中文件的）。 */
    sessionsScanned: number;
    /** 是否因上限而截断（true 表示统计不完整，不该据此删除）。 */
    truncated: boolean;
  } {
    const records: Array<{ name: string; at: string }> = [];
    let sessionsScanned = 0;
    let truncated = false;
    const MAX_SESSIONS = 500;

    /**
     * 从 `<conv>/.cerebro/skill-usage.jsonl` 上溯到 `<tenant>/_conversations`。
     *
     * 层级必须数清楚（这里错过一次，症状是 sessionsScanned 恒为 0，
     * 而"聚合"看起来正常返回一份空统计，毫无报错）：
     *   file            = .../<conv>/.cerebro/skill-usage.jsonl
     *   dirname ×1      = .../<conv>/.cerebro
     *   dirname ×2      = .../<conv>
     *   dirname ×3      = .../_conversations   ← 要的是这一层
     */
    const convRoot = path.dirname(path.dirname(path.dirname(this.file)));
    try {
      if (fs.existsSync(convRoot)) {
        const dirs = fs.readdirSync(convRoot).filter((d) => !d.startsWith("."));
        for (const d of dirs) {
          if (sessionsScanned >= MAX_SESSIONS) {
            truncated = true;
            break;
          }
          const f = path.join(convRoot, d, ".cerebro", "skill-usage.jsonl");
          if (!fs.existsSync(f)) continue;
          sessionsScanned++;
          records.push(...readHitRecords(f));
        }
      }
    } catch (e) {
      console.warn(`[skill-usage] 跨会话扫描失败（fail-open，仅用本会话）：${(e as Error).message}`);
    }

    /**
     * 全局汇总也要并入。
     *
     * 它记录的是"已被删除的会话留下的历史"。不并入的话，
     * 删一个会话就会让统计倒退，淘汰结论跟着翻转。
     */
    const globalAgg = this.readGlobalAggregate();
    const merged = mergeUsage(aggregateHitRecords(records, aliases), globalAgg, aliases);

    return { usages: merged, sessionsScanned, truncated };
  }

  /** 把聚合结果写回全局汇总文件（启动时调一次即可）。 */
  persistGlobalAggregate(usages: SkillUsage[]): void {
    if (!this.globalFile) return;
    try {
      fs.mkdirSync(path.dirname(this.globalFile), { recursive: true });
      fs.writeFileSync(
        this.globalFile,
        `${JSON.stringify({ at: new Date().toISOString(), usages }, null, 2)}\n`,
        "utf8",
      );
    } catch (e) {
      console.warn(`[skill-usage] 全局汇总写入失败（fail-open）：${(e as Error).message}`);
    }
  }

  private readGlobalAggregate(): SkillUsage[] {
    if (!this.globalFile) return [];
    try {
      if (!fs.existsSync(this.globalFile)) return [];
      const raw = JSON.parse(fs.readFileSync(this.globalFile, "utf8")) as { usages?: SkillUsage[] };
      if (!Array.isArray(raw?.usages)) return [];
      return raw.usages.filter((u) => u && typeof u.name === "string" && typeof u.hits === "number");
    } catch {
      return [];
    }
  }

  /** 某个技能的统计（不存在返回 undefined）。 */
  get(name: string): SkillUsage | undefined {
    const u = this.usages.get(name);
    return u ? { ...u } : undefined;
  }

  /** 落盘路径（设置页展示 / 排查用）。 */
  get filePath(): string {
    return this.file;
  }

  /** 全局汇总文件路径（未启用聚合时为空串）。 */
  get globalFilePath(): string {
    return this.globalFile;
  }

  private rotateIfNeeded(): void {
    try {
      const stat = fs.statSync(this.file);
      if (stat.size < MAX_LINES * 300) return;
      const lines = fs.readFileSync(this.file, "utf8").split("\n").filter((l) => l.trim());
      if (lines.length <= MAX_LINES) return;
      const kept = lines.slice(-MAX_LINES);
      fs.writeFileSync(this.file, `${kept.join("\n")}\n`, "utf8");
      console.log(`[skill-usage] 已轮转：${lines.length} → ${kept.length} 条`);
    } catch {
      /* 轮转失败不影响已写入的事实 */
    }
  }
}

/**
 * 读一个 jsonl 的命中记录。
 *
 * 超限时只读尾部：超过 4MB 的文件说明历史很长，最近命中才是判定依据，
 * 读全量的收益抵不上启动耗时。切在行中间产生的那半行会被 JSON.parse
 * 拒绝并跳过 —— 不用额外处理对齐。
 */
function readHitRecords(file: string): Array<{ name: string; at: string }> {
  const out: Array<{ name: string; at: string }> = [];
  try {
    const st = fs.statSync(file);
    let text: string;
    if (st.size > MAX_READ_BYTES) {
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(MAX_READ_BYTES);
        fs.readSync(fd, buf, 0, MAX_READ_BYTES, st.size - MAX_READ_BYTES);
        text = buf.toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } else {
      text = fs.readFileSync(file, "utf8");
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as SkillHitRecord;
        if (r?.name) out.push({ name: r.name, at: typeof r.at === "string" ? r.at : "" });
      } catch {
        // 坏行/半行跳过
      }
    }
  } catch {
    /* 单文件读失败不影响整体聚合 */
  }
  return out;
}

/**
 * 合并聚合结果与全局历史。
 *
 * ## 为什么取 max 而不是相加
 *
 * 全局汇总本身就是"上次聚合的结果"，其中**已经包含**了当前仍在的
 * 会话的命中。相加会重复计数（hits 翻倍），进而让"命中足够多"
 * 的判定失真。取 max 是保守正确的：两边都是"至少有这么多次"。
 *
 * 代价：如果某个会话被删除后全局汇总也是旧的，hits 会偏小。
 * 偏小的后果是更容易被判"样本不足"（不下结论），而不是误删 ——
 * 方向安全。
 */
function mergeUsage(
  fresh: SkillUsage[],
  global: SkillUsage[],
  aliases: Record<string, string>,
): SkillUsage[] {
  const byKey = new Map<string, SkillUsage>();
  const put = (u: SkillUsage) => {
    const key = aliases[u.name] ?? u.name;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...u, name: key });
      return;
    }
    prev.hits = Math.max(prev.hits, u.hits);
    if (u.lastHitAt && (!prev.lastHitAt || u.lastHitAt > prev.lastHitAt)) prev.lastHitAt = u.lastHitAt;
    prev.passAfterHit = Math.max(prev.passAfterHit, u.passAfterHit);
    prev.failAfterHit = Math.max(prev.failAfterHit, u.failAfterHit);
    prev.contradicted = Math.max(prev.contradicted, u.contradicted);
  };
  for (const u of fresh) put(u);
  for (const u of global) put(u);
  return [...byKey.values()];
}
