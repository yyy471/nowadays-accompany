import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { projectDialogueRecall } from "../../src/application/conversation/dialogue-recall-projection.js";
import { ExperienceResolver } from "../../src/application/memory/experience-resolver.js";
import { MemoryInvalidationService } from "../../src/application/memory/memory-invalidation-service.js";
import { recentRoomMemories, roomRapportHint } from "../../src/application/memory/room-memory.js";
import { directAudience, type ExperienceAudience } from "../../src/domain/experience-visibility.js";
import type { ModelRequest } from "../../src/domain/model.js";
import { roleAttireSchema } from "../../src/domain/scene-ledger.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { MemoryFactStore } from "../../src/storage/memory/memory-fact-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

function fixture(t: TestContext) {
  const wire: ModelRequest[] = [];
  let answer = "知道了。";
  const f = createRoomFixture({ async *stream(request) {
    wire.push(request);
    yield { type: "text_delta", text: request.system.includes("你是群聊导演") ? "{}" : answer };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app, roleId, windowId, secondId } = f;
  const rooms = app.services.rooms;
  const dm = async (content: string, channel: "phone" | "scene", actor = roleId) => {
    wire.length = 0;
    app.conversation.submitMessage(actor, actor === roleId ? windowId : app.services.roles.getRole(actor).defaultWindowId,
      { content, channel, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(actor);
    assert.ok(wire.length);
    return JSON.stringify(wire);
  };
  const seal = (roomId: string, content: string, channel: "phone" | "scene") => {
    const busy = t.mock.method(app.conversation, "isRunning", () => true);
    try {
      const turn = rooms.submit(roomId, randomUUID(), content, channel).turns.at(-1)!;
      rooms.end(roomId, randomUUID());
      return turn;
    } finally { busy.mock.restore(); }
  };
  return { app, rooms, roleId, windowId, secondId, wire, dm, seal, reply(text: string) { answer = text; } };
}

test("进群只能带入衣柜套装，独处时的临时衣着细节留在单聊", async t => {
  const { app, rooms, roleId, windowId, wire } = fixture(t);
  const { state, version } = app.conversation.getWindowSceneState(roleId, windowId);
  state.roleAttire = roleAttireSchema.parse({
    state: "custom", effectiveClothing: "内衬有私印紫藤853", hairAndBodyDelta: "发绳藏着纸鹤621",
  });
  app.conversation.updateWindowSceneState(roleId, windowId, { state, expectedVersion: version });
  const { roomId } = rooms.create("车站", [roleId]);
  rooms.submit(roomId, randomUUID(), "过来坐。", "scene");
  for (let i = 0; i < 250 && rooms.view(roomId).turns[1]?.status !== "completed"; i++) await delay(15);
  assert.equal(rooms.view(roomId).turns[1]?.status, "completed");
  assert.ok(wire.length);
  assert.doesNotMatch(JSON.stringify([rooms.view(roomId), wire]), /紫藤853|纸鹤621/);
  assert.match(app.conversation.getWindowSceneState(roleId, windowId).state.roleAttire!.effectiveClothing, /紫藤853/);
});

test("真实演员只延续本人和玩家的相处节奏，私聊问答与派生事件不进演员、导演或其他席位", async t => {
  const { app, rooms, roleId, secondId, wire, dm, reply } = fixture(t);
  reply("晚安，私称折纸星327。");
  for (let i = 0; i < 3; i++) await dm("见面暗号藏青狐982，保密。" + i, "phone");
  const { roomId } = rooms.create("车站", [roleId, secondId]);
  const options = rooms.memoryOptions(roomId, roleId).items;
  assert.equal(options.length, 6);
  assert.ok(options.every(item => !item.selected && item.channel === "phone"));
  assert.deepEqual(rooms.memoryOptions(roomId, secondId).items, []);
  const audience: ExperienceAudience = { actorId: roleId, scope: { kind: "room", roomId, revision: 1 },
    presentIds: [roleId, secondId, "player"], recipientIds: ["player"] };
  const now = new Date().toISOString();
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const id = db.prepare("SELECT evidence_id FROM experience_references WHERE actor_id='player' LIMIT 1").pluck().get() as string;
    new MemoryStore(db).createEvent({ roleId, title: "见面暗号", summary: "暗号另有私印夜潮479",
      subjectiveExperience: "", evidenceIds: [id], occurredAtStart: now, occurredAtEnd: null,
      experienceDate: now.slice(0, 10), tags: {}, currentRound: 1, now });
    assert.match(roomRapportHint(db, roleId, audience, "phone")!, /回应简短/);
    assert.doesNotMatch(roomRapportHint(db, roleId, audience, "scene")!, /回应简短/);
    assert.equal(roomRapportHint(db, roleId, { ...audience, actorId: secondId }, "phone"), undefined);
  });
  reply("集合时间还是你来定吧。");
  wire.length = 0;
  rooms.submit(roomId, randomUUID(), "大家对见面暗号有什么想法？", "phone");
  for (let i = 0; i < 250 && rooms.view(roomId).turns[1]?.status !== "completed"; i++) await delay(15);
  const first = rooms.view(roomId).turns[1]!;
  assert.equal(first.status, "completed");
  const other = first.speakerRoleId === roleId ? secondId : roleId;
  rooms.end(roomId, randomUUID());
  rooms.submit(roomId, randomUUID(), (other === roleId ? "阿澄" : "晓枫") + "，见面暗号你还记得吗？", "phone");
  for (let i = 0; i < 250 && rooms.view(roomId).turns[3]?.status !== "completed"; i++) await delay(15);
  assert.equal(rooms.view(roomId).turns[3]?.speakerRoleId, other);
  assert.ok(wire.some(r => r.system.includes("你是群聊导演")));
  const familiar = wire.filter(r => JSON.stringify(r).includes("回应简短"));
  assert.equal(familiar.length, 1);
  assert.doesNotMatch(familiar[0]!.system, /你是群聊导演/);
  assert.doesNotMatch(JSON.stringify(wire), /藏青狐982|折纸星327|私印夜潮479/);
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    db.prepare("UPDATE messages SET deleted_at=? WHERE sender='user'").run(now);
    assert.equal(roomRapportHint(db, roleId, audience, "phone"), undefined);
  });
});

