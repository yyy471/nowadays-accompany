import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { CharacterThreadService } from "../../src/application/memory/character-thread-service.js";
import { LearnedPreferenceService } from "../../src/application/memory/learned-preference-service.js";
import { CharacterThreadStore } from "../../src/storage/memory/character-thread-store.js";
import { createFixtureWithModel, seedEvent } from "../fixtures/conversation-fixture.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import { setTimeout as sleep } from "node:timers/promises";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { upsertEvidence } from "../../src/storage/memory/evidence.js";
import { interactionMessage } from "../fixtures/interaction-evidence.js";

function scenario(t: TestContext, options: { share?: string; reply?: string } = {}) {
  let clock = Date.parse("2026-11-10T00:00:00Z");
  const now = () => new Date(clock).toISOString();
  const prompts: string[] = [];
  const f = createFixtureWithModel({
    async *stream(request) {
      prompts.push(request.turnContext ?? "");
      if (options.share && request.tools.some(tool => tool.name === "autonomy_share") &&
          !request.messages.some(m => m.role === "tool")) {
        yield { type: "tool_call", callId: "tell", name: "autonomy_share",
          arguments: { topicKey: "合唱谱", content: options.share } };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", text: options.reply ?? "今天很安静。" };
      yield { type: "completed", stopReason: "stop" };
    },
  }, {
    now: () => new Date(clock), timeZone: "Asia/Shanghai",
    autonomyReflection: { idleBaseMs: 48 * 3_600_000, idleJitterMaxMs: 0, eveningJitterMaxMs: 0,
      startupDelayBaseMs: 0, startupJitterMaxMs: 0 },
  });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  async function send(content: string) {
    clock += 60_000;
    const message = app.conversation.submitMessage(roleId, windowId, {
      content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await app.conversation.waitForQuiescent(roleId);
    return message.message.messageId;
  }
  async function wake(hours: number, intent = "想一想合唱谱。") {
    clock += hours * 3_600_000;
    app.services.autonomy.scheduleWake(roleId, { wakeAt: new Date(clock + 60_000).toISOString(), intent });
    clock += 60_000;
    const count = prompts.length;
    assert.ok(app.conversation.runDueAutonomy(roleId));
    await app.conversation.waitForQuiescent(roleId);
    assert.equal(prompts.length, count + (options.share ? 2 : 1));
    return prompts[count]!;
  }
  async function evening() {
    clock = Date.parse("2026-11-10T13:05:00Z");
    const count = prompts.length;
    app.conversation.refreshWakeTimer(roleId);
    for (let i = 0; i < 300 && prompts.length === count; i++) await sleep(20);
    await app.conversation.waitForQuiescent(roleId);
    assert.match(prompts.at(-1)!, /晚间回顾时间/);
    return prompts.at(-1)!;
  }
  return { ...f, send, wake, evening, prompts, now };
}

test("独处想起未分享的约定只轮换自主线索，不记成无人回应或妨碍用户问起", async t => {
  const { app, roleId, windowId, send, wake, prompts, now } = scenario(t);
  const messageId = await send("我们说好明天带合唱谱。");
  const thread = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const evidenceId = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(messageId) as string;
    return new CharacterThreadService(db, roleId).propose({ kind: "promise", subjectIds: ["player"],
      description: "明天记得带上合唱谱", sourceEvidenceIds: [evidenceId], salience: 0.9 }, now())!;
  });
  const check = () => app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const store = new CharacterThreadStore(db, roleId), row = store.get(thread.threadId)!;
    assert.equal(row.status, "active");
    assert.equal(row.ignoredCount, 0);
    assert.equal(row.lastRaisedAt, undefined);
    assert.ok(!store.history(thread.threadId).some(item => item.reason === "unanswered"));
    assert.equal(db.prepare("SELECT count(*) FROM messages WHERE window_id=?").pluck().get(windowId), 2);
  });
  const clue = /可自然忽略的牵挂.*合唱谱/u;
  assert.match(await wake(0), clue);
  check();
  assert.doesNotMatch(await wake(1), clue);
  assert.doesNotMatch(await wake(10, "翻一下旧书。"), clue);
  assert.match(await wake(1), clue);
  assert.match(await wake(24), clue);
  check();
  await send("合唱谱放哪儿了？");
  assert.match(prompts.at(-1)!, clue);
});

