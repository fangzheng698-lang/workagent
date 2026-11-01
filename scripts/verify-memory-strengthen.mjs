/**
 * 记忆与技能加强 —— 纯函数门禁。
 *
 * 守的是三件不改 Pi 循环的事：
 *   1. 写满即拒绝，同一轮只许用 UPDATE/DELETE 腾位后再写被拒条目
 *   2. 会话内快照冻结；自动萃取不刷新已发给模型的块
 *   3. 重复做法只产草案；未确认不得当成已安装
 *
 * 不启动 Electron。这三件若要真窗口，会和 Pi 的会话启动缠在一起，
 * 反而测不到纯不变量。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyMemoryOps,
  retryRejectedAdds,
  roomOpsFromModelReply,
  MAX_MEMORY_BYTES,
} from "../electron/memory-ops.ts";
import {
  emptyMemorySnapshot,
  resolveMemoryInjection,
  shouldInvalidateSnapshot,
} from "../electron/cerebro/memory-snapshot.ts";
import {
  decideSkillDraft,
  draftRequiresConfirmation,
  findLoadedSkill,
  findUmbrella,
  interpretSkillDraftConfirm,
  skillDraftNeedsCard,
  skillDraftNotice,
} from "../electron/cerebro/skill-draft.ts";
import { applySkillCuration, planSkillCuration, searchHistory } from "../electron/cerebro/skill-curation.ts";
import { validateSkillStructure } from "../electron/cerebro/skill-structure.ts";

test("写满拒绝：不改原文，并给出重试指令", () => {
  const current = "x".repeat(MAX_MEMORY_BYTES);
  const r = applyMemoryOps(current, [{ op: "ADD", layer: "semantic", text: "新事实必须留下" }], "semantic");
  assert.equal(r.applied.length, 0);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].reason, "size-cap");
  assert.equal(r.skipped.length, 0);
  assert.match(r.retryHint, /不要再次 ADD/);
  assert.equal(r.text.includes("新事实必须留下"), false);
});

test("同一轮腾位后，只重试被拒的 ADD", () => {
  const current = "- 旧事实占位用\n";
  const padded = current + "y".repeat(MAX_MEMORY_BYTES - Buffer.byteLength(current, "utf8") - 4);
  const first = applyMemoryOps(padded, [{ op: "ADD", layer: "semantic", text: "新事实必须留下完整" }], "semantic");
  assert.equal(first.rejected.length, 1);
  const retried = retryRejectedAdds(
    padded,
    first.rejected,
    [{ op: "DELETE", layer: "semantic", target: "0" }],
    "semantic",
  );
  assert.equal(retried.rejected.length, 0);
  assert.equal(retried.text.includes("旧事实占位用"), false);
  assert.equal(retried.text.includes("新事实必须留下完整"), true);
});

test("腾位重试不接受新的 ADD", () => {
  const bullet = "- 旧事实必须留在文件里不能被渲染清掉\n";
  const current = bullet.repeat(Math.ceil(MAX_MEMORY_BYTES / Buffer.byteLength(bullet, "utf8")));
  const sneaky = retryRejectedAdds(
    current,
    [{ op: "ADD", layer: "semantic", text: "被拒的那条必须继续被拒绝" }],
    [{ op: "ADD", layer: "semantic", text: "更短的偷渡条目" }],
    "semantic",
  );
  assert.equal(sneaky.text.includes("更短的偷渡条目"), false);
  assert.equal(sneaky.rejected.length, 1);
  assert.equal(sneaky.text.includes("被拒的那条必须继续被拒绝"), false);
});

test("快照冻结：同代不读新落盘内容", () => {
  const first = resolveMemoryInjection(emptyMemorySnapshot(), 1, "旧记忆");
  assert.equal(first.frozen, false);
  assert.equal(first.text, "旧记忆");
  const second = resolveMemoryInjection(first.snapshot, 1, "新落盘");
  assert.equal(second.frozen, true);
  assert.equal(second.text, "旧记忆");
});

test("换会话才重新读盘；萃取不使快照失效", () => {
  const first = resolveMemoryInjection(emptyMemorySnapshot(), 1, "旧记忆");
  const nextSession = resolveMemoryInjection(first.snapshot, 2, "新会话记忆");
  assert.equal(nextSession.frozen, false);
  assert.equal(nextSession.text, "新会话记忆");
  assert.equal(shouldInvalidateSnapshot("extract"), false);
  assert.equal(shouldInvalidateSnapshot("manual-save"), true);
  assert.equal(shouldInvalidateSnapshot("session"), true);
});

test("一次性交付不产技能，工具名也不算步骤", () => {
  const delivery = decideSkillDraft({
    task: "你把结论输出一份到我桌面",
    steps: ["write ~/Desktop/结论.md", "bash ls ~/Desktop"],
    priorSuccesses: 2,
    corrected: false,
    existing: [],
  });
  assert.equal(delivery.ok, false);
  if (!delivery.ok) assert.equal(delivery.reason, "one-shot-delivery");

  const standing = decideSkillDraft({
    task: "以后每次都把结论输出一份到我桌面",
    steps: ["write ~/Desktop/结论.md", "bash ls ~/Desktop"],
    priorSuccesses: 1,
    corrected: false,
    existing: [],
  });
  assert.equal(standing.ok, true);

  const toolsOnly = decideSkillDraft({
    task: "部署这个服务到测试环境",
    steps: ["write", "bash"],
    priorSuccesses: 2,
    corrected: false,
    existing: [],
  });
  assert.equal(toolsOnly.ok, false);
  if (!toolsOnly.ok) assert.equal(toolsOnly.reason, "not-a-procedure");
});

test("第一次成功不产技能草案", () => {
  const d = decideSkillDraft({
    task: "部署这个服务到测试环境",
    steps: ["读取配置", "执行部署命令"],
    priorSuccesses: 0,
    corrected: false,
    existing: [],
  });
  assert.equal(d.ok, false);
  if (!d.ok) assert.equal(d.reason, "first-success");
});

test("本轮加载过的技能优先于新建，也优先于文本同类", () => {
  const existing = [
    { name: "deploy-service", description: "部署这个服务到测试环境" },
    { name: "release-check", description: "发布前检查清单" },
  ];
  assert.equal(findLoadedSkill(["missing", "release-check"], existing)?.name, "release-check");
  const d = decideSkillDraft({
    task: "部署这个服务到测试环境",
    steps: ["读取配置", "执行部署命令"],
    priorSuccesses: 1,
    corrected: false,
    existing,
    loaded: ["release-check"],
  });
  assert.equal(d.ok, true);
  if (d.ok) {
    assert.equal(d.draft.action, "update");
    assert.equal(d.draft.targetName, "release-check");
  }
});

test("技能结构不完整就不能当合格草案", () => {
  const skeleton = [
    "---",
    "name: deploy-service",
    "description: 部署这个服务到测试环境",
    "---",
    "",
    "## 触发条件",
    "<!-- 待填 -->",
    "",
    "## 执行步骤",
    "1. bash",
    "",
    "## 反模式（不要这样做）",
    "",
    "## 验证方法",
    "",
  ].join("\n");
  const issues = validateSkillStructure(skeleton);
  assert.equal(issues.some((issue) => issue.rule === "steps"), true);

  const complete = decideSkillDraft({
    task: "部署这个服务到测试环境",
    steps: ["读取 deploy/config.json", "执行 bash deploy/build-go-binaries.sh sandbox"],
    priorSuccesses: 1,
    corrected: false,
    existing: [],
  });
  assert.equal(complete.ok, true);
  if (complete.ok) assert.deepEqual(validateSkillStructure(complete.draft.markdown), []);
});

test("第二次成功产草案，且已有同类时更新而不是新建", () => {
  const existing = [{ name: "deploy-service", description: "部署这个服务到测试环境" }];
  assert.ok(findUmbrella("部署这个服务到测试环境", existing));
  const d = decideSkillDraft({
    task: "部署这个服务到测试环境",
    steps: ["读取配置", "执行部署命令"],
    priorSuccesses: 1,
    corrected: false,
    existing,
  });
  assert.equal(d.ok, true);
  if (d.ok) {
    assert.equal(d.draft.action, "update");
    assert.equal(d.draft.targetName, "deploy-service");
    assert.equal(draftRequiresConfirmation(d.draft), true);
    assert.match(d.draft.markdown, /触发条件/);
  }
});

test("用户纠正一次即可产草案，单步不算做法", () => {
  const short = decideSkillDraft({
    task: "不对，部署要改成这条命令",
    steps: ["只跑了一步"],
    priorSuccesses: 0,
    corrected: true,
    existing: [],
  });
  assert.equal(short.ok, false);
  const corrected = decideSkillDraft({
    task: "不对，部署要改成这条命令",
    steps: ["停掉旧进程", "改用新命令启动"],
    priorSuccesses: 0,
    corrected: true,
    existing: [],
  });
  assert.equal(corrected.ok, true);
  if (corrected.ok) assert.equal(corrected.draft.reason, "user-correction");
});

test("确认前只给步骤摘要，不把草案当成已安装", () => {
  const d = decideSkillDraft({
    task: "部署这个服务到测试环境",
    steps: ["读取配置", "执行部署命令"],
    priorSuccesses: 1,
    corrected: false,
    existing: [],
  });
  assert.equal(d.ok, true);
  if (!d.ok) return;
  const notice = skillDraftNotice(d.draft);
  assert.equal(notice?.action, "create");
  assert.match(notice?.preview ?? "", /读取配置/);
  assert.equal((notice?.preview ?? "").includes("触发条件"), false);
  assert.equal(interpretSkillDraftConfirm(false, { ok: true, file: "不应写入" }).status, "discarded");
});

test("写满后再问一次，只收新的删除，不收新的新增", () => {
  const reply = [
    "DELETE semantic: 0",
    "ADD semantic: 趁这次塞进来的新事实",
    "UPDATE user: 1 = 更短的画像",
  ].join("\n");
  const room = roomOpsFromModelReply(reply, "semantic");
  assert.equal(room.length, 1);
  assert.equal(room[0].op, "DELETE");
  assert.equal(roomOpsFromModelReply(reply, "user")[0].op, "UPDATE");
});

test("技能审批默认开；只有显式关才跳过确认卡", () => {
  assert.equal(skillDraftNeedsCard(undefined), true);
  assert.equal(skillDraftNeedsCard(true), true);
  assert.equal(skillDraftNeedsCard(false), false);
});

test("长期不用才归档，新技能和固定技能不动", () => {
  const now = Date.parse("2026-10-29T00:00:00Z");
  const plan = planSkillCuration([
    { name: "old", dir: "/skills/old", lastHitAt: "2026-09-01T00:00:00Z" },
    { name: "aging", dir: "/skills/aging", lastHitAt: "2026-10-10T00:00:00Z" },
    { name: "fresh", dir: "/skills/fresh", lastHitAt: null },
    { name: "kept", dir: "/skills/kept", lastHitAt: "2026-08-01T00:00:00Z", pinned: true },
  ], { now, archiveRoot: "/skills/.archive" });
  assert.deepEqual(plan.stale, ["aging"]);
  assert.equal(plan.moves.length, 1);
  assert.equal(plan.moves[0].name, "old");
  assert.equal(plan.moves[0].to, "/skills/.archive/old");
});

test("归档会真实搬走目录，且不覆盖已有归档", () => {
  const now = Date.parse("2026-10-29T00:00:00Z");
  const plan = planSkillCuration([
    { name: "old", dir: "/skills/old", lastHitAt: "2026-09-01T00:00:00Z" },
    { name: "kept", dir: "/skills/kept", lastHitAt: "2026-08-01T00:00:00Z", pinned: true },
  ], { now, archiveRoot: "/skills/.archive" });
  const tree = new Set(["/skills/old", "/skills/kept", "/skills/.archive/old"]);
  const renamed = [];
  const archived = applySkillCuration(plan.moves, {
    exists: (p) => tree.has(p),
    mkdir: () => {},
    rename: (from, to) => {
      tree.delete(from);
      tree.add(to);
      renamed.push([from, to]);
    },
  });
  assert.deepEqual(archived, []);
  assert.equal(renamed.length, 0);
  assert.equal(tree.has("/skills/old"), true);
  tree.delete("/skills/.archive/old");
  const moved = applySkillCuration(plan.moves, {
    exists: (p) => tree.has(p),
    mkdir: () => {},
    rename: (from, to) => {
      tree.delete(from);
      tree.add(to);
    },
  });
  assert.deepEqual(moved, ["old"]);
  assert.equal(tree.has("/skills/old"), false);
  assert.equal(tree.has("/skills/.archive/old"), true);
  assert.equal(tree.has("/skills/kept"), true);
});

test("历史检索只返回原文命中，不摘要", () => {
  const hits = searchHistory([
    { file: "2026-10-28.md", text: "部署失败\n改用新命令后通过" },
    { file: "2026-10-29.md", text: "无关内容" },
  ], "新命令");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 2);
  assert.match(hits[0].text, /改用新命令后通过/);
  assert.equal(searchHistory([{ file: "a.md", text: "新命令" }], "新").length, 0);
});

test("确认新建才算安装；更新必须再审查", () => {
  const created = interpretSkillDraftConfirm(true, { ok: true, file: "skills/deploy/SKILL.md" });
  assert.deepEqual(created, { status: "installed", file: "skills/deploy/SKILL.md" });
  const update = interpretSkillDraftConfirm(true, {
    ok: false,
    error: "已有技能",
    pendingInstall: { name: "deploy-service", markdown: "---\nname: deploy-service\n---\n" },
  });
  assert.equal(update.status, "needs-review");
  if (update.status === "needs-review") assert.equal(update.name, "deploy-service");
  const missing = interpretSkillDraftConfirm(true, { ok: false, error: "没有待确认的技能草案" });
  assert.equal(missing.status, "rejected");
});
