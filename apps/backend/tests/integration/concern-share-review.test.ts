import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { concernWakeSignalId } from "../../src/application/conversation/autonomy-reflection.js";
import { cognitionActions } from "../../src/application/mobile/mobile-cognition-review.js";
import type { ConcernSignal } from "../../src/domain/concern-signal.js";
import { ConcernSignalStore } from "../../src/storage/memory/concern-signal-store.js";
import { createFixture, daytimeTestZone, type Fixture } from "../fixtures/conversation-fixture.js";
import { answer, pairedChat } from "../fixtures/paired-chat.js";

async function tell({ app, roleId, windowId }: Fixture, content: string) {
  app.conversation.submitMessage(roleId, windowId, { content, channel: "scene",
    submissionId: randomUUID(), sourcePlatform: "nowadays" });
  await app.conversation.waitForQuiescent(roleId);
}

function upcoming({ app, roleId, windowId }: Fixture, clock: number) {
  return app.roleAccess.withStore(roleId, ({ business }) =>
    new ConcernSignalStore(business.db, roleId).upcoming(new Date(clock).toISOString(), windowId));
}

function prepareShare({ app, roleId, windowId }: Fixture, content: string, concern?: ConcernSignal) {
  const executionId = app.roleAccess.withStore(roleId, ({ business }) => {
    const { executionId } = business.createExecution({ roleId, windowId, triggerType: "autonomous" });
    business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    return executionId;
  });
  return () => app.services.autonomy.shareMessage(roleId, { executionId, content, ...(concern && { concern }) });
}

function share(f: Fixture, content: string, concern?: ConcernSignal) {
  return prepareShare(f, content, concern)();
}

test("点题后主动提出帮忙也要核对时机和来源，玩家回应能接回同一条消息", async t => {
  let clock = Date.parse("2039-04-29T02:30:00Z");
  const f = createFixture(["你定路线。", "好，售票处见。"].map(answer),
    { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId } = f;
  await tell(f, "今天下午三点我要出差。");
  const [source] = upcoming(f, clock);
  assert.ok(source);
  const send = prepareShare(f, "这趟出差，要不要我送你去车站？");
  const waiting = send();
  assert.equal(waiting.status, "scheduled");
  assert.equal(waiting.reason, "CONCERN_NOT_DUE");
  clock = Date.parse(source.eligibleAt) + 60_000;
  app.services.autonomy.flushShares(roleId);
  const delivered = send();
  assert.equal(delivered.status, "delivered");
  assert.equal(delivered.candidateId, waiting.candidateId);
  clock += 120_000;
  await tell(f, "出差这趟我走到车站等你。");
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT status FROM concern_signals").pluck().all(), ["delivered"]);
    assert.deepEqual(db.prepare("SELECT status FROM thread_delivery_observations").pluck().all(), ["engaged"]);
    const refs = db.prepare("SELECT source_evidence_ids_json FROM proactive_share_candidates WHERE delivered_message_id=?")
      .pluck().get(delivered.messageId) as string;
    assert.deepEqual(JSON.parse(refs), [source.evidenceId]);
  });
});

test("转题后提出的帮忙不归入上一件事，短信省略问号也能区分", async t => {
  const clock = Date.parse("2037-11-24T02:43:00Z");
  const f = createFixture([answer("我记住日子了。")],
    { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  await tell(f, "我明早要去复诊。");
  const [source] = upcoming(f, clock);
  assert.ok(source);
  assert.equal(share(f, "你复诊的事我记下了。另外，要我帮你剪片尾吗？", source).status, "delivered");
  assert.equal(share(f, "你复诊那天我有空。对了，我替你收下楼的包裹好吗", source).status, "delivered");
  assert.deepEqual(upcoming(f, clock), [source]);
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT source_evidence_ids_json FROM proactive_share_candidates").pluck().all(), ["[]", "[]"]);
    assert.equal(db.prepare("SELECT count(*) FROM thread_delivery_observations").pluck().get(), 0);
  });
  const waiting = share(f, "明天复诊，我陪你去排队好吗", source);
  assert.equal(waiting.status, "scheduled");
  assert.equal(waiting.reason, "CONCERN_NOT_DUE");
});