test("偏好先按当前话题选择，无关锁定项和高置信度项不占位，换题即撤", async t => {
  const { app, roleId, windowId, send, prompts, now } = scenario(t);
  app.roleAccess.withStore(roleId, ({ business }) => {
    const prefs = new LearnedPreferenceService(business.db, roleId);
    for (const [i, topic] of ["绿茶", "香水", "钢琴"].entries()) {
      const sourceEvidenceIds = [1,2,3].map(day => interactionMessage(business, roleId, windowId,
        "第" + day + "次，我喜欢" + topic + "。", "2026-11-0" + day + "T08:00:00.000Z"));
      const p = prefs.propose({ subjectId: "player", canonicalKey: "选择:" + topic, description: "偏爱" + topic,
        confidence: 1 - i / 10, sourceEvidenceIds }, now())!;
      assert.equal(p.status, "active");
      if (!i) prefs.manage(p.preferenceId, p.revision, "lock", now());
    }
  });
  // 夹具直接写入的九句偏好也会被领入待答队列，先完成这一批，避免测试题混入三种话题。
  await send("这些是先前聊过的。");
  await send("聊聊钢琴吧。");
  assert.match(prompts.at(-1)!, /【相处偏好】.*偏爱钢琴/);
  assert.doesNotMatch(prompts.at(-1)!, /【相处偏好】.*偏爱(?:绿茶|香水)/);
  await send("最近睡得怎么样？");
  assert.doesNotMatch(prompts.at(-1)!, /【相处偏好】/);
});

test("关联关注线的分享只在真正交付时记账，输入等待和重复回执不增加忽略次数", async t => {
  const { app, roleId, windowId, send, now } = scenario(t);
  const messageId = await send("我们说好明天带合唱谱。");
  const { thread, executionId } = app.roleAccess.withStore(roleId, ({ business }) => {
    const { db } = business;
    const id = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(messageId) as string;
    const thread = new CharacterThreadService(db, roleId).propose({ kind: "promise", subjectIds: ["player"],
      description: "明天记得带上合唱谱", sourceEvidenceIds: [id], salience: 1 }, now())!;
    const { executionId } = business.createExecution({roleId, windowId, triggerType: "autonomous"});
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    return { thread, executionId };
  });
  const row = () => app.roleAccess.withStore(roleId, ({business}) =>
    new CharacterThreadStore(business.db, roleId).get(thread.threadId)!);
  const input = { threadId: thread.threadId, candidateId: randomUUID(), content: "记得合唱谱哦。", executionId };
  const service = app.services.autonomy;
  app.conversation.updateInputState({roleId,windowId,clientId:"composer",typing:true});
  assert.equal(service.shareMessage(roleId, input).status, "scheduled");
  assert.equal(row().lastRaisedAt, undefined);
  app.conversation.updateInputState({roleId,windowId,clientId:"composer",typing:false});
  service.flushShares(roleId);
  const delivered = row();
  assert.equal(delivered.lastRaisedAt, now());
  assert.equal(delivered.ignoredCount, 0);
  assert.equal(delivered.status, "active");
  assert.equal(service.shareMessage(roleId, input).status, "delivered");
  assert.deepEqual(row(), delivered);
});

