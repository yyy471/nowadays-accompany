import assert from "node:assert/strict";
import test from "node:test";
import { reconcileHeldItems } from "../../src/application/conversation/roleplay/scene-extraction/handoff.js";
import { checkedExtraction, parseSceneExtraction } from "../../src/application/conversation/roleplay/scene-extraction/index.js";
import { checkPlayerObservations } from "../../src/application/conversation/roleplay/scene-extraction/player-observations.js";
import { createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { formatSceneStateForPrompt, mergeSceneLedgerPatch, normalizeWindowSceneState } from "../../src/domain/scene-ledger.js";

test("交出后补发一句话不留两份持物，补发收回则保留旧物", () => {
  const scene = normalizeWindowSceneState({ present: [
    { name: "阿禹", kind: "protagonist", holding: "铜哨", action: "攥着铜哨", actionOngoing: true },
  ] });
  const input = {
    roleName: "门卫", scene, userLines: ["*我把铜哨交给你。*", "“护城河边捡到的。”"],
    reply: "*门卫接过铜哨。*",
    preset: resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" })),
  };
  const inline = reconcileHeldItems(input, [{ upsertPresent: [{ name: "门卫", kind: "role", holding: "铜哨" }] }]);
  const next = inline.reduce((state, patch) => mergeSceneLedgerPatch(state, patch).state, scene);
  assert.deepEqual(next.present.map(p => [p.holding, p.action]), [["", ""], ["铜哨", ""]]);
  const extraction = parseSceneExtraction(input, JSON.stringify({ changes: [
    { field: "release", source: "U1", value: "铜哨", quote: "把铜哨交给你" },
  ] }));
  assert.equal(checkedExtraction(input, extraction)?.upsertPresent?.[0]?.holding, "");
  for (const correction of ["*我把它收了回来。*", "我刚才说错了，没交出去。"]) {
    const changed = { ...input, userLines: [input.userLines[0]!, correction], reply: "*门卫收回手。*" };
    assert.deepEqual(reconcileHeldItems(changed, []), []);
  }
});

test("停步不等于空手，玩家明示放下原物才能连同持握一起撤下", () => {
  const scene = normalizeWindowSceneState({ present: [
    { name: "薛遥", kind: "protagonist", holding: "雪杖", action: "薛遥稳稳握着雪杖", actionOngoing: true },
  ] });
  const preset = resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" }));
  const observe = (line: string) => {
    const turn = { scene, preset, roleName: "小池", userLines: [line], reply: "*小池跺了跺脚。*" };
    const patches = [{ upsertPresent: [{ name: "薛遥", holding: "", actionOngoing: false }] }];
    checkPlayerObservations(turn, patches);
    const next = reconcileHeldItems(turn, patches).reduce((s, p) => mergeSceneLedgerPatch(s, p).state, scene);
    const player = next.present[0]!;
    return [player.holding, player.action, !!player.actionOngoing];
  };
  const carried = ["雪杖", "薛遥稳稳握着雪杖", true];
  assert.deepEqual(observe("*我在岔路口停了下来。*"), carried);
  assert.deepEqual(observe("*我转身离开。*"), carried);
  assert.deepEqual(observe("*我放下肩包。*"), carried);
  assert.deepEqual(observe("*我轻轻放下了雪杖。*"), ["", "", false]);
});

test("自定义场记直接核验玩家持物，递向玩家和玩家自己接过分开结算", () => {
  const scene = normalizeWindowSceneState({ present: [
    { name: "用户", kind: "protagonist", holding: "卡尺", action: "我手握卡尺", actionOngoing: true },
  ] });
  const preset = { ...resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" })),
    customSceneItems: [{ id: "work", title: "部件", text: "作品部件", showInDialogue: false,
      customSchema: { key: "work", valueKind: "text" as const, description: "" } }] };
  const apply = (line: string, holding: string) => {
    const patch = { upsertPresent: [{ name: "用户", holding, action: "" }] };
    checkPlayerObservations({ scene, preset, roleName: "瞿师傅", userLines: [line], reply: "*瞿师傅递来一支铅笔。*" }, [patch]);
    const p = mergeSceneLedgerPatch(scene, patch).state.present[0]!;
    return [p.holding, p.action];
  };
  assert.deepEqual(apply("“铅笔在哪？”", "铅笔"), ["卡尺", "我手握卡尺"]);
  assert.deepEqual(apply("*我收住脚步。*", ""), ["卡尺", "我手握卡尺"]);
  assert.deepEqual(apply("*我把卡尺搁在工作台上。*", ""), ["", ""]);
  assert.deepEqual(apply("*我接过铅笔。*", "铅笔"), ["铅笔", ""]);
});

test("直接换持与同时持有两件东西时，分别核对旧持握动作", () => {
  const scene = normalizeWindowSceneState({ present: [
    { name: "梵音", kind: "role", holding: "木槌", action: "手握木槌", actionOngoing: true },
  ] });
  const replace = (holding: string) => mergeSceneLedgerPatch(scene, {
    upsertPresent: [{ name: "梵音", holding }],
  }).state.present[0]!;
  assert.equal(replace("鼓刷").action, "");
  assert.equal(replace("木槌、三角铁").actionOngoing, true);
});

test("交接只报持物变化时，原持有人的手和动作一起松开，接收人保留实物", () => {
  const scene = normalizeWindowSceneState({ present: [
    { name: "引水人", kind: "protagonist", holding: "航标灯", action: "右手拎着航标灯", actionOngoing: true },
    { name: "念青", kind: "role" },
  ] });
  const patches = reconcileHeldItems({
    roleName: "念青", scene, userLines: ["*我把航标灯交给你。*"], reply: "*念青接过航标灯。*",
    preset: resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" })),
  }, [{ upsertPresent: [{ name: "念青", kind: "role", holding: "航标灯" }] }]);
  const next = patches.reduce((state, patch) => mergeSceneLedgerPatch(state, patch).state, scene);
  assert.equal(next.present[0]?.holding, "");
  assert.equal(next.present[0]?.action, "");
  assert.equal(next.present[0]?.actionOngoing, undefined);
  assert.equal(next.present[1]?.holding, "航标灯");
  assert.doesNotMatch(formatSceneStateForPrompt(next), /拎着航标灯/u);
});

test("空手不清理独立活动、物名后缀相同的持握或新动作，省略持物沿用原状", () => {
  const scene = normalizeWindowSceneState({ present: [
    { name: "甲", holding: "票根", action: "看着票根", actionOngoing: true },
    { name: "乙", holding: "木牌", action: "拿着红木牌", actionOngoing: true },
    { name: "丙", holding: "蜡烛", action: "握着蜡烛", actionOngoing: true },
    { name: "丁", holding: "长笛", action: "捧着长笛", actionOngoing: true },
  ] });
  const next = mergeSceneLedgerPatch(scene, { present: [
    { name: "甲", holding: "" }, { name: "乙", holding: "" },
    { name: "丙", holding: "", action: "扶住梯子", actionOngoing: true }, { name: "丁" },
  ] }).state;
  assert.deepEqual(next.present.map(p => p.actionOngoing && p.action), ["看着票根", "拿着红木牌", "扶住梯子", "捧着长笛"]);
  assert.equal(next.present[3]?.holding, "长笛");
});
