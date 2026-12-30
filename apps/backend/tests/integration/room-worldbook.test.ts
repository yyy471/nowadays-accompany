import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { GroupRooms, RoomTurn } from "../../src/application/conversation/group-rooms.js";
import { invalidateRoomWorldbook, roomTurnWorldbook } from "../../src/application/conversation/room-worldbook.js";
import { roomEnvironmentAnchor } from "../../src/domain/room-environment-anchor.js";
import { roomEnvironmentBook } from "../../src/application/conversation/room-worldbook.js";
import type { ModelRequest } from "../../src/domain/model.js";
import { lookupWorldbooks, prepareWorldbooks, type Worldbook } from "../../src/domain/worldbook.js";
import { deferred } from "../fixtures/conversation-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

type Entry = Worldbook["entries"][number];
const item = (id: string, content: string, options: Partial<Entry> = {}): Entry => ({
  id, title: id, content, keywords: ["旧站"], enabled: true, visibility: "known", ...options,
});
const book = (id: string, ...entries: Entry[]): Worldbook => ({ id, name: id, enabled: true, entries });
const shared = book("城志",
  item("南门", "台阶有七级", { activation: { stickyTurns: 1 }, channels: ["scene"] }),
  item("站牌", "群里发黄色车票", { channels: ["phone"] }),
  item("水路", "凭陶牌登船", { keywords: ["渡口"] }),
  item("草稿", "作者未公开", { visibility: "author_only" }),
  item("废案", "已停用的条目", { enabled: false }),
);

async function actorTurn(rooms: GroupRooms, roomId: string, start: () => void) {
  const result = deferred<RoomTurn | null>();
  const previous = rooms.view(roomId).turns.at(-1);
  const unsubscribe = rooms.subscribe(roomId, () => {
    const last = rooms.view(roomId).turns.at(-1);
    if (last?.kind === "role" && last.status !== "generating" &&
        (last.turnId !== previous?.turnId || last.revision !== previous.revision)) result.resolve(last);
  });
  const timer = setTimeout(() => result.resolve(null), 10_000);
  try {
    start();
    const turn = await result.promise;
    assert.ok(turn, "ROOM_ACTOR_TIMEOUT");
    assert.equal(turn.status, "completed");
    return turn;
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}

test("房间只能明确选用成员一本书的已知条目，版本变动需重新确认", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { app, roleId, secondId } = f;
  const { roles, rooms } = app.services;
  const base = await start(f);
  const hidden = book("作者备忘", item("草稿", "未公开", { visibility: "author_only" }));
  roles.putWorldbooks(roleId, 0, [shared, hidden, { ...book("关闭", item("甲", "乙")), enabled: false }]);
  const picked = { roleId, bookId: shared.id, revision: 1 };
  const roleIds = [roleId, secondId];
  const choices = await api(base, "POST", "/v1/rooms/worldbooks", { roleIds });
  assert.deepEqual(choices.body.items, [{ ...picked, name: shared.name, entryCount: 3 }]);
  const create = (members: string[], ref: object) => api(base, "POST", "/v1/rooms",
    { name: "同城", roleIds: members, sharedWorldbook: ref });
  assert.equal(errorCode(await create([secondId], picked)), "ROOM_WORLDBOOK_NOT_MEMBER");
  assert.equal(errorCode(await create(roleIds, { ...picked, bookId: hidden.id })), "ROOM_WORLDBOOK_UNAVAILABLE");
  assert.equal((await create(roleIds, { ...picked, entries: shared.entries })).status, 400);
  const created = await create(roleIds, picked);
  assert.equal(created.status, 201);
  const id = String(created.body.roomId);
  assert.doesNotMatch(created.raw, /台阶有七级|作者未公开|已停用的条目/);
  assert.equal(rooms.view(id).sharedWorldbook?.stale, false);
  roles.putWorldbooks(roleId, 1, [book(shared.id, item("新版", "修订只在重新选择后可见"))]);
  assert.equal(rooms.view(id).sharedWorldbook?.stale, true);
  const update = (ref: object | null, expectedVersion = rooms.view(id).version) =>
    api(base, "PUT", `/v1/rooms/${id}/worldbook`, { sharedWorldbook: ref, expectedVersion });
  assert.equal(errorCode(await update(picked)), "ROOM_WORLDBOOK_UNAVAILABLE");
  assert.equal((await update({ ...picked, revision: 2 })).status, 200);
  assert.equal((await update(null, Number(created.body.version))).status, 409);
  roles.putWorldbooks(roleId, 2, []);
  assert.equal(rooms.view(id).sharedWorldbook?.stale, true);
  assert.equal((await update(null)).body.sharedWorldbook, null);
});