test("实践按适用情境进入直聊和独处，保留失败结果和交付记录，换题、更正和撤销优先", async t => {
  const f = scenario(t);
  const { app, roleId, send, wake, prompts, now } = f;
  const scope = "薄纸拓印";
  const content = "上次薄纸拓印时，先把整张纸浸湿，结果纸面破裂了。我最在意的其实是浅纹。";
  const { eventId, evidenceId, occurredAt } = seedEvent(f, {
    occurredAt: "2026-11-03T05:00:00.000Z", content, title: scope, summary: content, tags: { topic: [scope] },
  });
  const revise = (expectedVersion: number, reflection?: string) => app.roleAccess.withStore(roleId, ({ business }) => {
    const source = { evidenceId, sourceKind: "message" as const, sourceSender: "user" as const,
      learnedAt: occurredAt, sourceAt: occurredAt, recordedAt: now() };
    new MemoryStore(business.db).updateEvent({ roleId, eventId, expectedVersion, currentRound: 1,
      patch: {}, addEvidenceIds: [], now: now(), claims: reflection ? [{ ...source, kind: "reflection", text: reflection }] :
        [{ ...source, kind: "practice", text: "整张浸湿", practice: { key: "纸张", scope, outcome: "纸面破裂" } }] });
  });
  revise(1);
  const label = /【以往尝试】.*薄纸拓印.*整张浸湿.*纸面破裂.*玩家所述/u;
  await send("又要做薄纸拓印，怎么动手？");
  assert.match(prompts.at(-1)!, label);
  assert.match(prompts.at(-1)!, /【以往尝试】.*我最在意的其实是浅纹/);
  assert.equal(app.roleAccess.withStore(roleId, ({business}) => business.db.prepare(
    "SELECT count(*) FROM memory_recalls WHERE role_id=? AND record_id=?").pluck().get(roleId, eventId)), 1);
  await send("下周去看电影吗？");
  assert.doesNotMatch(prompts.at(-1)!, label);
  assert.match(await wake(1, "琢磨一下薄纸拓印怎么做。"), label);
  revise(2, "原来那批纸已经受潮，不能据此判定方法。");
  await send("薄纸拓印要注意什么？");
  assert.doesNotMatch(prompts.at(-1)!, label);
  assert.match(prompts.at(-1)!, /已经受潮/);
  app.roleAccess.withStore(roleId, ({ business }) =>
    new ExperienceReferenceStore(business.db).revoke(roleId, evidenceId, "withdrawn", now()));
  await send("谈谈薄纸拓印。");
  assert.doesNotMatch(prompts.at(-1)!, /【以往尝试】|已经受潮/);
});

test("房间牵挂可在同室续接和核销，回场的未见证者、另一房间和直聊都不接收", async t => {
  const prompts: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    prompts.push(req.turnContext ?? "");
    yield { type: "text_delta", text: "“我记下了。”" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app, roleId, windowId, secondId } = f;
  const { rooms } = app.services;
  const roomId = rooms.create("一楼", [roleId, secondId]).roomId;
  rooms.presence(roomId, randomUUID(), secondId, false);
  async function say(content: string, room = roomId) {
    const source = rooms.submit(room, randomUUID(), "阿澄，" + content).turns.reverse().find(turn => turn.kind === "user")!;
    for (let i = 0; i < 400; i++) {
      if (rooms.view(room).turns.some(row => row.seq > source.seq && row.status === "completed")) return source.turnId;
      await sleep(15);
    }
    assert.fail("群内未接话 " + JSON.stringify(rooms.view(room).turns.map(t => [t.seq, t.status])));
  }
  const first = await say("记得带上合唱谱。");
  const thread = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const id = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(first) as string;
    const service = new CharacterThreadService(db, roleId);
    const proposed = service.propose({ kind: "promise", description: "一起带合唱谱到排练室",
      subjectIds: ["player"], salience: 1, sourceEvidenceIds: [id] }, new Date().toISOString())!;
    assert.equal(service.review("合唱谱", new Date().toISOString()).length, 0);
    assert.equal(proposed.timelineKey, "story:" + roomId);
    assert.equal(service.review("合唱谱", new Date().toISOString(), roomId)[0]?.threadId, proposed.threadId);
    assert.equal(service.review("合唱谱", new Date().toISOString(), roomId, [id])[0]?.threadId, proposed.threadId);
    return proposed;
  });
  const clue = /可自然忽略的牵挂.*排练室/u;
  await say("合唱谱呢？");
  assert.match(prompts.at(-1)!, clue);
  rooms.presence(roomId, randomUUID(), secondId, true);
  await say("合唱谱呢？");
  assert.doesNotMatch(prompts.at(-1)!, clue);
  const other = rooms.create("二楼", [roleId, secondId]).roomId;
  await say("合唱谱呢？", other);
  assert.doesNotMatch(prompts.at(-1)!, clue);
  app.conversation.submitMessage(roleId, windowId, { content: "合唱谱呢？", sourcePlatform: "nowadays",
    channel: "scene", submissionId: randomUUID() });
  await app.conversation.waitForQuiescent(roleId);
  assert.doesNotMatch(prompts.at(-1)!, clue);
  rooms.presence(roomId, randomUUID(), secondId, false);
  const cancel = await say("不用带合唱谱了。");
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const evidenceId = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(cancel) as string;
    assert.equal(new CharacterThreadService(db, roleId).change({ threadId: thread.threadId,
      expectedRevision: thread.revision, status: "abandoned", reason: "明确取消", evidenceId }, new Date().toISOString())?.status, "abandoned");
  });
  await say("合唱谱呢？");
  assert.doesNotMatch(prompts.at(-1)!, clue);
});

