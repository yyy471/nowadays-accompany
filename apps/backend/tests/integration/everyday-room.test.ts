import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { roomRapportHint } from "../../src/application/memory/room-memory.js";
import type { ExperienceAudience } from "../../src/domain/experience-visibility.js";
import { MOBILE_SUBMISSION_PREFIX } from "../../src/domain/mobile.js";
import type { ModelRequest } from "../../src/domain/model.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";

function workshop(t: TestContext) {
  const requests: ModelRequest[] = [];
  let now = new Date("2026-08-06T06:10:00Z");
  let answer = "";
  const { app, roleId, windowId, close } = createFixtureWithModel({ async *stream(request) {
    requests.push(request);
    yield { type: "text_delta", text: request.system.includes("你是群聊导演") ? "{}" :
      request.system.includes("私人记忆判断") ? '{"mode":"skip"}' : answer };
    yield { type: "completed", stopReason: "stop" };
  } }, { now: () => now });
  t.after(close);
  const style = "阿澄说起染色总爱拿天光作比。";
  app.services.roles.updateDefinition(roleId, { definition: { text: style, payload: {} } });
  const rooms = app.services.rooms;
  const { roomId } = rooms.create("周末染坊", [roleId]);
  const audience: ExperienceAudience = { actorId: roleId, scope: { kind: "room", roomId, revision: 1 },
    presentIds: [roleId, "player"], recipientIds: ["player"] };
  const hint = (listeners = audience) => app.roleAccess.withStore(roleId, ({ business: { db } }) =>
    roomRapportHint(db, roleId, listeners, "phone", now.toISOString()));
  async function direct(content: string, response: string, channel: "phone" | "scene" = "phone") {
    answer = response;
    app.conversation.submitMessage(roleId, windowId, { content, channel, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(roleId);
    now = new Date(now.getTime() + 60_000);
  }
  async function group(content: string, channel: "phone" | "scene") {
    requests.length = 0;
    answer = "我想先看看布干透的颜色。";
    const index = rooms.view(roomId).turns.length + 1;
    rooms.submit(roomId, randomUUID(), content, channel);
    for (let i = 0; i < 250 && rooms.view(roomId).turns[index]?.status !== "completed"; i++) await delay(15);
    assert.equal(rooms.view(roomId).turns[index]?.status, "completed");
    rooms.end(roomId, randomUUID());
    const actors = requests.filter(r => !/私人记忆判断|你是群聊导演/u.test(r.system));
    assert.ok(actors.length);
    return JSON.stringify(actors);
  }
  const privateRequests = () => requests.filter(r => r.system.includes("私人记忆判断"));
  return { app, roleId, windowId, audience, hint, direct, group, style, privateRequests, at(iso: string) { now = new Date(iso); } };
}

test("同日忙碌的短答、久别和长答都不替作者设定群聊口吻或熟悉程度", async t => {
  const f = workshop(t);
  assert.equal(f.hint(), undefined);
  await f.direct("铜扣寄到了吗？", "到了。");
  const prior = f.hint();
  assert.ok(prior);
  await f.direct("箱子谁收的？", "我。");
  await f.direct("方便对一下清单吗？", "等我出缸。");
  assert.equal(f.hint(), prior);
  f.at("2027-04-30T02:00:00Z");
  const actor = await f.group("这回展哪一块样布？", "phone");
  assert.ok(actor.includes(prior) && actor.includes(f.style));
  assert.match(JSON.stringify(f.privateRequests()), /出缸/u);
  assert.doesNotMatch(actor, /铜扣|出缸|清单|平时回应简短|沿用惯常的节奏/u);
  await f.direct("染料还有余量吗？", "最靠里的罐子碰翻过一次，我拿布一擦才发现，边上还有一小抹带紫的蓝，像刚落完雨的暮色。");
  assert.equal(f.hint(), prior);
});

test("现实和剧情时间均须允许双方交流，切换手机群聊仍只按本人的冻结时刻回看", async t => {
  const f = workshop(t);
  await f.direct("借来的绞架放在哪儿？", "旧窑门口。", "scene");
  const prior = f.hint();
  assert.ok(prior);
  f.at("2026-08-06T06:09:00Z");
  assert.equal(f.hint(), undefined);
  f.at("2026-08-06T07:00:00Z");
  f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    business.updateWindowSettings({ roleId: f.roleId, windowId: f.windowId, dialogueMode: "story", sceneLedgerEnabled: true });
    business.db.prepare(`UPDATE experience_references SET story_time=CASE actor_id
      WHEN 'player' THEN '第二天上午' ELSE '第二天下午' END WHERE scope_kind='direct'`).run();
  });
  assert.equal(f.hint(), undefined);
  assert.equal(f.hint({ ...f.audience, storyTime: "" }), undefined);
  assert.ok(!(await f.group("今天从哪儿开工？", "phone")).includes(prior));
  assert.deepEqual(f.privateRequests(), []);
  assert.ok(!(await f.group("【场景：第二天上午 河滩】布该在哪儿晾？", "scene")).includes(prior));
  assert.ok(!(await f.group("大家都到河滩了吗？", "phone")).includes(prior));
  assert.doesNotMatch(JSON.stringify(f.privateRequests()), /旧窑门口/u);
  const later = await f.group("【场景：第二天晚上 河滩】收工了？", "scene");
  assert.ok(later.includes(prior));
  assert.doesNotMatch(later, /旧窑门口|绞架/u);
});

