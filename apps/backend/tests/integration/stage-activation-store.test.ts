import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openBusinessDatabase } from "../../src/storage/core/schema.js";
import { LatestMessageOperations } from "../../src/storage/conversation/latest-message-operations.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { StageVerificationStore, type StageActivationInput } from "../../src/storage/conversation/stage-verification-store.js";

const now = "2026-12-16T10:00:00.000Z";
const card = {
  spec: "nowadays.stage-card-bundle/v1", name: "接力", defaultStageId: "start",
  stages: [
    { stageId: "start", title: "起点", order: 1, profile: "准备出发。", transitions: [
      { toStageId: "next", trigger: "收到接力棒。" }, { toStageId: "branch", trigger: "改走分支。" },
    ] },
    { stageId: "next", title: "第二站", order: 2, profile: "继续奔跑。",
      transitions: [{ toStageId: "start", trigger: "回到起点。" }] },
    { stageId: "branch", title: "分支", order: 3, profile: "稍作休息。",
      transitions: [{ toStageId: "start", trigger: "休息结束。" }] },
    { stageId: "other", title: "终点", order: 4, profile: "等待结算。" },
  ],
};

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-stage-activation-"));
  const { db } = openBusinessDatabase(path.join(root, "business.sqlite"));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const roleId = randomUUID(), windowId = randomUUID(), otherWindow = randomUUID();
  db.prepare(`INSERT INTO roles (role_id, display_name, definition_text, definition_payload_json,
    definition_revision, state_json, state_version, created_at, updated_at)
    VALUES (?, '队员', '接力', ?, 1, '{}', 0, ?, ?)`).run(roleId, JSON.stringify({ stageCardSet: card }), now, now);
  for (const id of [windowId, otherWindow]) db.prepare(`INSERT INTO windows
    (window_id, role_id, kind, source, created_at, updated_at) VALUES (?, ?, 'custom', 'nowadays', ?, ?)`)
    .run(id, roleId, now, now);
  const ledger = new SceneLedgerStore(db, roleId);
  const store = new StageVerificationStore(db, roleId);
  const latest = () => ledger.getWindowState(windowId, "chat");
  const manual = (currentStageId: string, stageLocked = false) => ledger.setWindowStage({
    windowId, dialogueMode: "chat", currentStageId, stageLocked, lastTransitionMessageId: null, now,
  });
  let sequence = 0;
  function user(window = windowId) {
    const messageId = randomUUID();
    db.prepare(`INSERT INTO messages (message_id, window_id, sender, content, source_platform, status, sequence,
      created_at, updated_at) VALUES (?, ?, 'user', '现在交棒。', 'nowadays', 'received', ?, ?, ?)`)
      .run(messageId, window, ++sequence, now, now);
    return messageId;
  }
  function reply(options: {
    stage?: string; entry?: string; revision?: number; phone?: boolean; interrupted?: boolean; opening?: boolean;
  } = {}) {
    const messageId = randomUUID(), executionId = randomUUID();
    const current = latest();
    const replyStageId = options.stage ?? current.state.progression?.currentStageId ?? "start";
    db.prepare(`INSERT INTO executions (execution_id, role_id, window_id, trigger_type, status,
      created_at, updated_at) VALUES (?, ?, ?, 'user_message', 'completed', ?, ?)`)
      .run(executionId, roleId, windowId, now, now);
    db.prepare(`INSERT INTO messages (message_id, window_id, sender, channel, content, source_platform, status,
      sequence, execution_id, created_at, updated_at, is_opening) VALUES (?, ?, 'assistant', ?, '好。', 'nowadays', ?, ?, ?, ?, ?, ?)`)
      .run(messageId, windowId, options.phone ? "phone" : "scene", options.interrupted ? "interrupted" : "completed",
        ++sequence, executionId, now, now, Number(!!options.opening));
    const info = { windowId, messageId, sequence, replyStageId, now, replyStageEntryId: options.entry ?? current.stageEntryId,
      replyCardRevision: options.revision ?? 1 };
    if (options.phone || options.interrupted || options.opening) {
      ledger.saveMessageSnapshot({ ...info, snapshot: current.state, replyStageOnly: true });
    } else {
      ledger.commitTurnSceneState({ ...info, dialogueMode: "chat", patches: [], capturedBlocks: [],
        enabledSectionKeys: new Set(), invalidScenePatch: false });
    }
    return { messageId, executionId, sequence };
  }
  function begin(anchor: ReturnType<typeof reply>, ids: string[], fromStageId = "start", toStageId = "next"): StageActivationInput {
    const state = latest();
    const identity = {
      anchorMessageId: anchor.messageId, windowId, dialogueMode: "chat" as const, executionId: anchor.executionId,
      fromStageId, cardRevision: 1, stageEntryId: state.stageEntryId, proposal: null,
    };
    assert.ok(store.enqueue({ ...identity, now }));
    const evidence = store.readEvidence(windowId);
    assert.ok(store.beginAttempt(anchor.messageId, evidence.version, ["rule-1", "rule-2", "rule-99", "rule-01"], now));
    return { ...identity, toStageId, expectedVersion: state.version, candidate: store.get(anchor.messageId)!,
      evidence, ruleId: "rule-1", evidenceMessageIds: ids, now };
  }
  const remove = (id: string) => db.prepare("UPDATE messages SET deleted_at=? WHERE message_id=?").run(now, id);
  const rollback = () => ledger.rollbackToLatestActiveMessage(windowId, "chat", now, "start");
  return { db, roleId, windowId, otherWindow, ledger, store, latest, manual, user, reply, begin, remove, rollback };
}

