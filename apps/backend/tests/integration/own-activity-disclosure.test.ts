import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { LifeProjectService } from "../../src/application/memory/life-project-service.js";
import { ExperienceResolver } from "../../src/application/memory/experience-resolver.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { AutonomyRecordStore, selectAutonomyContext } from "../../src/storage/conversation/autonomy-record-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { createFixtureWithModel, ScriptedChatModel, setFaceToFace, withStorage } from "../fixtures/conversation-fixture.js";

const tool = (name: string, args: object): ModelEvent[] => [
  { type: "tool_call", name, arguments: args, callId: randomUUID() }, { type: "completed", stopReason: "tool_calls" },
];
const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
const note = (digest: string) => tool("autonomy_finish", { outcome: "noted", digest });
const quiet = () => tool("autonomy_finish", { outcome: "quiet" });

function day(t: TestContext, scripts: ConstructorParameters<typeof ScriptedChatModel>[0]) {
  let clock = Date.parse("2026-10-16T15:40:00Z");
  const now = () => new Date(clock);
  const model = new ScriptedChatModel(scripts);
  const f = createFixtureWithModel(model, { timeZone: "UTC", now, autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { roleId, app: { conversation, services: { autonomy } } } = f;
  const wake = async (intent: string) => {
    const scheduled = autonomy.scheduleWake(roleId, { wakeAt: new Date(clock + 60_000).toISOString(), intent });
    clock += 61_000;
    assert.ok(conversation.runDueAutonomy(roleId));
    await conversation.waitForIdle(roleId);
    const activity = autonomy.listActivities(roleId).find(a => a.wakeId === scheduled.wakeId);
    assert.equal(activity?.status, "completed");
    return activity;
  };
  const history = () => withStorage(f, ({ business }) => selectAutonomyContext(business.db, roleId, now().toISOString()));
  const prompt = () => {
    const r = model.requests.at(-1)!;
    return [r.system, r.turnContext, ...r.messages.map(m => m.content)].join("\n");
  };
  return { f, roleId, autonomy, wake, history, prompt, tomorrow() { clock += 17 * 3_600_000; } };
}

test("无关短信和工具私记同轮结算，只有实际发出的字属于主窗", async t => {
  const digest = "我想学錾刻。", speech = "你那边下雪了吗？", action = "把碎银收进抽屉";
  const { f, roleId, autonomy, wake, history, prompt } = day(t, [
    tool("autonomy_share", { content: "<action>" + action + "</action>" + speech }), note(digest), quiet(), reply("还早。"),
  ]);
  const activity = await wake("隔着玻璃听一阵街声。");
  const id = activity.executionId;
  assert.ok(history().includes(digest) && history().includes(speech));
  assert.ok(!history().includes(action));
  assert.equal(autonomy.listActivitiesWithShares(roleId)[0]?.sharedMessage?.content, "收到新短信");
  withStorage(f, ({ business: { db } }) => {
    const notes = new AutonomyRecordStore(db, roleId);
    assert.ok(notes.verifiedNote(id, digest));
    assert.equal(notes.verifiedNote(id, speech), false);
    assert.deepEqual(db.prepare("SELECT result_state,description FROM life_project_steps").all(),
      [{ result_state: "planned", description: digest }]);
    const message = db.prepare(`SELECT m.content,e.evidence_id id FROM messages m JOIN evidence_records e ON e.source_id=m.message_id
      WHERE m.execution_id=? AND m.window_id=?`).get(id, f.windowId) as { content: string; id: string };
    assert.equal(message.content, speech);
    assert.ok(new ExperienceResolver(db, roleId, directAudience(roleId, f.windowId, "phone")).evidence(message.id));
  });
  await wake("决定怎么打发这一刻。");
  assert.ok(prompt().includes(digest) && prompt().includes(speech) && !prompt().includes(action));
  f.app.conversation.submitMessage(roleId, f.windowId, {
    submissionId: randomUUID(), sourcePlatform: "nowadays", channel: "phone", content: "我刚上车。你困了？",
  });
  await f.app.conversation.waitForIdle(roleId);
  assert.ok(prompt().includes(speech) && !prompt().includes(digest) && !prompt().includes(action));
});

test("投递跨夜后仍能回看自己的选择，撤掉发布依据不能拿候选或摘要补回原话", async t => {
  const digest = "我对陶埙很感兴趣。", speech = "到家给门廊留盏灯。";
  const { f, roleId, autonomy, wake, history, tomorrow } = day(t, [
    tool("autonomy_share", { content: speech }), note(digest),
  ]);
  autonomy.setShareTypingProbe(() => true);
  const { executionId } = await wake("听听山谷的回声。");
  const project = () => withStorage(f, ({ business: { db } }) =>
    new LifeProjectService(db, roleId).project("2026-10-17T12:00:00Z", "陶埙"));
  assert.ok(project()?.includes(digest));
  assert.ok(history().includes(digest) && !history().includes(speech));
  assert.match(history(), /待投递/u);
  tomorrow();
  autonomy.setShareTypingProbe(() => false);
  autonomy.flushShares(roleId);
  assert.ok(project()?.includes(digest));
  assert.ok(history().includes(digest) && history().includes(speech));
  assert.doesNotMatch(history(), /待投递/u);
  withStorage(f, ({ business: { db } }) => {
    // 模拟旧分类以及主窗原话被改动、发布事件不全的恢复现场。
    db.prepare("UPDATE autonomy_records SET record_kind='operational',reason_code='OPERATION_RECEIPT' WHERE execution_id=?")
      .run(executionId);
    assert.ok(history().includes(digest));
    db.prepare("UPDATE messages SET content=? WHERE execution_id=?").run("改过的内容", executionId);
    assert.ok(!history().includes(speech) && !history().includes("改过的内容"));
    db.prepare("DELETE FROM execution_stream_events WHERE execution_id=? AND event_type='message_completed'").run(executionId);
    assert.equal(new AutonomyRecordStore(db, roleId).verifiedNote(executionId, digest), false);
  });
});

test("到期候选不带回草稿，下一次安静收尾也不投递", async t => {
  const draft = "蓝布包在后座，别淋了。", digest = "我打算留一匹布做戏服。";
  const { roleId, autonomy, wake, history, prompt } = day(t, [
    tool("autonomy_share", { content: draft, expiresAt: "2026-10-16T15:40:20Z" }), note(digest), quiet(),
  ]);
  await wake("整理箱子。");
  assert.ok(history().includes(digest) && !history().includes(draft));
  assert.match(history(), /未发出/u);
  await wake("歇一会儿。");
  assert.ok(!prompt().includes(draft));
  assert.ok(autonomy.listActivities(roleId).every(a => a.sharedMessageId === null));
});

test("实际改过日程但没有收尾正文，回看只认改动和已经发出的那一小句", async t => {
  let scheduleId: string | undefined;
  const intent = "去城南等候迁徙的灰雁。", speech = "我明天不出城了。";
  const { roleId, autonomy, wake, history } = day(t, [
    () => tool("autonomy_schedule_cancel", { scheduleId, expectedRevision: 1 }),
    tool("autonomy_share", { content: speech }), tool("autonomy_finish", { outcome: "produced" }),
  ]);
  const plan = autonomy.scheduleWake(roleId, { wakeAt: "2026-10-17T13:00:00Z", intent });
  scheduleId = plan.scheduleId;
  const activity = await wake("再想想明天的安排。");
  assert.equal(autonomy.listWakes(roleId).find(item => item.wakeId === plan.wakeId)?.status, "cancelled");
  assert.equal(activity.summary, null);
  assert.match(history(), /日程/u);
  assert.ok(history().includes(speech) && !history().includes(intent) && !history().includes(scheduleId!));
});

test("现场只提一角，普通文字收尾中的改口仍属本人，撤销原件后整段不再引用", async t => {
  const line = "北屋的窗台，借我两天。", ending = "算了，先不裁。", note = "那半幅绣样。" + "针脚还要想想。".repeat(25) + ending;
  const { f, roleId, wake, history } = day(t, [tool("autonomy_share", { content: line }), reply(note)]);
  setFaceToFace(f);
  const activity = await wake("在屋里转了一圈。");
  const record = history();
  assert.ok(record.includes(line) && record.includes(ending) && record.includes("绣样"));
  withStorage(f, ({ business: { db } }) => {
    const messages = db.prepare(`SELECT m.content,m.channel,x.scope_kind scope FROM messages m
      JOIN experience_references x ON x.source_id=m.message_id WHERE m.execution_id=? ORDER BY m.rowid`)
      .all(activity.executionId);
    assert.deepEqual(messages, [
      { content: line, channel: "scene", scope: "direct" }, { content: note, channel: "scene", scope: "autonomy" },
    ]);
    db.prepare("UPDATE experience_references SET status='revoked' WHERE role_id=? AND source_id=?")
      .run(roleId, activity.sharedMessageId);
  });
  assert.equal(history(), "");
});

test("只送了短信便收尾，下一次独处仍知道哪句已经开过口", async t => {
  const sms = "外婆的旧皮箱还在你那儿吗？";
  const { f, roleId, wake, history, prompt } = day(t, [
    tool("autonomy_share", { content: sms }), tool("autonomy_finish", { outcome: "noted" }), quiet(),
  ]);
  const activity = await wake("整理完换季的衣物。");
  assert.equal(activity.summary, null);
  assert.equal(history().split(sms).length, 2);
  await wake("坐一会儿。");
  assert.ok(prompt().includes(sms));
  withStorage(f, ({ business: { db } }) => {
    db.prepare("UPDATE experience_references SET status='revoked' WHERE role_id=? AND source_id=?")
      .run(roleId, activity.sharedMessageId);
  });
  assert.equal(history(), "");
});

test("投递队列还没结算时也按有效期回看，不提前宣称发出", async t => {
  const draft = "食堂留了宵夜。", digest = "从明天开始自己带饭吧。";
  const { roleId, autonomy, wake, history, tomorrow } = day(t, [
    tool("autonomy_share", { content: draft, expiresAt: "2026-10-16T19:00:00Z" }), note(digest),
  ]);
  autonomy.setShareTypingProbe(() => true);
  await wake("想想明早吃什么。");
  assert.match(history(), /待投递/u);
  tomorrow();
  assert.ok(autonomy.hasPendingShares(roleId));
  assert.match(history(), /未发出/u);
  assert.ok(!history().includes(draft) && history().includes(digest));
  autonomy.setShareTypingProbe(() => false);
  autonomy.flushShares(roleId);
  assert.equal(autonomy.listActivities(roleId)[0]?.sharedMessageId, null);
});

function reflection(t: TestContext, scripts: ConstructorParameters<typeof ScriptedChatModel>[0]) {
  let at = Date.parse("2026-11-11T10:15:00Z");
  const model = new ScriptedChatModel(scripts);
  const f = createFixtureWithModel(model, { timeZone: "UTC", now: () => new Date(at), autonomyReflection: { enabled: true } });
  t.after(() => f.close());
  const { roleId, app: { conversation, services: { memory, autonomy } } } = f;
  const formed = (immediate = true) => conversation.notifyMemoryFormed(roleId, { immediate, formationKey: randomUUID() });
  const run = async (minutes = 0) => {
    if (!minutes) formed();
    else {
      at += minutes * 60_000;
      conversation.wakePendingWork(roleId);
    }
    await conversation.waitForIdle(roleId);
    return withStorage(f, ({ business: { db } }) => db.prepare(`SELECT status,attempt_count attempts,
      next_retry_at retry,last_error_code error FROM reflection_opportunities
      WHERE role_id=? AND kind='post_memory' ORDER BY rowid LIMIT 1`).get(roleId) as
      { status: string; attempts: number; retry: string | null; error: string | null });
  };
  return { f, model, roleId, memory, autonomy, run, formed };
}

test("记忆反思新建日记后模型中断，消费本次机会，保留执行期间新到的一批", async t => {
  const entry = "一只麻雀在天沟里洗澡，水溅了我一脸。";
  const { f, roleId, memory, model, run, formed } = reflection(t, [
    tool("memory_write", { action: "diary", content: entry }),
    () => { formed(false); throw new Error("OFFLINE_AFTER_DIARY"); },
    quiet(),
  ]);
  const result = await run();
  assert.equal(result.status, "completed");
  assert.equal(result.retry, null);
  assert.ok(result.error);
  withStorage(f, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT generation,consumed_by IS NOT NULL used FROM reflection_inputs ORDER BY generation").all(),
      [{ generation: 1, used: 1 }, { generation: 2, used: 0 }]);
  });
  await run(5);
  assert.equal(model.requests.length, 2);
  assert.equal(memory.listDiaries(roleId).length, 1);
  await run(6);
  assert.equal(model.requests.length, 3);
});

