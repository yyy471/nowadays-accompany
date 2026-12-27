import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { insertAssistantRow } from "../../src/storage/conversation/assistant-message.js";
import { registerMessageEvidence, replaceRevisedEvidence } from "../../src/storage/memory/evidence.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { privateLines, type PrivateLine } from "../../src/storage/memory/room-private-memory-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

type Ref = Pick<PrivateLine, "evidenceId" | "sourceRevision">;
const after = "2099-01-01T00:00:00.000Z";

function fixture(t: TestContext) {
  const store = new RoleStore(":memory:");
  t.after(() => store.close());
  const { db } = store;
  const roleId = randomUUID();
  const { window: { windowId } } = store.createRoleRecord({ roleId, displayName: "阿晴",
    definitionText: "阿晴", definitionPayload: {}, initialState: {} });
  const ref = (messageId: string) => db.prepare(`SELECT evidence_id AS evidenceId,source_revision AS sourceRevision
    FROM experience_references WHERE source_id=? AND status<>'revoked'`).get(messageId) as Ref;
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
  const read = (refs?: readonly Ref[]) => privateLines(db, roleId, after, undefined, refs?.map(r => r.evidenceId));
  return { db, roleId, windowId, save, ref, read };
}

test("最近窗口之外的本人经历可由长期索引定位，重复、错误或他人引用都不扩展可见范围", t => {
  const { db, save, read } = fixture(t);
  const first = save("明天九点出门。");
  const recent = Array.from({ length: 64 }, (_, n) => save("现场约定" + n, "assistant", "scene"));
  assert.deepEqual(read().map(m => m.evidenceId), recent.map(m => m.ref.evidenceId).reverse());
  const selected = [first.ref, first.ref, recent.at(-1)!.ref, { evidenceId: randomUUID(), sourceRevision: 1 }];
  assert.deepEqual(read(selected).map(m => [m.sender, m.channel, m.text]),
    [["assistant", "scene", "现场约定63"], ["user", "phone", "明天九点出门。"]]);
  assert.deepEqual(read([]), []);
  assert.deepEqual(privateLines(db, randomUUID(), after, undefined, [first.ref.evidenceId]), []);
});

test("编辑和撤销使旧引用立即失效，后续只能召回最新有效的修订", t => {
  const { db, roleId, save, read, ref } = fixture(t);
  const original = save("改口前的私事", "assistant", "scene");
  const { messageId, now } = original;
  const refs = new ExperienceReferenceStore(db);
  assert.equal(read([original.ref]).length, 1);
  db.transaction(() => {
    refs.revoke(roleId, original.ref.evidenceId, "edited", now);
    db.prepare("UPDATE messages SET content='改口后的私事' WHERE message_id=?").run(messageId);
    replaceRevisedEvidence(db, roleId, "message", messageId, now);
  })();
  const replacement = ref(messageId);
  assert.notEqual(replacement.evidenceId, original.ref.evidenceId);
  assert.equal(replacement.sourceRevision, original.ref.sourceRevision + 1);
  assert.deepEqual(read([original.ref]), []);
  assert.deepEqual(read().map(m => m.evidenceId), [replacement.evidenceId]);
  assert.deepEqual(read([replacement]).map(m => m.text), ["改口后的私事"]);
  refs.revoke(roleId, replacement.evidenceId, "withdrawn", now);
  assert.deepEqual(read([replacement]), []);
  assert.deepEqual(read(), []);
});

test("派发前复核已完成的直聊执行、作者、双方见证、状态、渠道和内容", t => {
  const { db, save, read } = fixture(t);
  const rejected: Ref[] = [];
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
  assert.deepEqual(read(), []);
  assert.deepEqual(read(rejected), []);
  const normal = save("普通的回复", "assistant");
  assert.equal(read([normal.ref]).length, 1);
  db.exec("UPDATE windows SET kind='custom'");
  assert.deepEqual(read([normal.ref]), []);
  db.exec("UPDATE windows SET kind='main',source='nowadays-autonomy'");
  assert.deepEqual(read(), []);
});

test("保留现场亲历的动作，排除心声、附件、引用、控制指令与其他说话人的内容", t => {
  const { db, roleId, windowId, save, read } = fixture(t);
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
  const action = save("（我放下茶杯。）（心想：不能让他听到。）早点休息。", "user", "scene");
  const rejected = [attachment, quote, other, save("字".repeat(8001)), save("好啊\0额外内容"), save("旁白：天色暗了。"),
    save("小安：“我来处理。”", "assistant"), save("小安：我来处理。"), save("（我心想，不想出门。）", "user", "scene"),
    save("她说：“别告诉别人。”"),
    save("〔应用触发，无用户新发言〕"), save('{"status":"ok"}'), save("等等。<think>内部</think>")].map(m => m.ref);
  assert.deepEqual(read().map(m => m.evidenceId), [action, story, boundary].map(m => m.ref.evidenceId));
  assert.deepEqual(read([action.ref]).map(m => m.text), ["（我放下茶杯。）早点休息。"]);
  assert.deepEqual(read(rejected), []);
  assert.deepEqual(read([boundary.ref]).map(m => m.text), ["🐟".repeat(500)]);
});

test("实际时间及剧情时钟都不得提前读到未来记录", t => {
  const { db, roleId, save } = fixture(t);
  const old = save("看完展览了。", "user", "scene");
  db.prepare("UPDATE experience_references SET story_time='第3天' WHERE evidence_id=?").run(old.ref.evidenceId);
  assert.deepEqual(privateLines(db, roleId, after, "第2天"), []);
  assert.deepEqual(privateLines(db, roleId, "2000-01-01T00:00:00.000Z", "第4天"), []);
  assert.equal(privateLines(db, roleId, after, "第4天").length, 1);
});