test("一句里从一件事换到另一件事，分开核销；同题的省略短问不能重复发送", async t => {
  let clock = Date.parse("2038-09-05T02:10:00Z");
  const f = createFixture([answer("行李我搬进去。")],
    { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  await tell(f, "今天有个考试。我今天还要出差。");
  clock += 87 * 60_000;
  const all = upcoming(f, clock);
  const exam = all.find(s => s.topicKey === "考试");
  const trip = all.find(s => s.topicKey === "出差");
  assert.ok(exam && trip);
  const detour = share(f, "你考试的书送到了，要不要我替你买午饭？", exam);
  assert.equal(detour.status, "delivered");
  assert.deepEqual(upcoming(f, clock), all);
  const actual = share(f, "考试的座次我看见了，今天去不去出差？", exam);
  assert.equal(actual.status, "delivered");
  assert.deepEqual(upcoming(f, clock), [exam]);
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
    const refs = db.prepare("SELECT source_evidence_ids_json FROM proactive_share_candidates WHERE delivered_message_id=?")
      .pluck().get(actual.messageId);
    assert.equal(refs, JSON.stringify([trip.evidenceId]));
    assert.equal(db.prepare("SELECT count(*) FROM thread_delivery_observations").pluck().get(), 1);
  });
  clock += 2 * 3_600_000;
  const reply = share(f, "这回出差，你后来去了吗");
  assert.equal(reply.status, "superseded");
  assert.equal(reply.reason, "CONCERN_ALREADY_DELIVERED");
});