for (const mode of ["delivered", "cancelled", "changed"] as const) {
  test("自主工具按实际看到的材料和分享正文关联，内部编号不交给模型 · " + mode, async t => {
    const { app, roleId, send, wake, now } = scenario(t,
      { share: mode === "changed" ? "车站下雨了。" : "合唱谱那段要不要再听听？" });
    const messageId = await send("我们说好明天带上合唱谱。");
    const thread = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
      const evidenceId = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(messageId) as string;
      return new CharacterThreadService(db, roleId).propose({ kind: "promise", subjectIds: ["player"],
        description: "明天带上合唱谱", sourceEvidenceIds: [evidenceId], salience: 1 }, now())!;
    });
    if (mode === "cancelled") await send("别再提醒我了。");
    const prompt = await wake(1);
    assert.match(prompt, /可自然忽略的牵挂.*合唱谱/);
    assert.ok(!prompt.includes(thread.threadId));
    app.roleAccess.withStore(roleId, ({ business: { db } }) => {
      assert.deepEqual(db.prepare("SELECT thread_id AS id, status FROM proactive_share_candidates").all(), [
        { id: mode === "changed" ? null : thread.threadId, status: mode === "cancelled" ? mode : "delivered" },
      ]);
      const store = new CharacterThreadStore(db, roleId);
      assert.equal(store.get(thread.threadId)!.lastRaisedAt, mode === "delivered" ? now() : undefined);
      assert.equal(store.history(thread.threadId).filter(h => h.reason === "shared").length, Number(mode === "delivered"));
    });
  });
}

test("例行回顾用本人旧兴趣检索相关经历；没有新行动也无须打卡或通知", async t => {
  const f = scenario(t, { reply: "我想试试花草压印。" });
  const { app, roleId, windowId, send, evening, now } = f;
  await send("休息时有什么想试试的？");
  const event = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const id = db.prepare(`SELECT er.evidence_id FROM messages m JOIN evidence_records er ON er.source_id=m.message_id
      WHERE m.sender='assistant' AND m.window_id=? ORDER BY m.sequence DESC LIMIT 1`).pluck().get(windowId) as string;
    return new MemoryStore(db).createEvent({ roleId, title: "花草压印", summary: "对花草压印的色彩有点好奇。",
      occurredAtStart: now(), occurredAtEnd: null, now: now(), experienceDate: "2026-11-10", currentRound: 1,
      subjectiveExperience: "", tags: { topic: ["花草压印"] }, evidenceIds: [id], claims: [{
        kind: "interest", text: "想试试花草压印", evidenceId: id, learnedAt: now(), recordedAt: now(),
        sourceAt: now(), sourceSender: "assistant", sourceKind: "message",
      }] });
  });
  const prompt = await evening();
  assert.match(prompt, /\[event\].*花草压印.*个人兴趣/);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT count(*) FROM memory_recalls WHERE record_id=?").pluck().get(event.eventId), 1);
    assert.equal(db.prepare("SELECT count(*) FROM proactive_share_candidates").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM diaries").pluck().get(), 0);
  });
});

