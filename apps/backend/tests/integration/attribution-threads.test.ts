import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { BehaviorContextFactory } from "../../src/application/memory/behavior-context-factory.js";
import { CharacterThreadService } from "../../src/application/memory/character-thread-service.js";
import { submitRethink } from "../../src/application/memory/memory-rethink.js";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import type { MemoryModelPort } from "../../src/domain/memory.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { CharacterThreadStore } from "../../src/storage/memory/character-thread-store.js";
import { upsertEvidence } from "../../src/storage/memory/evidence.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { readEventClaims } from "../../src/storage/memory/memory-store-types.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { interactionMessage } from "../fixtures/interaction-evidence.js";

const now = "2026-08-17T08:00:00.000Z";

function setup(t: TestContext) {
  const user = new RoleStore(":memory:");
  t.after(() => user.close());
  const { db } = user;
  const roleId = randomUUID();
  const { window: { windowId } } = user.createRoleRecord({
    roleId, displayName: "伍汀", definitionText: "小镇志愿者", definitionPayload: {}, initialState: {},
  });
  const memory = new MemoryStore(db);
  const audience = directAudience(roleId, windowId, "scene");
  const say = (content: string) => interactionMessage(user, roleId, windowId, content, now);
  async function form(form: MemoryModelPort["form"], budgetChars?: number) {
    const service = new MemoryService(memory, { form }, { now: () => new Date(now), ...(budgetChars && { budgetChars }) });
    service.enqueueManual(roleId);
    const batch = await service.runBatch(roleId, { includeAllPending: true });
    assert.equal(batch.status, "completed", JSON.stringify(batch));
  }
  return { db, user, roleId, windowId, memory, audience, say, form };
}

function promise(description: string, ...sourceEvidenceIds: string[]) {
  return { kind: "promise" as const, subjectIds: ["player"], description, sourceEvidenceIds, salience: 1 };
}

test("灯塔值守的疑问和转述不能当作接班，同批的有限应允和个人想法仍可浮现", async t => {
  const { db, roleId, audience, say, form } = setup(t);
  const question = say("今夜要我去灯塔值守吗？");
  const reported = say("巡夜人说：“我答应校对航图。”");
  const accepted = say("“我只答应校准雾钟。”");
  const felt = "我想在灯塔多待一会儿";
  const agreed = "玩家只答应校准雾钟";
  await form(async () => ({ operations: [], characterThreads: [
    promise("用户答应去灯塔值守", question, accepted),
    promise("用户答应校对航图", reported),
    promise(agreed, accepted),
    { ...promise(felt, question), kind: "personal_wish", subjectIds: [roleId], salience: 0.5 },
  ] }));
  const active = new CharacterThreadStore(db, roleId).list("direct", now);
  assert.deepEqual(active.map(t => t.description).sort(), [felt, agreed].sort());
  const query = "值守的灯塔上挂着雾钟和航图";
  const direct = new BehaviorContextFactory(db, roleId, audience, { mode: "direct", query, userLine: query });
  const hints = JSON.stringify(direct.create({ briefs: [] }, now, 0));
  assert.match(hints, /我想在灯塔多待一会儿/u);
  assert.doesNotMatch(hints, /用户答应/u);
  const wake = new BehaviorContextFactory(db, roleId, audience, { mode: "autonomy", query: "", reflection: true });
  assert.equal(wake.recallQuery("", now), agreed);
  assert.match(JSON.stringify(wake.create({ briefs: [] }, now, 0)), /玩家只答应校准雾钟/u);
});

