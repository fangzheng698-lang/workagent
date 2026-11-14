/**
 * 专家成长：技能挂到当前专家，不进别的专家。
 *
 * 不启动 Electron。只验归属判定和名单追加。
 * 运行时接线（事件、专家页）由类型检查和人工重启覆盖。
 */
import assert from "node:assert/strict";
import { attachSkillToExpert, expertIdForGrowth, normalizeOwnedSkillName } from "../electron/core/expert-growth.ts";

const agents = [
  { id: "coding", name: "Cortex 编码", ownedSkills: [] },
  { id: "bid", name: "方案专家" },
];

assert.equal(normalizeOwnedSkillName("Bid Writing!"), "bid-writing");
assert.equal(normalizeOwnedSkillName("科研"), "");

assert.equal(
  expertIdForGrowth({ "task-1": "bid" }, "task-1", "coding"),
  "bid",
  "会话绑定优先于当前选中",
);
assert.equal(
  expertIdForGrowth({}, "task-1", "coding"),
  "coding",
  "没有绑定才用当前选中",
);
assert.equal(expertIdForGrowth({}, "", ""), "", "两者都空就不挂");

const first = attachSkillToExpert(agents, "bid", "grant-writing");
assert.ok(first);
assert.equal(first.attached, true);
assert.equal(first.expertName, "方案专家");
assert.deepEqual(first.agents.find((a) => a.id === "bid").ownedSkills, ["grant-writing"]);
assert.deepEqual(first.agents.find((a) => a.id === "coding").ownedSkills, [], "不能挂到别的专家");

const again = attachSkillToExpert(first.agents, "bid", "grant-writing");
assert.equal(again.attached, false, "重复挂载不追加");
assert.equal(again.agents.find((a) => a.id === "bid").ownedSkills.length, 1);

assert.equal(attachSkillToExpert(agents, "missing", "grant-writing"), null);
assert.equal(attachSkillToExpert(agents, "bid", "科研方案"), null, "非法目录名不挂");

console.log("verify-expert-growth: ok");
