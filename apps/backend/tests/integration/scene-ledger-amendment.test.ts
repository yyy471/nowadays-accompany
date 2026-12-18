import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createEmptyWindowSceneState, roleAttireSchema, type SceneLedgerPatch } from "../../src/domain/scene-ledger.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { openBusinessDatabase } from "../../src/storage/core/schema.js";

const now = "2026-12-16T08:00:00.000Z";
const amendedAt = "2026-12-16T08:01:00.000Z";
const roleId = "actor";
const windowId = "main";
const dialogueMode = "chat";
const groups = new Set(["time_and_scene", "present_and_spatial", "goals", "notes", "relationship_and_tone",
  "character_profiles"] as const);
const pledge = "我负责核对清单。";
const completion = "我当场完成了核对清单。";
type Input = Parameters<SceneLedgerStore["amendExtractedScene"]>[0];
type Turn = Input["chain"][number];

function fixture(t: TestContext) {
  const { db } = openBusinessDatabase(":memory:");
  t.after(() => db.close());
  db.prepare(`INSERT INTO roles (role_id, display_name, definition_text, definition_payload_json,
    definition_revision, state_json, state_version, created_at, updated_at)
    VALUES (?, '角色', '设定', '{}', 1, '{}', 0, ?, ?)`).run(roleId, now, now);
  db.prepare(`INSERT INTO windows (window_id, role_id, kind, source, created_at, updated_at)
    VALUES (?, ?, 'main', 'nowadays', ?, ?)`).run(windowId, roleId, now, now);
  const store = new SceneLedgerStore(db, roleId);
  const ledger = () => store.getWindowState(windowId, dialogueMode);
  const initial = createEmptyWindowSceneState(dialogueMode);
  initial.userLocked.windowRules.push("请保留我的设定");
  initial.roleAttire = roleAttireSchema.parse({ baseOutfitId: "coat" });
  store.saveWindowState({ windowId, state: initial, now });
  store.setWindowStage({ windowId, dialogueMode, currentStageId: "opening", stageLocked: true, now });
  const chain: Turn[] = [];
  const add = (sequence: number, options: {
    place?: string;
    outfit?: string;
    resetScene?: boolean;
    patch?: SceneLedgerPatch;
    user?: string;
  } = {}) => {
    const messageId = "m" + sequence;
    const insert = db.prepare(`INSERT INTO messages
      (message_id, window_id, sender, content, source_platform, status, sequence, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'nowadays', ?, ?, ?, ?)`);
    insert.run("u" + sequence, windowId, "user", options.user ?? pledge, "received", sequence - 1, now, now);
    insert.run(messageId, windowId, "assistant", "知道啦。", "completed", sequence, now, now);
    const before = ledger();
    const patches: SceneLedgerPatch[] = options.patch ? [options.patch] : [];
    if (options.place) patches.push({
      timeAndScene: { location: options.place, subLocation: "入口", backgroundCategory: "indoor" },
    });
    store.commitTurnSceneState({
      windowId, dialogueMode, messageId, sequence, now, patches, replyStageId: "opening",
      ...(options.resetScene ? { laterSceneFromVersion: before.version } : {}),
      ...(options.outfit ? { outfitId: options.outfit, outfitChanged: true } : {}),
      allowedBuiltinGroups: groups, enabledSectionKeys: new Set([...groups].map(key => "builtin:" + key)),
      capturedBlocks: [], invalidScenePatch: false,
    });
    chain.push({ messageId, sequence, protectPlace: !!options.place, resetScene: !!options.resetScene });
  };
  const request = (patch: SceneLedgerPatch | null, overrides: Partial<Input> = {}): Input => ({
    windowId, dialogueMode, chain, stageEntryId: ledger().stageEntryId, expectedVersion: ledger().version,
    now: amendedAt, allowedBuiltinGroups: groups, patch, invalid: false,
    goalEvidence: { lines: [{ source: "user", sequence: 1, text: pledge }], checkProgress: true, assisted: true },
    ...overrides,
  });
  const snapshot = (sequence: number) => store.getMessageSnapshot("m" + sequence)!;
  return { db, store, ledger, add, chain, request, snapshot };
}

const facts: SceneLedgerPatch = {
  timeAndScene: { location: "阅览室", subLocation: "长桌", fixedAppearance: "两排书柜", lightingAndEnv: "暖灯", weather: "晴", storyTime: "上午" },
  upsertPresent: [{ name: "角色", kind: "role", position: "桌边", action: "招手", holding: "图册" }],
  spatialRelations: "隔桌相望", appendNotes: ["带着图册"],
  upsertGoals: [{ title: "核对清单", step: "accepted", status: "active", basis: pledge, progress: pledge }],
};