test("日记与选择相关时带回当时的念头和事实边界，换题不携带私人记录", async t => {
  const { app, roleId, send, prompts, now } = scenario(t);
  const note = app.services.memory.createDiary(roleId, { content:
    "想把木雕草图里的弧线放缓一些。\n\n后来改了主意。等明天先在废料上试试圆弧，还没动刀。", occurredAt: now() });
  await send("木雕草图要改吗？");
  const line = prompts.at(-1)!.split("\n").find(l => l.includes("[diary]"))!;
  assert.match(line, /木雕草图.*改了主意.*还没动刀.*私人记录.*打算不等于做过/);
  assert.equal(line.match(/木雕草图/g)?.length, 1, "标题与首行去重");
  assert.equal(app.roleAccess.withStore(roleId, ({ business }) => business.db.prepare(
    "SELECT count(*) FROM memory_recalls WHERE record_id=? AND record_type='diary'").pluck().get(note.diaryId)), 1);
  await send("你爱吃芒果吗？");
  assert.doesNotMatch(prompts.at(-1)!, /\[diary\]|私人记录。只按|木雕草图里的弧线/);
  const query = { query: "木雕草图" };
  for (const mode of ["manual", "agent"] as const) {
    const short = app.services.memory.search(roleId, query, { mode }).items.find(i => i.id === note.diaryId)!;
    assert.doesNotMatch(short.snippet, /还没动刀/);
  }
  const audience = { actorId: roleId, scope: { kind: "room" as const, roomId: randomUUID(), revision: 1 },
    presentIds: [roleId, "player"], recipientIds: ["player"] };
  assert.ok(!app.services.memory.search(roleId, query, { mode: "auto", audience }).items.some(i => i.id === note.diaryId));
  const long = app.services.memory.createDiary(roleId, {
    content: "修补青瓷。\n" + "下雨了。".repeat(100) + "窗边的铜壶。", occurredAt: now(),
  });
  const hit = app.services.memory.search(roleId, { query: "修补青瓷" }, { mode: "auto" }).items.find(i => i.id === long.diaryId)!;
  assert.match(hit.snippet, /修补青瓷/);
  assert.doesNotMatch(hit.snippet, /窗边的铜壶/);
});

test("群聊中的见证者不能代为取消约定，也不能把同伴的喜好归给玩家和本席", t => {
  const { app, roleId, secondId, close } = createRoomFixture();
  t.after(close);
  const roomId = randomUUID();
  const at = "2026-11-10T10:00:00.000Z";
  const presentIds = [roleId, secondId, "player"];
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    let seq = 0;
    function mirror(actorId: string, to: string, content: string) {
      const sourceId = randomUUID();
      const localDate = "2026-11-0" + ++seq;
      const occurredAt = localDate + "T08:00:00.000Z";
      db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)").run(sourceId, roomId, "茶馆", 1, seq,
        actorId === "player" ? null : actorId, "参与者", content, occurredAt);
      upsertEvidence(db, { roleId, sourceKind: "group_turn", sourceId, windowId: null, taskId: null, executionId: null,
        sourceStatus: "completed", occurredAt, localDate,
        room: { actorId, witnessIds: [roleId, secondId], recipientIds: [to], revision: 1 } }, occurredAt);
      return db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(sourceId) as string;
    }
    const threads = new CharacterThreadService(db, roleId);
    const p = threads.propose({ kind: "promise", salience: 1, subjectIds: ["player"], description: "带合唱谱",
      sourceEvidenceIds: [mirror("player", roleId, "我们约好带合唱谱。")] }, at)!;
    const cancel = (actor: string, to: string) => threads.change({ threadId: p.threadId, expectedRevision: p.revision,
      status: "abandoned", reason: "取消", evidenceId: mirror(actor, to, "合唱谱不用带了。") }, at);
    assert.equal(cancel(secondId, roleId), undefined);
    assert.equal(cancel("player", secondId), undefined);
    assert.equal(cancel(roleId, "player")?.status, "abandoned");

    const prefs = new LearnedPreferenceService(db, roleId);
    const sources = [roleId, "player", secondId, roleId].map(actor =>
      mirror(actor, actor === roleId ? "player" : roleId, "我爱喝红茶，也喜欢绿茶。"));
    for (const [topic, drop] of [["红茶", 2], ["绿茶", 1]] as const) {
      assert.equal(prefs.propose({ subjectId: "shared", canonicalKey: "饮品:" + topic, description: "喜欢" + topic,
        sourceEvidenceIds: sources.filter((_, i) => i !== drop), confidence: 0.85 }, at)?.status, drop===2 ? "active" : undefined);
    }
    const visible = prefs.relevant({ actorId: roleId, scope: { kind: "room", roomId, revision: 1 },
      presentIds, recipientIds: ["player"] }, "红茶，还是绿茶？");
    assert.deepEqual(visible.map(p => p.description), ["喜欢红茶"]);
  });
});

