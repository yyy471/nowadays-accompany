import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CharacterThreadService } from "../../src/application/memory/character-thread-service.js";
import { ThreadFeedbackService } from "../../src/application/memory/thread-feedback-service.js";
import type { CharacterThreadKind } from "../../src/domain/character-thread.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import type { ModelRequest } from "../../src/domain/model.js";
import { CharacterThreadStore } from "../../src/storage/memory/character-thread-store.js";
import { ConcernSignalStore } from "../../src/storage/memory/concern-signal-store.js";
import { ThreadObservationStore } from "../../src/storage/memory/thread-observation-store.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";

function setup(t: TestContext) {
  let clock = Date.parse("2027-04-21T00:10:00Z");
  const now = () => new Date(clock).toISOString();
  const requests: ModelRequest[] = [];
  let answer = "嗯。";
  let share: { topicKey: string; content: string } | undefined;
  const fixture = createFixtureWithModel({
    async *stream(request) {
      requests.push(request);
      if (share && request.tools.some(tool => tool.name === "autonomy_share")) {
        const args = share;
        share = undefined;
        yield { type: "tool_call", callId: "ask", name: "autonomy_share", arguments: args };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", text: answer };
      yield { type: "completed", stopReason: "stop" };
    },
  }, { now: () => new Date(clock), timeZone: "Asia/Shanghai",
    autonomyReflection: { idleBaseMs: 48 * 3_600_000, idleJitterMaxMs: 0, eveningJitterMaxMs: 0,
      startupDelayBaseMs: 0, startupJitterMaxMs: 0 } });
  t.after(() => fixture.close());
  const { app, roleId, windowId } = fixture;
  async function send(content: string, reply = "嗯。", minutes = 1) {
    clock += minutes * 60_000;
    answer = reply;
    const { message } = app.conversation.submitMessage(roleId, windowId, {
      content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await app.conversation.waitForQuiescent(roleId);
    return app.roleAccess.withStore(roleId, ({ business: { db } }) =>
      db.prepare("SELECT evidence_id FROM evidence_records WHERE role_id=? AND source_id=?")
        .pluck().get(roleId, message.messageId) as string);
  }
  async function start(line: string, description: string, kind: CharacterThreadKind) {
    const id = await send(line);
    return app.roleAccess.withStore(roleId, ({ business: { db } }) => {
      const thread = new CharacterThreadService(db, roleId).propose({
        kind, subjectIds: ["player"], description, sourceEvidenceIds: [id], salience: 0.95,
      }, now());
      assert.ok(thread);
      return thread;
    });
  }
  const state = (threadId: string) => app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const store = new CharacterThreadStore(db, roleId);
    return { thread: store.get(threadId)!, reasons: store.history(threadId).map(step => step.reason),
      observed: db.prepare("SELECT status FROM thread_delivery_observations WHERE thread_id=?").pluck().all(threadId) };
  });
  const offered = (description: string, request = requests.at(-1)!) =>
    request.turnContext?.includes('"内容":' + JSON.stringify(description)) ?? false;
  async function ask(topicKey: string, content: string) {
    const thread = await start("最近有点担心" + topicKey + "。", topicKey, "concern");
    share = { topicKey, content };
    const before = requests.length;
    app.services.autonomy.scheduleWake(roleId, { wakeAt: new Date(clock + 60_000).toISOString(), intent: "想想" + topicKey + "。" });
    clock += 60_000;
    assert.ok(app.conversation.runDueAutonomy(roleId));
    await app.conversation.waitForQuiescent(roleId);
    assert.deepEqual(requests.slice(before).map(request => offered(topicKey, request)), [true, false]);
    assert.deepEqual(state(thread.threadId).observed, ["awaiting_response"]);
    return thread.threadId;
  }
  const advance = (minutes: number) => { clock += minutes * 60_000; };
  const nextShare = (topicKey: string, content: string) => { share = { topicKey, content }; };
  async function batch(...lines: string[]) {
    advance(1);
    const ids = lines.map(content => app.conversation.submitMessage(roleId, windowId, {
      content, channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID(),
    }).message.messageId);
    await app.conversation.waitForQuiescent(roleId);
    app.roleAccess.withStore(roleId, ({ business: { db } }) =>
      assert.equal(db.prepare(`SELECT count(DISTINCT processed_by_execution_id) FROM messages
        WHERE message_id IN (SELECT value FROM json_each(?))`).pluck().get(JSON.stringify(ids)), 1));
  }
  function fromSignal(topicKey: string, content: string) {
    const input = app.roleAccess.withStore(roleId, ({ business }) => {
      const row = business.db.prepare(`SELECT signal_id id,revision FROM concern_signals
        WHERE role_id=? AND topic_key=? AND status='provisional'`).get(roleId, topicKey) as { id: string; revision: number };
      assert.ok(row);
      const concern = new ConcernSignalStore(business.db, roleId).valid(row.id, row.revision, now());
      assert.ok(concern);
      const { executionId } = business.createExecution({ roleId, windowId, triggerType: "autonomous" });
      business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
      return { executionId, concern, topicKey, content };
    });
    return app.services.autonomy.shareMessage(roleId, input);
  }
  return { app, roleId, windowId, now, send, start, state, requests, offered, ask, advance, nextShare, batch, fromSignal };
}

test("本人拒聊后不借引文、角色回话或寒暄重提，主动回到话题时仍可接续", async t => {
  const { app, roleId, windowId, start, send, state, requests, now, offered } = setup(t);
  const thread = await start("我有个生态短片想拍。", "生态短片", "personal_wish");
  await send("生态短片，我现在不太感兴趣了。你喝过燕麦奶吗？", "生态短片先放着。我喝过一次。");
  assert.ok(!offered(thread.description));
  await send("宣传页写着“拍一部生态短片”。这家店打烊了吗？");
  assert.ok(!offered(thread.description));
  await send("下午好。", "午睡过头了。", 365);
  assert.ok(!offered(thread.description));
  assert.ok(requests.at(-1)!.messages.some(m => m.role === "assistant" && m.content.includes("生态短片先放着")));
  assert.deepEqual(state(thread.threadId).thread, thread);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const audience = directAudience(roleId, windowId, "scene");
    const service = new CharacterThreadService(db, roleId);
    assert.equal(service.project(audience, now(), thread.description, true)[0]?.threadId, thread.threadId);
    assert.deepEqual(service.project({ ...audience, presentIds: [roleId, "旁观者"] }, now(), thread.description, false), []);
  });
  await send("“我想再聊聊生态短片，先拍什么好？”");
  assert.ok(offered(thread.description));
  assert.deepEqual(state(thread.threadId).reasons, ["verified", "engaged"]);
  await send("晚安。", "睡个好觉。", 365);
  assert.ok(offered(thread.description));
});

