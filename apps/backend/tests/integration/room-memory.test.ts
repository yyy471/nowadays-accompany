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

function fixture(t: TestContext, reflect?: (request: ModelRequest) => string) {
  const wire: ModelRequest[] = [];
  let answer = "知道了。";
  const f = createRoomFixture({ async *stream(request) {
    wire.push(request);
    yield { type: "text_delta", text: request.system.includes("你是群聊导演") ? "{}" :
      request.system.includes("私人记忆判断") ? reflect?.(request) ?? '{"mode":"skip"}' : answer };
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
  async function group(roomId: string, content: string, channel: "phone" | "scene") {
    wire.length = 0;
    const index = rooms.view(roomId).turns.length + 1;
    rooms.submit(roomId, randomUUID(), content, channel);
    for (let i = 0; i < 250 && rooms.view(roomId).turns[index]?.status !== "completed"; i++) await delay(15);
    assert.equal(rooms.view(roomId).turns[index]?.status, "completed");
    rooms.end(roomId, randomUUID());
    return wire.filter(r => !r.system.includes("私人记忆判断"));
  }
  return { app, rooms, roleId, windowId, secondId, wire, dm, seal, group, reply(text: string) { answer = text; } };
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

test("K07 私聊原话只参与无工具的本人判断，未选用的内容、派生事件不进群聊演员或导演", async t => {
  const { app, rooms, roleId, secondId, wire, dm, reply } = fixture(t);
  const token = randomUUID().replaceAll("-", "");
  reply("晚安，私称折纸星327。");
  for (let i = 0; i < 3; i++) await dm("见面暗号藏青狐982，保密。" + token + i, "phone");
  const { roomId } = rooms.create("车站", [roleId, secondId]);
  const audience: ExperienceAudience = { actorId: roleId, scope: { kind: "room", roomId, revision: 1 },
    presentIds: [roleId, secondId, "player"], recipientIds: ["player"] };
  const now = new Date().toISOString();
  const hint = app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const id = db.prepare("SELECT evidence_id FROM experience_references WHERE actor_id='player' LIMIT 1").pluck().get() as string;
    new MemoryStore(db).createEvent({ roleId, title: "见面暗号", summary: "暗号另有私印夜潮479",
      subjectiveExperience: "", evidenceIds: [id], occurredAtStart: now, occurredAtEnd: null,
      experienceDate: now.slice(0, 10), tags: {}, currentRound: 1, now });
    const phone = roomRapportHint(db, roleId, audience, "phone");
    assert.ok(phone);
    assert.equal(roomRapportHint(db, roleId, audience, "scene"), phone);
    assert.equal(roomRapportHint(db, roleId, { ...audience, actorId: secondId }, "phone"), undefined);
    return phone;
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
  const familiar = wire.filter(r => JSON.stringify(r).includes(hint));
  assert.equal(familiar.length, 1);
  assert.doesNotMatch(familiar[0]!.system, /你是群聊导演/);
  const decisions = wire.filter(r => r.system.includes("私人记忆判断"));
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0]!.tools, []);
  assert.match(JSON.stringify(decisions), /藏青狐982/);
  assert.ok(JSON.stringify(decisions).includes(token));
  assert.ok(!JSON.stringify([wire.filter(r => !decisions.includes(r)), rooms.view(roomId)]).includes(token));
  assert.match(JSON.stringify(decisions), /折纸星327/);
  assert.doesNotMatch(JSON.stringify(decisions), /私印夜潮479/);
  assert.doesNotMatch(JSON.stringify(wire.filter(r => !decisions.includes(r))), /藏青狐982|折纸星327|私印夜潮479/);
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

test("留待独处只在下次本人主单聊提供一次接续依据，和同伴互不影响", async t => {
  const { roleId, secondId, rooms, dm, group, reply } = fixture(t, () => '{"mode":"later","source":1}');
  await dm("（我把复试通知递给你。）等没人的时候再说。", "scene");
  reply("先挑个靠窗的位置。");
  const { roomId } = rooms.create("出门", [roleId, secondId]);
  const turns = await group(roomId, "@阿澄 一会儿坐哪里？", "phone");
  assert.doesNotMatch(JSON.stringify([turns, rooms.view(roomId)]), /复试通知|回到两人之间/);
  reply("好。");
  assert.doesNotMatch(await dm("刚才还好吗？", "phone", secondId), /复试通知|回到两人之间/);
  const first = await dm("我回来啦。", "scene");
  assert.match(first, /回到两人之间/);
  assert.match(first, /复试通知/);
  assert.match(first, /先挑个靠窗的位置/);
  assert.doesNotMatch(await dm("那我们出发吧。", "phone"), /回到两人之间/);
});

test("明确回顾同一房间的群聊时保留本人私下接续意图，问另一房间时不插入", async t => {
  const { rooms, roleId, dm, group, seal } = fixture(t, () => '{"mode":"later","source":1}');
  const a = rooms.create("出游", [roleId]).roomId;
  const b = rooms.create("读书会", [roleId]).roomId;
  for (const target of ["出游", "读书会", "读书会的手机群"]) {
    await dm("下午要不要再谈谈下周的旅行？", "phone");
    await group(a, "正在考虑周末的滑雪行程。", "scene");
    seal(b, "下午来交换打折书单吧。", "scene");
    const channelMissing = target.includes("手机群");
    const direct = await dm(channelMissing ? "刚才在读书会的手机群里发了什么？" : "刚才在" + target + "的群里说了什么？", "phone");
    assert.equal(direct.includes("一起经历的群聊"), !channelMissing);
    assert.equal(direct.includes("回到两人之间"), target === "出游");
  }
});

test("待私下再谈的线索在封存原件或私聊依据失效后不再出现", async t => {
  const { app, rooms, roleId, dm, group } = fixture(t, () => '{"mode":"later","source":1}');
  const { roomId } = rooms.create("回家", [roleId]);
  for (const kind of ["room", "direct"]) {
    await dm("新同事的事还在等消息。", "phone");
    await group(roomId, "来挑张电影票吧。", "scene");
    const turn = rooms.view(roomId).turns.at(-1)!;
    app.roleAccess.withStore(roleId, ({ business: { db } }) => {
      if (kind === "room") new MemoryInvalidationService(db, roleId).invalidateRoom(roomId, turn.seq, turn.revision, new Date().toISOString());
      else db.prepare("UPDATE messages SET deleted_at=? WHERE sender='user'").run(new Date().toISOString());
    });
    assert.doesNotMatch(await dm("安顿好啦。", "phone"), /回到两人之间/);
  }
});

test("新话题能重新考虑已略过的私事，相同话题不反复判断，只做不说不给演员原因", async t => {
  const decisions: ModelRequest[] = [];
  const { rooms, roleId, dm, group } = fixture(t, request => {
    decisions.push(request);
    return decisions.length === 1 ? '{"mode":"skip"}' : '{"mode":"act","source":1,"cue":"主动接过整理工作"}';
  });
  await dm("刚刚通宵排版，今天的展览可能没力气帮忙了。", "phone");
  const { roomId } = rooms.create("计划", [roleId]);
  await group(roomId, "下午好。", "phone");
  await group(roomId, "下午好。", "phone");
  assert.equal(decisions.length, 1);
  const wire = await group(roomId, "展览还需要帮忙吗？", "phone");
  assert.equal(decisions.length, 2);
  assert.match(JSON.stringify(decisions.at(-1)), /通宵排版/);
  assert.match(JSON.stringify(wire), /主动接过整理工作/);
  assert.doesNotMatch(JSON.stringify(wire), /通宵排版/);
  await group(roomId, "展览还需要帮忙吗？", "phone");
  assert.equal(decisions.length, 2);
  await group(roomId, "展览还需要帮忙吗？", "scene");
  assert.equal(decisions.length, 3);
});

test("判断失败、失效来源、违反明示保密和夹带原句的动作都退回普通群聊", async t => {
  const attempts = ["无效", '{"mode":"mention","source":99,"cue":"来源不明"}',
    '{"mode":"mention","source":1,"cue":"换工作还没说"}', '{"mode":"act","source":1,"cue":"悄悄问换工作的事"}'];
  const { rooms, roleId, dm, group } = fixture(t, () => attempts.shift()!);
  await dm("我准备换工作，记得保密。", "phone");
  for (let i = 0; i < 4; ++i) {
    const { roomId } = rooms.create("聚会" + i, [roleId]);
    const wire = await group(roomId, "都坐吧。", "scene");
    assert.doesNotMatch(JSON.stringify(wire), /换工作|来源不明|本人此刻的取舍/);
  }
  assert.equal(attempts.length, 0);
});

test("最近窗口以外的事实和事件只定位本人有效单聊原件，其他房间与摘要的细节不进入判断", async t => {
  const { app, rooms, roleId, dm, group, seal, wire, reply } = fixture(t);
  await dm("这次借来的相机要在月底前归还。", "phone");
  await dm("借设备需要交一张收据。", "scene");
  const other = rooms.create("社团", [roleId]).roomId;
  const elsewhere = seal(other, "摄影基地的钥匙在右边。", "scene");
  const now = new Date().toISOString();
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const direct = db.prepare(`SELECT evidence_id FROM experience_references WHERE actor_id='player'
      AND scope_kind='direct' ORDER BY rowid`).pluck().all() as string[];
    const room = db.prepare("SELECT evidence_id FROM experience_references WHERE source_id=?").pluck().get(elsewhere.turnId) as string;
    const store = new MemoryStore(db);
    for (const evidenceIds of [[direct[0]!], [room]]) {
      store.createEvent({ roleId, title: "摄影基地", summary: "摄影基地的借用记录，摘要附注苍鹭。",
        subjectiveExperience: "", evidenceIds, occurredAtStart: now, occurredAtEnd: null, experienceDate: now.slice(0, 10),
        tags: {}, currentRound: 1, now });
    }
    new MemoryFactStore(db, roleId).apply({ kind: "add", candidate: {
      subjectId: "player", predicate: "摄影基地", value: "摄影基地的借用凭证", modality: "plan", cardinality: "single",
      timeDomain: "real_utc", scopeKey: "direct", validFrom: now, confidence: 0.8, sourceEvidenceIds: [direct[1]!],
    } }, now);
  });
  // 近期窗口全是结构化消息时仍应能回到更早的经历。
  reply(JSON.stringify({ ok: true }));
  for (let i = 0; i < 33; i++) await dm(JSON.stringify({ page: i }), "phone");
  reply("好的。");
  const { roomId } = rooms.create("郊游", [roleId]);
  const actor = await group(roomId, "摄影基地的借用手续怎么办？", "phone");
  const reflection = wire.find(r => r.system.includes("私人记忆判断"));
  assert.ok(reflection);
  assert.match(JSON.stringify(reflection), /相机要在月底前归还/);
  assert.match(JSON.stringify(reflection), /交一张收据/);
  assert.doesNotMatch(JSON.stringify(reflection), /钥匙在右边|苍鹭|借用凭证/);
  assert.doesNotMatch(JSON.stringify(actor), /相机要在月底前归还|交一张收据|钥匙在右边|苍鹭|借用凭证/);
});

test("现场切到手机仍按本人的剧情时钟截断私聊，后续时刻才可想起", async t => {
  const { app, rooms, roleId, windowId, dm, group, wire } = fixture(t);
  await dm("下午在车行选好了蓝色自行车。", "scene");
  app.roleAccess.withStore(roleId, ({ business }) => {
    business.updateWindowSettings({ roleId, windowId, dialogueMode: "story", sceneLedgerEnabled: true });
    business.db.prepare("UPDATE experience_references SET story_time='第二天下午' WHERE scope_kind='direct'").run();
  });
  const { roomId } = rooms.create("旅程", [roleId]);
  await group(roomId, "【场景：第二天上午 车站】还有多久到？", "scene");
  assert.equal(rooms.view(roomId).ledger?.timeAndScene.storyTime, "第二天上午");
  assert.doesNotMatch(JSON.stringify(wire), /蓝色自行车/);
  await group(roomId, "自行车有消息了吗？", "phone");
  assert.doesNotMatch(JSON.stringify(wire), /蓝色自行车/);
  await group(roomId, "【场景：第二天晚上 店门口】车挑好了没？", "scene");
  assert.match(JSON.stringify(wire.filter(r => r.system.includes("私人记忆判断"))), /蓝色自行车/);
});

test("明确约定不外传的双人问答可影响做法，不能由本人补充一句绕过约定", async t => {
  const attempts = [
    { mode: "mention", source: 2, cue: "玩家递交了辞呈" },
    { mode: "act", source: 1, cue: "先陪大家散散步" },
  ];
  const { roleId, rooms, dm, reply, group, wire } = fixture(t, () => JSON.stringify(attempts.shift()));
  reply("嗯，这件事等你自己决定。");
  await dm("我已经递交了辞呈，先别跟别人说。", "phone");
  const { roomId } = rooms.create("闲聊", [roleId]);
  assert.doesNotMatch(JSON.stringify(await group(roomId, "下班后去哪？", "phone")), /本人此刻的取舍|辞呈/);
  assert.match(JSON.stringify(wire.find(r => r.system.includes("私人记忆判断"))), /privateOnly/);
  const actor = JSON.stringify(await group(roomId, "那就出去走走？", "scene"));
  assert.match(actor, /顺着当前话题自然回应/);
  assert.doesNotMatch(actor, /先陪大家散散步/);
  assert.doesNotMatch(actor, /辞呈|别跟别人说/);
});

test("发言参考了私人提示时，演员检索仍按群聊权限且不把未说出的检索词发给向量服务", async t => {
  const query = "雨后的柚子茶";
  let calls = 0;
  const f = createRoomFixture({ async *stream(req) {
    const group = req.system.includes("【手机群聊】");
    if (group && ++calls === 1) {
      assert.match(req.turnContext!, /雨后的柚子茶/);
      assert.ok(req.tools.some(tool => tool.name === "memory_query"));
      assert.ok(!req.tools.some(tool => tool.name === "task_control"));
      yield { type: "tool_call", name: "memory_query", callId: "local", arguments: { action: "search", query } };
      yield { type: "completed", stopReason: "tool_calls" };
      return;
    }
    yield { type: "text_delta", text: req.system.includes("私人记忆判断")
      ? JSON.stringify({ mode: "mention", source: 1, cue: "玩家喜欢雨后的柚子茶" }) : "我去看看。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f, { rooms, memory } = app.services;
  app.conversation.submitMessage(roleId, windowId, {
    content: "上次雨后的柚子茶还想再喝。", sourcePlatform: "nowadays", submissionId: randomUUID(), channel: "phone",
  });
  await app.conversation.waitForIdle(roleId);
  const local = t.mock.method(memory, "search");
  const hybrid = t.mock.method(memory, "searchHybrid");
  const { roomId } = rooms.create("下午", [roleId]);
  rooms.submit(roomId, randomUUID(), "喝什么好？", "phone");
  for (let i = 0; i < 250 && rooms.view(roomId).turns[1]?.status !== "completed"; i++) await delay(15);
  assert.equal(rooms.view(roomId).turns[1]?.status, "completed");
  assert.equal(calls, 2);
  assert.ok(local.mock.calls.some(c => c.arguments[1].query === query && c.arguments[2]?.audience?.scope.kind === "room"));
  assert.ok(hybrid.mock.calls.every(c => !c.arguments[1].query?.includes(query)));
  assert.doesNotMatch(JSON.stringify(rooms.view(roomId)), /柚子茶/);
});

test("落实普通约定可以沿用动作中的用词，不必把玩家私下说的理由一并带入", async t => {
  const { rooms, roleId, dm, group } = fixture(t, () =>
    JSON.stringify({ mode: "act", source: 1, cue: "顺手把窗户打开" }));
  await dm("我这几天有点晕车。上车后能帮我把窗户打开吗？", "phone");
  const { roomId } = rooms.create("出发", [roleId]);
  const request = JSON.stringify(await group(roomId, "坐好了，准备走了。", "scene"));
  assert.match(request, /顺手把窗户打开/);
  assert.doesNotMatch(request, /有点晕车/);
});

test("单聊中的无输入故事续写不接收、消耗或生成供群聊使用的私人记忆", async t => {
  let pending = true;
  const { app, roleId, windowId, rooms, wire, dm, group, reply } = fixture(t, () =>
    pending ? '{"mode":"later","source":1}' : '{"mode":"skip"}');
  app.roleAccess.withStore(roleId, ({ business }) => business.updateWindowSettings({
    roleId, windowId, dialogueMode: "story", storyAutoContinue: true,
  }));
  await dm("我想等旁边没人了，再聊聊面试的事。", "phone");
  const first = rooms.create("出游", [roleId]).roomId;
  reply("我们先去看风景。");
  await group(first, "今天的行程怎么安排？", "phone");
  pending = false;
  wire.length = 0;
  reply("桥下驶过一艘渡船。");
  app.conversation.submitStoryContinue(roleId, windowId, { submissionId: randomUUID() });
  await app.conversation.waitForIdle(roleId);
  assert.ok(wire.length);
  assert.doesNotMatch(JSON.stringify(wire), /私人记忆判断|回到两人之间|我们先去看风景/);
  assert.ok(app.services.messages.list(roleId, windowId, null, 20).items.some(m => m.content.includes("渡船")));
  const second = rooms.create("同事", [roleId]).roomId;
  reply("听到了。");
  await group(second, "周末有空吗？", "scene");
  const decision = wire.find(r => r.system.includes("私人记忆判断"));
  assert.ok(decision);
  assert.match(JSON.stringify(decision), /面试/);
  assert.doesNotMatch(JSON.stringify(decision), /渡船/);
  assert.match(await dm("我到家了。", "phone"), /回到两人之间/);
});
