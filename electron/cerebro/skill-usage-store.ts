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
import { accumulateUsage, type SkillHitRecord, type SkillUsage } from "./skill-usage.js";

/** 存储上限：超过就只保留最近 N 条（与 outcomes 同量级）。 */
const MAX_LINES = 8_000;

export class SkillUsageStore {
  private readonly file: string;
  /** 内存态累计（读全量历史后聚合出来）。 */
  private usages = new Map<string, SkillUsage>();
  /** 会话内轮次（用于把命中关联到门禁结论）。 */
  private turn = 0;

  constructor(workspace: string) {
    this.file = path.join(workspace, ".cerebro", "skill-usage.jsonl");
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

  /** 当前统计快照。 */
  snapshot(): SkillUsage[] {
    return [...this.usages.values()].map((u) => ({ ...u }));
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