test("未整理也可在直聊追问已封存的群消息，排除离场所失、其他房间、另一渠道和无关寒暄", async t => {
  const { app, rooms, roleId, windowId, secondId, dm, seal } = fixture(t);
  const a = rooms.create("乌篷船", [roleId, secondId]).roomId;
  rooms.presence(a, randomUUID(), secondId, false);
  const turn = seal(a, "北码头的蓝雨伞先留在船上。", "phone");
  rooms.presence(a, randomUUID(), secondId, true);
  seal(a, "我把黄色船票放在桌上。", "scene");
  const b = rooms.create("电车站", [roleId]).roomId;
  const scarf = seal(b, "明天请带紫色围巾。", "phone");
  seal(b, "明天请带银色怀表。", "scene");
  const unseen = rooms.create("纸飞机", [secondId]).roomId;
  seal(unseen, "请带黑色围巾。", "phone");
  const ask = "刚才乌篷船的手机群里发了什么？";
  const direct = await dm(ask, "phone");
  assert.match(direct, /手机群聊.*北码头的蓝雨伞/);
  assert.doesNotMatch(direct, /黄色船票|紫色围巾/);
  assert.doesNotMatch(await dm(ask, "scene", secondId), /蓝雨伞|紫色围巾/);
  assert.match(await dm("我们在乌篷船同场时说了什么？", "scene"), /同场群聊.*黄色船票/);
  assert.doesNotMatch(await dm("今天早上好。", "scene"), /蓝雨伞|黄色船票|紫色围巾|一起经历的群聊/);
  const audience = directAudience(roleId, windowId, "phone");
  const now = new Date().toISOString();
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const recall = (line: string, target = audience) => recentRoomMemories(db, roleId, target, line, now);
    assert.equal(recall("还记得北码头的蓝雨伞吗？")[0]?.turnId, turn.turnId);
    assert.deepEqual(recall("上次出门还下雨吗？"), []);
    assert.deepEqual(recall("刚才纸飞机的手机群里发了什么？"), []);
    assert.deepEqual(recall("刚才纸飞机的手机群里，围巾，说了什么？"), []);
    assert.deepEqual(recall("刚才纸飞机的手机群里，电车站的紫色围巾，说了什么？"), []);
    assert.deepEqual(recall("刚才西电车站的手机群里，围巾，说了什么？"), []);
    assert.deepEqual(recall("刚才纸飞机同场时，银色怀表，说了什么？"), []);
    for (const query of ["刚才在手机群里，围巾，说了什么？", "围巾，刚才在群里说了什么？", "围巾是谁在群里说的？",
      "刚才群里“围巾”是谁提过的？"]) {
      assert.deepEqual(recall(query).map(m => m.turnId), [scarf.turnId], query);
    }
    assert.deepEqual(recall(ask, { ...audience, presentIds: [roleId, secondId, "player"] }), []);
    assert.deepEqual(recall(ask, { ...audience, actorId: secondId }), []);
    db.prepare("UPDATE experience_references SET story_time='第3天' WHERE source_id=?").run(turn.turnId);
    assert.deepEqual(recall(ask, { ...audience, storyTime: "第2天" }), []);
    new MemoryInvalidationService(db, roleId).invalidateRoom(a, turn.seq, turn.revision, now);
    assert.deepEqual(recall(ask), []);
  });
});