test("跨库合并先确定来源再查阅，个人旧副本不绕过渠道、条件或新修订", t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { app, roleId, secondId } = f;
  const access = app.roleAccess;
  const { roles } = app.services;
  const image = { mediaType: "image/png" as const, data: "iVBORw0KGgo=" };
  const site = item("岸边茶室", "木窗朝西", {
    place: { aliases: ["白楼"], image, category: "cafe" },
    activation: { requireAll: ["沿河"], excludeAny: ["闭店"] },
    visuals: [{ id: randomUUID(), kind: "place", version: "一", origin: "私人图片", current: true, permission: "display", image }],
  });
  roles.putWorldbooks(roleId, 0, []);
  roles.putWorldbooks(roleId, 1, [{ ...shared, entries: [...shared.entries, site] }, book("未选择", item("私人", "书主才知道"))]);
  roles.putWorldbooks(secondId, 0, [book(shared.id, item("南门", "同名旧版"), item("改名副本", "台阶有七级"),
    item("岸边茶室", "旧址"), item("个人", "我认识站长"))]);
  const ref = { roleId, bookId: shared.id, revision: 2 };
  const plan = (actor: string, text: string, channel: "phone" | "scene" = "scene") =>
    access.withStore(actor, ({ business }) => roomTurnWorldbook(business.db, {
      access, roleId: actor, roomId: "r", turnId: randomUUID(), turnSeq: 1,
      executionId: randomUUID(), channel, sharedWorldbook: ref, sources: [{ text }],
      sharedPlace: roomEnvironmentAnchor({zoneId:"z",zoneLabel:"现场",sceneGeneration:0,audienceEpoch:0,
        change:{location:"白楼"},speech:text, shared:{ref,book:roomEnvironmentBook(access,ref) ?? {
          id:ref.bookId,name:"",enabled:false,entries:[]}}}).activation,
    }));
  const turn = plan(secondId, "旧站沿河");
  assert.deepEqual(turn.automatic.map(m => [m.content, m.revision]), [["台阶有七级", 2], ["我认识站长", 1]]);
  assert.doesNotMatch(JSON.stringify(turn.access.snapshot), /私人图片|imageId|作者未公开|已停用的条目|书主才知道|同名旧版|旧址/);
  const place = { location: "白楼", subLocation: "" };
  assert.deepEqual(turn.resolveBackground(place), { ...place, category: "cafe", roleId, bookRevision: 2 });
  const closed = plan(secondId, "旧站沿河闭店");
  assert.equal(lookupWorldbooks(closed.access.snapshot, "岸边茶室").length, 0);
  assert.equal(closed.resolveBackground(place).category, "neutral");
  const phone = plan(secondId, "旧站", "phone");
  assert.deepEqual(phone.automatic.map(m => m.content), ["群里发黄色车票", "我认识站长"]);
  assert.equal(lookupWorldbooks(phone.access.snapshot, "南门").length, 0);
  assert.equal(turn.access.isCurrent(), true);
  roles.putWorldbooks(roleId, 2, [book(shared.id, item("重写", "未经授权的新内容")), book("未选择", item("私人", "书主才知道"))]);
  assert.equal(turn.access.isCurrent(), false);
  assert.equal(turn.resolveBackground(place).category, "neutral");
  assert.deepEqual(plan(roleId, "旧站").automatic.map(m => m.content), ["书主才知道"]);
  assert.ok(plan(secondId, "旧站").automatic.every(m => m.revision === 1));
});

