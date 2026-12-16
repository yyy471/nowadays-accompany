import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { AppError } from "../../src/domain/errors.js";
import {
  createEmptyWindowSceneState,
  filterSceneStateForSceneImage,
  formatSceneStateForPrompt,
  isSceneLedgerEmpty,
  sceneLedgerPatchSchema,
  type SceneChangeFlags,
  type WindowSceneState,
} from "../../src/domain/scene-ledger.js";
import { BUSINESS_SCHEMA_VERSION, openBusinessDatabase } from "../../src/storage/core/schema.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { MAX_STAGE_VERIFICATION_ATTEMPTS, StageVerificationStore } from "../../src/storage/conversation/stage-verification-store.js";

const NOW = "2026-12-01T00:00:00.000Z";

function tempDatabase(t: import("node:test").TestContext): {
  root: string;
  dbPath: string;
  db: Database.Database;
  roleId: string;
  windowId: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-scene-ledger-"));
  const dbPath = path.join(root, "business.sqlite");
  const opened = openBusinessDatabase(dbPath);
  const db = opened.db;
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const roleId = randomUUID();
  const windowId = randomUUID();
  db.prepare(
    `INSERT INTO roles
       (role_id, display_name, definition_text, definition_payload_json,
        definition_revision, state_json, state_version, created_at, updated_at)
     VALUES (?, '角色', '设定', '{}', 1, '{}', 0, ?, ?)`,
  ).run(roleId, NOW, NOW);
  db.prepare(
    `INSERT INTO windows (window_id, role_id, kind, source, created_at, updated_at)
     VALUES (?, ?, 'main', 'nowadays', ?, ?)`,
  ).run(windowId, roleId, NOW, NOW);
  return { root, dbPath, db, roleId, windowId };
}

function insertMessage(
  db: Database.Database,
  windowId: string,
  sequence: number,
  status = "completed",
): string {
  const messageId = randomUUID();
  db.prepare(
    `INSERT INTO messages
       (message_id, window_id, sender, content, source_platform, status,
        sequence, created_at, updated_at)
     VALUES (?, ?, 'assistant', ?, 'nowadays', ?, ?, ?, ?)`,
  ).run(messageId, windowId, `回复 ${sequence}`, status, sequence, NOW, NOW);
  return messageId;
}

test("目标出处随窗口和消息快照恢复，普通编辑保留出处，手改进度不沿用或伪造出处", t => {
  const { db, windowId, roleId } = tempDatabase(t);
  const messageId = insertMessage(db, windowId, 1);
  const entry = { title: "问主办方", status: "active" as const, progress: "打算问问" };
  const basis = "我想再问问。";
  new SceneLedgerStore(db, roleId).commitTurnSceneState({
    windowId, dialogueMode: "story", messageId, sequence: 1, now: NOW,
    patches: [sceneLedgerPatchSchema.parse({ upsertGoals: [{ ...entry, step: "intent", basis }] })],
    capturedBlocks: [], enabledSectionKeys: new Set(["builtin:goals"]), invalidScenePatch: false,
    goalEvidence: { lines: [{ source: "self", sequence: 1, text: basis }], checkProgress: false },
  });
  const store = new SceneLedgerStore(db, roleId);
  const loaded = store.getWindowState(windowId, "story").state;
  const stamped = { ...entry, lastStep: { step: "intent", source: "self", sequence: 1 } };
  assert.deepEqual(loaded.goals, [stamped]);
  assert.deepEqual(store.getMessageSnapshot(messageId)?.snapshot.goals, [stamped]);
  const manual = (goals: WindowSceneState["goals"]) =>
    store.saveWindowState({ windowId, state: { ...loaded, goals }, now: NOW }).state.goals;
  assert.deepEqual(manual([entry]), [stamped]);
  const forged = { step: "confirmed", source: "user", sequence: 88 } as const;
  assert.deepEqual(manual([{ ...entry, lastStep: forged }]), [stamped]);
  assert.deepEqual(manual([{ ...entry, progress: "已询问", lastStep: forged }]), [{ ...entry, progress: "已询问" }]);
  assert.deepEqual(store.getMessageSnapshot(messageId)?.snapshot.goals, [stamped]);
});

function stateAt(location: string): WindowSceneState {
  const state = createEmptyWindowSceneState("story");
  state.timeAndScene.location = location;
  return state;
}