test("独处重想不得把玩家问路写成领队，旧版误记也不能重新进入整理或投影", t => {
  const { db, roleId, say, audience } = setup(t);
  const ask = say("溶洞探路那趟需要我领队吗？");
  const candidate = promise("玩家答应溶洞探路时领队", ask);
  const prior = promise("溶洞探路", ask);
  const good = promise("下周清点岩样", say("我们说好下周清点岩样。"));
  submitRethink(db, roleId, {
    threadCandidates: [candidate, prior, good], factCandidates: [], preferenceCandidates: [], unresolvedConflicts: [],
  }, audience, now);
  const store = new CharacterThreadStore(db, roleId);
  assert.deepEqual(store.list("direct", now).map(t => t.description), [good.description]);
  // 模拟旧版只依据话题重合就激活的记录，不迁移、不删除。
  const threadId = randomUUID();
  store.insert({ ...candidate, roleId, threadId, timelineKey: "real", scopeKey: "direct", status: "candidate",
    occurredAt: now, ignoredCount: 0, revision: 1 }, now);
  const threads = new CharacterThreadService(db, roleId);
  assert.deepEqual(threads.project(audience, now, "溶洞探路", false), []);
  assert.deepEqual(threads.review("溶洞探路", now), []);
  assert.equal(store.get(threadId)?.description, candidate.description);
});

test("蜂场群只记本人认领的分工，不能借旁人的保证或本人转述挂上角色承诺", async t => {
  const { db, roleId, form, memory } = setup(t);
  const roomId = randomUUID(), other = randomUUID();
  const own = "我负责清理蜂箱。", theirs = "我保证换完遮阴网。", impression = "我猜景青很怕晒。";
  const quoted = "我答应借出防护服。";
  function post(seq: number, actorId: string, content: string) {
    const sourceId = randomUUID();
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)")
      .run(sourceId, roomId, "蜂场", 1, seq, actorId, actorId === roleId ? "伍汀" : "景青", content, now);
    upsertEvidence(db, { roleId, sourceKind: "group_turn", sourceId, windowId: null, taskId: null, executionId: null,
      sourceStatus: "completed", occurredAt: now, localDate: now.slice(0, 10),
      room: { actorId, witnessIds: [roleId, other], recipientIds: [], revision: 1 } }, now);
  }
  post(1, other, theirs);
  post(2, roleId, "“" + own + "”");
  post(3, roleId, "场长说：“" + quoted + "”");
  await form(async ({ evidence }) => {
    const id = (line: string) => evidence.find(e => e.content.includes(line))!.evidenceId;
    return { operations: [{
      op: "create_event", title: "蜂场排班", summary: "商量蜂场的杂事。", localKey: "apiary",
      occurredAtStart: now, experienceDate: now.slice(0, 10), evidenceIds: evidence.map(e => e.evidenceId),
      claims: [
        { kind: "commitment", text: theirs, evidenceId: id(theirs) },
        { kind: "commitment", text: quoted, evidenceId: id(quoted) },
        { kind: "commitment", text: own, evidenceId: id(own) },
        { kind: "impression", text: impression, evidenceId: id(theirs) },
      ],
    }] };
  });
  const id = memory.listEvents(roleId)[0]!.eventId;
  assert.deepEqual(readEventClaims(db, roleId, id).map(c => [c.kind, c.text]),
    [["commitment", own], ["impression", impression]]);
  const body = memory.getSearchDocument(roleId, "event", id)!.body;
  assert.match(body, /角色承诺.*我负责清理蜂箱/u);
  assert.doesNotMatch(body, /角色承诺.*(?:遮阴网|防护服)/u);
});

test("花市摆摊不能截掉玩家的时限，完整应允和旁边的问句分别取证", async t => {
  const { db, roleId, form, say } = setup(t);
  const one = say("我答应代看花摊，只到午饭前。");
  const two = say("“我负责清点花盆。麻绳放在哪儿？”");
  await form(async () => ({ operations: [], characterThreads: [
    promise("用户答应代看花摊", one),
    promise("用户答应代看花摊，只到午饭前", one),
    promise("玩家负责清点花盆", two),
  ] }));
  assert.deepEqual(new CharacterThreadStore(db, roleId).list("direct", now).map(t => t.description).sort(),
    ["用户答应代看花摊，只到午饭前", "玩家负责清点花盆"].sort());
});

