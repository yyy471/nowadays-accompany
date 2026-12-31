import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { LearnedPreferenceService } from "../../src/application/memory/learned-preference-service.js";
import {
  captureRoleTransfer, readRoleTransferPackage, resolveRoleTransferBindings, roleTransferTimelineFingerprint,
  roleTransferWithAncestors, stageRoleTransfer, writeRoleTransferPackage,
} from "../../src/application/transfer/role-transfer-package.js";
import { rolePaths, type BackendConfig } from "../../src/infra/backend-paths.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { LatestMessageOperations } from "../../src/storage/conversation/latest-message-operations.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { LearnedPreferenceStore } from "../../src/storage/memory/learned-preference-store.js";

function installation(appRoot: string): BackendConfig {
  const dataRoot = path.join(appRoot, "data");
  return { appRoot, dataRoot, appDatabasePath: path.join(dataRoot, "app.sqlite"),
    host: "127.0.0.1", port: 0, watchStdin: false, presetAssetsDir: path.join(appRoot, "assets") };
}

function sample(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "everyday-transfer-"));
  const from = installation(path.join(root, "source"));
  const to = installation(path.join(root, "target"));
  const roleId = randomUUID();
  const storage = new RoleStorage(rolePaths(from.dataRoot, roleId));
  t.after(() => { storage.close(); rmSync(root, { recursive: true, force: true }); });
  const { business } = storage;
  const { db } = business;
  const { window: { windowId } } = business.createRoleRecord({
    roleId, displayName: "木匠", definitionText: "", definitionPayload: {}, initialState: {},
  });
  const conversation = new ConversationStore(db, roleId, "UTC");
  const edit = new LatestMessageOperations(db, roleId, "UTC");
  const at = (minute: number) => new Date(Date.UTC(2026, 6, 9, 14, minute)).toISOString();
  function turn(content: string, minute: number) {
    const now = at(minute);
    const { message } = business.submitMessage(roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "desktop" }, now);
    const { execution: { executionId } } = conversation.beginExecution({ windowId, now })!;
    conversation.commitConversation({ executionId, content: "展架上还有一套。", statePatch: {}, now });
    return message.messageId;
  }
  return { roleId, db, root, from, to, turn, at, edit };
}

test("已回复的末轮原话修改后，偏好候选和依据可随角色包往返，过期依赖不能冒充当前版本", t => {
  const { roleId, db, root, from, to, turn, at, edit } = sample(t);
  const messageId = turn("我喜欢竹制书签。", 1);
  const description = "我喜欢木刻书签。";
  edit.editLatestUserMessage({ messageId, content: description, now: at(2) });
  turn("这套是几张？", 3);
  const proof = db.prepare("SELECT evidence_id id, source_revision revision FROM experience_references WHERE source_id=? AND status='completed'")
    .get(messageId) as { id: string; revision: number };
  assert.equal(proof.revision, 2);
  const preference = new LearnedPreferenceService(db, roleId).propose({
    subjectId: "player", canonicalKey: "文具:木刻书签", description, confidence: 0.8, sourceEvidenceIds: [proof.id],
  }, at(4));
  assert.equal(preference?.status, "candidate");

  const file = path.join(root, "role.json");
  const pkg = captureRoleTransfer(from, roleId);
  writeRoleTransferPackage(file, pkg);
  const incoming = readRoleTransferPackage(file);
  const paths = rolePaths(to.dataRoot, roleId);
  stageRoleTransfer(paths, incoming, resolveRoleTransferBindings(to, incoming));
  const restored = RoleStorage.openExisting(paths);
  try {
    const target = restored.business.db;
    assert.deepEqual(new LearnedPreferenceStore(target, roleId).get(preference.preferenceId), preference);
    const dependency = target.prepare(`SELECT d.dependency_revision, r.source_revision, r.source_id, m.content
      FROM projection_dependencies d JOIN experience_references r ON d.dependency_id=r.evidence_id
      JOIN messages m ON r.source_id=m.message_id WHERE d.target_kind='preference_version' AND d.dependency_id=?`).get(proof.id);
    assert.deepEqual(dependency, { dependency_revision: 2, source_revision: 2, source_id: messageId, content: description });
  } finally { restored.close(); }
  assert.equal(captureRoleTransfer(to, roleId).timelineFingerprint, pkg.timelineFingerprint);

  // 重算包摘要和时间线，确保拒绝来自原件、依赖的交叉核验。
  function reject(change: (copy: typeof pkg.tables) => void) {
    const altered = structuredClone(pkg);
    change(altered.tables);
    altered.timelineFingerprint = roleTransferTimelineFingerprint(altered);
    const forged = roleTransferWithAncestors(altered, altered.ancestors);
    assert.throws(() => writeRoleTransferPackage(path.join(root, "altered.json"), forged), /ROLE_TRANSFER_INTERACTION_SOURCE_INVALID/u);
  }
  reject(tables => { tables.projection_dependencies[0]!.dependency_revision = 1; });
  reject(tables => { delete tables.evidence_records.find(row => row.evidence_id === proof.id)!.source_revision; });
  reject(tables => { tables.messages.find(row => row.message_id === messageId)!.deleted_at = at(5); });
});

test("初版沿用旧包格式。连改两次还没有派生记录时也保住第三版原件", t => {
  const { roleId, from, to, turn, at, edit } = sample(t);
  const messageId = turn("寄到车站。", 1);
  const initial = captureRoleTransfer(from, roleId);
  assert.equal(initial.version, 1);
  assert.ok(initial.tables.evidence_records.every(row => !Object.hasOwn(row, "source_revision")));
  edit.editLatestUserMessage({ messageId, content: "寄到学校。", now: at(2) });
  edit.editLatestUserMessage({ messageId, content: "改寄到书店。", now: at(3) });
  const revised = captureRoleTransfer(from, roleId);
  assert.equal(revised.tables.projection_dependencies.length, 0);
  const paths = rolePaths(to.dataRoot, roleId);
  stageRoleTransfer(paths, revised, resolveRoleTransferBindings(to, revised));
  const target = RoleStorage.openExisting(paths);
  try {
    assert.equal(target.business.db.prepare("SELECT source_revision FROM experience_references WHERE source_id=? AND status='completed'")
      .pluck().get(messageId), 3);
  } finally { target.close(); }
});