test("缺一方见证、未完成、自主及遗留手机端原件均不能证明双方曾有直聊往来", async t => {
  const f = workshop(t);
  await f.direct("晒架上还挂着谁的围裙？", "我的，别收。");
  assert.ok(f.hint());
  for (const presentIds of [[f.roleId], ["player"]]) assert.equal(f.hint({ ...f.audience, presentIds }), undefined);
  f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
    // 逐项移走同一轮的凭据，模拟老库里登记过原件、后来来源变化的情况。
    const exclude = (sql: string, ...args: string[]) => {
      db.exec("SAVEPOINT original");
      try {
        assert.ok(db.prepare(sql).run(...args).changes, sql);
        assert.equal(f.hint(), undefined, sql);
      } finally { db.exec("ROLLBACK TO original; RELEASE original"); }
    };
    exclude(`DELETE FROM experience_participants WHERE relation='witness' AND participant_id='player'
      AND evidence_id IN (SELECT evidence_id FROM experience_references WHERE actor_id=?)`, f.roleId);
    exclude(`DELETE FROM experience_participants WHERE relation='witness' AND participant_id=?
      AND evidence_id IN (SELECT evidence_id FROM experience_references WHERE actor_id='player')`, f.roleId);
    exclude("UPDATE experience_references SET status='revoked' WHERE actor_id='player'");
    exclude("UPDATE executions SET status='running'");
    exclude("UPDATE executions SET trigger_type='autonomous'");
    exclude("UPDATE messages SET status='interrupted' WHERE sender='assistant'");
    exclude(`INSERT INTO mobile_cognition_deliveries(execution_id,grant_id,policy_version,channel,source_refs,invalidated_at)
      SELECT execution_id,'expired',1,'phone','[]',1 FROM executions`);
    db.prepare("UPDATE messages SET submission_id=? WHERE sender='user'").run(MOBILE_SUBMISSION_PREFIX + randomUUID());
  });
  assert.equal(f.hint(), undefined);
  assert.doesNotMatch(await f.group("要下雨了，大家回来吧。", "scene"), /围裙|别收/u);
  assert.deepEqual(f.privateRequests(), []);
});

test("直聊剧情时刻留空时，已定位的房间不能替这段往来补时间", async t => {
  const f = workshop(t);
  f.app.roleAccess.withStore(f.roleId, ({ business }) => business.updateWindowSettings({
    roleId: f.roleId, windowId: f.windowId, dialogueMode: "story", sceneLedgerEnabled: true,
  }));
  await f.direct("守塔人的交班簿去哪了？", "夹在潮汐表里。", "scene");
  const dates = f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) =>
    db.prepare("SELECT story_time FROM experience_references WHERE scope_kind='direct'").pluck().all());
  assert.deepEqual(dates, ["", ""]);
  const actor = await f.group("【场景：周六下午 灯塔】下一班谁值守？", "scene");
  assert.equal(f.audience.scope.kind, "room");
  assert.equal(f.app.services.rooms.view(f.audience.scope.roomId).ledger?.timeAndScene.storyTime, "周六下午");
  assert.equal(f.hint({ ...f.audience, storyTime: "周六下午" }), undefined);
  assert.deepEqual(f.privateRequests(), []);
  assert.doesNotMatch(actor, /交班簿|潮汐表/u);
});