const FLAGS: SceneChangeFlags = {
  locationChanged: true,
  charactersChanged: false,
  outfitChanged: false,
  lightingChanged: false,
  majorBeat: false,
  summary: "地点变化",
};

function recordedStageReply(db: Database.Database, roleId: string, windowId: string, sequence: number) {
  const ledger = new SceneLedgerStore(db, roleId);
  const verification = new StageVerificationStore(db, roleId);
  const executionId = randomUUID();
  const anchorMessageId = db.transaction(() => {
    db.prepare(`INSERT INTO executions (execution_id, role_id, window_id, trigger_type, status,
      created_at, updated_at) VALUES (?, ?, ?, 'user_message', 'completed', ?, ?)`
    ).run(executionId, roleId, windowId, NOW, NOW);
    const anchorId = insertMessage(db, windowId, sequence);
    db.prepare("UPDATE messages SET execution_id = ? WHERE message_id = ?").run(executionId, anchorId);
    const record = ledger.commitTurnSceneState({ windowId, dialogueMode: "story", now: NOW,
      messageId: anchorId, sequence, replyStageId: "first", patches: [], capturedBlocks: [],
      enabledSectionKeys: new Set(), invalidScenePatch: false });
    const candidate = { windowId, dialogueMode: "story" as const, fromStageId: "first", cardRevision: 1,
      stageEntryId: record.stageEntryId, anchorMessageId: anchorId, executionId, proposal: null, now: NOW };
    assert.equal(verification.enqueue(candidate), true);
    assert.equal(verification.enqueue({ ...candidate, proposal: { to: "next", evidence: "提名" } }), false);
    return anchorId;
  })();
  return { ledger, verification, anchorMessageId };
}

test("复核落盘与重启去重，新短信更正使旧证据不可提交，回复保留实际落笔阶段", (t) => {
  const { db, dbPath, roleId, windowId } = tempDatabase(t);
  db.prepare("UPDATE roles SET definition_payload_json = ? WHERE role_id = ?").run(JSON.stringify({
    stageCardSet: {
      spec: "nowadays.stage-card-bundle/v1", name: "演练", defaultStageId: "first",
      stages: [
        { stageId: "first", title: "开始", order: 1, profile: "准备演练。",
          transitions: [{ toStageId: "next", trigger: "现场发出指令。" }] },
        { stageId: "next", title: "继续", order: 2, profile: "继续演练。" },
      ],
    },
  }), roleId);
  const { anchorMessageId, ledger, verification } = recordedStageReply(db, roleId, windowId, 1);
  const evidence = verification.readEvidence(windowId);
  assert.equal(verification.beginAttempt(anchorMessageId, evidence.version, ["rule-1"], NOW), true);
  assert.equal(verification.beginAttempt(anchorMessageId, evidence.version, ["rule-1"], NOW), false);
  const resumed = openBusinessDatabase(dbPath).db;
  const candidate = (() => {
    try {
      const recovered = new StageVerificationStore(resumed, roleId);
      recovered.recoverInterrupted();
      assert.equal(recovered.listPending()[0]?.status, "retry");
      assert.equal(recovered.beginAttempt(anchorMessageId, evidence.version, ["rule-1"], NOW), true);
      return recovered.get(anchorMessageId)!;
    } finally {
      resumed.close();
    }
  })();
  assert.equal(candidate.attemptCount, 2);
  const apply = { windowId, dialogueMode: "story" as const, anchorMessageId, fromStageId: "first",
    toStageId: "next", now: NOW, candidate, evidence, ruleId: "rule-1", evidenceMessageIds: [anchorMessageId],
    expectedVersion: ledger.getWindowState(windowId, "story").version };

  const correction = randomUUID();
  db.prepare(`INSERT INTO messages (message_id, window_id, sender, content, source_platform, status,
    sequence, channel, created_at, updated_at) VALUES (?, ?, 'user', '刚才并未交付', 'nowadays', 'pending',
    2, 'phone', ?, ?)`
  ).run(correction, windowId, NOW, NOW);
  const nextEvidence = verification.readEvidence(windowId);
  assert.equal(nextEvidence.latestUserSequence, 2);
  assert.equal(ledger.applyStageProgression(apply).reason, "EVIDENCE_CHANGED");
  db.prepare("UPDATE messages SET claimed_by_execution_id = ? WHERE message_id = ?")
    .run(candidate.executionId, correction);
  assert.deepEqual(verification.readEvidence(windowId), nextEvidence);
  assert.equal(verification.beginAttempt(anchorMessageId, nextEvidence.version, ["rule-1"], NOW), true);
  assert.equal(verification.get(anchorMessageId)?.attemptCount, 1);
  const rechecked = { ...apply, candidate: verification.get(anchorMessageId)!, evidence: nextEvidence };
  assert.equal(ledger.applyStageProgression({ ...rechecked, evidenceMessageIds: [correction] }).reason, "EVIDENCE_INVALID");
  const applied = ledger.applyStageProgression(rechecked);
  assert.equal(applied.applied, true);
  assert.equal(applied.record?.stageEnteredAfterSequence, 1);
  assert.equal(verification.get(anchorMessageId)?.status, "applied");
  assert.equal(ledger.getMessageSnapshot(anchorMessageId)?.replyStageId, "first");
  assert.equal(ledger.getMessageSnapshot(anchorMessageId)?.snapshot.progression?.currentStageId, "next");

  // 等待复核超时后按旧卡起笔的回复可以在升阶段之后提交。
  const lateReply = insertMessage(db, windowId, 3);
  ledger.commitTurnSceneState({ windowId, dialogueMode: "story", sequence: 3, messageId: lateReply,
    replyStageId: "first", patches: [], capturedBlocks: [], enabledSectionKeys: new Set(), invalidScenePatch: false, now: NOW });
  const snapshot = ledger.getMessageSnapshot(lateReply)!;
  assert.equal(snapshot.replyStageId, "first");
  assert.equal(snapshot.snapshot.progression?.currentStageId, "next");
});