test("角色请求玩家陪自己办事不借用玩家同题的日程", async t => {
  const clock = Date.parse("2036-08-25T05:18:00Z");
  const f = createFixture([answer("我的安排另算。")],
    { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  await tell(f, "我明早要去一趟面试。");
  const [original] = upcoming(f, clock);
  assert.ok(original);
  assert.equal(share(f, "今天能陪我去参加面试吗？", original).status, "delivered");
  assert.equal(share(f, "我想请你帮我准备面试。", original).status, "delivered");
  assert.deepEqual(upcoming(f, clock), [original]);
});

test("观众和参赛者分开，随口聊观看的活动不占用本人将来的赛前机会", async t => {
  const clock = Date.parse("2033-10-18T03:38:00Z");
  const f = createFixture([answer("号码牌收好了。")],
    { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  await tell(f, "我明天下午要参加比赛。");
  const [signal] = upcoming(f, clock);
  assert.ok(signal);
  assert.equal(share(f, "上周末看那场比赛了吗？").status, "delivered");
  assert.equal(share(f, "你有比赛的录像吗？", signal).status, "delivered");
  assert.deepEqual(upcoming(f, clock), [signal]);
});

test("同一原件换次独处不重问，重新发生和明确许可仍可发问", async t => {
  let clock = Date.parse("2038-04-29T10:27:00Z");
  const f = createFixture(["毯子归你。", "哦。", "我记得了。"].map(answer),
    { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  await tell(f, "我今天一直发烧。");
  clock += 75 * 60_000;
  assert.equal(share(f, "你现在退烧了吗？").status, "delivered");
  clock += 213 * 60_000;
  const repeated = share(f, "还在发烧吗？");
  assert.equal(repeated.status, "superseded");
  assert.equal(repeated.reason, "CONCERN_ALREADY_DELIVERED");
  await tell(f, "以后别再提发烧了。");
  clock += 10 * 3_600_000;
  await tell(f, "今早我又发烧了。你现在可以问我发烧的事情。");
  clock += 47 * 60_000;
  assert.equal(share(f, "你发烧好点了吗？").status, "delivered");
});

test("当面接过话的近况已经说出口，新的独处不再重复投递", async t => {
  let clock = Date.parse("2035-06-12T00:55:00Z");
  const f = createFixture(["早晨雾大。", "等一下，你感冒好点了吗？"].map(answer),
    { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  await tell(f, "今天我感冒了，不能跟船。");
  clock += 58 * 60_000;
  await tell(f, "我改走旱路。");
  clock += 90 * 60_000;
  assert.equal(share(f, "感冒还难受吗？").status, "superseded");
});

test("承接刚问的一件事叫停，省略主语的结果追问仍受限，另一件事不被清掉", async t => {
  let clock = Date.parse("2035-03-12T02:05:00Z");
  const f = createFixture(["到时候再说。", "早上的答辩顺利吗？", "好，我们换个话头。"].map(answer),
    { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  await tell(f, "今天上午我有答辩。我现在有点头痛。");
  clock += 62 * 60_000;
  await tell(f, "我出来透个气。");
  clock += 120_000;
  await tell(f, "那件事别再打听了。");
  clock += 48 * 60_000;
  assert.deepEqual(upcoming(f, clock).map(s => s.topicKey), ["头疼"]);
  const attempt = share(f, "答辩通过了没？");
  assert.equal(attempt.status, "cancelled");
  assert.equal(attempt.reason, "USER_STOPPED");
  assert.equal(share(f, "我当年答辩的时候也想溜出去透气。").status, "delivered");
  assert.equal(share(f, "你的头痛好些了吗？").status, "delivered");
});

test("授权手机里承接前文的叫停既挡住原候选也挡住自行追问，保留角色自己的消息", async t => {
  let clock = Date.now() - 60 * 60_000;
  const f = createFixture(["我给你留个靠窗的位置。", "嗯。", "好，聊点别的。"].map(answer), {
    now: () => new Date(clock), timeZone: daytimeTestZone(),
  });
  const { app, roleId, windowId } = f;
  const service = app.services.autonomy;
  app.roleAccess.withStore(roleId, ({ business }) =>
    business.db.prepare("UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId));
  const { host, id, phone, route, chat } = await pairedChat(t, f);
  service.setContactProjection(host.mobile.cognition, () => undefined);
  host.mobile.manageCognition("update-cognition", cognitionActions["update-cognition"].parse({
    deviceId: id, chatId: chat.chatId, expectedScopeVersion: 1, expectedPolicyVersion: 0,
    enabled: true, sources: ["mobileSms"], destinations: ["concernTracking"], categories: ["experience"],
  }));
  await tell(f, "我今天头疼。");
  const [signal] = upcoming(f, clock);
  assert.ok(signal);
  const sms = async (text: string) => {
    const sent = await phone.signed(id, "POST", route, { scopeVersion: 2, submissionId: randomUUID(), text });
    assert.equal(sent.status, 200);
    await app.conversation.waitForQuiescent(roleId);
    clock = Date.now();
    app.roleAccess.withStore(roleId, ({ business: { db } }) => {
      const authority = host.mobile.cognition;
      assert.equal(authority.prepare(db, roleId, windowId, "desktopRp"), undefined);
      assert.ok(authority.prepare(db, roleId, windowId, "concernTracking")?.items.some(item => item.summary === text));
    });
  };
  await sms("你的头疼好了就好。");
  assert.equal(service.answeredConcerns(roleId, [signal]).size, 0);
  await sms("我现在头还疼，别再追问了。");
  assert.deepEqual([...service.answeredConcerns(roleId, [signal])], [signal.signalId]);
  assert.equal(service.answeredConcerns(roleId, [{ ...signal, scopeKey: "direct:" + randomUUID() }]).size, 0);
  assert.ok(!app.conversation.reflection.nextCandidate(roleId)?.due.wakeId.includes(signal.signalId));
  const sent: string[] = [];
  const off = service.subscribeShares(message => sent.push(message.messageId));
  t.after(() => { off(); });
  for (const result of [share(f, "头疼减轻些了吗？", signal), share(f, "你头还疼吗？")]) {
    assert.equal(result.status, "superseded");
    assert.equal(result.reason, "MOBILE_CONCERN_ANSWERED");
  }
  const other = share(f, "我也有点头疼，找了个角落趴一会儿。", signal);
  assert.equal(other.status, "delivered");
  assert.deepEqual(sent, [other.messageId]);
  assert.equal(upcoming(f, clock)[0]?.signalId, signal.signalId);
});

test("持续时长不算结清，等候中的另一条消息在叫停后终止", async t => {
  let clock = Date.parse("2035-10-27T06:34:00Z");
  const f = createFixture(["茶杯搁边上了。", "嗯，让你静一静。"].map(answer), {
    now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false },
  });
  t.after(() => f.close());
  const { app, roleId } = f;
  await tell(f, "我感冒已经三天了。我还有点头疼。");
  clock += 50 * 60_000;
  const signals = upcoming(f, clock);
  const cold = signals.find(s => s.topicKey === "感冒");
  const headache = signals.find(s => s.topicKey === "头疼");
  assert.ok(cold && headache);
  assert.equal(share(f, "感冒好些了吗？", cold).status, "delivered");
  const service = app.services.autonomy;
  service.setShareTypingProbe(() => true);
  const pending = share(f, "这会儿头还疼吗？", headache);
  assert.equal(pending.status, "scheduled");
  clock += 60_000;
  await tell(f, "头疼先别再提了。");
  service.setShareTypingProbe(() => false);
  service.flushShares(roleId);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT count(*) FROM messages WHERE content='这会儿头还疼吗？'").pluck().get(), 0);
    // 输入到达时即可将候选替代，完成处理之后才复核则因来源失效而取消。
    const status = db.prepare("SELECT status FROM proactive_share_candidates WHERE candidate_id=?").pluck().get(pending.candidateId);
    assert.ok(status === "superseded" || status === "cancelled");
  });
});

test("静默后已失效的活动不阻塞同窗另一件仍可惦记的事", async t => {
  let clock = Date.parse("2034-06-04T14:55:00Z");
  const f = createFixture([answer("别忘了拿外套。")], {
    now: () => new Date(clock), timeZone: "Asia/Shanghai",
    autonomyReflection: { idleBaseMs: 14 * 3_600_000, idleJitterMaxMs: 0 },
  });
  t.after(() => f.close());
  await tell(f, "我今晚23点出差。我还有点感冒。");
  clock += 15 * 60_000;
  const [trip, cold] = upcoming(f, clock);
  assert.equal(trip?.topicKey, "出差");
  assert.ok(cold && cold.topicKey === "感冒");
  const next = f.app.conversation.reflection.nextCandidate(f.roleId);
  assert.ok(next && next.due.wakeId.includes(cold.signalId));
  assert.equal(next.wakeAtMs, Date.parse("2034-06-04T23:00:00Z"));
});

test("独立唤醒与重试沿用同一原件和有效期，普通空闲机会不附带话题", async t => {
  const clock = Date.parse("2035-07-21T02:22:00Z");
  const f = createFixture([answer("我把窗关上了。")], { now: () => new Date(clock), timeZone: "Asia/Shanghai" });
  t.after(() => f.close());
  await tell(f, "我现在有点不舒服。");
  const [source] = upcoming(f, clock);
  assert.ok(source);
  const wake = f.app.conversation.reflection.nextCandidate(f.roleId);
  assert.ok(wake);
  assert.equal(concernWakeSignalId(wake.due.wakeId), source.signalId);
  assert.equal(concernWakeSignalId(wake.due.wakeId + ":retry:2"), source.signalId);
  assert.equal(concernWakeSignalId("reflection:idle:" + clock), undefined);
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) =>
    assert.equal(db.prepare("SELECT expires_at FROM reflection_opportunities WHERE opportunity_id=?")
      .pluck().get(wake.due.wakeId), source.expiresAt));
});

test("普通分享复核已结清的拒问，保留同词闲聊和明确重提", async t => {
  let clock = Date.parse("2037-06-23T03:28Z");
  const f = createFixture(["伞搁在门口。", "明白。", "来，讲给我听。"].map(answer), {
    now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false },
  });
  t.after(() => f.close());
  await tell(f, "我明天上午有个考试。");
  clock += 5 * 60_000;
  await tell(f, "别再追问我的考试了。");
  assert.equal(upcoming(f, clock).length, 0);
  const denied = share(f, "明天的考试，准备得如何了？");
  assert.equal(denied.status, "cancelled");
  assert.equal(denied.reason, "USER_STOPPED");
  assert.equal(share(f, "我这次考试抽到了一道怪题。").status, "delivered");
  clock += 60_000;
  await tell(f, "现在可以问我考试的事了。");
  assert.equal(share(f, "你考试还紧张吗？").status, "delivered");
});

test("普通分享提早发问会按原件等到可用时间，重复结算仍只有一条消息", async t => {
  let clock = Date.parse("2036-02-18T07:27Z");
  const f = createFixture([answer("那先坐一会儿。")], {
    now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false },
  });
  t.after(() => f.close());
  const { app, roleId } = f;
  await tell(f, "我突然有点不舒服。");
  const [source] = upcoming(f, clock);
  assert.ok(source);
  const body = "现在还有哪里不舒服吗？";
  const send = prepareShare(f, body);
  const pending = send();
  assert.equal(pending.status, "scheduled");
  assert.equal(pending.reason, "CONCERN_NOT_DUE");
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const row = db.prepare("SELECT source_evidence_ids_json refs, defer_until due FROM proactive_share_candidates WHERE candidate_id=?")
      .get(pending.candidateId);
    assert.deepEqual(row, { refs: JSON.stringify([source.evidenceId]), due: source.eligibleAt });
  });
  clock = Date.parse(source.eligibleAt) - 1;
  assert.equal(send().status, "scheduled");
  clock++;
  app.services.autonomy.flushShares(roleId);
  const delivered = send();
  assert.equal(delivered.status, "delivered");
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT message_id FROM messages WHERE content=?").pluck().all(body), [delivered.messageId]);
    assert.equal(db.prepare("SELECT status FROM concern_signals WHERE signal_id=?").pluck().get(source.signalId), "delivered");
  });
});

test("普通分享中已考虑的事情仍遵守深夜静默，原件失效不补送", async t => {
  let clock = Date.parse("2036-04-20T14:04Z");
  const f = createFixture([answer("码头今晚风挺大。")], {
    now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false },
  });
  t.after(() => f.close());
  const { app, roleId } = f;
  await tell(f, "我今晚23点得去出差。");
  const [source] = upcoming(f, clock);
  assert.ok(source);
  app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    new ConcernSignalStore(db, roleId).mark(source.signalId, "evaluated"));
  clock += 65 * 60_000;
  assert.equal(share(f, "我出差时也坐过那班船。").status, "delivered");
  const waiting = share(f, "你出差还顺利吗？");
  assert.equal(waiting.status, "scheduled");
  assert.equal(waiting.reason, "CONCERN_QUIET_HOURS");
  clock = Date.parse("2036-04-20T23:01Z");
  app.services.autonomy.flushShares(roleId);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT status, delivered_message_id FROM proactive_share_candidates WHERE candidate_id=?")
      .get(waiting.candidateId), { status: "cancelled", delivered_message_id: null });
  });
});

