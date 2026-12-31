import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { familiarExchange } from "../../src/application/conversation/roleplay/familiar-exchange.js";
import { DEFAULT_CYCLE_BASE_MESSAGES, selectCycleHistory, tryCommitWindowSummary } from "../../src/application/conversation/window-context-cycle.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { MOBILE_SUBMISSION_PREFIX } from "../../src/domain/mobile.js";
import type { ModelPort, ModelRequest } from "../../src/domain/model.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";

async function smsRequests(t: TestContext, lines: readonly (readonly [string, string])[], summaryText: string) {
  let clock = Date.parse("2032-01-09T04:30:00Z");
  const requests: ModelRequest[] = [];
  const model: ModelPort = {
    async *stream(q) {
      const summary = q.system.startsWith("输出纯文本中文滚动摘要");
      if (!summary) requests.push(q);
      yield { type: "text_delta", text: summary ? summaryText : lines[requests.length - 1]![1] };
      yield { type: "completed", stopReason: "stop" };
    },
  };
  const f = createFixtureWithModel(model, {
    now: () => new Date(clock), windowCycle: { baseMessages: 4, triggerNewMessages: 4 },
  });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  for (const [i, [content]] of lines.entries()) {
    clock += i === 1 || i === 4 ? 86_400_000 : 60_000;
    app.conversation.submitMessage(roleId, windowId, { content, channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId, 15_000);
    await app.conversation.waitForWindowCompactions(roleId);
  }
  assert.equal(requests.length, lines.length);
  return requests.map(q => JSON.stringify([q.system, q.messages, q.turnContext]));
}

test("旧话退到摘要外后，同一件小事再出现能看到双方不同的说法，转到别处不重复带回", async t => {
  const lines = [
    ["玻璃转门边上有张贴纸。", "玻璃转门今天值早班，我替它签个到。"],
    ["玻璃转门旁还空着一张。", "玻璃转门该歇班了。天天替它签到也怪累的。"],
    ["这块地垫倒挺厚。", "踩着软。"],
    ["那我上楼啦。", "嗯。"],
    ["玻璃转门又停了。", "唔。"],
    ["窗边那只蛾子飞走了。", "行。"],
  ] as const;
  const texts = await smsRequests(t, lines, "#1 用户说玻璃转门边上有张贴纸。");
  const again = texts[4]!;
  assert.ok(again.includes(lines[0][1]) && again.includes(lines[1][1]));
  assert.ok(again.indexOf(lines[0][1]) < again.indexOf(lines[1][1]));
  assert.doesNotMatch(texts[5]!, /签到|早班|歇班/u);
});

test("摘要核验回退已保留一轮完整短信时，重逢只补另一轮的原话", async t => {
  const lines = [
    ["舞厅的紫色吊灯亮了。", "紫色吊灯底下，我这脸像颗茄子。"],
    ["舞厅的紫色吊灯在晃。", "紫色吊灯也学会跳舞了。"],
    ["楼下在清点桌椅。", "靠墙还有两把。"],
    ["钥匙放哪儿？", "收银台。"],
    ["舞厅的紫色吊灯换了。", "什么颜色？"],
    ["隔壁正卖西瓜呢。", "好甜吗？"],
  ] as const;
  // 摘要捏造了原因，系统应退回与该序号对应的真实原话。
  const texts = await smsRequests(t, lines, "#3 用户说暴雨压塌了屋顶。");
  assert.doesNotMatch(texts[4]!, /暴雨|压塌/u);
  for (const line of [...lines[0], ...lines[1]]) assert.equal(texts[4]!.split(line).length - 1, 1);
  assert.ok(texts[5]!.includes(lines[1][1]));
  assert.ok(!texts[5]!.includes(lines[0][1]));
});

test("压缩后的同窗对话按两天各自原件核验，删改、缺证、换端或改口时不拼凑", t => {
  const roles = new RoleStore(":memory:", { timeZone: "UTC" });
  t.after(() => roles.close());
  const roleId = randomUUID();
  const { window: { windowId } } = roles.createRoleRecord({
    roleId, displayName: "孟声", definitionText: "", definitionPayload: {}, initialState: {},
  });
  const { db } = roles;
  const chat = new ConversationStore(db, roleId, "UTC");
  const at = (day: number, min: number) => new Date(Date.UTC(2032, 8, day, 9, min)).toISOString();
  function say(content: string, reply: string, now: string) {
    roles.submitMessage(roleId, windowId, { content, channel: "phone", submissionId: randomUUID(), sourcePlatform: "nowadays" }, now);
    const { execution: { executionId } } = chat.beginExecution({ windowId, now })!;
    chat.commitConversation({ executionId, content: reply, statePatch: {}, now });
  }
  say("仓库那台绿色冰箱有点吵。", "绿色冰箱要起飞了。", at(1, 0));
  say("仓库的绿色冰箱不响了。", "绿色冰箱平安降落。", at(3, 30));
  say("手套我取走了。", "知道了。", at(3, 45));
  const now = at(6, 18);
  const first = selectCycleHistory(db, roleId, windowId, new Set(), now, { baseMessages: 2, triggerNewMessages: 4 });
  assert.ok(first.compaction);
  assert.ok(tryCommitWindowSummary(db, {
    roleId, windowId, now, expectedSummaryVersion: 0, summaryText: "仓库里有一台冰箱。",
    coveredUntilSequence: 4, proposedLeftSequence: 5, latestCommittedSequence: 6,
  }).committed);
  const { state, messages } = selectCycleHistory(db, roleId, windowId, new Set(), now);
  const audience = directAudience(roleId, windowId, "phone");
  const current = { windowId, messageId: randomUUID(), sourcePlatform: "nowadays", channel: "phone" as const,
    content: "仓库那台绿色冰箱又响了。", sequence: 7, createdAt: now };
  const read = () => familiarExchange(db, audience, state, messages, [current], "UTC");
  const pair = read()!;
  assert.match(pair.render(() => false), /起飞.*降落/u);
  assert.equal(pair.render(id => id === pair.messageIds[2]), "");
  assert.equal(familiarExchange(db, audience, state, messages, [{ ...current, content: "仓库里好暗。" }]), undefined);
  assert.equal(familiarExchange(db, audience, state, messages, [{ ...current, content: "（心想仓库的绿色冰箱该搬了）" }]), undefined);
  assert.equal(familiarExchange(db, audience, state, messages, [{ ...current, content: "别再提仓库那台绿色冰箱了。" }]), undefined);
  assert.equal(familiarExchange(db, { ...audience, storyTime: "初三" }, state, messages, [current]), undefined);
  assert.equal(familiarExchange(db, directAudience(roleId, windowId, "scene"), state, messages,
    [{ ...current, channel: "scene" }]), undefined);
  function exclude(sql: string, ...args: string[]) {
    db.exec("SAVEPOINT boundary");
    assert.equal(db.prepare(sql).run(...args).changes, 1);
    assert.equal(read(), undefined);
    db.exec("ROLLBACK TO boundary; RELEASE boundary");
  }
  exclude("UPDATE messages SET deleted_at=? WHERE sequence=3", now);
  exclude("UPDATE messages SET content=content||'换过字了。' WHERE sequence=4");
  exclude("UPDATE messages SET submission_id=? WHERE sequence=1", MOBILE_SUBMISSION_PREFIX + randomUUID());
  exclude("UPDATE experience_references SET status='revoked' WHERE source_id=?", pair.messageIds[2]!);
  exclude("UPDATE experience_references SET story_time='初五' WHERE source_id=?", pair.messageIds[0]!);
  exclude("DELETE FROM experience_participants WHERE relation='witness' AND participant_id=? AND " +
    "evidence_id=(SELECT evidence_id FROM experience_references WHERE source_id=?)", roleId, pair.messageIds[1]!);
});

test("回读恰从一轮连发的末句开始，不能丢掉前提；完整的一问一答仍可回看", t => {
  const roles = new RoleStore(":memory:", { timeZone: "UTC" });
  t.after(() => roles.close());
  const { db } = roles, roleId = randomUUID();
  const { window: { windowId } } = roles.createRoleRecord({
    roleId, displayName: "阿原", definitionText: "", definitionPayload: {}, initialState: {},
  });
  const chat = new ConversationStore(db, roleId, "UTC");
  function turn(day: number, inputs: string[], answer: string, minute = 0) {
    const now = new Date(Date.UTC(2033, 0, day, 7, minute)).toISOString();
    for (const content of inputs) {
      roles.submitMessage(roleId, windowId, { content, channel: "phone", submissionId: randomUUID(), sourcePlatform: "nowadays" }, now);
    }
    const { messages, execution } = chat.beginExecution({ windowId, now })!;
    assert.equal(messages.length, inputs.length);
    chat.commitConversation({ executionId: execution.executionId, content: answer, statePatch: {}, now });
  }
  turn(2, ["以下是排练用的两句台词。", "河上的金色帆船靠岸了。"], "金色帆船搭载的是使团。");
  turn(3, ["河上的金色帆船夜里开灯了。"], "金色帆船夜里像盏灯笼。");
  turn(4, ["路边的黑色木马掉漆了。"], "黑色木马长出了花斑。");
  turn(5, ["路边的黑色木马补了漆。"], "黑色木马又能参加盛装舞步了。");
  for (let i = 0; i < (DEFAULT_CYCLE_BASE_MESSAGES - 8) / 2; i++) turn(6, ["送达单号" + i], "收到单号" + i, i);
  turn(7, ["今天先歇一会儿。"], "好。");
  const now = "2033-01-08T09:00:00.000Z";
  const { compaction } = selectCycleHistory(db, roleId, windowId, new Set(), now, { baseMessages: 2, triggerNewMessages: 2 });
  assert.equal(compaction?.targetCoveredUntilSequence, DEFAULT_CYCLE_BASE_MESSAGES + 1);
  assert.ok(tryCommitWindowSummary(db, {
    roleId, windowId, now, expectedSummaryVersion: 0, summaryText: "送货单逐项签收。",
    coveredUntilSequence: compaction!.targetCoveredUntilSequence, proposedLeftSequence: compaction!.proposedLeftSequence,
    latestCommittedSequence: compaction!.latestCommittedSequence,
  }).committed);
  const { state, messages } = selectCycleHistory(db, roleId, windowId, new Set(), now);
  const quote = (content: string) => familiarExchange(db, directAudience(roleId, windowId, "phone"), state, messages,
    [{ windowId, messageId: randomUUID(), sourcePlatform: "nowadays", channel: "phone", content,
      sequence: messages.at(-1)!.sequence + 1, createdAt: now }], "UTC");
  assert.equal(quote("河上的金色帆船要出发了。"), undefined);
  assert.match(quote("路边的黑色木马不见了。")!.render(() => false), /花斑.*盛装舞步/u);
});