test("复核技术失败重试有界，锁定、重新入阶段、撤回和换卡清除旧候选", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const first = recordedStageReply(db, roleId, windowId, 1);
  const evidence = first.verification.readEvidence(windowId);
  for (let attempt = 0; attempt < MAX_STAGE_VERIFICATION_ATTEMPTS; attempt += 1) {
    assert.equal(first.verification.beginAttempt(first.anchorMessageId, evidence.version, ["rule"], NOW), true);
    first.verification.finishAttempt(first.anchorMessageId, evidence.version, "retry", NOW);
  }
  assert.equal(first.verification.beginAttempt(first.anchorMessageId, evidence.version, ["rule"], NOW), false);
  const locked = first.ledger.setWindowStage({ windowId, dialogueMode: "story", currentStageId: "first", stageLocked: true, now: NOW });
  assert.equal(first.verification.get(first.anchorMessageId)?.status, "invalidated");
  const other = first.ledger.setWindowStage({ windowId, dialogueMode: "story", currentStageId: "other", now: NOW });
  const reentry = first.ledger.setWindowStage({ windowId, dialogueMode: "story", currentStageId: "first", stageLocked: false, now: NOW });
  assert.notEqual(reentry.stageEntryId, locked.stageEntryId);
  assert.notEqual(reentry.stageEntryId, other.stageEntryId);
  assert.equal(reentry.stageEnteredAfterSequence, 1);

  const removed = recordedStageReply(db, roleId, windowId, 2);
  db.prepare("UPDATE messages SET status = 'regenerating' WHERE message_id = ?").run(removed.anchorMessageId);
  assert.equal(removed.verification.get(removed.anchorMessageId)?.status, "invalidated");
  const withdrawn = recordedStageReply(db, roleId, windowId, 3);
  db.prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?").run(NOW, withdrawn.anchorMessageId);
  assert.equal(withdrawn.verification.get(withdrawn.anchorMessageId)?.status, "invalidated");
  const replaced = recordedStageReply(db, roleId, windowId, 4);
  db.prepare("UPDATE roles SET definition_revision = 2 WHERE role_id = ?").run(roleId);
  assert.equal(replaced.verification.get(replaced.anchorMessageId)?.status, "invalidated");
  assert.notEqual(first.ledger.getWindowState(windowId, "story").stageEntryId, reentry.stageEntryId);
});

test("无记录时返回空状态与版本 0", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const store = new SceneLedgerStore(db, roleId);
  const record = store.getWindowState(windowId, "story");
  assert.equal(record.version, 0);
  assert.equal(record.lastMessageId, null);
  assert.equal(record.updatedAt, null);
  assert.equal(record.state.timeAndScene.clockMode, "story");
  assert.equal(isSceneLedgerEmpty(record.state), true);
});