test("换场清理旧站位与相对距离，迟到的旧地点提取不能重新污染新快照", t => {
  const { store, ledger, add, request, snapshot } = fixture(t);
  const standing = "并肩立在半步近的距离";
  add(2, { place: "后院" });
  add(4, { place: "书房" });
  store.amendExtractedScene(request({ spatialRelations: standing, upsertPresent: [
    { name: "角色", kind: "role", position: standing },
  ] }));
  assert.equal(snapshot(2).snapshot.spatialRelations, standing);
  assert.equal(ledger().state.timeAndScene.location, "书房");
  assert.ok(!JSON.stringify(snapshot(4).snapshot).includes(standing));
  add(6, { patch: { spatialRelations: standing, upsertPresent: [{ name: "角色", kind: "role", position: standing }] } });
  assert.equal(ledger().state.spatialRelations, standing);
  add(8, { patch: { timeAndScene: { subLocation: "窗前" } } });
  assert.ok(!JSON.stringify(ledger().state).includes(standing));
});

test("原轮与快速接话快照同步补齐，动作过期、来源和锚点正确，只更新一次窗口版本", t => {
  const { db, store, ledger, add, request, snapshot } = fixture(t);
  add(2);
  add(4);
  add(6);
  const before = ledger();
  const input = request(facts);
  const result = store.amendExtractedScene(input)!;
  assert.equal(result.version, before.version + 1);
  assert.equal(result.lastMessageId, "m6");
  assert.equal(result.stageEntryId, before.stageEntryId);
  assert.deepEqual(result.state, snapshot(6).snapshot);
  assert.equal(result.sectionMeta.lastUpdatedSeq["builtin:time_and_scene"], 2);
  assert.equal(result.sectionMeta.lastUpdatedSeq["builtin:present_and_spatial"], 4);
  assert.equal(result.sectionMeta.lastUpdatedSeq["builtin:goals"], 2);
  assert.deepEqual(result.sectionMeta.updatedKeys, []);
  for (const sequence of [2, 4, 6]) {
    const frame = snapshot(sequence);
    assert.equal(frame.snapshot.timeAndScene.location, "阅览室");
    assert.equal(frame.snapshot.present[0]?.action, sequence === 2 ? "招手" : "");
    assert.equal(frame.snapshot.present[0]?.holding, "图册");
    assert.equal(frame.snapshot.present[0]?.position, "桌边");
    assert.deepEqual(frame.snapshot.goals[0]?.lastStep, { source: "user", sequence: 1, step: "accepted" });
    assert.deepEqual(frame.snapshot.notes, ["带着图册"]);
    assert.deepEqual(frame.snapshot.userLocked, before.state.userLocked);
    assert.deepEqual(frame.snapshot.progression, before.state.progression);
    assert.equal(frame.changeFlags.locationChanged, sequence === 2);
    assert.equal(frame.replyStageId, "opening");
    assert.equal(frame.createdAt, now);
  }
  assert.equal(store.amendExtractedScene(input), null);
  assert.deepEqual(ledger(), result);
  db.prepare("UPDATE messages SET deleted_at=? WHERE sequence>2").run(amendedAt);
  const rolled = store.rollbackToLatestActiveMessage(windowId, dialogueMode, amendedAt);
  assert.equal(rolled.lastMessageId, "m2");
  assert.deepEqual(rolled.state, snapshot(2).snapshot);
});