test("普通分享按已授权的新答复核对已问与已考虑的两件事，手机原文不入桌面", async t => {
  let clock = Date.now() - 70 * 60_000;
  const f = createFixture(["我记下车站位置了。", "好，换个话题。"].map(answer), {
    now: () => new Date(clock), timeZone: daytimeTestZone(), autonomyReflection: { enabled: false },
  });
  const { app, roleId, windowId } = f;
  app.roleAccess.withStore(roleId, ({ business }) =>
    business.db.prepare("UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId));
  const { host, id, phone, route, chat } = await pairedChat(t, f);
  const authority = host.mobile.cognition;
  app.services.autonomy.setContactProjection(authority, () => undefined);
  host.mobile.manageCognition("update-cognition", cognitionActions["update-cognition"].parse({
    deviceId: id, chatId: chat.chatId, expectedScopeVersion: 1, expectedPolicyVersion: 0,
    enabled: true, sources: ["mobileSms"], destinations: ["concernTracking"], categories: ["experience"], disclosure: "excerpt",
  }));
  await tell(f, "我今天有场面试。我现在还有点胃疼。");
  clock += 60 * 60_000;
  const topics = upcoming(f, clock);
  assert.equal(topics.length, 2);
  const stomach = topics.find(s => s.topicKey === "胃疼");
  assert.ok(stomach);
  app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    new ConcernSignalStore(db, roleId).mark(stomach.signalId, "evaluated"));
  assert.equal(share(f, "面试准备得如何？").status, "delivered");
  const text = "我面试结束了。胃疼的事不要再问了。";
  const sent = await phone.signed(id, "POST", route, { scopeVersion: 2, submissionId: randomUUID(), text });
  assert.equal(sent.status, 200);
  await app.conversation.waitForQuiescent(roleId);
  clock = Date.now();
  for (const body of ["你的面试还顺利吗？", "胃现在还疼吗？"]) {
    const receipt = share(f, body);
    assert.equal(receipt.status, "superseded");
    assert.equal(receipt.reason, "MOBILE_CONCERN_ANSWERED");
  }
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.equal(authority.prepare(db, roleId, windowId, "desktopRp"), undefined);
    assert.deepEqual(db.prepare("SELECT status FROM concern_signals ORDER BY topic_key").pluck().all().sort(), ["delivered", "evaluated"]);
    assert.equal(db.prepare("SELECT count(*) FROM proactive_share_candidates WHERE status='delivered'").pluck().get(), 1);
  });
});