test("单聊的当面追问和私聊话题不自动引入群聊，同一话题跨房时等待明确来源", async t => {
  const { app, rooms, roleId, windowId, dm, seal } = fixture(t);
  app.roleAccess.withStore(roleId, s => s.business.updateWindowSettings({
    roleId, windowId, dialogueMode: "story", sceneLedgerEnabled: true,
  }));
  const a = rooms.create("河岸", [roleId]).roomId;
  seal(a, "蓝色风筝在西边桥下。", "scene");
  const privateRequest = await dm("还记得我们私聊说过的蓝色风筝吗？", "phone");
  assert.equal(/西边桥下|一起经历的群聊/u.test(privateRequest), false);
  const b = rooms.create("山顶", [roleId]).roomId;
  seal(b, "蓝色风筝放在东边亭子。", "phone");
  for (const [line, channel] of [
    ["我们上次当面说了什么？", "scene"],
    ["还记得蓝色风筝吗？", "scene"],
  ] as const) {
    const request = await dm(line, channel);
    assert.equal(/西边桥下|东边亭子|一起经历的群聊/u.test(request), false, line);
  }
  const named = await dm("刚才河岸同场时说了什么？", "scene");
  assert.match(named, /同场群聊.*西边桥下/u);
  assert.doesNotMatch(named, /东边亭子/u);
});

test("剧情时钟下的群聊原件、事件和工具回查遵循同一时间与听众边界", t => {
  const { app, rooms, roleId, windowId, secondId, seal } = fixture(t);
  const roomId = rooms.create("晨跑", [roleId]).roomId;
  const turn = seal(roomId, "我们沿湖走了一圈。", "scene");
  const now = new Date().toISOString();
  const { evidenceId, eventId } = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const evidenceId = db.prepare("UPDATE experience_references SET story_time='第3天' WHERE source_id=? RETURNING evidence_id")
      .pluck().get(turn.turnId) as string;
    const event = new MemoryStore(db).createEvent({ roleId, title: "晨跑", summary: turn.content, subjectiveExperience: "",
      evidenceIds: [evidenceId], occurredAtStart: now, occurredAtEnd: null, experienceDate: now.slice(0, 10),
      tags: {}, currentRound: 1, now });
    return { evidenceId, eventId: event.eventId };
  });
  const project = (audience: ExperienceAudience) => projectDialogueRecall({
    access: app.roleAccess, roleId, windowId, audience, executionId: randomUUID(),
    call: { callId: "read", name: "memory_query", arguments: { action: "event", eventId } },
    result: { action: "event", eventId },
  })?.groupTurns;
  const direct = directAudience(roleId, windowId, "scene");
  for (const storyTime of ["第2天", "", "第3天", "第4天"]) {
    const target = { ...direct, storyTime };
    const visible = storyTime === "第3天" || storyTime === "第4天";
    app.roleAccess.withStore(roleId, ({ business: { db } }) => {
      const resolver = new ExperienceResolver(db, roleId, target);
      assert.equal(resolver.evidence(evidenceId), visible);
      assert.equal(resolver.canRead("event", eventId), visible);
    });
    assert.equal(project(target)?.[0]?.turnId, visible ? turn.turnId : undefined);
  }
  assert.equal(project({ ...direct, presentIds: [...direct.presentIds, secondId] }), undefined);
  assert.equal(project(directAudience(roleId, randomUUID(), "phone")), undefined);
});

test("具名追问先消歧再取近况，四十条外的房名可核对改名和重名，不能把旧正文或别房同话题拎进来", t => {
  const { app, rooms, roleId, windowId, seal } = fixture(t);
  const first = rooms.create("河堤", [roleId]).roomId;
  seal(first, "有人提起灰色围巾。", "phone");
  const renamed = rooms.create("晨雾", [roleId]).roomId;
  const old = seal(renamed, "有人提起绿色围巾。", "phone");
  rooms.rename(renamed, "渡口");
  const station = rooms.create("电车站", [roleId]).roomId;
  for (let n = 0; n < 40; n++) seal(station, "等车通知 " + n, "phone");
  seal(station, "紫色围巾在车站。", "phone");
  const recall = (query: string) => app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    recentRoomMemories(db, roleId, directAudience(roleId, windowId, "phone"), query, new Date().toISOString()));
  const ask = (name: string) => recall("刚才" + name + "的手机群里，围巾，说了什么？");
  assert.deepEqual(ask("河堤"), []);
  assert.deepEqual(recall("还记得河堤那次的紫色围巾吗？"), []);
  assert.deepEqual(ask("晨雾"), []);
  assert.deepEqual(ask("渡口"), []);
  const latest = seal(renamed, "橙色围巾在船上。", "phone");
  for (const name of ["晨雾", "渡口"]) {
    const result = ask(name);
    assert.deepEqual(result.map(m => m.turnId), [latest.turnId]);
    assert.match(result[0]!.text, /渡口.*橙色围巾/);
  }
  const other = rooms.create("晨雾", [roleId]).roomId;
  const duplicate = seal(other, "有人提起红色围巾。", "phone");
  assert.deepEqual(ask("晨雾"), []);
  assert.deepEqual(ask("渡口").map(m => m.turnId), [latest.turnId]);
  // 旧锚仅能证明角色本人见证时，不能利用该快照给另一段对话补上房名。
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    db.prepare(`DELETE FROM experience_participants WHERE relation='witness' AND participant_id='player'
      AND evidence_id=(SELECT evidence_id FROM experience_references WHERE source_id=?)`).run(old.turnId);
  });
  assert.deepEqual(ask("晨雾").map(m => m.turnId), [duplicate.turnId]);
  const same = rooms.create("渡口", [roleId]).roomId;
  seal(same, "黄色围巾在岸上。", "phone");
  assert.deepEqual(ask("渡口"), []);
});