test("正式分享的关怀被拒后，别人的转述不复活它，玩家本人重新开口才可恢复", async t => {
  const { ask, send, state, offered } = setup(t);
  const id = await ask("口译选拔", "口译选拔的日期定了吗？");
  await send("先别再问口译选拔了。");
  assert.deepEqual(state(id).observed, ["declined"]);
  assert.equal(state(id).thread.status, "cooled_off");
  await send("姐姐发来消息：“口译选拔挪到下周。”我买哪趟车票？");
  assert.ok(!offered("口译选拔"));
  assert.equal(state(id).thread.status, "cooled_off");
  await send("（我翻开日历）“我想说说口译选拔。”");
  assert.ok(offered("口译选拔"));
  assert.equal(state(id).thread.status, "active");
  assert.deepEqual(state(id).observed, ["declined"]);
  assert.equal(state(id).reasons.filter(reason => reason === "engaged").length, 1);
});

test("换题后的短答不结算旧问候，观察期满才按不同玩家轮数计一次未回应", async t => {
  const { app, roleId, ask, send, now, state } = setup(t);
  const id = await ask("资格审查", "资格审查有消息了吗？");
  await send("我去看了露天电影。", "银幕清楚吗？");
  const short = await send("还行。");
  assert.deepEqual(state(id).observed, ["awaiting_response"]);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const [pending] = new ThreadObservationStore(db, roleId).pending();
    assert.ok(pending);
    assert.equal(new ThreadFeedbackService(db, roleId).settleDeliveryFeedback(pending, "engaged", now(), [short]), false);
  });
  await send("附近有便利店吗？", "马路对面。", 121);
  assert.deepEqual(state(id).observed, ["unanswered"]);
  assert.equal(state(id).thread.ignoredCount, 1);
});

test("玩家紧接主动来信的简短回应仍有效", async t => {
  const { ask, send, state } = setup(t);
  const id = await ask("搬家进度", "搬家进度还顺利吗？");
  await send("还行！");
  assert.deepEqual(state(id).observed, ["engaged"]);
  assert.equal(state(id).thread.ignoredCount, 0);
});

test("不愿展开不是取消约定，核查时保留原件", async t => {
  const { start, send, state, requests } = setup(t);
  const { threadId } = await start("我答应归还潜水镜。", "用户答应归还潜水镜", "promise");
  await send("潜水镜先别提了。");
  assert.deepEqual(state(threadId).reasons, ["verified"]);
  await send("之前我答应归还潜水镜了吗？");
  assert.ok(requests.at(-1)!.turnContext?.includes("我答应归还潜水镜。"));
  assert.equal(state(threadId).thread.status, "active");
});

