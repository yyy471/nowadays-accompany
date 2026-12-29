import assert from "node:assert/strict";
import test from "node:test";
import {
  changedSceneFields, describeUncertainFields, goalKey, noteKey, pendingSceneSignals, profileKey,
  projectSceneForPrompt, type PendingSceneOverlay, type SceneFieldAnchor,
} from "../../src/domain/scene-field-overlay.js";
import { formatSceneStateForPrompt, windowSceneStateSchema } from "../../src/domain/scene-ledger.js";
import { BUILTIN_SCENE_GROUP_KEYS } from "../../src/domain/dialogue-preset.js";

const groups = new Set(BUILTIN_SCENE_GROUP_KEYS);
const cafe = () => windowSceneStateSchema.parse({
  timeAndScene: { location: "咖啡馆", subLocation: "靠窗", backgroundCategory: "indoor", weather: "晴" },
  present: [{ kind: "role", name: "阿澄", action: "挥手", position: "窗边", holding: "旧手袋" },
    { kind: "protagonist", name: "用户", holding: "雨伞" }],
  characterProfiles: [{ name: "小青", appearance: "短发" }, { name: "小蓝", clothing: "风衣" }],
  goals: [{ title: "归还书本", progress: "等朋友" },
    { title: "去邮局", lastStep: { step: "intent", source: "user", sequence: 1 } }],
  spatialRelations: "隔桌相望", relationshipAndTone: { tone: "亲切" },
  notes: ["取票", "旧线索"], roleAttire: { baseOutfitId: "coat" },
  userLocked: { windowRules: ["锁定规则"] }, custom: { mood: { kind: "text", value: "有风" } },
});
function overlay(sequence: number, ...keys: string[]): PendingSceneOverlay {
  return { messageId: "m" + sequence, sequence, windowId: "w", stageEntryId: "initial",
    presetVersion: 1, definitionRevision: 1,
    fields: keys.map(key => ({ key, baseRevision: 0, baseManualRevision: 0, operation: "verify" })) };
}

test("连续三轮等朋友，拿书只影响角色手持物，瞬时动作退出且保留同桌人物、目标、衣着和锁定区", () => {
  const state = cafe();
  const pending: PendingSceneOverlay[] = [];
  for (const [i, text] of ["*她翻找着包里的东西。*", "“等一下。”", "“嗯。”"].entries()) {
    const signals = pendingSceneSignals(state, groups, text, i === 1 ? ["那本书你带了吗？"] : [], false);
    pending.push(overlay(i + 2, ...signals.map(s => s.key)));
    const view = projectSceneForPrompt(state, [], pending);
    assert.deepEqual(view.uncertainKeys, ["holding:role"]);
    assert.equal(describeUncertainFields(view.uncertainKeys), "手持物");
    const prompt = formatSceneStateForPrompt(view.state);
    for (const fact of ["咖啡馆", "靠窗", "归还书本", "等朋友", "阿澄", "雨伞", "隔桌相望", "亲切", "锁定规则"]) {
      assert.ok(prompt.includes(fact), fact);
    }
    assert.doesNotMatch(prompt, /旧手袋|挥手/u);
    assert.equal(view.state.present[0]!.action, "");
    assert.deepEqual(view.state.roleAttire, state.roleAttire);
  }
  assert.deepEqual(state, cafe());
  assert.deepEqual(pendingSceneSignals(state, groups, "*她取出了那本书。*", ["找到了吗？"], false)
    .map(s => s.key), ["holding:role"]);
});

test("晚到的旧信号不遮蔽手改、宿主到达和换衣，独立项按身份投影", () => {
  const anchors: SceneFieldAnchor[] = [
    { key: "place", revision: 3, manualRevision: 3, sourceSequence: 2, status: "confirmed" },
    { key: "relationship", revision: 5, manualRevision: 0, sourceSequence: 6, status: "confirmed" },
    { key: "attire", revision: 2, manualRevision: 0, sourceSequence: 1, status: "locked" },
  ];
  const state = cafe();
  const view = projectSceneForPrompt(state, anchors, [overlay(4, "place", "relationship", "attire", "userLocked",
    goalKey("去邮局"), profileKey("小青"), noteKey("取票"), "custom:mood")]);
  assert.deepEqual(view.state.timeAndScene, state.timeAndScene);
  assert.deepEqual(view.state.relationshipAndTone, state.relationshipAndTone);
  assert.deepEqual(view.state.roleAttire, state.roleAttire);
  assert.deepEqual(view.state.goals.map(g => g.title), ["归还书本"]);
  assert.deepEqual(view.state.characterProfiles.map(p => p.name), ["小蓝"]);
  assert.deepEqual(view.state.notes, ["旧线索"]);
  assert.deepEqual(view.state.custom, {});
  assert.doesNotMatch(describeUncertainFields(view.uncertainKeys), /地点|语气|衣|小青|取票/u);
  assert.equal(pendingSceneSignals(state, groups, "*她走进车站。*", [], true).some(s => s.key === "place"), false);
  assert.equal(projectSceneForPrompt(state, [], [overlay(8, "place")]).state.timeAndScene.backgroundCategory, undefined);
});

