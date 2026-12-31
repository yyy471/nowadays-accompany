import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { RelationshipEvolutionService } from "../../src/application/memory/relationship-evolution-service.js";
import { relationshipGuidance } from "../../src/application/memory/relationship-projection.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

const at = (day: number) => new Date(Date.UTC(2026, 2, day, 21, 38)).toISOString();

function dialogue(t: TestContext) {
  const roleId = "ferry";
  const roles = new RoleStore(":memory:", { timeZone: "UTC" });
  t.after(() => roles.close());
  const { window: { windowId } } = roles.createRoleRecord({
    roleId, displayName: "小渡", definitionText: "", definitionPayload: {}, initialState: {},
  });
  const audience = directAudience(roleId, windowId, "phone");
  const conversation = new ConversationStore(roles.db, roleId, "UTC");
  const episodes = new RelationshipEvolutionService(roles.db, roleId);
  function turn(day: number, content: string, reply: string) {
    const now = at(day);
    roles.submitMessage(roleId, windowId, { content, channel: "phone", submissionId: now, sourcePlatform: "desktop" }, now);
    const { execution: { executionId } } = conversation.beginExecution({ windowId, now })!;
    const { replyMessage } = conversation.commitConversation({ executionId, content: reply, statePatch: {}, now });
    episodes.capture(windowId, executionId, now);
    return replyMessage.messageId;
  }
  function hints(day: number, line: string) {
    return relationshipGuidance(roles.db, roleId, audience, line, at(day));
  }
  return { turn, hints, db: roles.db, roleId };
}

test("角色想换个收尾时，隔日同刻的新话题不带问候。后来重提能回顾旧话", t => {
  const { turn, hints } = dialogue(t);
  turn(3, "晚安，明天见。", "晚安，潮水涨上来了。");
  turn(4, "关灯了，晚安。", "晚安。明天起我不想每天都这么收尾了。");
  assert.deepEqual(hints(5, "码头的雨棚今天拆了。"), []);
  assert.deepEqual(hints(5, "以后别再说晚安了。"), []);
  assert.deepEqual(hints(5, "说起我们之间的默契，照老规矩来。"), []);
  const memory = hints(19, "晚安。").join("");
  assert.match(memory, /晚安/u);
  assert.doesNotMatch(memory, /沿用|照旧|继续/u);
});

test("双方多次说过的用语仍可承接。假设不算共同经历，依据撤回后也不投影", t => {
  const { turn, hints, db, roleId } = dialogue(t);
  turn(7, "照老规矩，挑靠窗那张。", "照老规矩，我坐过道。");
  turn(8, "照老规矩。", "要是照老规矩，那可没位置了。");
  assert.deepEqual(hints(9, "照老规矩。"), []);
  const message = turn(9, "那就照老规矩。", "照老规矩。");
  assert.deepEqual(hints(10, "手套掉在站台上了。"), []);
  assert.match(hints(10, "照老规矩。").join(""), /照老规矩/u);
  assert.match(hints(10, "我们以前有什么默契？").join(""), /照老规矩/u);
  const evidence = db.prepare("SELECT evidence_id FROM experience_references WHERE role_id=? AND source_id=?")
    .pluck().get(roleId, message) as string;
  assert.ok(new ExperienceReferenceStore(db).revoke(roleId, evidence, "withdrawn", at(11)));
  assert.deepEqual(hints(12, "照老规矩。"), []);
});
