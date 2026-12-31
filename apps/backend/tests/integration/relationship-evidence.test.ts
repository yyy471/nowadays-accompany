import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { BehaviorContextFactory } from "../../src/application/memory/behavior-context-factory.js";
import { episodeBasis, RelationshipEvolutionService } from "../../src/application/memory/relationship-evolution-service.js";
import { relationshipGuidance } from "../../src/application/memory/relationship-projection.js";
import { directAudience, type ExperienceAudience } from "../../src/domain/experience-visibility.js";
import { patterns } from "../../src/domain/relationship-episode.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { upsertEvidence } from "../../src/storage/memory/evidence.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RelationshipEpisodeStore } from "../../src/storage/memory/relationship-episode-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { interactionMessage } from "../fixtures/interaction-evidence.js";

const at = (minutes: number) => new Date(Date.parse("2026-06-04T05:00:00.000Z") + minutes * 60_000).toISOString();
function setup(t: TestContext) {
  const business = new RoleStore(":memory:");
  t.after(() => business.close());
  const { db } = business, roleId = randomUUID();
  const { window: { windowId } } = business.createRoleRecord({
    roleId, displayName: "芦笙", definitionText: "", definitionPayload: {}, initialState: {},
  });
  const audience = directAudience(roleId, windowId, "scene");
  const service = new RelationshipEvolutionService(db, roleId);
  const store = new RelationshipEpisodeStore(db, roleId);
  const hints = (query: string, target = audience, now = at(60)) => relationshipGuidance(db, roleId, target, query, now);
  function pair(user: string, role: string, minute = 0, capture = true) {
    const { executionId } = business.createExecution({ roleId, windowId, triggerType: "user_message" });
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    const first = interactionMessage(business, roleId, windowId, user, at(minute));
    db.prepare("UPDATE messages SET processed_by_execution_id=? WHERE message_id=(SELECT source_id FROM evidence_records WHERE evidence_id=?)")
      .run(executionId, first);
    const reply = new ConversationStore(db, roleId).appendProactiveMessage({ windowId, executionId, content: role, now: at(minute + 1) });
    const second = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(reply.messageId) as string;
    if (capture) service.capture(windowId, executionId, at(minute + 1));
    return [first, second] as [string, string];
  }
  return { business, db, roleId, windowId, service, store, hints, audience, pair };
}

test("接受解释附有后置条件时保留未决，独立说出的态度不被下一句的假设吞掉", t => {
  const { pair, hints } = setup(t);
  pair("我谅解你，只要你先把借条交给我。", "是我理解错了。", 2);
  assert.deepEqual(hints("我们的关系"), []);
  pair("我会错意了。", "“我接受你的道歉，如果你肯跟失主讲清楚。”", 6);
  assert.deepEqual(hints("我们之间"), []);
  pair("我误会你了。", "我原谅你。要是赶不上末班船，去坐车吧。", 10);
  assert.match(hints("我们之间").join(""), /你表示谅解/u);
  pair("好。", "我还没原谅你，如果你急着走就先走。", 13);
  assert.deepEqual(hints("我们的关系"), []);
});

test("同批对话中否认、转述、假设和单方道歉都不替另一人确认修复", t => {
  const { pair, store, hints } = setup(t);
  const pairs = [
    ["底稿是我看走眼了。是我误会你了。", "我说没关系，只是想让他们先回去。"],
    ["那天的仓库清点，是我理解错了。", "我并未原谅你。"],
    ["我会错意了，抱歉把你也留在这里。", "等门关上，负责检票的两个人和好了。"],
    ["舞台尺寸我记岔了。我误会你了。", "要是我原谅你了，事情就会好办些吗？"],
    ["你觉得那次签收是场误会。", "是我误会你了，对不起。我们和好了。"],
    ["我原谅你了。刚才说的原谅不算。", "这场误会解开了。"],
  ];
  for (const [i, [user, role]] of pairs.entries()) {
    pair(user!, role!, 3 * i);
    assert.ok(!store.list("direct", "real").some(e => e.kind === "repair" && e.status === "active"), role);
    assert.deepEqual(hints("我们的关系"), []);
  }
});