test("写入以当前真实卡和规则序号为准，无卡、伪造规则、错误分支和伪造来源均不换段", t => {
  const f = fixture(t);
  const user = f.user();
  const anchor = f.reply();
  const attempt = f.begin(anchor, [user]);
  const apply = (change: Partial<StageActivationInput>) => f.ledger.applyStageProgression({ ...attempt, ...change });
  for (const change of [
    { ruleId: "rule-01" }, { ruleId: "rule-99" }, { ruleId: "rule-2" }, { toStageId: "branch" },
    { toStageId: "other" }, { toStageId: "missing" }, { fromStageId: "branch" },
    { candidate: { ...attempt.candidate, executionId: randomUUID() } },
    { candidate: { ...attempt.candidate, attemptCount: 2 } },
    { candidate: { ...attempt.candidate, anchorMessageId: randomUUID() } },
  ]) assert.equal(apply(change).applied, false);
  const replace = f.db.prepare("UPDATE roles SET definition_payload_json=? WHERE role_id=?");
  replace.run("{}", f.roleId);
  assert.equal(apply({}).reason, "CARD_UNAVAILABLE");
  replace.run(JSON.stringify({ stageCardSet: card }), f.roleId);
  assert.equal(f.latest().version, attempt.expectedVersion);
  assert.equal(f.store.get(anchor.messageId)?.status, "running");
  assert.equal(apply({ ruleId: "rule-2", toStageId: "branch" }).applied, true);
  assert.equal(f.latest().state.progression?.currentStageId, "branch");
  assert.equal(apply({}).applied, false);
});

test("只接受本窗有效证据，锚后新来信保留给下一轮，回到同名阶段不能只靠旧证据", t => {
  const f = fixture(t);
  const foreign = f.user(f.otherWindow);
  const deleted = f.user();
  f.remove(deleted);
  const opening = f.reply({ opening: true });
  const original = f.user();
  const anchor = f.reply();
  const following = f.user();
  const attempt = f.begin(anchor, [original]);
  for (const ids of [[], [original, original], [foreign], [deleted], [opening.messageId], [randomUUID()],
    [following], [original, following]]) {
    assert.equal(f.ledger.applyStageProgression({ ...attempt, evidenceMessageIds: ids }).reason, "EVIDENCE_INVALID");
  }
  assert.equal(f.ledger.applyStageProgression(attempt).record?.stageEnteredAfterSequence, anchor.sequence);
  const next = f.begin(f.reply(), [following], "next", "start");
  assert.equal(f.ledger.applyStageProgression({ ...next, evidenceMessageIds: [original] }).reason, "EVIDENCE_INVALID");
  assert.ok(f.ledger.applyStageProgression(next).applied);
  const again = f.begin(f.reply(), [original, following]);
  assert.equal(f.ledger.applyStageProgression(again).reason, "EVIDENCE_INVALID");
});