test("合批首句因引用或候选上限缺席时，保密仍覆盖同轮余下原件，完整普通往来可以公开", async t => {
  type Memory = { id: number; text: string; privateOnly?: boolean };
  const requests: ModelRequest[] = [];
  const memories = (request: ModelRequest): Memory[] => JSON.parse(request.messages[0]!.content).memories;
  let answer = "", cue = "", inRoom = false;
  const { app, roleId, windowId, close } = createFixtureWithModel({ async *stream(request) {
    requests.push(request);
    let text = inRoom ? "我去后台看一眼。" : answer;
    if (request.system.includes("你是群聊导演")) text = "{}";
    if (request.system.includes("私人记忆判断")) {
      const source = memories(request).find(m => m.text === answer)?.id;
      text = JSON.stringify({ mode: "mention", source, cue });
    }
    yield { type: "text_delta", text };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(close);
  const rooms = app.services.rooms;
  const { roomId } = rooms.create("露天剧社", [roleId]);
  async function batch(lines: string[], reply: string, mention: string, quote?: string) {
    inRoom = false;
    answer = reply;
    cue = mention;
    // 在同一轮领取前连发，核实引用和后续正文确实归于同一次执行。
    const ids = lines.map((content, i) => app.conversation.submitMessage(roleId, windowId, {
      content, channel: "phone", submissionId: randomUUID(), sourcePlatform: "nowadays",
      ...(i === 0 && quote && { references: [{ targetKind: "message", messageId: quote }] }),
    }).message.messageId);
    await app.conversation.waitForIdle(roleId);
    const owners = app.roleAccess.withStore(roleId, ({ business: { db } }) => db.prepare(
      "SELECT DISTINCT processed_by_execution_id FROM messages WHERE message_id IN (SELECT value FROM json_each(?))"
    ).pluck().all(JSON.stringify(ids)));
    assert.equal(owners.length, 1);
    assert.ok(owners[0]);
    inRoom = true;
    requests.length = 0;
    const index = rooms.view(roomId).turns.length + 1;
    rooms.submit(roomId, randomUUID(), "剧社这边还有什么安排？", "phone");
    for (let i = 0; i < 250 && rooms.view(roomId).turns[index]?.status !== "completed"; i++) await delay(15);
    assert.equal(rooms.view(roomId).turns[index]?.status, "completed");
    rooms.end(roomId, randomUUID());
    const decision = requests.find(r => r.system.includes("私人记忆判断"));
    assert.ok(decision);
    assert.deepEqual(decision.tools, []);
    const selected = memories(decision).filter(m => lines.includes(m.text) || m.text === reply);
    assert.ok(selected.some(m => m.text === reply) && selected.some(m => m.text === lines.at(-1)));
    const publicWire = JSON.stringify(requests.filter(r => r !== decision));
    if (lines[0]!.includes("保密")) {
      assert.ok(!selected.some(m => m.text === lines[0]));
      assert.ok(selected.every(m => m.privateOnly));
      assert.ok(!publicWire.includes(mention) && !publicWire.includes(reply));
    } else {
      assert.equal(selected.length, lines.length + 1);
      assert.ok(selected.every(m => !m.privateOnly));
      assert.ok(publicWire.includes(mention));
    }
    return ids[0]!;
  }
  const poster = await batch(["新海报印了。", "午后放到售票亭。"], "我中午去取一张。", "海报下午可领");
  await batch(["后面这件事先保密。", "我打算让师父来返场。"], "我给他留条侧台通道。", "师父会来谢幕", poster);
  await batch(["换角的事请保密。", "有人临时请假。", "原本是演樵夫的。", "服装得改。", "鞋子也小。", "我问了许师兄。", "他愿意补位。"],
    "我让许师兄来试装。", "许师兄要代演");
});