test("同轮前台地点和换装优先，后续换场与跳时仅清理依赖原现场的字段", t => {
  const { db, store, ledger, add, request, snapshot } = fixture(t);
  add(2, { place: "首站", outfit: "jacket" });
  add(4, { place: "次站", outfit: "shirt" });
  add(6, { resetScene: true });
  db.exec(`UPDATE message_scene_snapshots SET snapshot_json=json_set(snapshot_json, '$.futureField', '原始资料'),
    change_flags_json=json_set(change_flags_json, '$.annotation', '已完成')`);
  store.amendExtractedScene(request({ ...facts, roleAttire: { baseOutfitId: "untrusted" } }));
  const first = snapshot(2);
  assert.equal(first.snapshot.timeAndScene.location, "首站");
  assert.equal(first.snapshot.timeAndScene.subLocation, "入口");
  assert.equal(first.snapshot.timeAndScene.backgroundCategory, "indoor");
  assert.equal(first.snapshot.roleAttire?.baseOutfitId, "jacket");
  assert.equal(first.changeFlags.outfitChanged, true);
  assert.equal(first.changeFlags.lightingChanged, true);
  const next = snapshot(4).snapshot;
  assert.equal(next.timeAndScene.location, "次站");
  assert.equal(next.roleAttire?.baseOutfitId, "shirt");
  assert.equal(next.timeAndScene.weather, "晴");
  assert.equal(next.timeAndScene.lightingAndEnv, "");
  assert.equal(next.timeAndScene.fixedAppearance, "");
  assert.equal(next.present[0]?.position, "");
  assert.equal(next.spatialRelations, "");
  assert.equal(next.present[0]?.holding, "图册");
  assert.equal(ledger().state.timeAndScene.storyTime, "");
  assert.equal(ledger().state.timeAndScene.weather, "");
  assert.deepEqual(ledger().state.goals, first.snapshot.goals);
  assert.equal(ledger().sectionMeta.lastUpdatedSeq["builtin:time_and_scene"], 6);
  assert.ok(ledger().sectionMeta.updatedKeys.includes("builtin:time_and_scene"));
  assert.ok(!ledger().sectionMeta.updatedKeys.includes("builtin:goals"));
  const saved = db.prepare(`SELECT json_extract(snapshot_json, '$.previousAttire.baseOutfitId') AS attire,
    json_extract(snapshot_json, '$.futureField') AS extra, json_extract(change_flags_json, '$.annotation') AS annotation
    FROM message_scene_snapshots WHERE message_id = 'm2'`).get();
  assert.deepEqual(saved, { attire: "coat", extra: "原始资料", annotation: "已完成" });
});

test("后继只覆盖同一人物的站位时，持物与其他人的独立变化仍向后传播", t => {
  const { store, ledger, add, request, snapshot } = fixture(t);
  add(2, { patch: { upsertPresent: [{ name: "角色", kind: "role", position: "走廊" }] } });
  add(4, { patch: { upsertPresent: [{ name: "角色", kind: "role", position: "门口" }] } });
  add(6);
  store.amendExtractedScene(request({
    upsertPresent: [
      { name: "角色", kind: "role", position: "桌边", holding: "钥匙", action: "低头" },
      { name: "来客", kind: "protagonist", holding: "门票" },
    ],
  }));
  assert.equal(snapshot(2).snapshot.present[0]?.position, "桌边");
  assert.deepEqual(ledger().state.present.map(person => [person.name, person.position, person.action, person.holding]),
    [["角色", "门口", "", "钥匙"], ["来客", "", "", "门票"]]);
  assert.equal(ledger().sectionMeta.lastUpdatedSeq["builtin:present_and_spatial"], 4);
});

test("前台重申原地点也优先于迟到的新地点，同日天气和手持物仍可延续", t => {
  const { store, ledger, add, request } = fixture(t);
  const base = ledger();
  base.state.timeAndScene.location = "展厅";
  base.state.timeAndScene.subLocation = "入口";
  store.saveWindowState({ windowId, state: base.state, now });
  add(2);
  add(4, { place: "展厅" });
  store.amendExtractedScene(request(facts));
  const current = ledger().state;
  assert.equal(current.timeAndScene.location, "展厅");
  assert.equal(current.timeAndScene.fixedAppearance, "");
  assert.equal(current.timeAndScene.weather, "晴");
  assert.equal(current.present[0]?.holding, "图册");
  assert.equal(current.present[0]?.position, "");
});

test("已补写的前一轮成为队列下一项的目标依据，完成标志只在实际完成轮产生", t => {
  const { store, ledger, chain, add, request, snapshot } = fixture(t);
  add(2);
  add(4, { user: completion });
  store.amendExtractedScene(request(facts));
  const patch: SceneLedgerPatch = {
    upsertGoals: [{ title: "核对清单", step: "done", status: "completed", basis: completion, progress: completion }],
  };
  const options = { chain: chain.slice(1) };
  const version = ledger().version;
  assert.equal(store.amendExtractedScene(request(patch, options))?.version, version);
  assert.equal(store.hasInvalidPatch(windowId, "m4"), true);
  assert.equal(snapshot(4).snapshot.goals[0]?.status, "active");
  const completed = store.amendExtractedScene(request(patch, {
    ...options, goalEvidence: { checkProgress: false, lines: [{ source: "user", sequence: 3, text: completion }] },
  }))!;
  assert.equal(store.hasInvalidPatch(windowId, "m4"), false);
  assert.deepEqual(completed.state.goals[0]?.lastStep, { step: "done", source: "user", sequence: 3 });
  assert.equal(completed.sectionMeta.lastUpdatedSeq["builtin:goals"], 4);
  assert.deepEqual(completed.sectionMeta.updatedKeys, ["builtin:present_and_spatial", "builtin:goals"]);
  assert.equal(snapshot(2).changeFlags.majorBeat, false);
  assert.equal(snapshot(4).changeFlags.majorBeat, true);
});