test("阶段三 #10：直聊开放归来/问候轻浮现最多一条高显著牵挂并遵守冷却，无关提问与群聊不误浮现", async t => {
  const { app, roleId, windowId, send, prompts, now } = scenario(t);
  const messageId = await send("我们说好周五带蓝皮笔记。");
  const thread = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const evidenceId = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(messageId) as string;
    return new CharacterThreadService(db, roleId).propose({
      kind: "promise",
      subjectIds: ["player"],
      description: "周五带上蓝皮笔记",
      storyDeadline: "周五",
      sourceEvidenceIds: [evidenceId],
      salience: 0.9,
    }, now())!;
  });

  // 具体无关提问不硬插无关牵挂
  await send("你爱吃芒果吗？");
  assert.doesNotMatch(prompts.at(-1)!, /可自然忽略的牵挂.*蓝皮笔记/);

  // 归来带具体任务指令也不触发开放寒暄轻浮现
  await send("我回来了，帮我查一下明天的天气。");
  assert.doesNotMatch(prompts.at(-1)!, /可自然忽略的牵挂.*蓝皮笔记/);

  // 纯粹归来问候轻浮现最多 1 条高显著/临期牵挂
  await send("我回来了");
  assert.match(prompts.at(-1)!, /可自然忽略的牵挂.*蓝皮笔记/);

  // 轻浮现只登记冷却（considered），不增加忽略次数或 lastRaisedAt；6 小时内再次寒暄不重复刷屏
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const row = new CharacterThreadStore(db, roleId).get(thread.threadId)!;
    assert.equal(row.ignoredCount, 0);
    assert.equal(row.lastRaisedAt, undefined);
  });
  await send("早安");
  assert.doesNotMatch(prompts.at(-1)!, /可自然忽略的牵挂.*蓝皮笔记/);

  // 但用户主动提及同一话题时，不受冷却阻挡立即命中
  await send("蓝皮笔记收好了吗？");
  assert.match(prompts.at(-1)!, /可自然忽略的牵挂.*蓝皮笔记/);

  // Codex M10-2：关注线含“下班回来/回家/晚上/早上/周末/新年”时，各类归来与时段/周末/节日问候变体均走冷却且不得误记 engaged
  const keyMsgId = await send("下班回家晚上早上周末新年回来后记得给我带钥匙。");
  const keyThread = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const evidenceId = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(keyMsgId) as string;
    const svc = new CharacterThreadService(db, roleId);
    const created = svc.propose({
      kind: "promise",
      subjectIds: ["player"],
      description: "下班回家晚上早上周末新年回来后记得给我带钥匙",
      sourceEvidenceIds: [evidenceId],
      salience: 0.95,
    }, now())!;
    svc.considered(created, now());
    return created;
  });
  for (const greeting of [
    "我回来了",
    "我回来了呀！",
    "我回家了。",
    "晚上好呀！",
    "早上好啊！",
    "周末好呀！",
    "周末愉快！",
    "周末快乐！",
    "新年好呀！",
    "下班了吗？",
    "回来！",
  ]) {
    await send(greeting);
    assert.doesNotMatch(prompts.at(-1)!, /可自然忽略的牵挂.*带钥匙/, `${greeting} 不应绕过冷却浮现钥匙关注线`);
    assert.doesNotMatch(prompts.at(-1)!, /可自然忽略的牵挂.*蓝皮笔记/, `${greeting} 不应浮现蓝皮笔记`);
    app.roleAccess.withStore(roleId, ({ business: { db } }) => {
      const row = new CharacterThreadStore(db, roleId).get(keyThread.threadId)!;
      assert.equal(row.lastRaisedAt, undefined, `${greeting} 不得触发 engaged 并写入 lastRaisedAt`);
    });
  }
  // 主动询问“钥匙”不受 6 小时 considered 冷却阻挡，立即命中
  await send("钥匙带了吗？");
  assert.match(prompts.at(-1)!, /可自然忽略的牵挂.*带钥匙/);
  void windowId;
});