test("锚和落笔阶段、卡修订、入阶段记录必须一致，旧尝试与手动保存后的旧版本不能落库", t => {
  const f = fixture(t);
  const user = f.user();
  for (const options of [{ stage: "next" }, { revision: 2 }, { entry: "other-entry" }]) {
    assert.equal(f.ledger.applyStageProgression(f.begin(f.reply(options), [user])).reason, "ANCHOR_MISSING");
  }
  const anchor = f.reply();
  const attempt = f.begin(anchor, [user]);
  f.store.finishAttempt(anchor.messageId, attempt.evidence.version, "retry", now);
  assert.ok(f.store.beginAttempt(anchor.messageId, attempt.evidence.version, ["rule-1"], now));
  assert.equal(f.ledger.applyStageProgression(attempt).reason, "CANDIDATE_INACTIVE");
  const fresh = { ...attempt, candidate: f.store.get(anchor.messageId)! };
  const current = f.latest();
  current.state.notes = ["手动修订"];
  f.ledger.saveWindowState({ windowId: f.windowId, state: current.state, expectedVersion: current.version, now });
  assert.equal(f.ledger.applyStageProgression(fresh).reason, "WINDOW_VERSION_CHANGED");
  const locked = f.manual("start", true);
  assert.equal(f.ledger.applyStageProgression({ ...fresh, expectedVersion: locked.version }).reason, "STAGE_LOCKED");
  const unlocked = f.manual("start", false);
  assert.notEqual(locked.stageEntryId, unlocked.stageEntryId);
  assert.equal(f.ledger.applyStageProgression({ ...fresh, expectedVersion: unlocked.version }).reason, "STAGE_ENTRY_CHANGED");
  assert.deepEqual(f.latest().state.notes, ["手动修订"]);
});

test("现场和短信各自承接一次，旧卡、旧进入记录和中断不消耗，回撤恢复对应渠道", t => {
  const f = fixture(t);
  const user = f.user();
  const anchor = f.reply();
  const attempt = f.begin(anchor, [user]);
  assert.ok(f.ledger.applyStageProgression(attempt).applied);
  const pending = () => (["scene", "phone"] as const)
    .map(channel => f.ledger.awaitingStageReply(f.windowId, anchor.messageId, "next", channel));
  assert.deepEqual(pending(), [true, true]);
  f.reply({ phone: true, stage: "start" });
  f.reply({ stage: "start" });
  f.reply({ entry: "different-entry" });
  f.reply({ revision: 2 });
  const noReceipt = f.reply();
  f.db.prepare(`UPDATE message_scene_snapshots SET snapshot_json = json_remove(snapshot_json,
    '$.replyCardRevision', '$.replyStageEntryId') WHERE message_id = ?`).run(noReceipt.messageId);
  f.reply({ interrupted: true });
  assert.deepEqual(pending(), [true, true]);
  f.reply({ phone: true });
  assert.deepEqual(pending(), [true, false]);
  const scene = f.reply();
  assert.deepEqual(pending(), [false, false]);
  f.remove(scene.messageId);
  f.rollback();
  assert.deepEqual(pending(), [true, false]);
  f.manual("next");
  assert.deepEqual(pending(), [false, false]);
  f.manual("start");
  f.manual("next");
  assert.deepEqual(pending(), [false, false]);
});

