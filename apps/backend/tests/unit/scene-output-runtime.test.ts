import assert from "node:assert/strict";
import test from "node:test";
import { RoleplayRuntimeFactory } from "../../src/application/conversation/roleplay/roleplay-runtime.js";
import { planSceneOutput, sceneSourceKey, SceneOutputDraft } from "../../src/application/conversation/roleplay/scene-output.js";
import type { RoleSceneExtraction } from "../../src/application/conversation/scene-extraction-service.js";
import {
  createDefaultRoleDialoguePresetConfig, defaultStageCardDialoguePresetConfig, resolveEffectiveRolePreset,
} from "../../src/domain/dialogue-preset.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";
import { STAGE_CARD_BUNDLE_SPEC } from "../../src/domain/stage-card.js";

const nowIso = "2026-12-15T10:05:00.000Z";
const lines = [{ messageId: "u1", windowId: "window", sequence: 1, content: "你看到了吗？", createdAt: nowIso }];
const preset = resolveEffectiveRolePreset(defaultStageCardDialoguePresetConfig());
const extractor: RoleSceneExtraction = {
  mode: "assisted", bindingKey: "old",
  extract: async () => ({ patch: { timeAndScene: { location: "车站" } }, rejected: [] }),
};
const plan: Parameters<typeof planSceneOutput>[0] = {
  execution: {
    roleId: "role", windowId: "window", executionId: "run", triggerType: "user_message", triggerMessageId: "u1",
    status: "running", stateVersionLoaded: 0, stateVersionCommitted: null, decisionRound: null,
    createdAt: nowIso, updatedAt: nowIso, dialoguePresetVersion: preset.version,
  },
  scene: { version: 7, stageEntryId: "first" }, definitionRevision: 3, nowIso, pendingMessages: lines,
  replyChannel: "scene", adminSeat: false, preset, resume: false, saved: undefined, resolve: () => extractor,
};

test("未启用的账本、锁定区、扩展和捕获、非现场或旧检查点均不预取辅助绑定", () => {
  const item = { id: "custom", title: "额外说明", text: "描述", showInDialogue: false };
  const off = resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig());
  const skips: Partial<typeof plan>[] = [
    { preset: off }, { preset: { ...preset, enabledBuiltinGroups: new Set(["user_locked"]) } },
    { preset: { ...preset, customSceneItems: [{ ...item, customSchema: { key: "extra", valueKind: "text" } }] } },
    { preset: { ...preset, tagCaptureItems: [{ ...item, captureTags: { open: "<tag>", close: "</tag>" } }] } },
    { replyChannel: "phone" }, { adminSeat: true }, { scene: null }, { resume: true },
    { execution: { ...plan.execution, triggerType: "tool_result" } },
    { execution: { ...plan.execution, triggerType: "autonomous" } },
  ];
  let resolves = 0;
  for (const skip of skips) {
    const selected = planSceneOutput({ ...plan, ...skip, resolve: () => { resolves++; return extractor; } });
    assert.equal(new SceneOutputDraft(selected).mode, "inline");
  }
  assert.equal(resolves, 0);
  assert.deepEqual(planSceneOutput({ ...plan, resolve: () => null }), {});
  assert.deepEqual(planSceneOutput({ ...plan, resolve: () => { throw new Error("UNAVAILABLE"); } }), {});
});

test("恢复只沿用相同目标的已授权模式，换站、停用或改投影子模式不转发旧输入", async () => {
  const { checkpoint } = planSceneOutput(plan);
  assert.ok(checkpoint);
  const saved = JSON.parse(JSON.stringify(checkpoint));
  assert.equal(saved.version, 7);
  assert.equal(saved.sourceKey, sceneSourceKey(plan.execution, lines));
  for (const change of [{ content: "更正" }, { messageId: "different" }, { sequence: 2 }, { channel: "phone" as const }]) {
    assert.notEqual(sceneSourceKey(plan.execution, [{ ...lines[0]!, ...change }]), checkpoint.sourceKey);
  }
  const same = planSceneOutput({ ...plan, resume: true, saved });
  assert.equal(same.extractor, extractor);
  for (const target of [null, { ...extractor, bindingKey: "changed" }, { ...extractor, mode: "shadow" as const }]) {
    const resumed = new SceneOutputDraft(planSceneOutput({ ...plan, resume: true, saved, resolve: () => target }));
    assert.equal(resumed.mode, "assisted");
    assert.equal(resumed.plan.extractor, undefined);
    await resumed.extract({
      roleName: "演员", scene: createEmptyWindowSceneState("chat"), preset, userLines: ["原话"],
      reply: "正文", signal: new AbortController().signal, executionId: plan.execution.executionId,
    });
    assert.equal(resumed.invalid, true);
    assert.deepEqual(resumed.patches, []);
  }
});

