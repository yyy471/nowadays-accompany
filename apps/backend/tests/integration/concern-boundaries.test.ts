import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { CharacterThreadService } from "../../src/application/memory/character-thread-service.js";
import { formationClues } from "../../src/application/memory/memory-formation-coverage.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";
import { interactionMessage } from "../fixtures/interaction-evidence.js";

test("关心线索按整段原话形成，整理者不能截取假设、引语或叫停前半句", t => {
  const business = new RoleStore(":memory:");
  t.after(() => business.close());
  const roleId = randomUUID(), now = "2034-10-08T04:19:00.000Z";
  const { window: { windowId } } = business.createRoleRecord({ roleId, displayName: "施茵",
    definitionText: "灯光师", definitionPayload: {}, initialState: {} });
  const threads = new CharacterThreadService(business.db, roleId);
  const audience = directAudience(roleId, windowId, "phone");
  const propose = (content: string, description: string) => threads.propose({ kind: "concern",
    subjectIds: ["player"], description, salience: 0.95, sourceEvidenceIds: [
      interactionMessage(business, roleId, windowId, content, now),
    ] }, now);
  const conditional = "如果备机能用，我明早要出差。";
  const start = conditional.indexOf("我");
  assert.deepEqual(formationClues(conditional.slice(start), start, false, conditional).map(c => c.key), ["ordinary"]);
  for (const [line, topic] of [
    [conditional, "出差"], ["小何说：“我今晚要做手术。”", "手术"],
    ["我明天有场考试，那件事请先别追问我了。", "考试"],
  ] as const) {
    assert.equal(formationClues(line, 0, false).some(c => c.key === topic), false);
    assert.equal(propose(line, topic), undefined);
  }
  const line = "🎥准备开机了，我明晚有场答辩。";
  assert.equal(formationClues(line, 0, false).find(c => c.key === "答辩")?.start, Array.from("🎥准备开机了，").length);
  const known = propose(line, "用户的答辩");
  assert.ok(known);
  assert.deepEqual(threads.project(audience, now, "", false, false, true), []);
  assert.deepEqual(threads.project(audience, now, "答辩", true), []);
  assert.deepEqual(threads.project(audience, now, "答辩换到哪天合适？", false), [known]);
  const informal = propose("我还在担心比赛的名额。", "比赛名额");
  assert.ok(informal);
  assert.deepEqual(threads.project(audience, now, "", true), [informal]);
});

test("角色从原话自行问起只结算问到的事，转移话题或泛谈同类活动不会消耗其他机会", async t => {
  let time = Date.parse("2033-08-07T02:10:00Z");
  let reply = "";
  const f = createFixtureWithModel({ async *stream() {
    yield { type: "text_delta", text: reply };
    yield { type: "completed", stopReason: "stop" };
  } }, { now: () => new Date(time), timeZone: "Asia/Shanghai" });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const send = async (content: string, answer: string) => {
    reply = answer;
    app.conversation.submitMessage(roleId, windowId, { content, channel: "phone",
      submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForQuiescent(roleId);
    assert.equal(app.services.messages.list(roleId, windowId, 0, 20).items.at(-1)?.content, answer);
    return app.roleAccess.withStore(roleId, ({ business: { db } }) =>
      db.prepare("SELECT topic_key,status FROM concern_signals ORDER BY topic_key").all());
  };
  await send("今天中午我有比赛。我又头痛了。", "我刚练完。");
  time += 70 * 60_000;
  assert.deepEqual(await send("你怎么在看球赛回放？", "你平时喜欢看比赛吗？"), [
    { topic_key: "头疼", status: "provisional" }, { topic_key: "比赛", status: "provisional" },
  ]);
  time += 120_000;
  assert.deepEqual(await send("我看冲线那段。", "先等等，你头现在还痛吗？"), [
    { topic_key: "头疼", status: "delivered" }, { topic_key: "比赛", status: "provisional" },
  ]);
});