test("重答撤回自动生效锚，恢复实际手选阶段并允许重用原来信，旧快照不能复活手动锁", t => {
  const f = fixture(t);
  const prior = f.user();
  f.manual("start", true);
  f.reply();
  const branch = f.manual("branch", false);
  const original = f.user();
  const anchor = f.reply();
  assert.ok(f.ledger.applyStageProgression(f.begin(anchor, [original], "branch", "start")).applied);
  f.db.prepare("UPDATE messages SET status='regenerating' WHERE message_id=?").run(anchor.messageId);
  const restored = f.rollback();
  assert.equal(restored.state.progression?.currentStageId, "branch");
  assert.equal(!!restored.state.progression?.stageLocked, false);
  assert.notEqual(restored.stageEntryId, branch.stageEntryId);
  assert.equal(restored.stageEnteredAfterSequence, branch.stageEnteredAfterSequence);
  const retry = f.begin(f.reply(), [original], "branch", "start");
  assert.equal(f.ledger.applyStageProgression({ ...retry, evidenceMessageIds: [prior] }).reason, "EVIDENCE_INVALID");
  assert.ok(f.ledger.applyStageProgression(retry).applied);
  f.manual("other", true);
  const phone = f.reply({ phone: true });
  f.remove(phone.messageId);
  assert.deepEqual(f.rollback().state.progression, { currentStageId: "other", stageLocked: true, lastTransitionMessageId: null });
});

test("连续换段再重答，找回前一个生效锚并沿用两条渠道各自的承接记录", t => {
  for (const consumed of ["none", "scene", "phone"]) {
    const f = fixture(t);
    const first = f.user(), a = f.reply();
    assert.ok(f.ledger.applyStageProgression(f.begin(a, [first])).applied);
    const before = f.latest();
    if (consumed !== "none") f.reply({ phone: consumed === "phone" });
    const second = f.user(), b = f.reply();
    assert.ok(f.ledger.applyStageProgression(f.begin(b, [second], "next", "start")).applied);
    f.db.prepare("UPDATE messages SET status='regenerating' WHERE message_id=?").run(b.messageId);
    const restored = f.rollback();
    assert.deepEqual(restored.state.progression, before.state.progression);
    assert.equal(restored.stageEntryId, before.stageEntryId);
    for (const channel of ["scene", "phone"] as const) {
      assert.equal(f.ledger.awaitingStageReply(f.windowId, a.messageId, "next", channel), consumed !== channel);
    }
  }
});

test("回撤两个生效锚后回到手选分支，上一个锚无效时不得找回其进入记录", t => {
  for (const missing of [false, true]) {
    const f = fixture(t);
    f.manual("branch");
    const first = f.user(), a = f.reply();
    assert.ok(f.ledger.applyStageProgression(f.begin(a, [first], "branch", "start")).applied);
    const originalEntry = f.latest().stageEntryId;
    const second = f.user(), b = f.reply();
    assert.ok(f.ledger.applyStageProgression(f.begin(b, [second])).applied);
    if (missing) f.remove(a.messageId);
    f.remove(b.messageId);
    const previous = f.rollback();
    assert.equal(previous.state.progression?.currentStageId, "start");
    if (missing) {
      assert.notEqual(previous.stageEntryId, originalEntry);
      assert.equal(previous.state.progression?.lastTransitionMessageId, null);
    } else {
      assert.equal(previous.stageEntryId, originalEntry);
      f.remove(second);
      f.remove(a.messageId);
      assert.equal(f.rollback().state.progression?.currentStageId, "branch");
    }
  }
});

test("生效写入中途失败整体回滚，换卡后相同阶段名不再承接旧版本的凭据", t => {
  const f = fixture(t);
  const user = f.user();
  const anchor = f.reply();
  const input = f.begin(anchor, [user]);
  const before = f.latest();
  f.db.exec(`CREATE TRIGGER fail_settlement BEFORE UPDATE OF status ON stage_verification_candidates
    WHEN NEW.status='applied' BEGIN SELECT RAISE(ABORT, 'ACTIVATION_WRITE_FAILED'); END`);
  assert.throws(() => f.ledger.applyStageProgression(input), /ACTIVATION_WRITE_FAILED/);
  assert.deepEqual(f.latest(), before);
  assert.equal(f.ledger.getMessageSnapshot(anchor.messageId)?.snapshot.progression, undefined);
  assert.equal(f.store.get(anchor.messageId)?.status, "running");
  f.db.exec("DROP TRIGGER fail_settlement");
  assert.ok(f.ledger.applyStageProgression(input).applied);
  f.db.prepare("UPDATE roles SET definition_revision = 2 WHERE role_id = ?").run(f.roleId);
  assert.equal(f.ledger.awaitingStageReply(f.windowId, anchor.messageId, "next"), false);
  f.remove(anchor.messageId);
  assert.equal(f.rollback().stageEnteredAfterSequence, anchor.sequence);
});

