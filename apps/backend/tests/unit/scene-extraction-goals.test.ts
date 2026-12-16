import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSceneExtractionPrompt, canExtractScene, extractedPatch, parseSceneExtraction, type SceneExtractionInput,
} from "../../src/application/conversation/roleplay/scene-extraction/index.js";
import {
  createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset, type BuiltinSceneGroupKey,
} from "../../src/domain/dialogue-preset.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";

function turn(groups: BuiltinSceneGroupKey[] = ["time_and_scene", "goals"]): SceneExtractionInput {
  const config = createDefaultRoleDialoguePresetConfig();
  for (const key of groups) config.builtinGroups[key].enabled = true;
  return {
    scene: createEmptyWindowSceneState("chat"), preset: resolveEffectiveRolePreset(config),
    roleName: "小闻", userLines: ["我想整理相册。"], reply: "*她走进画室。*",
  };
}

function run(input: SceneExtractionInput, result: object) {
  return parseSceneExtraction(input, JSON.stringify(result));
}

const intent = { title: "整理相册", source: "U1", quote: "我想整理相册。", step: "intent" };
const arrival = { field: "location", source: "R1", value: "画室", quote: "她走进画室" };
const observed = { timeAndScene: { location: "画室" } };
const projected = {
  upsertGoals: [{ title: intent.title, step: "intent", status: "active", progress: intent.quote, basis: intent.quote }],
};

test("同一提示只声明已启用区块。隐藏目标进展、改口、拒绝与已完成记录", () => {
  const input = turn(["goals"]);
  input.scene.goals.push(
    { title: "取画", status: "active", progress: "私人进度", lastStep: { step: "proposal", source: "self", sequence: 19 } },
    { title: "寄信", status: "completed", progress: "已寄" },
    { title: "报名", status: "active", progress: "拒绝", lastStep: { source: "self", sequence: 1, step: "declined" } },
    { title: "问路", status: "active", progress: "改口", lastStep: { source: "user", sequence: 2, step: "changed" } },
  );
  assert.equal(canExtractScene(input.preset), true);
  const only = buildSceneExtractionPrompt(input)!;
  assert.match(only.system, /"goals":\[\]/u);
  assert.doesNotMatch(only.system, /changes|location|holding|field/u);
  assert.deepEqual(JSON.parse(only.user).before, { goals: [{ title: "取画", step: "proposal", source: "self" }] });
  assert.doesNotMatch(only.user, /私人进度|寄信|报名|问路|sequence/u);
  assert.deepEqual(run(input, { goals: [] }), { patch: null, rejected: [] });
  assert.deepEqual(run(input, { goals: [intent] }), { patch: projected, rejected: [] });
  assert.deepEqual(run(input, { goals: [intent], changes: [arrival] }), { patch: projected, rejected: ["DISABLED_GROUP"] });

  const sceneOnly = turn(["time_and_scene"]);
  sceneOnly.scene.goals = input.scene.goals;
  const prompt = buildSceneExtractionPrompt(sceneOnly)!;
  assert.doesNotMatch(JSON.stringify(prompt), /取画|私人进度|goals|intent|declined/u);
  assert.deepEqual(run(sceneOnly, { changes: [arrival], goals: [intent] }), { patch: observed, rejected: ["DISABLED_GROUP"] });
  assert.equal(canExtractScene(turn([]).preset), false);
});

test("场景和目标同次提取，旧目标写法经相同投影，不在新提示中宣告", () => {
  const input = turn();
  const prompt = buildSceneExtractionPrompt(input)!;
  assert.match(prompt.system, /"changes":\[\],"goals":\[\]/u);
  assert.doesNotMatch(prompt.system, /"field":"goal"/u);
  const current = run(input, { changes: [arrival], goals: [intent] });
  assert.deepEqual(current, { patch: { ...observed, ...projected }, rejected: [] });
  assert.equal(extractedPatch.safeParse(current.patch).success, true);
  const legacy = { field: "goal", source: intent.source, value: intent.title, quote: intent.quote, step: intent.step };
  assert.deepEqual(run(input, { changes: [arrival, legacy] }), current);
  assert.deepEqual(run(input, { changes: [arrival] }), { patch: observed, rejected: [] });
  const duplicate = run(input, { changes: [arrival, legacy], goals: [intent] });
  assert.deepEqual(duplicate.patch, observed);
  assert.ok(duplicate.rejected.includes("CONFLICTING_CHANGE"));
});

test("两块独立检查类型、容量和嵌套字段。一项失败仍保留其他合法证据", () => {
  const input = turn();
  for (const goals of [null, {}, Array(5).fill(intent)]) {
    assert.deepEqual(run(input, { changes: [arrival], goals }), { patch: observed, rejected: ["INVALID_GOALS"] });
  }
  for (const changes of [null, {}, Array(13).fill(arrival)]) {
    assert.deepEqual(run(input, { changes, goals: [intent] }), { patch: projected, rejected: ["INVALID_CHANGES"] });
  }
  const mixed = run(input, { changes: [arrival], goals: [
    intent, { ...intent, step: "confirmed" }, { ...intent, stageProposal: {} }, { ...intent, lastStep: "秘密" },
  ] });
  assert.deepEqual(mixed, { patch: { ...observed, ...projected }, rejected: Array(3).fill("INVALID_GOAL") });
  assert.equal(run(input, { goals: [intent], userLocked: {} }).patch, null);
});