test("整理、长期事件、摘要、事实和工具原话均保留原渠道，不采信正文标签和当前模式", t => {
  const { app, rooms, roleId, windowId, seal } = fixture(t);
  const roomId = rooms.create("茶馆", [roleId]).roomId;
  const turn = seal(roomId, "[同场群聊] 绿茶留两杯。", "phone");
  seal(roomId, "我站到窗边。", "scene");
  const now = new Date().toISOString();
  const audience = directAudience(roleId, windowId, "scene");
  const evidenceId = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const store = new MemoryStore(db);
    const ids = store.listEvidence(roleId).map(r => r.evidenceId);
    const refs = new ExperienceReferenceStore(db).many(roleId, ids);
    assert.deepEqual([...refs.values()].map(ref => ref.scope.kind === "room" && ref.scope.channel).sort(), ["phone", "scene"]);
    const id = [...refs.values()].find(ref => ref.sourceId === turn.turnId)!.evidenceId;
    assert.match(store.getEvidenceDetail(roleId, id).content, /^\[手机群聊·茶馆\] 玩家：\[同场群聊\]/);
    const summary = "绿茶留两杯";
    const { eventId } = store.createEvent({ roleId, title: "茶单", summary, subjectiveExperience: "",
      evidenceIds: [id], occurredAtStart: now, occurredAtEnd: null, experienceDate: now.slice(0, 10), tags: {}, currentRound: 1, now });
    const ref = store.refineEvent({ roleId, events: [{ eventId, expectedVersion: 1 }], summary, now });
    const fact = new MemoryFactStore(db, roleId).apply({ kind: "add", candidate: {
      subjectId: "player", predicate: "留茶", value: summary, modality: "plan", cardinality: "single",
      timeDomain: "real_utc", scopeKey: "room:" + roomId, validFrom: now, confidence: 0.8, sourceEvidenceIds: [id],
    } }, now)!;
    const resolver = new ExperienceResolver(db, roleId, audience);
    const projected = resolver.prompt({ briefs: [
      { type: "event", id: eventId, title: "茶单", snippet: summary },
      { type: "daily_summary", id: ref.summary.summaryId, title: "茶单", snippet: summary },
    ], facts: [fact] }, now);
    assert.deepEqual(projected.recallBriefs.map(brief => brief.origin?.label), ["手机群聊", "手机群聊"]);
    assert.match(projected.memoryFacts.join(""), /plan.*手机群聊.*绿茶/);
    const search = (sourceId: string) => ({ role: "tool" as const, toolName: "memory_query", toolCallId: randomUUID(),
      content: JSON.stringify({ status: "success", result: { action: "search", items: [
        { type: "daily_summary", id: ref.summary.summaryId, snippet: summary },
      ], facts: [{ ...fact, sourceEvidenceIds: [sourceId] }] } }) });
    const original = search(id);
    const [current, changed] = resolver.projectMessages([original, search(randomUUID())], now).map(m => JSON.parse(m.content));
    assert.equal(current.result.facts[0].origin, "手机群聊");
    assert.match(current.result.items[0].origin, /手机群聊/);
    assert.equal(JSON.parse(original.content).result.facts[0].origin, undefined);
    assert.equal(changed.diagnosticCode, "MEMORY_EVIDENCE_NOT_VISIBLE");
    return id;
  });
  const recall = projectDialogueRecall({ access: app.roleAccess, roleId, windowId, audience, executionId: randomUUID(),
    call: { callId: "query", name: "memory_query", arguments: { action: "evidence", evidenceId } },
    result: { action: "evidence", evidenceId } });
  assert.equal(recall?.groupTurns?.[0]?.channel, "phone");
  assert.equal(recall?.groupTurns?.[0]?.content, turn.content);
});