test("在途发问以原件为准，编辑后即使超过原等待时间也不交付", async t => {
  let clock = Date.parse("2036-03-29T05:20Z");
  const f = createFixture([answer("随时等你回来。")], {
    now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false },
  });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  await tell(f, "我下午四点准备去复诊。");
  const [source] = upcoming(f, clock);
  assert.ok(source?.sourceMessageId);
  const submit = prepareShare(f, "复诊进行得顺利吗？");
  const waiting = submit();
  assert.equal(waiting.status, "scheduled");
  clock += 5 * 60_000;
  app.conversation.editLatestUserMessage(roleId, windowId, source.sourceMessageId, "下午四点去修个表。");
  clock += 95 * 60_000;
  app.services.autonomy.flushShares(roleId);
  const result = submit();
  assert.equal(result.candidateId, waiting.candidateId);
  assert.equal(result.messageId, null);
  assert.equal(result.status, "cancelled");
});

test("真实委托在同一主题的关怀时间尚未到来时照常送达", async t => {
  let clock = Date.parse("2036-08-12T15:08Z");
  const content = "记得带上答辩材料。";
  const f = createFixture([answer("先把书包拿来。"), [
    { type: "tool_call", name: "autonomy_share", arguments: { content }, callId: randomUUID() },
    { type: "completed", stopReason: "tool_calls" },
  ], answer("已经提醒。")], { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId } = f;
  await tell(f, "我明天上午要去答辩。");
  const [source] = upcoming(f, clock);
  assert.ok(source);
  app.services.autonomy.scheduleWake(roleId, {
    wakeAt: new Date(clock + 120_000).toISOString(), intent: "提醒我带上答辩材料",
  }, "desktop-user");
  clock += 120_000;
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForQuiescent(roleId);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT status FROM reminder_deliveries").pluck().get(), "delivered");
    assert.equal(db.prepare("SELECT count(*) FROM messages WHERE content=?").pluck().get(content), 1);
  });
  assert.equal(upcoming(f, clock)[0]?.signalId, source.signalId);
});