test("彼此确认后仅在所谈之事相关时出现，后续改口无需第二人附和", t => {
  const { pair, hints, store, audience } = setup(t);
  pair("这回是清单抄反了。是我误会你了，对不起。", "“我接受你的道歉。”");
  assert.match(hints("我们之间有过什么变化？").join(""), /玩家承认自己理解有误，你表示接受道歉/u);
  assert.deepEqual(hints("要不要一起研究下木马的重心？"), []);
  assert.deepEqual(hints("我们的关系", { ...audience, storyTime: "初夏" }), []);
  assert.deepEqual(hints("我们的关系", { ...audience, recipientIds: ["player", "guest"] }), []);
  assert.deepEqual(hints("我们之间可还没有和好。"), []);
  pair("你别多想，那家店还是老样子。", "我还没原谅你。", 10);
  assert.equal(store.list("direct", "real").filter(e => e.kind === "repair" && e.status === "active").length, 0);
  assert.deepEqual(hints("我们的关系"), []);
  const fresh = pair("这次我确实理解错了。对不起。", "我们已经说开了。", 20);
  assert.match(hints("我们之间").join(""), /你认为已经说开/u);
  const active = store.list("direct", "real").find(e => e.kind === "repair" && e.status === "active")!;
  assert.deepEqual(new Set(store.sources(active.id)), new Set(fresh));
});

test("旧库把一句话判作和解时，普通相处和相似旧事都回查两人的原件", t => {
  const { pair, db, roleId, windowId, store, hints, audience, business } = setup(t);
  const user = "我们因为陶艺教室的釉料和瓷碗有过误会。";
  const ids = pair(user, "我没有说我们和好了。", 0, false);
  const event = new MemoryStore(db).createEvent({
    roleId, title: "陶艺教室的误会", summary: user, subjectiveExperience: "", occurredAtStart: at(0), occurredAtEnd: null,
    experienceDate: at(0).slice(0, 10), tags: {}, evidenceIds: [ids[0]], currentRound: 1, now: at(1),
  });
  store.save({ id: randomUUID(), episodeId: randomUUID(), revision: 1, theme: "repair", kind: "repair", scope: "direct",
    timeline: "real", validFrom: at(1), status: "active", before: "双方曾这样交流", change: "双方曾澄清误会",
    guidance: patterns.repair.guidance }, null, ids, at(1));
  assert.deepEqual(hints("我们的关系"), []);
  const { executionId } = business.createExecution({ roleId, windowId, triggerType: "user_message" });
  const userLine = "今天又在陶艺教室整理釉料和瓷碗。";
  const result = new BehaviorContextFactory(db, roleId, audience, { mode: "direct", userLine, query: userLine },
    { executionId, timeZone: "UTC" }).create({ briefs: [] }, at(20 * 1440), 0);
  assert.ok(!("nostalgia" in result));
  assert.equal(db.prepare("SELECT count(*) FROM memory_surface_receipts WHERE event_id=?").pluck().get(event.eventId), 0);
});

test("先前的误会不会被另一次无关谈话补成共识，原件换版立即停止引用", t => {
  const { pair, db, roleId, hints, audience } = setup(t);
  const before = pair("是我误会你了。", "你又误会我了。");
  const next = pair("我们和好了。", "咱俩说开了。", 3);
  assert.notEqual(episodeBasis(db, roleId, audience, "repair", [...before, ...next])?.active, true);
  assert.deepEqual(hints("我们之间"), []);
  const [player] = pair("是我会错意了。", "这次误会澄清了。", 6);
  assert.match(hints("我们之间").join(""), /你认为已经说开/u);
  db.prepare("UPDATE experience_references SET source_revision=source_revision+1 WHERE evidence_id=?").run(player);
  assert.deepEqual(hints("我们之间"), []);
});