test("记忆反思追加落盘后额度用尽，不另开机会追加第二遍", async t => {
  let diaryId: string;
  const entry = "风停在石阶第七层。";
  const { roleId, memory, autonomy, run } = reflection(t, [
    () => tool("memory_write", { action: "diary", mode: "append", diaryId, content: entry }),
  ]);
  diaryId = memory.createDiary(roleId, { content: "下山时数了数。" }).diaryId;
  autonomy.setBudget(roleId, { dailyLimit: 2, unlimited: false });
  const result = await run();
  assert.deepEqual(result, { status: "completed", attempts: 1, retry: null, error: "AUTONOMY_BUDGET_EXHAUSTED" });
  assert.equal(memory.getDiary(roleId, diaryId).content, "下山时数了数。\n\n" + entry);
  assert.equal(autonomy.pendingWakes(roleId).length, 0);
});

test("记忆反思写入被拒且未落盘，其他日记不能阻止五分钟后的重试", async t => {
  const entry = "玉兰树只剩一朵了。";
  const { roleId, memory, model, run } = reflection(t, [
    tool("memory_write", { action: "diary", mode: "append", diaryId: randomUUID(), content: "待补的花期。" }),
    () => { throw new Error("OFFLINE_AFTER_REJECTED_WRITE"); },
    tool("memory_write", { action: "diary", mode: "create", content: entry }), quiet(),
  ]);
  memory.createDiary(roleId, { content: "别的日子。" });
  const failed = await run();
  assert.equal(failed.status, "pending");
  assert.equal(failed.retry, "2026-11-11T10:20:00.000Z");
  assert.equal(memory.listDiaries(roleId).length, 1);
  const retried = await run(5);
  assert.equal(retried.status, "completed");
  assert.equal(retried.attempts, 2);
  assert.equal(model.requests.length, 4);
  assert.ok(memory.listDiaries(roleId).some(d => memory.getDiary(roleId, d.diaryId).content === entry));
});