test("互聊镜像按实际说话者核对分工，正文有换行仍可引用本人台词", async t => {
  const { db, roleId, form, memory } = setup(t);
  const sessionId = randomUUID(), peer = randomUUID();
  db.prepare(`INSERT INTO role_exchange_sessions
    (sessionId,initiatorRoleId,targetRoleId,initiatorName,targetName,topic,status,maxTurns,turnCount,startedAt,endedAt)
    VALUES(?,?,?,'湛夏','伍汀','天文展','completed',2,2,?,?)`).run(sessionId, peer, roleId, now, now);
  const mine = "我保证带上星图。\n我负责架设望远镜。", other = "我答应布置展板。";
  for (const [index, actorId, name, content] of [[1, peer, "湛夏", other], [2, roleId, "伍汀", mine]] as const) {
    const sourceId = randomUUID();
    db.prepare("INSERT INTO role_exchange_turns VALUES(?,?,?,?,?,?,?)").run(sessionId, index, sourceId, actorId, name, content, now);
    upsertEvidence(db, { roleId, sourceKind: "role_exchange", sourceId, sourceStatus: "completed", occurredAt: now,
      localDate: now.slice(0, 10), windowId: null, taskId: null, executionId: null }, now);
  }
  await form(async ({ evidence }) => ({ operations: [{
    op: "create_event", title: "天文展", summary: "讨论展场布置。", localKey: "expo",
    occurredAtStart: now, experienceDate: now.slice(0, 10), evidenceIds: evidence.map(e => e.evidenceId),
    claims: evidence.map(e => ({ kind: "commitment", text: JSON.parse(e.content).turn.content, evidenceId: e.evidenceId })),
  }] }));
  const eventId = memory.listEvents(roleId)[0]!.eventId;
  assert.deepEqual(readEventClaims(db, roleId, eventId).map(c => [c.kind, c.text]), [["commitment", mine]]);
});

test("无线电社两项分工可独立核销，角色的断言不能代替玩家履约，重放也不复活约定", async t => {
  const { db, user, roleId, windowId, audience, say, form } = setup(t);
  const conversation = new ConversationStore(db, roleId);
  function turn(content: string, reply: string) {
    const { message } = user.submitMessage(roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays" }, now);
    const { executionId } = conversation.beginExecution({ windowId, now })!.execution;
    conversation.commitConversation({ executionId, content: reply, statePatch: {}, now });
    return db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(message.messageId) as string;
  }
  const id = turn("我答应归还发报机。我负责清点铜线。", "“你已经归还发报机了。”");
  turn("台历还在吗？", "“窗边。”");
  const threads = new CharacterThreadService(db, roleId);
  const store = new CharacterThreadStore(db, roleId);
  const radio = promise("玩家答应归还发报机", id), wire = promise("玩家负责清点铜线", id);
  const first = threads.propose(radio, now)!, second = threads.propose(wire, now)!;
  assert.notEqual(first.threadId, second.threadId);
  const change = { threadId: first.threadId, expectedRevision: first.revision, status: "resolved" as const, reason: "玩家已额外缴清押金" };
  await form(async ({ evidence }) => ({ operations: [], threadChanges: [{
    ...change, evidenceId: evidence.find(e => e.sender === "assistant")!.evidenceId,
  }] }));
  assert.equal(store.get(first.threadId)?.status, "active");
  const recall = () => threads.recallPromise("归还发报机的承诺呢？", audience, now)!;
  assert.doesNotMatch(recall(), /押金|已经归还/u);
  assert.equal(threads.change({ ...change, evidenceId: say("如果我已归还发报机，你还用登记吗？") }, now), undefined);
  assert.equal(threads.change({ ...change, evidenceId: say("我已归还发报机。") }, now)?.status, "resolved");
  assert.match(recall(), /用户原话.*我已归还发报机/u);
  assert.doesNotMatch(recall(), /押金/u);
  assert.equal(store.get(second.threadId)?.status, "active");
  assert.equal(threads.change({ threadId: second.threadId, expectedRevision: second.revision, status: "abandoned",
    reason: "撤销", evidenceId: say("清点铜线的约定取消。") }, now)?.status, "abandoned");
  for (const [proposal, thread] of [[wire, second], [radio, first]] as const)
    assert.equal(threads.propose(proposal, now)?.threadId, thread.threadId);
  assert.deepEqual(store.list("direct", now), []);
});

function craftRoom(t: TestContext) {
  const fixture = setup(t);
  const { roleId, db } = fixture;
  const roomId = randomUUID();
  let seq = 0;
  function post(actorId: string, content: string) {
    const sourceId = randomUUID();
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)")
      .run(sourceId, roomId, "纸艺🪁", 1, ++seq, actorId === "player" ? null : actorId,
        actorId === "player" ? "玩家" : "伍汀", content, now);
    upsertEvidence(db, { roleId, sourceKind: "group_turn", sourceId, windowId: null, taskId: null, executionId: null,
      sourceStatus: "completed", occurredAt: now, localDate: now.slice(0, 10),
      room: { actorId, witnessIds: [roleId], recipientIds: [actorId === "player" ? roleId : "player"], revision: 1, channel: "scene" } }, now);
    return db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(sourceId) as string;
  }
  return { ...fixture, roomId, post, threads: new CharacterThreadService(db, roleId) };
}