test("保存账本递增版本，乐观锁冲突返回 409", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const store = new SceneLedgerStore(db, roleId);

  const first = store.saveWindowState({
    windowId,
    state: stateAt("书房"),
    lastMessageId: "m1",
    expectedVersion: 0,
    now: NOW,
  });
  assert.equal(first.version, 1);
  assert.equal(first.lastMessageId, "m1");

  assert.throws(
    () =>
      store.saveWindowState({
        windowId,
        state: stateAt("庭院"),
        expectedVersion: 0,
        now: NOW,
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "SCENE_STATE_VERSION_CONFLICT");
      return true;
    },
  );
  // 冲突写入没有落库，版本仍是 1。
  assert.equal(store.getWindowState(windowId, "story").version, 1);

  // 不传 lastMessageId 时保留既有锚点。
  const second = store.saveWindowState({
    windowId,
    state: stateAt("庭院"),
    expectedVersion: 1,
    now: NOW,
  });
  assert.equal(second.version, 2);
  assert.equal(second.lastMessageId, "m1");
});

test("同轮的目标更新不受补丁拆分影响，完成节点和快照一致", (t) => {
  const run = (patches: unknown[], completedAtStart: number) => {
    const { db, roleId, windowId } = tempDatabase(t);
    const store = new SceneLedgerStore(db, roleId);
    const commit = (sequence: number, raw: unknown[]) => store.commitTurnSceneState({
      windowId, dialogueMode: "story", sequence, now: NOW, messageId: insertMessage(db, windowId, sequence),
      patches: raw.map(value => sceneLedgerPatchSchema.parse(value)), capturedBlocks: [],
      enabledSectionKeys: new Set(["builtin:goals"]), invalidScenePatch: false,
    });
    commit(1, [{ goals: Array.from({ length: 20 }, (_, i) => ({
      title: `事项${i + 1}`, status: i + 1 === completedAtStart ? "completed" : "active",
    })) }]);
    const saved = commit(2, patches);
    const snapshot = store.getMessageSnapshot(saved.lastMessageId!);
    assert.ok(snapshot?.changeFlags.majorBeat);
    assert.deepEqual(snapshot.snapshot.goals, store.getWindowState(windowId, "story").state.goals);
    return snapshot.snapshot.goals;
  };
  const done = { title: "事项1", status: "completed", progress: "已交付" };
  const extra = { title: "新增" };
  const whole = run([{ upsertGoals: [done, extra] }], 5);
  assert.deepEqual(whole[0], done);
  assert.ok(!whole.some(goal => goal.title === "事项5"));
  assert.deepEqual(run([{ upsertGoals: [done] }, { upsertGoals: [extra] }], 5), whole);
  // 先新增、后完成时，也不能提前挤掉本轮要更新的进行项目标。
  assert.deepEqual(run([{ upsertGoals: [extra] }, { upsertGoals: [done] }], 0),
    run([{ upsertGoals: [extra, done] }], 0));
});

test("动作按回合过期，保留当轮镜头、持续动作、尾部抵达补丁之前的站位与重画快照", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const store = new SceneLedgerStore(db, roleId);
  const commit = (sequence: number, raw: unknown[]) => store.commitTurnSceneState({
    windowId, dialogueMode: "story", sequence, now: NOW, messageId: insertMessage(db, windowId, sequence),
    patches: raw.map(value => sceneLedgerPatchSchema.parse(value)), capturedBlocks: [],
    enabledSectionKeys: new Set(["builtin:present_and_spatial", "builtin:time_and_scene"]), invalidScenePatch: false,
  });
  const first = commit(1, [{
    timeAndScene: { location: "铺子", subLocation: "柜台", fixedAppearance: "摆钟" },
    upsertPresent: [
      { name: "甲", kind: "role", action: "抬眼", holding: "钥匙" },
      { name: "乙", kind: "protagonist", action: "牵着狗", actionOngoing: true },
    ],
  }]);
  assert.doesNotMatch(formatSceneStateForPrompt(first.state), /抬眼/);
  assert.match(formatSceneStateForPrompt(first.state), /牵着狗/);
  const second = commit(2, [
    { upsertPresent: [{ name: "甲", position: "栈桥上", action: "摆手" }], spatialRelations: "并肩" },
    { timeAndScene: { fixedAppearance: "防浪堤", lightingAndEnv: "晨光" } },
    { timeAndScene: { location: "码头", subLocation: "北岸", backgroundCategory: "outdoor" } },
  ]);
  assert.equal(second.state.timeAndScene.fixedAppearance, "防浪堤");
  assert.equal(second.state.timeAndScene.lightingAndEnv, "晨光");
  assert.equal(second.state.present[0]?.position, "栈桥上");
  assert.equal(second.state.spatialRelations, "并肩");
  assert.deepEqual(second.state.present.map(entry => entry.action), ["摆手", "牵着狗"]);
  const third = commit(3, []);
  assert.deepEqual(third.state.present.map(entry => entry.action), ["", "牵着狗"]);
  assert.equal(third.state.present[0]?.holding, "钥匙");
  assert.ok(third.sectionMeta.updatedKeys.includes("builtin:present_and_spatial"));
  const snapshot = store.getMessageSnapshot(second.lastMessageId!);
  assert.ok(snapshot?.changeFlags.locationChanged);
  const image = filterSceneStateForSceneImage(snapshot.snapshot, new Set(["present_and_spatial"]));
  assert.equal(image.present[0]?.action, "摆手");
  assert.equal(store.getMessageSnapshot(first.lastMessageId!)?.snapshot.present[0]?.action, "抬眼");
  const fourth = commit(4, [{ upsertPresent: [{ name: "乙", action: "松手" }] }, { appendNotes: ["到站"] }]);
  assert.equal(fourth.state.present[1]?.action, "松手");
  assert.doesNotMatch(formatSceneStateForPrompt(fourth.state), /牵着狗|松手/);
  assert.equal(commit(5, []).state.present[1]?.action, "");
});