test("辅助候选不能携带阶段和私密字段，主模型只保留独立流转线索", async () => {
  const proposal = { to: "b", evidence: "本人已经到达" };
  const output = new SceneOutputDraft(planSceneOutput({ ...plan, resolve: () => ({
    ...extractor,
    extract: async () => ({ patch: { upsertPresent: [{ name: "演员", kind: "role", subtext: "推断", action: "停下" }] }, rejected: [] }),
  }) }));
  const handlers = output.handlers("scene", preset, true, null);
  handlers.inlineSceneTags?.onPatches?.([{ stageProposal: proposal, appendNotes: ["不该采纳"] }]);
  await output.extract({
    executionId: "run", roleName: "演员", userLines: ["原话"], reply: "停下",
    preset, scene: createEmptyWindowSceneState("chat"), signal: new AbortController().signal,
  });
  assert.deepEqual(output.patches, []);
  assert.deepEqual(output.proposal, proposal);
  assert.equal(output.invalid, true);
  output.reset();
  assert.equal(output.proposal, null);
});

test("空补丁不能让全拒的结果伪装成部分采纳", async () => {
  const output = new SceneOutputDraft(planSceneOutput({ ...plan, resolve: () => ({
    ...extractor, extract: async () => ({ patch: {}, rejected: ["INVALID_EVIDENCE"] }),
  }) }));
  await output.extract({
    executionId: "run", roleName: "演员", userLines: ["原话"], reply: "停下",
    preset, scene: createEmptyWindowSceneState("chat"), signal: new AbortController().signal,
  });
  assert.deepEqual(output.patches, []);
  assert.equal(output.invalid, true);
});

test("按执行构造的现场提示保留当前阶段、演出和工具，只有辅助模式卸下内置填表要求", () => {
  const factory = new RoleplayRuntimeFactory({ now: () => new Date(nowIso), timeZone: "Asia/Shanghai", maxToolRounds: 4 });
  const roleContext = {
    displayName: "演员", isBuiltin: false, builtinKey: null, bioText: "", definitionText: "",
    definitionPayload: { stageCardSet: { spec: STAGE_CARD_BUNDLE_SPEC, name: "演员", defaultStageId: "a",
      stages: [
        { stageId: "a", order: 1, title: "启程", profile: "第一次上台。", style: "对白极简。", examples: [],
          transitions: [{ toStageId: "b", trigger: "亲自在场完成演出" }] },
        { stageId: "b", order: 2, title: "落幕", profile: "后续专用设定。", transitions: [], examples: [] },
      ], greetings: [] } },
    state: {}, stateVersion: 1,
  };
  const scene = createEmptyWindowSceneState("chat");
  scene.timeAndScene.location = "舞台中央";
  const prompts = (sceneOutputMode: "inline" | "shadow" | "assisted") => factory.forExecution({
    roleContext, pendingMessages: lines, dialogueMode: "chat", dialoguePreset: preset,
    replyChannel: "scene", sceneOutputMode, nowIso, sceneLedger: { enabled: true, state: scene },
  });
  const round = {
    roleState: { state: { mood: "改动后" }, stateVersion: 2 },
    recallBriefs: [], recallWarning: null, skillBriefs: [], warnings: [], tools: [],
    taskBrief: null, continuation: null, autonomy: null, outfitBrief: null, segmentHalt: null,
    inlinePerformance: { sprites: [{ assetId: "one", displayName: "笑" }], voiceEmotion: true },
  };
  const assisted = prompts("assisted");
  const first = assisted.assembleRound(round);
  const second = assisted.assembleRound({ ...round, roleState: { state: { mood: "已核实" }, stateVersion: 3 } });
  for (const prompt of [first, second]) {
    assert.match(prompt.sessionStable!, /stageProposal/);
    assert.match(prompt.sessionStable!, /nd:sprite/);
    assert.match(prompt.turnRequired!, /舞台中央/);
    assert.match(prompt.turnRequired!, /亲自在场完成演出/);
    assert.doesNotMatch(JSON.stringify(prompt), /正文结束后附增量|upsertPresent|后续专用设定|初始场景状态/);
    assert.equal(prompt.contextBlocks?.some(block => block.id === "scene.schema"), false);
  }
  assert.match(first.turnRequired!, /改动后/);
  assert.match(second.turnRequired!, /已核实/);
  const inline = prompts("inline").assembleRound(round);
  assert.match(inline.sessionStable!, /upsertPresent/);
  assert.deepEqual(inline, prompts("shadow").assembleRound(round));
});
