import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { RoomMemoryRef } from "../../src/domain/room-memory-grant.js";
import { insertAssistantRow } from "../../src/storage/conversation/assistant-message.js";
import { registerMessageEvidence, replaceRevisedEvidence } from "../../src/storage/memory/evidence.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { eligibleRoomMemories, grantedRoomMemories } from "../../src/storage/memory/room-memory-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

function fixture(t: TestContext) {
  const store = new RoleStore(":memory:");
  t.after(() => store.close());
  const { db } = store;
  const roleId = randomUUID();
  const { window: { windowId } } = store.createRoleRecord({ roleId, displayName: "阿晴",
    definitionText: "阿晴", definitionPayload: {}, initialState: {} });
  const ref = (messageId: string) => db.prepare(`SELECT evidence_id AS evidenceId,source_revision AS sourceRevision
    FROM experience_references WHERE source_id=? AND status<>'revoked'`).get(messageId) as RoomMemoryRef;
  function save(content: string, sender: "assistant" | "user" = "user", channel: "phone" | "scene" = "phone") {
    const now = new Date().toISOString();
    const { executionId } = store.createExecution({ roleId, windowId, triggerType: "user_message" });
    const { messageId } = sender === "assistant"
      ? insertAssistantRow(db, { windowId, content, channel, status: "completed", executionId, now })
      : store.submitMessage(roleId, windowId, { content, sourcePlatform: "nowadays", submissionId: randomUUID(), channel }, now).message;
    if (sender === "user") db.prepare("UPDATE messages SET processed_by_execution_id=? WHERE message_id=?").run(executionId, messageId);
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    registerMessageEvidence(db, { roleId, messageIds: [messageId], executionId });
    return { messageId, executionId, now, ref: ref(messageId) };
  }
  const eligible = (refs: readonly RoomMemoryRef[] = []) => eligibleRoomMemories(db, roleId, refs);
  const granted = (refs: readonly RoomMemoryRef[]) => grantedRoomMemories(db, roleId, refs);
  return { db, roleId, windowId, save, ref, eligible, granted };
}

test("选项取最近二十条合格发言，补上更早的有效选择，正式使用仅按授权精确取原文", t => {
  const { db, save, eligible, granted } = fixture(t);
  const first = save("  明天九点出门。\n别忘了伞！  ");
  save("更早的私事");
  const recent = Array.from({ length: 20 }, (_, n) => save("现场约定" + n, "assistant", "scene"));
  save("额".repeat(501));
  assert.deepEqual(eligible().map(m => m.evidenceId), recent.map(m => m.ref.evidenceId).reverse());
  const latest = recent.at(-1)!;
  const selected = [first.ref, first.ref, latest.ref, { evidenceId: randomUUID(), sourceRevision: 1 }];
  assert.equal(eligible(selected).length, 21);
  assert.deepEqual(granted(selected), [
    { ...latest.ref, createdAt: latest.now, text: "现场约定19", sender: "assistant", channel: "scene" },
    { ...first.ref, createdAt: first.now, text: "  明天九点出门。\n别忘了伞！  ", sender: "user", channel: "phone" },
  ]);
  assert.deepEqual(granted([]), []);
  assert.deepEqual(granted([{ ...first.ref, sourceRevision: first.ref.sourceRevision + 1 }]), []);
  assert.deepEqual(grantedRoomMemories(db, randomUUID(), selected), []);
});

test("编辑和撤销使旧选项立即失效，只有玩家主动重选才可使用新修订", t => {
  const { db, roleId, save, eligible, granted, ref } = fixture(t);
  const original = save("改口前的私事", "assistant", "scene");
  const { messageId, now } = original;
  const refs = new ExperienceReferenceStore(db);
  assert.equal(granted([original.ref]).length, 1);
  db.transaction(() => {
    refs.revoke(roleId, original.ref.evidenceId, "edited", now);
    db.prepare("UPDATE messages SET content='改口后的私事' WHERE message_id=?").run(messageId);
    replaceRevisedEvidence(db, roleId, "message", messageId, now);
  })();
  const replacement = ref(messageId);
  assert.notEqual(replacement.evidenceId, original.ref.evidenceId);
  assert.equal(replacement.sourceRevision, original.ref.sourceRevision + 1);
  assert.deepEqual(granted([original.ref, { ...replacement, sourceRevision: original.ref.sourceRevision }]), []);
  assert.deepEqual(eligible([original.ref]).map(m => m.evidenceId), [replacement.evidenceId]);
  assert.deepEqual(granted([replacement]).map(m => m.text), ["改口后的私事"]);
  refs.revoke(roleId, replacement.evidenceId, "withdrawn", now);
  assert.deepEqual(granted([replacement]), []);
  assert.deepEqual(eligible([replacement]), []);
});