test("空结果或全拒只改目标轮的无效标记，不推进版本或污染后续快照", t => {
  const { store, ledger, add, request, snapshot } = fixture(t);
  add(2, { place: "影院" });
  add(4);
  const before = ledger();
  assert.deepEqual(store.amendExtractedScene(request(null, { invalid: true })), before);
  assert.equal(store.hasInvalidPatch(windowId, "m2"), true);
  assert.equal(store.hasInvalidPatch(windowId, "m4"), false);
  assert.deepEqual(snapshot(2).snapshot, before.state);
  assert.deepEqual(store.amendExtractedScene(request(null)), before);
  assert.equal(store.hasInvalidPatch(windowId, "m2"), false);
  assert.deepEqual(ledger(), before);
});

test("只补冻结预设允许的分组，不把其他字段或全量替换带入已有快照", t => {
  const { store, ledger, add, request } = fixture(t);
  add(2, { place: "展馆", patch: { appendNotes: ["原记录"] } });
  const before = ledger();
  const updated = store.amendExtractedScene(request({ ...facts, notes: ["冒充旧记录"], custom: { injected: "非法" } },
    { allowedBuiltinGroups: new Set(["notes"]) }))!;
  assert.deepEqual(updated.state, { ...before.state, notes: ["原记录", "带着图册"] });
  assert.equal(updated.version, before.version + 1);
});

test("手改后即使误传新版本，或链中有破损快照，也不能以旧内容覆盖账本", t => {
  const { db, store, ledger, add, request, snapshot } = fixture(t);
  add(2); add(4);
  const before = ledger();
  db.prepare("UPDATE message_scene_snapshots SET snapshot_json = json_set(snapshot_json, '$.present', 0) WHERE sequence=2").run();
  assert.equal(store.amendExtractedScene(request(facts)), null);
  assert.deepEqual(ledger(), before);
  db.prepare("UPDATE message_scene_snapshots SET snapshot_json = json_set(snapshot_json, '$.present', json('[]')) WHERE sequence=2").run();
  const original = snapshot(2);
  const state = ledger().state;
  state.userLocked.windowRules.push("新增规则");
  state.timeAndScene.location = "用户手改";
  const edited = store.saveWindowState({ windowId, state, expectedVersion: before.version, now: amendedAt });
  assert.equal(store.amendExtractedScene(request(facts)), null);
  assert.deepEqual(ledger(), edited);
  assert.deepEqual(snapshot(2), original);
});

test("版本、阶段、链顺序、锚点或活跃状态不符拒绝整段，外层事务也能回滚补写", t => {
  const { db, store, ledger, add, chain, request, snapshot } = fixture(t);
  add(2); add(4); add(6);
  const before = ledger();
  const original = [2, 4, 6].map(snapshot);
  for (const overrides of [
    { expectedVersion: before.version - 1 }, { stageEntryId: "changed" }, { chain: [] },
    { chain: chain.slice(0, -1) }, { chain: [chain[0]!, chain[2]!] }, { chain: [...chain].reverse() },
    { chain: [{ ...chain[0]!, sequence: 1 }, ...chain.slice(1)] },
  ]) assert.equal(store.amendExtractedScene(request(facts, overrides)), null);
  assert.throws(db.transaction(() => {
    assert.ok(store.amendExtractedScene(request(facts)));
    throw new Error("ABORT_QUEUE_SETTLEMENT");
  }), /ABORT_QUEUE_SETTLEMENT/);
  db.prepare("UPDATE messages SET deleted_at=? WHERE message_id='m4'").run(amendedAt);
  assert.equal(store.amendExtractedScene(request(facts)), null);
  assert.deepEqual(ledger(), before);
  assert.deepEqual([2, 4, 6].map(snapshot), original);
});