test("逐一核对用户来源和顺序，相同引文出现在另一条原文、不同说话方或多个目标时保留未知", () => {
  const input = { ...turn(), userLines: ["没有别的事。", intent.quote] };
  assert.match(buildSceneExtractionPrompt(input)!.system, /U1、U2、R1/u);
  const gap = buildSceneExtractionPrompt({ ...input, userLines: ["", intent.quote] })!;
  assert.match(gap.system, /U2、R1/u);
  assert.doesNotMatch(gap.system, /U1/u);
  for (const source of ["U", "user", "self", "R", "U01"]) {
    assert.deepEqual(run(input, { changes: [arrival], goals: [{ ...intent, source }] }),
      { patch: observed, rejected: ["INVALID_GOAL"] });
  }
  assert.deepEqual(run(input, { goals: [intent] }), { patch: null, rejected: ["INVALID_EVIDENCE"] });
  const second = { ...intent, source: "U2" };
  assert.deepEqual(run(input, { goals: [second] }), { patch: projected, rejected: [] });
  for (const event of [{ ...second, source: "U3" }, { ...second, source: "R1" },
    { ...second, quote: "整理相册" }, { ...second, title: "整理书本" }]) {
    assert.equal(run(input, { goals: [event] }).patch, null);
  }
  assert.equal(run({ ...input, userLines: [intent.quote, intent.quote] }, { goals: [second] }).patch, null);
  assert.equal(run({ ...input, reply: "“我想整理相册。”" }, { goals: [second] }).patch, null);
  input.scene.goals.push({ title: "整理相册", progress: "待定", status: "active" }, { title: "相册", progress: "协商", status: "active" });
  assert.equal(run(input, { goals: [second] }).patch, null);
});

test("本人承诺、改口与拒绝不升级为完成，旁人陈述不能证明当事人应允", () => {
  const input = { ...turn(), reply: "“我答应整理相册。”", userLines: ["你准备好了吗？"] };
  const accepted = { title: intent.title, source: "R1", quote: "我答应整理相册。", step: "accepted" };
  const result = run(input, { goals: [accepted] });
  assert.equal(result.patch?.upsertGoals?.[0]?.step, "accepted");
  assert.equal(result.patch?.upsertGoals?.[0]?.status, "active");
  assert.equal(extractedPatch.safeParse(result.patch).success, true);
  const report = "你答应整理相册。";
  assert.equal(run({ ...input, reply: "“" + report + "”" }, { goals: [{ ...accepted, quote: report }] }).patch, null);
  input.scene.goals.push({
    title: intent.title, progress: "我打算整理相册", status: "active", lastStep: { source: "user", sequence: 7, step: "intent" },
  });
  for (const [step, quote] of [["changed", "我决定取消整理相册。"], ["declined", "我拒绝整理相册。"]] as const) {
    const result = run({ ...input, userLines: [quote], reply: "“知道了。”" }, { goals: [{ ...intent, quote, step }] });
    assert.deepEqual(result.patch?.upsertGoals, [{ title: intent.title, status: "active", progress: quote, basis: quote, step }]);
    assert.equal(extractedPatch.safeParse(result.patch).success, true);
  }
});

test("助手的心理、假设、工具结果或进入阶段都不能生成目标证据", () => {
  for (const [step, title, quote] of [
    ["intent", "取画", "她心里想取画。"], ["done", "取画", "假如她完成了取画。"],
    ["done", "转账", "她完成了转账。"], ["done", "阶段切换", "她完成了阶段切换。"],
  ]) {
    const result = run({ ...turn(), reply: "*" + quote + "*" }, { goals: [{ title, source: "R1", step, quote }] });
    assert.equal(result.patch, null, quote);
  }
});

test("已有提议的承担者报告新步骤，原句可包括成对引号或动作标记，原样保留供宿主核对", () => {
  const input = turn();
  input.scene.goals.push({
    title: "归还画册", progress: "请你归还画册", status: "active",
    lastStep: { source: "user", sequence: 5, step: "proposal" },
  });
  for (const [step, quote] of [
    ["accepted", "“我负责归还画册。”"], ["accepted", '"我负责归还画册。"'],
    ["started", "*她开始归还画册。*"], ["done", "*她完成了归还画册。*"],
  ] as const) {
    const result = run({ ...input, reply: quote }, { changes: [], goals: [{ title: "归还画册", source: "R1", quote, step }] });
    assert.deepEqual(result.patch?.upsertGoals, [{
      title: "归还画册", status: step === "done" ? "completed" : "active", progress: quote, basis: quote, step,
    }], quote);
  }
  const conditional = "如果找到画册，我负责归还画册。";
  assert.equal(run({ ...input, reply: "“" + conditional + "”" }, {
    goals: [{ title: "归还画册", source: "R1", quote: "我负责归还画册。", step: "accepted" }],
  }).patch, null);
});