test("仅改其他账本字段的旧版编辑器保留持续标记，改动动作本身则不沿用原标记", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const store = new SceneLedgerStore(db, roleId);
  const state = stateAt("码头");
  state.present = [{
    name: "阿澄", kind: "role", action: "撑着伞", actionOngoing: true,
    position: "桥边", holding: "伞", mood: "", subtext: "", appearanceDelta: "",
  }];
  const first = store.saveWindowState({ windowId, state, now: NOW });
  const legacy = { ...first.state.present[0]! };
  delete legacy.actionOngoing;
  const second = store.saveWindowState({
    windowId, state: { ...first.state, notes: ["记得还伞"], present: [legacy] },
    expectedVersion: first.version, now: NOW,
  });
  assert.equal(second.state.present[0]?.actionOngoing, true);
  const third = store.saveWindowState({
    windowId, state: { ...second.state, present: [{ ...legacy, action: "收起伞" }] },
    expectedVersion: second.version, now: NOW,
  });
  assert.equal(third.state.present[0]?.action, "收起伞");
  assert.equal(third.state.present[0]?.actionOngoing, undefined);
});

test("重置账本可保留或清空用户锁定区", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const store = new SceneLedgerStore(db, roleId);
  const state = stateAt("书房");
  state.userLocked = {
    windowRules: ["保持第一人称"],
    protagonistAppearance: "灰色风衣",
  };
  store.saveWindowState({ windowId, state, expectedVersion: 0, now: NOW });

  const preserved = store.resetWindowState({
    windowId,
    dialogueMode: "story",
    preserveUserLocked: true,
    now: NOW,
  });
  assert.equal(preserved.version, 2);
  assert.equal(isSceneLedgerEmpty(preserved.state), true);
  assert.deepEqual(preserved.state.userLocked, state.userLocked);

  const cleared = store.resetWindowState({
    windowId,
    dialogueMode: "story",
    preserveUserLocked: false,
    now: NOW,
  });
  assert.equal(cleared.version, 3);
  assert.deepEqual(cleared.state.userLocked, {
    windowRules: [],
    protagonistAppearance: "",
  });
});