test("纸艺群的询问不能替玩家认领折扇，自己的愿望和无主语约定照常保留", async t => {
  const { db, roleId, form, roomId, post, threads } = craftRoom(t);
  const query = post(roleId, "能请你给折扇题词吗？");
  const who = post("player", "我负责装订册页。");
  const when = post("player", "我们约好端午去逛纸坊。");
  await form(async () => ({ operations: [], characterThreads: [
    promise("用户答应给折扇题词", query), promise("玩家负责装订册页", who), promise("端午去逛纸坊", when),
    { ...promise("我想自己画一柄折扇", query), kind: "personal_wish", subjectIds: [roleId] },
  ] }));
  const saved = new CharacterThreadStore(db, roleId).list("room:" + roomId, now);
  assert.deepEqual(saved.map(t => t.description).sort(), ["玩家负责装订册页", "端午去逛纸坊", "我想自己画一柄折扇"].sort());
  const binding = saved.find(t => t.description.includes("册页"))!;
  const change = { threadId: binding.threadId, expectedRevision: binding.revision, status: "resolved" as const, reason: "已经完成" };
  assert.equal(threads.change({ ...change, evidenceId: post(roleId, "你已经完成册页装订了。") }, now), undefined);
  assert.equal(threads.change({ ...change, evidenceId: post("player", "我已经完成册页装订。") }, now)?.status, "resolved");
});

test("封存群聊的频道与姓名按码点扣除，同条后段的应允不得在前段入库", async t => {
  const { db, roleId, form, roomId, post } = craftRoom(t);
  const first = "我答应裁剪窗花。", second = "我负责运送剪刀。";
  const id = post("player", first + second);
  const batch = Array.from("[同场群聊·纸艺🪁] 玩家：" + first).length;
  const before: string[][] = [];
  const saved = () => new CharacterThreadStore(db, roleId).list("room:" + roomId, now).map(t => t.description).sort();
  await form(async () => {
    before.push(saved());
    return { operations: [], characterThreads: [promise("用户答应裁剪窗花", id), promise("玩家负责运送剪刀", id)] };
  }, batch);
  assert.deepEqual(before, [[], ["用户答应裁剪窗花"]]);
  assert.deepEqual(saved(), ["用户答应裁剪窗花", "玩家负责运送剪刀"].sort());
});

test("群聊实践不能把待办当作送达，已做完的现场工作仍能记下", async t => {
  const { roleId, memory, post, form } = craftRoom(t);
  const draft = post(roleId, "明天我来发送售票通知。");
  const report = post("player", "我刚刚完成了舞台布置。");
  await form(async () => ({ operations: [{
    op: "create_event", localKey: "stage", title: "开幕前夕", summary: "商量演出准备。",
    evidenceIds: [draft, report], occurredAtStart: now, experienceDate: now.slice(0, 10),
    claims: [
      { kind: "practice", text: "按座位分批", evidenceId: draft,
        practice: { key: "通知", scope: "售票", outcome: "售票通知已经发送成功" } },
      { kind: "practice", text: "先挂幕布", evidenceId: report,
        practice: { key: "舞台", scope: "演出", outcome: "已完成舞台布置" } },
    ],
  }] }));
  const id = memory.listEvents(roleId)[0]!.eventId;
  const body = memory.getSearchDocument(roleId, "event", id)!.body;
  assert.doesNotMatch(body, /已经发送|按座位分批/u);
  assert.match(body, /已完成舞台布置/u);
});