test("派发前复核已完成的直聊执行、作者、双方见证、状态、渠道和内容", t => {
  const { db, save, eligible, granted } = fixture(t);
  const rejected: RoomMemoryRef[] = [];
  function corrupt(patch: string, sender: "user" | "assistant" = "user") {
    const item = save("需要核对的私事", sender);
    rejected.push(item.ref);
    const [table, column, id] = patch.startsWith("execution:")
      ? ["executions", "execution_id", item.executionId]
      : patch.startsWith("anchor:") ? ["experience_references", "evidence_id", item.ref.evidenceId]
      : ["messages", "message_id", item.messageId];
    db.prepare(`UPDATE ${table} SET ${patch.split(":").at(-1)} WHERE ${column}=?`).run(id);
  }
  corrupt("execution:status='running'");
  corrupt("execution:status='failed'", "assistant");
  corrupt("execution:trigger_type='autonomous'", "assistant");
  corrupt("execution:room_id='group'");
  corrupt("anchor:status='interrupted'");
  corrupt("anchor:actor_id='player'", "assistant");
  corrupt("anchor:channel='scene'");
  corrupt("anchor:scope_id='another'");
  corrupt("anchor:source_id='changed'");
  corrupt("status='interrupted'", "assistant");
  corrupt("status='generating'", "assistant");
  corrupt("content='未经确认的新正文'");
  corrupt("source_platform='internal'");
  corrupt("processed_by_execution_id=NULL");
  corrupt("is_opening=1", "assistant");
  corrupt("deleted_at='removed'");
  const absent = save("没有见证");
  rejected.push(absent.ref);
  db.prepare("DELETE FROM experience_participants WHERE evidence_id=? AND participant_id='player' AND relation='witness'")
    .run(absent.ref.evidenceId);
  assert.deepEqual(eligible(rejected), []);
  assert.deepEqual(granted(rejected), []);
  const normal = save("普通的回复", "assistant");
  assert.equal(granted([normal.ref]).length, 1);
  db.exec("UPDATE windows SET kind='custom'");
  assert.deepEqual(granted([normal.ref]), []);
  db.exec("UPDATE windows SET kind='main',source='nowadays-autonomy'");
  assert.deepEqual(eligible([normal.ref]), []);
});

test("完整原话不截断，不提供附件、引用、旁白、控制指令和其他说话人的内容", t => {
  const { db, roleId, windowId, save, eligible, granted } = fixture(t);
  const boundary = save("🐟".repeat(500));
  const attachment = save("附件里的私事");
  db.prepare(`INSERT INTO message_attachments
    (attachment_id,role_id,message_id,window_id,ordinal,sender,kind,file_name,media_type,byte_size,sha256,relative_path,status,created_at)
    VALUES (?,?,?,?,0,'user','other','a','text/plain',1,'hash','a','committed',?)`)
    .run(randomUUID(), roleId, attachment.messageId, windowId, attachment.now);
  const quote = save("引用的私事");
  db.prepare(`INSERT INTO message_references
    (reference_id,role_id,source_message_id,window_id,ordinal,target_kind,target_message_id,created_at)
    VALUES (?,?,?,?,0,'message',?,?)`).run(randomUUID(), roleId, quote.messageId, windowId, attachment.messageId, quote.now);
  const other = save("另一人的台词", "assistant", "scene");
  db.prepare(`INSERT INTO message_segments
    (segment_id,message_id,window_id,ordinal,kind,other_speaker,text,start_offset,end_offset,created_at)
    VALUES (?,?,?,0,'speech','小安','另一人的台词',0,6,?)`).run(randomUUID(), other.messageId, windowId, other.now);
  const story = save("她坐到窗边。", "assistant", "scene");
  db.prepare("UPDATE executions SET dialogue_mode='story' WHERE execution_id=?").run(story.executionId);
  const rejected = [attachment, quote, other, story, save("🐟".repeat(501)), save("好啊\0额外内容"), save("旁白：天色暗了。"),
    save("小安：“我来处理。”", "assistant"), save("小安：我来处理。"), save("（我笑着把伞放下。）"),
    save("（放下茶杯）早点休息。", "assistant", "scene"), save("她说：“别告诉别人。”"),
    save("〔应用触发，无用户新发言〕"), save('{"status":"ok"}'), save("等等。<think>内部</think>")].map(m => m.ref);
  assert.deepEqual(eligible(rejected).map(m => m.text), ["🐟".repeat(500)]);
  assert.deepEqual(granted(rejected), []);
  assert.deepEqual(granted([boundary.ref]).map(m => m.text), ["🐟".repeat(500)]);
});
