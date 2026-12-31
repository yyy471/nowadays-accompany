import assert from "node:assert/strict";
import test from "node:test";
import { buildSceneExtractionPrompt, checkedExtraction, parseSceneExtraction } from "../../src/application/conversation/roleplay/scene-extraction/index.js";
import { checkPlayerObservations } from "../../src/application/conversation/roleplay/scene-extraction/player-observations.js";
import { createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { projectSceneForPrompt } from "../../src/domain/scene-field-overlay.js";
import { formatSceneStateForPrompt, mergeSceneLedgerPatch, normalizeWindowSceneState, type SceneLedgerPatch } from "../../src/domain/scene-ledger.js";

// 场记只报了早先的动作，宿主须用同一份原文核实它能否延续到下一轮。
function nextScene(line: string, value: string, source = "R1") {
  const preset = resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" }));
  const turn = {
    roleName: "施雨", preset, scene: normalizeWindowSceneState({ present: [{ name: "阿衡", kind: "npc" }] }),
    userLines: source === "R1" ? [] : [line], reply: source === "R1" ? line : "“好。”",
  };
  const result = parseSceneExtraction(turn, JSON.stringify({ changes: [
    { field: "action", source, quote: value, value, ongoing: true },
  ] }));
  assert.deepEqual(result.rejected, [], line);
  const patch = checkedExtraction(turn, result);
  assert.ok(patch?.upsertPresent?.[0]?.action, line);
  const saved = mergeSceneLedgerPatch(turn.scene, patch).state;
  return formatSceneStateForPrompt(projectSceneForPrompt(saved, [], []).state);
}

test("台词、旁人的动作与未遂动作都不能替角色结束现场的动作", () => {
  assert.match(nextScene("*她正转着辘轳。*“你把水桶放下。”", "转着辘轳"), /转着辘轳/u);
  assert.match(nextScene("*施雨一直托着琴颈，随后阿衡放下琴弓。*", "托着琴颈"), /托着琴颈/u);
  assert.match(nextScene("*她按住活板门。随后阿衡站直身子，松开了手。*", "按住活板门"), /按住活板门/u);
  assert.match(nextScene("*她攥着引绳。脚下一滑，她差点松手。*", "攥着引绳"), /攥着引绳/u);
  assert.match(nextScene("*我正撑着帆。*“你先松手。”", "撑着帆", "U1"), /撑着帆/u);
});

test("同步动作核对明示对象，放下另一件物品不影响正在做的事", () => {
  assert.match(nextScene("*我撑着篷布。我把水壶放下。*", "撑着篷布", "U1"), /撑着篷布/u);
  assert.match(nextScene("*施雨举着望远镜。她放下工具箱。*", "举着望远镜"), /举着望远镜/u);
  assert.doesNotMatch(nextScene("*她展开折扇，随后收起了扇。*", "展开折扇"), /展开折扇/u);
});

test("同一个词既有台词又有实际动作时按原文位置收手，玩家省略主语也能接续", () => {
  assert.doesNotMatch(nextScene("*她一直绷着钓线。*“松手。”*她松手了。*", "绷着钓线"), /绷着钓线/u);
  assert.doesNotMatch(nextScene("*她拽着拖绳。片刻后她已经松手了。*", "拽着拖绳"), /拽着拖绳/u);
  assert.doesNotMatch(nextScene("*我正提着灯架，随即放下。*", "提着灯架", "U1"), /提着灯架/u);
});

test("同批分开发来的动作按最后的本人来句核对，下一条台词或另一方的收手不代劳", () => {
  const preset = resolveEffectiveRolePreset(createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" }));
  const project = (action: string, next: string, inline: boolean) => {
    const turn = {
      roleName: "柴安", preset, scene: normalizeWindowSceneState({}),
      userLines: [`*我${action}。*`, next], reply: "*柴安松开了手。*",
    };
    let patch: SceneLedgerPatch | undefined;
    if (inline) {
      patch = { upsertPresent: [{ name: "用户", kind: "protagonist", action, actionOngoing: true }] };
      checkPlayerObservations(turn, [patch]);
    } else {
      const result = parseSceneExtraction(turn, JSON.stringify({ changes: [
        { field: "action", value: action, source: "U1", quote: action, ongoing: true },
      ] }));
      patch = checkedExtraction(turn, result);
    }
    assert.equal(patch?.upsertPresent?.[0]?.kind, "protagonist");
    return formatSceneStateForPrompt(mergeSceneLedgerPatch(turn.scene, patch!).state).includes(action);
  };
  assert.equal(project("拉着幕布", "*我松开了手。*", true), false);
  assert.equal(project("拽着系船索", "*我松手了。*", false), false);
  assert.equal(project("掐着气囊", "“你松手吧。”", true), true);
  assert.equal(project("捏着玉坠", "*我没有松开手。*", false), true);
});

test("当前环境随本幕交给场记，关掉时空分组时不携带，已离开的房间不再有声响", () => {
  const config = createDefaultRoleDialoguePresetConfig("", { dialogueMode: "story" });
  const sound = "旧冰柜持续嗡鸣";
  const scene = normalizeWindowSceneState({ timeAndScene: { location: "小卖部", lightingAndEnv: sound } });
  const request = () => buildSceneExtractionPrompt({
    roleName: "冬冬", preset: resolveEffectiveRolePreset(config), scene, userLines: [],
    reply: "*冬冬走进小院。*",
  })!;
  assert.equal(JSON.parse(request().user).before.lightingAndEnv, sound);
  const after = mergeSceneLedgerPatch(scene, { timeAndScene: { location: "小院" } }).state;
  assert.ok(!formatSceneStateForPrompt(after).includes(sound));
  config.builtinGroups.time_and_scene.enabled = false;
  assert.ok(!request().user.includes(sound));
});