for (const [scenario, plan, ending, line, next, answer] of [
  ["即发", "去东堤修船", "修船的事搁下。", "我周一给你把肩带缝好。", "要用什么线？", "我有麻线。"],
  ["缓发", "看露天电影", "电影不看了。", "电影不看了。九点我来门口接你。", "带伞吗？", "带一把吧。"],
  ["同文", "去郊外拍月食", "今晚不去拍月食。", "今晚不去拍月食。", "天气不好？", "云太厚。"],
  ["缺凭据", "去修钟楼", "钟楼封了。", "我会替你问问学徒的名额。", "那边忙吗？", "有点。"],
] as const) {
  test(`同轮成果与主窗原话分开整理（${scenario}）`, async t => {
    let scheduleId: string | undefined;
    let beforeClose = () => {};
    const { f, roleId, autonomy, wake } = day(t, [
      () => tool("autonomy_schedule_cancel", { scheduleId, expectedRevision: 1 }),
      tool("autonomy_share", { content: line }),
      () => { beforeClose(); return reply(ending); },
      reply(answer),
    ]);
    if (scenario === "缺凭据") beforeClose = () => withStorage(f, ({ business: { db } }) => {
      // 模拟恢复时只有消息行，无法核实是本次主动发布。
      assert.equal(db.prepare("DELETE FROM execution_stream_events WHERE window_id=? AND event_type='message_completed'")
        .run(f.windowId).changes, 1);
    });
    autonomy.setShareTypingProbe(() => scenario === "缓发");
    scheduleId = autonomy.scheduleWake(roleId, { wakeAt: "2026-10-17T20:00:00Z", intent: plan }).scheduleId;
    const { executionId } = await wake("看看要不要改安排。");
    autonomy.setShareTypingProbe(() => false);
    if (scenario === "缓发") autonomy.flushShares(roleId);
    const start = { roleId, budgetChars: 6000, outputReserveChars: 1200, now: "2026-10-16T15:44:00Z" };
    withStorage(f, ({ business: { db } }) => {
      const memory = new MemoryStore(db);
      assert.equal(memory.startBatch(start), null); // 直聊末轮还没放行。
      assert.deepEqual(db.prepare(`SELECT m.content FROM messages m JOIN evidence_records e ON e.source_id=m.message_id
        JOIN autonomy_evidence_policy p USING(evidence_id) WHERE e.execution_id=? AND p.disposition='priority'`)
        .pluck().all(executionId), [ending]);
    });
    f.app.conversation.submitMessage(roleId, f.windowId, {
      submissionId: randomUUID(), sourcePlatform: "nowadays", channel: "phone", content: next,
    });
    await f.app.conversation.waitForIdle(roleId);
    withStorage(f, ({ business: { db } }) => {
      const memory = new MemoryStore(db);
      const items = memory.startBatch(start)?.evidence ?? [];
      if (scenario === "同文" || scenario === "缺凭据") return assert.deepEqual(items, []);
      assert.deepEqual(items.map(e => e.content), [line]);
      const { sourceId, evidenceId } = items[0]!.evidence;
      assert.equal(memory.evidenceMessageContext("message", sourceId).publishedReply, true);
      assert.ok(new ExperienceResolver(db, roleId, directAudience(roleId, f.windowId, "phone")).evidence(evidenceId));
    });
  });
}