test("口述转引与本人表态分开，旧记录读到后来的明确否认也会退出", t => {
  const { pair, hints } = setup(t);
  pair("是我会错意了，对不起。", "带队的人说，我原谅你了。");
  assert.deepEqual(hints("我们之间"), []);
  pair("货运站的收据和押金，我当时理解错了。", "我原谅你了。", 4);
  const topic = "我又去货运站查收据和押金了。";
  const advice = hints(topic).join("");
  assert.match(advice, /玩家承认自己理解有误，你表示谅解/u);
  assert.doesNotMatch(advice, /双方曾澄清误会/u);
  pair("面试结果公布了。", "我还没原谅领队。", 10);
  assert.deepEqual(hints("我们的关系"), [advice]);
  pair("你上次怎么想的？", "还没原谅你。", 20, false);
  assert.deepEqual(hints(topic), []);
});

test("连续同一时段的问候只影响次日首次接话，无关对话不常驻", t => {
  const { pair, hints, audience } = setup(t);
  pair("老铺开张，早安。", "早安，今天轮我打水。");
  pair("早安，柴火添好啦。", "早安，火候正好。", 1440);
  assert.equal(hints("炉子烧热啦。", audience, at(2880)).length, 1);
  pair("来一份油饼。", "要放葱花吗？", 2881);
  assert.deepEqual(hints("给我多撒点。", audience, at(2883)), []);
  assert.equal(hints("早安，这儿还有座吗。", audience, at(2884)).length, 1);
});

test("新听众只从在场当日起积累共同问候，改单条原件不抹掉老成员的经历", t => {
  const { db, roleId, hints, service, audience } = setup(t);
  const roomId = randomUUID(), visitor = randomUUID();
  const regular: ExperienceAudience = { actorId: roleId, scope: { kind: "room", roomId, revision: 1 },
    presentIds: [roleId, "player"], recipientIds: [] };
  const group = { ...regular, presentIds: [...regular.presentIds, visitor] };
  const project = (a: ExperienceAudience) => hints("早安，开门啦。", a, at(5 * 1440));
  for (let seq = 1; seq <= 8; seq++) {
    const sourceId = randomUUID(), actorId = seq % 2 ? "player" : roleId;
    const occurredAt = at(Math.floor((seq - 1) / 2) * 1440 + seq);
    const content = seq % 2 ? "早安，今早我来擦柜台。" : "早安，我开窗。";
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)")
      .run(sourceId, roomId, "旧书铺", 1, seq, seq % 2 ? null : roleId, "值班", content, occurredAt);
    upsertEvidence(db, { roleId, sourceId, sourceKind: "group_turn", windowId: null, taskId: null, executionId: null,
      sourceStatus: "completed", occurredAt, localDate: occurredAt.slice(0, 10),
      room: { actorId, witnessIds: seq <= 4 ? [roleId] : [visitor, roleId], recipientIds: [], revision: 1 },
    }, occurredAt);
    service.captureRoom(roomId, sourceId, occurredAt);
    if (seq >= 4) assert.equal(project(regular).length, 1);
    assert.equal(project(group).length, seq < 8 ? 0 : 1);
  }
  assert.deepEqual(project(audience), []);
  db.prepare("UPDATE group_turn_mirrors SET revision=2 WHERE roomId=? AND seq=8").run(roomId);
  assert.deepEqual(project(group), []);
  assert.equal(project(regular).length, 1);
});

test("修表铺里配角、动作、引述与假设不能改口，玩家带动作的亲口否认能改口", t => {
  const { pair, hints, store } = setup(t);
  pair("（松开表链）「我原谅你了。」", "（我放下螺丝刀）“我确实误会你了。”");
  const original = hints("以前");
  assert.match(original.join(""), /玩家表示谅解/u);
  pair("师傅：「我没有原谅你。」", "（低头琢磨着我没原谅你这几个字）", 4);
  pair("倘若零件没送到，我还没原谅你就情有可原。", "她问：「你觉得我还没原谅你？」", 7);
  pair("（转述顾客的原话）「我们没有和好。」", "那个跑腿的说：“我没接受你的道歉。”", 9);
  assert.deepEqual(hints("我们的关系"), original);
  assert.doesNotMatch(hints("（关上柜门）「我们之间并没有和好。」").join(""), /表示谅解/u);
  pair("（把旧怀表放回盒子）我还没有原谅你。", "这次我听清了。", 12);
  assert.ok(!store.list("direct", "real").some(e => e.kind === "repair" && e.status === "active"));
  assert.deepEqual(hints("我们之间"), []);
});

