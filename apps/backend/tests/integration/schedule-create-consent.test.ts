import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { AutonomyScheduleService, schedulePermitsContact } from "../../src/application/conversation/autonomy-schedule-service.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import type { ScheduleProof } from "../../src/storage/conversation/autonomy-schedule-store.js";
import { sha256 } from "../../src/storage/memory/evidence.js";
import { createFixture, withStorage } from "../fixtures/conversation-fixture.js";

const now = "2029-04-16T11:50:00.000Z", wakeAt = "2029-04-16T20:30:00.000Z", zone = "Asia/Shanghai";
const input = (content: string) => ({ content, sourcePlatform: "nowadays" as const, submissionId: randomUUID() });

test("否认委托、假设与反问都不产生独立安排或物理唤醒，只有明确重新委托才能夜间联系", async t => {
  const f = createFixture([], { now: () => new Date(now), timeZone: zone });
  t.after(() => f.close());
  const { roleId, windowId } = f;
  withStorage(f, ({ business: b }) => {
    const service = new AutonomyScheduleService(b.db, roleId, zone);
    const turns = new ConversationStore(b.db, roleId, zone);
    const begin = (lines: string[]) => {
      for (const line of lines) {
        const { message } = b.submitMessage(roleId, windowId, input(line));
        b.db.prepare("UPDATE messages SET created_at=? WHERE message_id=?").run(now, message.messageId);
      }
      return turns.beginExecution({ windowId, now })!.execution.executionId;
    };
    const request = (executionId: string, intent: string) =>
      service.command({ executionId, operation: "create", stepKey: randomUUID(), wakeAt, intent }, now);
    const finish = (executionId: string) => turns.commitConversation({ executionId, content: "我记得你的意思了。", statePatch: {}, now });
    for (const [topic, ...lines] of [
      ["调焦距", "我并未委托你明早四点半提醒我调焦距。"],
      ["取琴弓", "我哪有让你天没亮就提醒我取琴弓呀？"],
      ["收灯箱", "假如日出前云散了，明早四点半提醒我收灯箱。"],
      ["开天窗", "谁请你半夜通知我开天窗了"],
      ["挂底幕", "明早四点半提醒我挂底幕。", "等一下，我没说过要你提醒我挂底幕。"],
    ]) {
      const executionId = begin(lines);
      assert.throws(() => request(executionId, "提醒我" + topic), { code: "AUTONOMY_SCHEDULE_PROTECTED" });
      finish(executionId);
    }
    assert.deepEqual(service.store.list(), []);
    assert.equal(b.db.prepare("SELECT count(*) FROM autonomy_wakes WHERE schedule_id IS NOT NULL").pluck().get(), 0);
    const executionId = begin(["之前没请你提醒我接渡轮。现在决定好了，别忘了明早四点半提醒我接渡轮。"]);
    request(executionId, "提醒我接渡轮");
    request(executionId, "自己整理版画笔记");
    finish(executionId);
    const rows = service.store.list();
    assert.deepEqual(rows.map(s => s.origin).sort(), ["direct_user", "independent"]);
    assert.ok(schedulePermitsContact(b.db, wakeAt, zone, rows.find(s => s.origin === "direct_user")));
    assert.equal(schedulePermitsContact(b.db, wakeAt, zone, rows.find(s => s.origin === "independent")), false);
  });
});

test("旧版误预记的否定原件在提交时撤销，已落库的错误委托也不能越过静默时段", async t => {
  const f = createFixture([], { now: () => new Date(now), timeZone: zone });
  t.after(() => f.close());
  const { roleId, windowId } = f;
  withStorage(f, ({ business: b }) => {
    const service = new AutonomyScheduleService(b.db, roleId, zone);
    const turns = new ConversationStore(b.db, roleId, zone);
    const content = "我不是叫你凌晨四点半提醒我收鱼篓。";
    const { message: { messageId } } = b.submitMessage(roleId, windowId, input(content));
    b.db.prepare("UPDATE messages SET created_at=? WHERE message_id=?").run(now, messageId);
    const executionId = turns.beginExecution({ windowId, now })!.execution.executionId;
    const id = randomUUID(), intent = "提醒我收鱼篓";
    const payload = { id, intent, messageId, hash: sha256(content), dueAt: wakeAt };
    b.db.prepare("INSERT INTO autonomy_schedule_commands VALUES (?,?,?,?,?,?,NULL,?,'awaiting_commit','{}',?)")
      .run(randomUUID(), roleId, "create", executionId, randomUUID(), id, JSON.stringify(payload), now);
    turns.commitConversation({ executionId, content: "知道了。", statePatch: {}, now });
    assert.equal(b.db.prepare("SELECT status FROM autonomy_schedule_commands WHERE schedule_id=?").pluck().get(id), "revoked");
    assert.equal(service.store.get(id), undefined);
    const proof = b.db.prepare(`SELECT evidence_id evidenceId, source_id messageId, source_revision revision, content_hash hash
      FROM experience_references WHERE source_id=? AND actor_id='player'`).get(messageId) as ScheduleProof;
    service.store.create({ id, intent, origin: "direct_user", executionId, dueAt: wakeAt, now, proof });
    assert.equal(schedulePermitsContact(b.db, wakeAt, zone, service.store.get(id)), false);
  });
});