function regeneration(t: TestContext) {
  const f = fixture(t);
  const user = f.user();
  const anchor = f.reply();
  const { db, roleId, windowId } = f;
  db.prepare("UPDATE messages SET execution_id=?, processed_by_execution_id=? WHERE message_id=?")
    .run(anchor.executionId, anchor.executionId, user);
  assert.ok(f.ledger.applyStageProgression(f.begin(anchor, [user])).applied);
  const start = () => {
    const operations = new LatestMessageOperations(db, roleId);
    operations.prepareRegenerateLatestRound({ windowId, messageId: anchor.messageId, onMutated: f.rollback, now });
    assert.equal(f.latest().state.progression?.currentStageId, "start");
    assert.ok(operations.markRegenerationStarted(windowId, anchor.executionId, now));
    const attempted = randomUUID();
    db.prepare(`INSERT INTO executions (execution_id, role_id, window_id, trigger_type, status, created_at, updated_at)
      VALUES (?, ?, ?, 'user_message', 'failed', ?, ?)`).run(attempted, roleId, windowId, now, now);
    db.prepare("UPDATE messages SET execution_id=?, claimed_by_execution_id=? WHERE message_id=?").run(attempted, attempted, user);
    return attempted;
  };
  const recover = () => new LatestMessageOperations(db, roleId).reconcilePendingRegenerations({ windowId, now });
  return { ...f, start, recover, anchor, user };
}

test("重答未交付就失败，终态恢复原生效锚和首次承接，再次重答和恢复均幂等", t => {
  const f = regeneration(t);
  for (let i = 0; i < 2; i++) {
    const original = f.latest();
    f.start();
    assert.equal(f.recover(), 1);
    const restored = f.latest();
    assert.deepEqual(restored.state, original.state);
    assert.equal(restored.lastMessageId, f.anchor.messageId);
    assert.equal(restored.stageEnteredAfterSequence, f.anchor.sequence);
    assert.ok(f.ledger.awaitingStageReply(f.windowId, f.anchor.messageId, "next"));
    assert.deepEqual(f.store.appliedSceneSources(f.windowId, f.anchor.messageId, 1), [f.user]);
    assert.equal(f.recover(), 0);
    assert.deepEqual(f.latest(), restored);
  }
});

test("重答期间已有半句、修改原证、手动改锁或修订卡时，失败不得重新激活原锚", t => {
  for (const change of ["partial", "edit", "manual", "revision"]) {
    const f = regeneration(t);
    const attempted = f.start();
    if (change === "partial") {
      f.db.prepare(`INSERT INTO messages (message_id, window_id, sender, content, source_platform, status, sequence,
        execution_id, created_at, updated_at) VALUES (?, ?, 'assistant', '已经说出半句', 'nowadays', 'generating', ?, ?, ?, ?)`)
        .run(randomUUID(), f.windowId, f.anchor.sequence + 1, attempted, now, now);
    } else if (change === "edit") {
      f.db.prepare("UPDATE messages SET content='没有交棒。' WHERE message_id=?").run(f.user);
    } else if (change === "manual") {
      f.manual("branch", true);
    } else {
      f.db.prepare("UPDATE roles SET definition_revision = 2 WHERE role_id = ?").run(f.roleId);
    }
    const current = f.latest();
    assert.equal(f.recover(), 1);
    assert.deepEqual(f.latest(), current, change);
    assert.equal(f.ledger.awaitingStageReply(f.windowId, f.anchor.messageId, "next"), false);
  }
});