test("关怀归属 · 反思时只分享街景，不因工具标签消费已到期的关怀", async t => {
  const { app, roleId, send, requests, advance, nextShare } = setup(t);
  await send("今天早上我有点发热。");
  const street = "卖风筝的推车搬到邮局门口了。";
  nextShare("发烧", street);
  advance(70);
  app.conversation.refreshWakeTimer(roleId);
  for (let i = 0; i < 250 && requests.length === 1; i++) await sleep(20);
  await app.conversation.waitForQuiescent(roleId);
  assert.ok(requests.slice(1).some(r => r.turnContext?.includes("发烧")));
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.deepEqual(db.prepare(`SELECT m.content,c.status,json_array_length(c.source_evidence_ids_json) refs
      FROM proactive_share_candidates c JOIN messages m ON m.message_id=c.delivered_message_id`).all(),
      [{ content: street, status: "delivered", refs: 0 }]);
    assert.deepEqual(db.prepare("SELECT status FROM concern_signals").pluck().all(), ["evaluated"]);
    assert.equal(db.prepare("SELECT count(*) FROM character_threads").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM thread_delivery_observations").pluck().get(), 0);
  });
});

test("关怀归属 · 同一原件中的两项分开观察，连发中的最后表态决定是否继续", async t => {
  const { app, roleId, send, advance, fromSignal, state, batch } = setup(t);
  await send("我今天胃痛，而且有点感冒。");
  advance(55);
  assert.equal(fromSignal("感冒", "感冒缓过来了吗？").status, "delivered");
  advance(2);
  assert.equal(fromSignal("胃疼", "胃还痛不痛？").status, "delivered");
  const observed = () => app.roleAccess.withStore(roleId, ({ business: { db } }) => db.prepare(`
    SELECT t.thread_id id,t.description topic,m.content response FROM thread_delivery_observations o
    JOIN character_threads t USING(thread_id) LEFT JOIN experience_references r ON r.evidence_id=o.response_evidence_id
    LEFT JOIN messages m ON m.message_id=r.source_id ORDER BY o.rowid`).all() as { id: string; topic: string; response: string | null }[]);
  assert.deepEqual(observed().map(row => row.topic), ["感冒", "胃疼"]);
  const id = observed()[0]!.id;
  const stop = "别再问我感冒的事了。";
  await batch("感冒开始时我正搬宿舍。", stop);
  assert.equal(observed()[0]!.response, stop);
  assert.equal(state(id).thread.status, "cooled_off");
  assert.deepEqual(state(observed()[1]!.id).observed, ["awaiting_response"]);
  await batch("我想说两句感冒的事。", "算了，先不聊感冒了。");
  assert.equal(state(id).thread.status, "cooled_off");
  await batch("不想提感冒。", "还是聊聊感冒吧，我刚量了体温。");
  assert.equal(state(id).thread.status, "active");
  assert.deepEqual(state(id).observed, ["declined"]);
});

test("关怀归属 · 深夜普通分享可发，真正关怀延后，原件失效不补发", async t => {
  const { app, roleId, send, advance, fromSignal } = setup(t);
  await send("我今天一直头痛。");
  advance(900);
  assert.equal(fromSignal("头疼", "对面那户的猫睡在洗衣筐里。").status, "delivered");
  const care = fromSignal("头疼", "头现在还疼吗？");
  assert.equal(care.status, "scheduled");
  assert.equal(care.reason, "CONCERN_QUIET_HOURS");
  advance(550);
  app.services.autonomy.flushShares(roleId);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT status FROM proactive_share_candidates WHERE candidate_id=?").pluck().get(care.candidateId), "cancelled");
    assert.equal(db.prepare("SELECT count(*) FROM thread_delivery_observations").pluck().get(), 0);
  });
});

test("关怀归属 · 隔天仍有效的活动照常关心，不在已过期的短期牵挂上新建观察", async t => {
  const { app, roleId, advance, fromSignal, start, state } = setup(t);
  const thread = await start("后天下午我要去参加比赛。", "比赛", "concern");
  advance(54 * 60);
  assert.equal(fromSignal("比赛", "下午的比赛还顺利吗？").status, "delivered");
  assert.deepEqual(state(thread.threadId).thread, thread);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT status FROM concern_signals").pluck().all(), ["delivered"]);
    assert.equal(db.prepare("SELECT count(*) FROM thread_delivery_observations").pluck().get(), 0);
  });
});