test("无法归类的动作只核对启用的相关组，空间与人物站位互相依赖，旧目标和重名人物整组保护", () => {
  const state = cafe();
  assert.deepEqual(pendingSceneSignals(state, new Set(["goals"]), "*她突然动了。*", [], false), []);
  assert.deepEqual(pendingSceneSignals(state, groups, "*她突然动了。*", [], false).map(s => s.key), ["action:role"]);
  const moving = pendingSceneSignals(state, groups, "*她靠近了些。*", [], false);
  assert.ok(moving.find(s => s.key === "spatial")?.dependsOn?.includes("position:role"));
  assert.ok(moving.find(s => s.key === "position:role")?.dependsOn?.includes("spatial"));
  const old = cafe();
  old.present.push({ ...old.present[0]! });
  const changed = structuredClone(old);
  changed.present[0]!.position = "门口";
  changed.goals[0]!.status = "completed";
  assert.deepEqual(changedSceneFields(old, changed).sort(), ["goals", "present"]);
  assert.deepEqual(projectSceneForPrompt(old, [], [overlay(3, "present", "goals")]).state.present, []);
});

test("地点三项和时间天气光照各自原子变化，目标引证和状态共用键", () => {
  const before = cafe(), after = cafe();
  Object.assign(after.timeAndScene, { location: "车站", subLocation: "候车室", backgroundCategory: "neutral",
    storyTime: "傍晚", weather: "雨", lightingAndEnv: "昏暗" });
  after.goals[1]!.status = "completed";
  after.goals[1]!.lastStep!.step = "done";
  assert.deepEqual(changedSceneFields(before, after).sort(), [goalKey("去邮局"), "place", "time"].sort());
});


test("排雷回归：取消或修改相处约定会标记 relationship 待核对信号", () => {
  const state = cafe();
  const signals = pendingSceneSignals(state, groups, "“行。”", ["取消合照的约定。"], false);
  assert.ok(signals.some(s => s.key === "relationship:agreement"));
});

test("阶段二 #9：外显神情 mood 独立分键，遮蔽旧情绪时不清空人物在场信息", () => {
  const state = cafe();
  state.present[0]!.mood = "神色紧绷";
  const after = structuredClone(state);
  after.present[0]!.mood = "神色缓和";
  assert.deepEqual(changedSceneFields(state, after), ["mood:role"]);

  const signals = pendingSceneSignals(state, groups, "*她皱起眉，神色凝重。*", [], false);
  assert.ok(signals.some(s => s.key === "mood:role"));

  const view = projectSceneForPrompt(state, [], [overlay(2, "mood:role")]);
  assert.equal(view.state.present.length, 2);
  assert.equal(view.state.present[0]!.name, "阿澄");
  assert.equal(view.state.present[0]!.position, "窗边");
  assert.equal(view.state.present[0]!.mood, "");
  assert.equal(describeUncertainFields(view.uncertainKeys), "神情与情绪");

  // Codex M9-4：微笑与提取侧共用载体词表，且用户动作“*我皱眉。*‘你呢？’”只标 mood:protagonist，询问“你为什么皱眉？”不误标 mood:protagonist
  assert.ok(pendingSceneSignals(state, groups, "*她微笑。*", [], false).some(s => s.key === "mood:role"));
  const userFrown = pendingSceneSignals(state, groups, "“嗯。”", ["*我皱眉。*“你呢？”"], false).map(s => s.key);
  assert.ok(userFrown.includes("mood:protagonist"));
  assert.ok(!userFrown.includes("mood:role"));
  for (const askRole of ["你为什么皱眉？", "你为什么对我皱眉？"]) {
    const askingRoleFrown = pendingSceneSignals(state, groups, "“没事。”", [askRole], false).map(s => s.key);
    assert.ok(!askingRoleFrown.includes("mood:protagonist"), askRole);
  }
  assert.ok(pendingSceneSignals(state, groups, "“嗯。”", ["*我对你微笑。*"], false).some(s => s.key === "mood:protagonist"));
  assert.ok(pendingSceneSignals(state, groups, "“嗯。”", ["*我对着你微笑。*"], false).some(s => s.key === "mood:protagonist"));
});

test("关系待核验时不续写旧气氛，跨行范围、例外和单方拒绝必须完整保留", () => {
  const state = cafe();
  const terms = "双方约好共用设备。\n仅限值班期间。\n私人资料除外。\n用户明确拒绝共享相册。";
  state.relationshipAndTone.relationshipDynamics = "气氛轻松\n" + terms;
  const projected = projectSceneForPrompt(state, [], [overlay(2, "relationship")]);
  assert.deepEqual(projected.state.relationshipAndTone, { tone: "", relationshipDynamics: terms });
  assert.ok(state.relationshipAndTone.relationshipDynamics.startsWith("气氛轻松"));
});