test("消息快照保存读取，末轮软删除后回退上一条并保留用户锁定区", (t) => {
  const { db, roleId, windowId } = tempDatabase(t);
  const store = new SceneLedgerStore(db, roleId);
  const message1 = insertMessage(db, windowId, 1);
  const message2 = insertMessage(db, windowId, 2);

  const snapshot1 = stateAt("书房");
  const snapshot2 = stateAt("庭院");
  store.saveMessageSnapshot({
    messageId: message1,
    windowId,
    sequence: 1,
    snapshot: snapshot1,
    changeFlags: FLAGS,
    now: NOW,
  });
  store.saveMessageSnapshot({
    messageId: message2,
    windowId,
    sequence: 2,
    snapshot: snapshot2,
    changeFlags: { ...FLAGS, summary: "移动到庭院" },
    now: NOW,
  });

  const stored = store.getMessageSnapshot(message1);
  assert.ok(stored);
  assert.equal(stored.windowId, windowId);
  assert.equal(stored.sequence, 1);
  assert.equal(stored.snapshot.timeAndScene.location, "书房");
  assert.deepEqual(stored.changeFlags, FLAGS);
  assert.equal(store.getMessageSnapshot(randomUUID()), null);

  // 当前用户锁定区由用户手动维护，回退不能覆盖。
  const locked = {
    windowRules: ["不要替主角说话"],
    protagonistAppearance: "黑色短发",
  };
  const live = stateAt("庭院");
  live.userLocked = locked;
  store.saveWindowState({
    windowId,
    state: live,
    lastMessageId: message2,
    expectedVersion: 0,
    now: NOW,
  });

  // 末轮消息被软删除：回退到上一条仍有效的助手消息快照。
  db.prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?").run(
    NOW,
    message2,
  );
  const rolledBack = store.rollbackToLatestActiveMessage(windowId, "story", NOW);
  assert.equal(rolledBack.state.timeAndScene.location, "书房");
  assert.deepEqual(rolledBack.state.userLocked, locked);
  assert.equal(rolledBack.version, 2);
  // 锚点指向实际回退到的上一条有效助手消息，而非固定清空。
  assert.equal(rolledBack.lastMessageId, message1);
  assert.equal(
    store.getWindowState(windowId, "story").lastMessageId,
    message1,
  );

  // 连第一条也被删除：回到空状态，但锁定区仍保留。
  db.prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?").run(
    NOW,
    message1,
  );
  const empty = store.rollbackToLatestActiveMessage(windowId, "story", NOW);
  assert.equal(isSceneLedgerEmpty(empty.state), true);
  assert.deepEqual(empty.state.userLocked, locked);
  assert.equal(empty.version, 3);
  assert.equal(empty.lastMessageId, null);
});

test("V37 业务库升级后补齐场景账本、索引与窗口预设列", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-scene-v38-"));
  const dbPath = path.join(root, "business.sqlite");
  t.after(() =>
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  );

  const roleId = randomUUID();
  const windowId = randomUUID();
  const initial = openBusinessDatabase(dbPath);
  try {
    initial.db
      .prepare(
        `INSERT INTO roles
           (role_id, display_name, definition_text, definition_payload_json,
            definition_revision, state_json, state_version, created_at, updated_at)
         VALUES (?, '角色', '设定', '{}', 1, '{}', 0, ?, ?)`,
      )
      .run(roleId, NOW, NOW);
    initial.db
      .prepare(
        `INSERT INTO windows (window_id, role_id, kind, source, created_at, updated_at)
         VALUES (?, ?, 'main', 'nowadays', ?, ?)`,
      )
      .run(windowId, roleId, NOW, NOW);
  } finally {
    initial.db.close();
  }

  // 回退到 V37 形态，再升级验证两个版本新增列。
  const legacy = new Database(dbPath);
  try {
    legacy.exec(`
      DROP TABLE message_scene_snapshots;
      DROP TABLE window_scene_states;
      ALTER TABLE windows DROP COLUMN scene_ledger_enabled;
      ALTER TABLE windows DROP COLUMN dialogue_preset_json;
      PRAGMA user_version = 37;
    `);
  } finally {
    legacy.close();
  }

  const upgraded = openBusinessDatabase(dbPath);
  try {
    assert.equal(upgraded.schemaVersion, BUSINESS_SCHEMA_VERSION);
    const windowColumns = (
      upgraded.db.pragma(`table_info("windows")`) as Array<{ name: string }>
    ).map((column) => column.name);
    assert.ok(windowColumns.includes("scene_ledger_enabled"));
    assert.ok(windowColumns.includes("dialogue_preset_json"));

    const tables = (
      upgraded.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    assert.ok(tables.includes("window_scene_states"));
    assert.ok(tables.includes("message_scene_snapshots"));

    const indexes = (
      upgraded.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    assert.ok(indexes.includes("idx_window_scene_states_role"));
    assert.ok(indexes.includes("idx_message_scene_snapshots_window_seq"));

    // 既有窗口数据保留，新列默认 NULL。
    const window = upgraded.db
      .prepare(
        "SELECT window_id, scene_ledger_enabled FROM windows WHERE window_id = ?",
      )
      .get(windowId) as
      | { window_id: string; scene_ledger_enabled: number | null }
      | undefined;
    assert.equal(window?.window_id, windowId);
    assert.equal(window?.scene_ledger_enabled, null);
  } finally {
    upgraded.db.close();
  }
});