test("空书库席位的共享命中、显式查阅与跨渠道续轮仅结算在本席本阶段", async t => {
  const calls: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(request) {
    calls.push(request);
    if (calls.length === 1) {
      yield { type: "tool_call", name: "worldbook_lookup", callId: "ferry", arguments: { query: "渡口" } };
      yield { type: "completed", stopReason: "tool_calls" };
      return;
    }
    yield { type: "text_delta", text: "我看见啦。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app, roleId, secondId } = f;
  const { roles, rooms } = app.services;
  roles.putWorldbooks(roleId, 0, [shared, book("个人书", item("站内", "私人通行码"))]);
  const ref = { roleId, bookId: shared.id, revision: 1 };
  const { roomId } = rooms.create("晚班车", [roleId, secondId], null, "isolated", { sharedWorldbook: ref });
  rooms.presence(roomId, randomUUID(), roleId, false);
  async function speak(text: string, channel: "scene" | "phone") {
    await actorTurn(rooms, roomId, () => rooms.submit(roomId, randomUUID(), text, channel));
    return calls.at(-1)?.turnContext ?? "";
  }
  await speak("旧站在哪儿？", "scene");
  assert.match(calls[0]?.turnContext ?? "", /台阶有七级/);
  assert.doesNotMatch(calls[0]?.system ?? "", /台阶有七级/);
  assert.ok(calls[0]?.tools.some(tool => tool.name === "worldbook_lookup"));
  assert.match(JSON.stringify(calls[1]?.messages), /凭陶牌登船/);
  assert.doesNotMatch(JSON.stringify(calls), /私人通行码|作者未公开|已停用的条目|群里发黄色车票/);
  const followUp = (stageId: string | null) => app.roleAccess.withStore(secondId, ({ business }) =>
    roomTurnWorldbook(business.db, { access: app.roleAccess, roleId: secondId, executionId: randomUUID(),
      roomId, turnId: randomUUID(), turnSeq: 3, stageId, channel: "scene", sharedWorldbook: ref, sources: [{ text: "那里呢" }] }).automatic);
  assert.deepEqual(followUp(null).map(m => m.content), ["台阶有七级"]);
  assert.deepEqual(followUp("stage_2"), []);
  const phone = await speak("旧站在哪儿？", "phone");
  assert.match(phone, /群里发黄色车票/);
  assert.doesNotMatch(phone, /台阶有七级/);
  assert.match(await speak("那里呢？", "scene"), /台阶有七级/);
  assert.doesNotMatch(await speak("还有呢？", "scene"), /台阶有七级/);
  const counts = (id: string) => app.roleAccess.withStore(id, ({ business }) =>
    business.db.prepare("SELECT activated_count AS n FROM worldbook_activation_states").all());
  assert.deepEqual(counts(roleId), []);
  assert.deepEqual(counts(secondId), [{ n: 2 }]);
  assert.deepEqual(roles.getWorldbooks(secondId).books, []);
  roles.putWorldbooks(roleId, 1, [book(shared.id, item("南门", "新门有暗号"))]);
  assert.doesNotMatch(await speak("旧站在哪儿？", "scene"), /新门有暗号|台阶有七级/);
});

test("穿插双渠道群聊时，单聊故事的同名个人书、粘性轮次和现场上下文保持独立", async t => {
  const calls: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(request) {
    calls.push(request);
    yield { type: "text_delta", text: "我在听。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { app, roleId, secondId, windowId } = f;
  const { rooms, roles } = app.services;
  app.roleAccess.withStore(roleId, s => s.business.updateWindowSettings({
    roleId, windowId, dialogueMode: "story", sceneLedgerEnabled: true,
  }));
  const personal = book(shared.id,
    item("南门", "单聊里只开放侧门", { activation: { stickyTurns: 1 }, channels: ["scene"] }),
    item("站牌", "本人收到橙色车票", { channels: ["phone"] }));
  roles.putWorldbooks(roleId, 0, [personal]);
  roles.putWorldbooks(secondId, 0, [shared]);
  const direct = async (content: string, channel: "scene" | "phone") => {
    calls.length = 0;
    app.conversation.submitMessage(roleId, windowId, {
      content, channel, sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await app.conversation.waitForIdle(roleId);
    assert.ok(calls.length);
    assert.doesNotMatch(JSON.stringify(calls), /台阶有七级|群里发黄色车票|集合地点改在钟楼|一起经历的群聊/);
    return calls.at(-1)!.turnContext ?? "";
  };
  assert.match(await direct("旧站，只有我们知道的暗号是白枫叶。", "scene"), /单聊里只开放侧门/);
  const states = () => app.roleAccess.withStore(roleId, ({ business }) => business.db.prepare(
    "SELECT activated_count AS n,last_injected_turn AS t FROM worldbook_activation_states WHERE scope_key=?"
  ).all("direct:" + windowId));
  assert.deepEqual(states(), [{ n: 1, t: 1 }]);
  const { roomId } = rooms.create("同城", [roleId, secondId], null, "isolated", {
    sharedWorldbook: { roleId: secondId, bookId: shared.id, revision: 1 },
  });
  rooms.presence(roomId, randomUUID(), secondId, false);
  for (const channel of ["scene", "phone"] as const) {
    calls.length = 0;
    await actorTurn(rooms, roomId, () => rooms.submit(roomId, randomUUID(), "旧站，集合地点改在钟楼。", channel));
    assert.match(calls.at(-1)?.turnContext ?? "", channel === "scene" ? /台阶有七级/ : /群里发黄色车票/);
    const decisions = calls.filter(r => r.system.includes("私人记忆判断"));
    assert.equal(decisions.length, 1);
    assert.match(JSON.stringify(decisions), /白枫叶/);
    assert.doesNotMatch(JSON.stringify(decisions), /台阶有七级|群里发黄色车票/);
    assert.doesNotMatch(JSON.stringify(calls.filter(r => !decisions.includes(r))), /白枫叶/);
    assert.doesNotMatch(JSON.stringify(calls), /单聊里只开放侧门|本人收到橙色车票/);
  }
  assert.deepEqual(states(), [{ n: 1, t: 1 }]);
  assert.match(await direct("那接着呢？", "scene"), /单聊里只开放侧门/);
  assert.deepEqual(states(), [{ n: 2, t: 2 }]);
  assert.match(await direct("旧站的车票呢？", "phone"), /本人收到橙色车票/);
});

test("重演和撤回恢复个人书与共享书的注入、延迟和冷却，重复补偿不影响重演后的新发言", async t => {
  let prompt = "";
  const f = createRoomFixture({ async *stream(request) {
    prompt = request.turnContext ?? "";
    yield { type: "text_delta", text: "走吧。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { roleId, secondId, app } = f;
  const { roles, rooms } = app.services;
  const activation = { stickyTurns: 1, cooldownTurns: 3 };
  roles.putWorldbooks(roleId, 0, [book("地图", item("站台", "三号站台", { activation }),
    item("售票厅", "天亮开门", { activation: { delayTurns: 1 } }))]);
  roles.putWorldbooks(secondId, 0, [book("小记", item("站长", "我认识站长", { activation }))]);
  const { roomId } = rooms.create("后巷", [roleId, secondId], null, "isolated", {
    sharedWorldbook: { roleId, bookId: "地图", revision: 1 },
  });
  rooms.presence(roomId, randomUUID(), roleId, false);
  const send = (text: string) => actorTurn(rooms, roomId, () => rooms.submit(roomId, randomUUID(), text));
  const states = () => app.roleAccess.withStore(secondId, ({ business }) => business.db.prepare(
    `SELECT activated_count,last_injected_turn,delay_until_turn,cooldown_until_turn
      FROM worldbook_activation_states ORDER BY entry_id`).raw().all());
  const first = await send("旧站怎么走？");
  const original = states();
  assert.equal(original.length, 3);
  const replay = await actorTurn(rooms, roomId, () =>
    rooms.revise(roomId, randomUUID(), first.turnId, first.revision, "regenerate"));
  assert.equal(replay.revision, first.revision + 1);
  assert.deepEqual(states(), original);
  assert.match(prompt, /三号站台/);
  assert.match(prompt, /我认识站长/);
  assert.doesNotMatch(prompt, /天亮开门/);
  const second = await send("然后呢？");
  assert.match(prompt, /天亮开门/);
  const continued = states();
  assert.notDeepEqual(continued, original);
  app.roleAccess.withStore(secondId, ({ business }) =>
    invalidateRoomWorldbook(business.db, secondId, roomId, first.seq, first.revision));
  assert.deepEqual(states(), continued);
  rooms.revise(roomId, randomUUID(), second.turnId, second.revision, "retract");
  assert.deepEqual(states(), original);
  await send("接着呢？");
  assert.deepEqual(states(), continued);
  assert.match(prompt, /天亮开门/);
  await send("再到旧站吧。");
  assert.doesNotMatch(prompt, /我认识站长|三号站台/);
});

test("已确认的现场线索低于玩家原话，不能代替本轮条件、绕过排除项或频道限制", () => {
  const snapshot = { revision: 1, books: [book("城市",
    item("站前", "当场线索", { channels: ["scene"], activation: { excludeAny: ["封路"] } }),
    item("暗门", "有条件", { activation: { requireAll: ["沿河"] } }),
    item("公园", "玩家问到", { keywords: ["树"] }),
  )] };
  const matches = (text: string, channel: "phone" | "scene" = "scene") =>
    prepareWorldbooks(snapshot, [{ text: "沿河旧站", contextOnly: true, priority: 5 }, { text, priority: 40 }],
      { turn: 1, states: new Map(), channel }).matches.map(m => m.title);
  assert.deepEqual(matches("树"), ["公园", "站前"]);
  assert.deepEqual(matches("沿河封路"), ["暗门"]);
  assert.deepEqual(matches("树", "phone"), ["公园"]);
});

test("同棒等待和多次工具续行只在最终交付时计一轮，补偿滞后也不覆盖新版", t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { app, roleId, secondId } = f;
  const roomId = randomUUID();
  const access = app.roleAccess;
  app.services.roles.putWorldbooks(roleId, 0, [shared]);
  access.withStore(secondId, ({ business: { db } }) => {
    const step = (seq: number, revision: number, trigger: "tool_result" | "user_message", pending: boolean, text: string) => {
      const turnId = "turn-" + seq, executionId = randomUUID(), modelCallId = randomUUID();
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO executions(execution_id,role_id,room_id,room_turn_id,room_turn_revision,trigger_type,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'running',?,?)`).run(executionId, secondId, roomId, turnId, revision, trigger, now, now);
      const plan = roomTurnWorldbook(db, {
        access, roleId: secondId, roomId, turnId, turnSeq: seq, executionId, channel: "scene",
        sharedWorldbook: { roleId, bookId: shared.id, revision: 1 }, sources: [{ text }],
      });
      db.prepare(`INSERT INTO model_calls(model_call_id,role_id,execution_id,purpose,model_name,protocol,status,started_at)
        VALUES(?,?,?,'user_chat','offline','openai-chat','succeeded',?)`).run(modelCallId, secondId, executionId, now);
      plan.accept({ roleId: secondId, executionId, modelCallId,
        worldbookSelection: plan.automatic.map(m => ({ ...m, status: "included" })) });
      db.transaction(() => {
        const output = { channel: "scene", ...(pending && { pendingTask: { turnId } }) };
        db.prepare("UPDATE executions SET status='completed',room_result_json=? WHERE execution_id=?")
          .run(JSON.stringify(output), executionId);
        plan.commit(now);
      })();
      return plan.automatic.map(m => m.title);
    };
    const state = () => db.prepare("SELECT activated_count,last_injected_turn FROM worldbook_activation_states").raw().all();
    assert.deepEqual(step(1, 1, "user_message", true, "旧站"), ["南门"]);
    assert.deepEqual(step(1, 1, "tool_result", true, "等待"), []);
    assert.deepEqual(state(), []);
    assert.deepEqual(step(1, 1, "tool_result", false, "完成"), []);
    assert.deepEqual(state(), [[1, 1]]);
    step(2, 1, "user_message", true, "中断");
    assert.deepEqual(state(), [[1, 1]]);
    assert.deepEqual(step(3, 1, "user_message", false, "继续"), ["南门"]);
    assert.deepEqual(step(3, 2, "user_message", false, "继续"), ["南门"]);
    assert.deepEqual(state(), [[2, 2]]);
    // 同版本补偿重放、以及更早一棒补偿晚到，都不能抹掉第三棒已提交的新状态。
    invalidateRoomWorldbook(db, secondId, roomId, 3, 1);
    invalidateRoomWorldbook(db, secondId, roomId, 1, 1);
    assert.deepEqual(state(), [[2, 2]]);
  });
});