test("停航通知后的角色改口用角引号包裹，未经过整理的旧记录也不再给提示", t => {
  const { pair, hints } = setup(t);
  pair("我当时把渡口的位置记反了。是我会错意了。", "「我谅解你了。」");
  assert.match(hints("我们的关系").join(""), /你表示谅解/u);
  pair("那我去跟船工说一声。", "（我把绳结打紧）『我并没有谅解你。』", 5, false);
  assert.deepEqual(hints("我们之间"), []);
});

test("收回刚才的话只指向同一人紧邻的单一修复表态", t => {
  const { pair, hints } = setup(t);
  pair("「我接受你的道歉。」", "我把票根认成了入场券。是我误会你了。");
  assert.match(hints("我们的关系").join(""), /表示接受道歉/u);
  pair("（我顿了顿）「我收回刚才的话。」", "你慢慢想。", 3);
  assert.deepEqual(hints("我们的关系"), []);
  pair("我之前理解错了。", "我们俩说开了。", 10);
  const current = hints("我们之间");
  assert.match(current.join(""), /认为已经说开/u);
  pair("散场后去买汽水吧。", "行。", 13);
  pair("我收回刚才那句话。", "改了主意也没事。", 15);
  assert.deepEqual(hints("我们的关系"), current);
});

test("三人排班时按当棒受话人核对修复和反悔，旁听者仍能积累共同习惯", t => {
  const { db, roleId, hints, service } = setup(t);
  const roomId = randomUUID(), third = randomUUID();
  const group: ExperienceAudience = { actorId: roleId, scope: { kind: "room", roomId, revision: 1 },
    presentIds: [roleId, third, "player"], recipientIds: [] };
  let seq = 0;
  function turn(actorId: string, to: string[], content: string, minute: number) {
    const sourceId = randomUUID(), occurredAt = at(minute);
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)")
      .run(sourceId, roomId, "潮汐站", 1, ++seq, actorId === "player" ? null : actorId, "观测员", content, occurredAt);
    upsertEvidence(db, { roleId, sourceId, sourceKind: "group_turn", windowId: null, taskId: null, executionId: null,
      sourceStatus: "completed", occurredAt, localDate: occurredAt.slice(0, 10),
      room: { actorId, witnessIds: [roleId, third], recipientIds: to, revision: 1 },
    }, occurredAt);
    service.captureRoom(roomId, sourceId, occurredAt);
  }
  const recall = () => hints("我们的关系", group, at(300));
  turn("player", [third], "我是看错了排班。是我理解错了。", 1);
  turn(roleId, [third], "我谅解你。", 2);
  assert.deepEqual(recall(), []);
  turn("player", [], "这次是我误会你了。", 43);
  turn(roleId, [], "我接受了你的道歉。", 44);
  assert.deepEqual(recall(), []);
  turn("player", [roleId], "（摊开值班簿）「我确实误会你了。」", 86);
  turn(roleId, ["player"], "「我原谅你。」", 87);
  assert.match(recall().join(""), /你表示谅解/u);
  turn(roleId, [third], "我还没接受你的道歉。", 88);
  assert.match(recall().join(""), /你表示谅解/u);
  turn("player", [roleId], "这件事不急。", 89);
  turn(roleId, ["player"], "（我收起标尺）「我没有原谅你。」", 90);
  assert.deepEqual(recall(), []);
  turn("player", [], "交班前照老规矩。", 1440);
  turn(roleId, [], "行，照老规矩。", 1441);
  turn("player", [], "今天还照老规矩。", 2880);
  turn(roleId, [], "照老规矩，换我值班。", 2881);
  assert.equal(hints("照老规矩。", group, at(2882)).length, 1);
});
