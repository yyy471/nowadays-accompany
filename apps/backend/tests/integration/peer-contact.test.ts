import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { ModelPort, ModelRequest } from "../../src/domain/model.js";
import { replaceWorldbooks } from "../../src/storage/role/worldbook-store.js";
import { createFixtureWithModel, deferred } from "../fixtures/conversation-fixture.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";

const hour = 3_600_000;
async function until(check: () => boolean, message: string) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(15);
  }
  assert.fail(message);
}

function fixture(t: TestContext, options: {
  enabled?: boolean;
  idleBaseMs?: number;
  decide?: (opening: boolean) => Promise<Record<string, unknown> | null>;
} = {}) {
  let clock = Date.parse("2027-01-03T02:00:00.000Z");
  let line = "自主反思的私密记录";
  const calls: ModelRequest[] = [], contacts: ModelRequest[] = [];
  const model: ModelPort = { async *stream(request) {
    calls.push(request);
    const reply = request.tools.find(tool => tool.name === "role_chat_reply");
    if (reply) {
      contacts.push(request);
      const opening = JSON.stringify(reply.inputSchema).includes("topic");
      const args = options.decide ? await options.decide(opening) :
        opening ? {topic: "木工课", content: "有空一起试试木刻吗？"} : {content: "好，我带木板。", endConversation: true};
      if (args) yield {type: "tool_call", name: reply.name, callId: randomUUID(), arguments: args};
      else yield {type: "text_delta", text: "我决定不打扰，私下想想刻章。"};
    } else {
      yield {type: "text_delta", text: line};
    }
    yield {type: "completed", stopReason: "stop"};
  }};
  const now = () => new Date(clock);
  const f = createFixtureWithModel(model, {
    now, timeZone: "Asia/Shanghai",
    autonomyReflection: {enabled: options.enabled ?? true, idleBaseMs: options.idleBaseMs ?? 3*hour, idleJitterMaxMs: 0,
      startupDelayBaseMs: 0, startupJitterMaxMs: 0},
  });
  t.after(() => f.close());
  const { app, roleId } = f;
  const { rooms, activity, resources, autonomy } = app.services;
  function add(name: string) {
    const next = createLegacyRole(app, {displayName: name, definition: {text: "你是" + name + "，性格慢热。"}});
    resources.replaceBindings(next.roleId, [{resourceId: resources.listBindings(roleId)[0]!.resourceId,
      modelName: "offline", capability: "chat_model", enabled: true}]);
    activity.resume(next.roleId);
    return next;
  }
  const second = add("晓枫");
  async function meet(channel: "phone" | "scene", other = second, name = "晓枫") {
    const {roomId} = rooms.create("手工社", [roleId,other.roleId], null, "isolated", {channel});
    for (const [speaker, expected, answer] of [
      ["阿澄",roleId,"我想学木刻。"], [name,other.roleId,"工作室周六可以借。"],
    ] as const) {
      line = answer;
      rooms.submit(roomId,randomUUID(),speaker + "，你觉得呢？");
      await until(() => rooms.view(roomId).turns.at(-1)?.speakerRoleId === expected &&
        rooms.view(roomId).turns.at(-1)?.status === "completed", "群成员应按点名发言");
      rooms.end(roomId, randomUUID());
    }
    line = "自主反思的私密记录";
    return roomId;
  }
  async function reflect(id = roleId, hours = 4) {
    clock += hours * hour;
    app.conversation.wakePendingWork(id);
    await app.conversation.waitForIdle(id);
  }
  async function direct(id = roleId, windowId = f.windowId) {
    line = "木工课的保密暗号是蓝色松针。";
    app.conversation.submitMessage(id, windowId, {content: "这是私下留言，请记住木工课的保密暗号。",
      sourcePlatform: "nowadays", submissionId: randomUUID()});
    await app.conversation.waitForIdle(id);
    line = "自主反思的私密记录";
  }
  return { ...f, model, now, advance: (hours: number) => { clock += hours * hour; },
    calls, contacts, add, second, meet, reflect, direct, autonomy, exchanges: app.conversation.exchanges };
}

test("两人只在群里见过，先说话的人收到对方封存的发言后也会自然进入空闲反思", async t => {
  const f = fixture(t,{idleBaseMs:300,decide:async () => null});
  await f.meet("phone");
  // 仅移动时钟，不调用 wakePendingWork，不靠私信送达或下一次用户操作唤醒另一方。
  f.advance(1);
  const ids = [f.roleId,f.second.roleId];
  await until(() => ids.every(id => f.autonomy.listWakes(id).some(w =>
    w.wakeId.startsWith("reflection:idle:") && w.status === "completed")), "两位见证者均应按时反思");
  await Promise.all(ids.map(id => f.app.conversation.waitForIdle(id)));
  assert.equal(f.exchanges.list(1,0).length,0);
});

test("只有现场群聊的两人也能在空闲时自主私聊，双方按真实轮次扣点存证，再次反思不自发循环", async t => {
  const f = fixture(t);
  const { roleId, second, exchanges, autonomy, contacts } = f;
  await f.meet("scene");
  await f.reflect();
  assert.equal(contacts.length > 0, true, JSON.stringify(autonomy.listWakes(roleId)));
  await until(() => exchanges.list(5,0)[0]?.status === "completed", "自主私聊应正常结束");
  await f.app.conversation.waitForIdle(second.roleId);
  const [session] = exchanges.list(5,0);
  const detail = exchanges.detail(session!.sessionId);
  assert.deepEqual(detail.turns.map(turn => [turn.speakerRoleId,turn.content]),
    [[roleId,"有空一起试试木刻吗？"],[second.roleId,"好，我带木板。"]]);
  assert.equal(autonomy.getBudget(roleId).usedPoints,3);
  assert.equal(autonomy.getBudget(second.roleId).usedPoints,2);
  for (const id of [roleId,second.roleId]) {
    const evidence = f.app.roleAccess.withStore(id,({business:{db}}) => db.prepare(
      "SELECT source_id FROM evidence_records WHERE source_kind='role_exchange' ORDER BY role_sequence").pluck().all());
    assert.deepEqual(evidence,detail.turns.map(turn => turn.exchangeId));
    assert.ok(autonomy.listWakes(id).every(w => w.status === "completed" && !w.lastErrorCode));
  }
  assert.match(contacts[0]!.turnContext ?? "", /工作室周六可以借/);
  assert.match(contacts[1]!.turnContext ?? "", /有空一起试试木刻/);
  assert.match(contacts[1]!.system, /性格慢热/);
  await f.reflect(second.roleId);
  await f.reflect(roleId, 24);
  assert.equal(contacts.length, 2);
  assert.equal(exchanges.list(5,0).length, 1);
});

test("同名世界书分属个人和新群，互聊前后各自保留原触发次数和渠道", async t => {
  const f = fixture(t);
  const {app,roleId,second,windowId} = f;
  const {roles,rooms} = app.services;
  await f.meet("scene");
  for (const [id,text] of [[roleId,"个人书里的窗台"],[second.roleId,"共享书里的长桌"]] as const) {
    roles.putWorldbooks(id,0,[{ id:"book", name:"手册", enabled:true, entries:[
      {id:"entry",title:"场地",keywords:["木工课"],enabled:true,visibility:"known",content:text,
        activation:{ stickyTurns:1, cooldownTurns:3 }},
    ]}]);
  }
  app.roleAccess.withStore(roleId,s => s.business.updateWindowSettings({
    roleId,windowId,dialogueMode:"story",sceneLedgerEnabled:true,
  }));
  const states = () => app.roleAccess.withStore(roleId,({business:{db}}) => db.prepare(
    "SELECT * FROM worldbook_activation_states WHERE role_id=? ORDER BY scope_key,entry_id").all(roleId));
  await f.direct();
  assert.match(f.calls.at(-1)?.turnContext ?? "", /个人书里的窗台/);
  const {roomId} = rooms.create("新群",[roleId,second.roleId],null,"isolated",{
    channel:"phone",sharedWorldbook:{roleId:second.roleId,bookId:"book",revision:1},
  });
  f.calls.length = 0;
  rooms.submit(roomId,randomUUID(),"阿澄，木工课在哪里？","phone");
  await until(() => rooms.view(roomId).turns[1]?.status === "completed","新群手机回复应完成");
  const room = f.calls.find(req => req.turnContext?.includes("本棒发言人：阿澄"));
  assert.match(room?.turnContext ?? "", /共享书里的长桌/);
  assert.match(room?.turnContext ?? "", /与同伴的来往/);
  assert.doesNotMatch(room?.turnContext ?? "", /个人书里的窗台/);
  rooms.end(roomId,randomUUID());
  const before = states();
  assert.equal(before.length,2);
  await f.reflect();
  await until(() => f.exchanges.list(1,0)[0]?.status === "completed","普通角色互聊应正常完成");
  await app.conversation.waitForIdle(second.roleId);
  assert.doesNotMatch(JSON.stringify(f.contacts), /个人书里的窗台|共享书里的长桌|worldbook_lookup/);
  assert.deepEqual(states(),before);
  f.calls.length = 0;
  app.conversation.submitMessage(roleId,windowId,{content:"晓枫也会来吗？",channel:"scene",
    sourcePlatform:"nowadays",submissionId:randomUUID()});
  await app.conversation.waitForIdle(roleId);
  const direct = f.calls.at(-1)?.turnContext ?? "";
  assert.match(direct,/与同伴的来往/);
  assert.match(direct,/个人书里的窗台/);
  assert.doesNotMatch(direct,/共享书里的长桌|有空一起试试木刻吗|我带木板/);
});

test("手机群聊后的开场与接话仅携带双方可知内容，独处反思、玩家私聊和别群均不进入工具与模型", async t => {
  const f = fixture(t);
  const {roleId, second, app} = f;
  const rooms = app.services.rooms;
  await f.meet("phone");
  for (const [id,window] of [[roleId,f.windowId],[second.roleId,second.defaultWindowId]] as const) {
    await f.direct(id, window);
    const {roomId} = rooms.create("内部小组",[id]);
    rooms.submit(roomId, randomUUID(), "只有内部小组知道金色编号。");
    await until(() => rooms.view(roomId).turns.at(-1)?.status === "completed", "独立房间的发言已结束");
    rooms.end(roomId,randomUUID());
    app.roleAccess.withStore(id, s => replaceWorldbooks(s.business.db, id, 0, [{
      id: "private", name: "小组内部", enabled: true, entries: [
        {id: "secret", title: "木工课", keywords: ["木工课","私聊"], content: "只有我知道的图章", visibility: "known", enabled: true},
      ],
    }]));
  }
  assert.ok(f.calls.every(r => !r.tools.some(tool => /role_chat/.test(tool.name))));
  await f.reflect();
  await until(() => f.contacts.length >= 2,"私聊双方都收到独立请求");
  await app.conversation.waitForIdle(second.roleId);
  for (const req of f.contacts) {
    assert.deepEqual(req.tools.map(tool => tool.name), ["role_chat_reply"]);
    assert.match(req.turnContext ?? "", /工作室周六可以借/);
    assert.doesNotMatch(JSON.stringify(req), /蓝色松针|保密暗号|私下留言|自主反思的私密记录|金色编号|内部小组|只有我知道的图章/);
  }
  assert.throws(() => f.exchanges.start(roleId,second.roleId,"绕过","你好"), /仅主角色/);
  assert.throws(() => f.exchanges.openContact(roleId,"role-exchange:contact:2027-01-03:" + second.roleId,
    {executionId:randomUUID(),shown:{peerName:"晓枫",shared:""}}, "绕过","你好"), /联系的条件/);
});

test("角色可以静默，不会把思考正文当作私聊发送，也不会因反思本身每天尝试", async t => {
  const f = fixture(t, {decide: async () => null});
  await f.meet("scene");
  await f.reflect();
  assert.equal(f.contacts.length, 1);
  assert.equal(f.exchanges.list(1,0).length, 0);
  const activity = f.autonomy.listActivities(f.roleId).find(a => a.wakeId.startsWith("role-exchange:"));
  assert.equal(activity?.summary, "暂不联系。");
  await f.reflect();
  assert.equal(f.contacts.length,1);
  await f.reflect(f.roleId,24);
  assert.equal(f.contacts.length,1);
});

test("反思开关、停用、忙碌、额度和双方的相识依据都会影响发起", async t => {
  for (const scenario of ["disabled","stopped","budget","typing","revoked"] as const) {
    await t.test(scenario,async sub => {
      const f = fixture(sub, {enabled: scenario !== "disabled"});
      await f.meet("phone");
      if (scenario === "stopped") f.app.services.activity.requestStop(f.second.roleId);
      if (scenario === "budget") f.autonomy.setBudget(f.second.roleId, {dailyLimit:1, unlimited:false});
      if (scenario === "revoked") f.app.roleAccess.withStore(f.second.roleId, ({business:{db}}) => db.prepare(
        "UPDATE experience_references SET status='revoked' WHERE actor_id=?").run(f.roleId));
      f.advance(4);
      if (scenario === "typing") f.app.conversation.updateInputState({
        roleId:f.second.roleId, windowId:f.second.defaultWindowId, clientId:"offline", typing:true,
      });
      await f.reflect(f.roleId,0);
      assert.equal(f.contacts.length,0);
      assert.equal(f.exchanges.list(1,0).length,0);
      assert.equal(f.autonomy.getBudget(f.roleId).usedPoints,scenario === "disabled" ? 0 : 1);
    });
  }
});

test("对方可以不回复，沉默不会被记成同意或触发追问", async t => {
  const f = fixture(t,{decide:async opening => opening ? {topic:"周末",content:"周末出去走走吗？"} : null});
  await f.meet("phone");
  await f.reflect();
  await until(() => f.exchanges.list(1,0)[0]?.status === "cancelled", "对方决定不回复");
  const session = f.exchanges.list(1,0)[0]!;
  assert.equal(session.reason,"ROLE_EXCHANGE_DECLINED");
  assert.deepEqual(f.exchanges.detail(session.sessionId).turns.map(t => t.content), ["周末出去走走吗？"]);
  assert.equal(f.contacts.length,2);
});

test("不可把发言工具改投其他角色，轮换时上一位熟人的内容也不交给新收件人", async t => {
  const f = fixture(t,{decide:async () => ({topic:"周末",content:"问候",targetRoleId:randomUUID()})});
  const third = f.add("林池");
  await f.meet("scene");
  await f.meet("phone",third,"林池");
  await f.reflect();
  await f.reflect(f.roleId,24);
  assert.equal(f.exchanges.list(5,0).length,0);
  assert.equal(f.contacts.length,2);
  assert.deepEqual(f.contacts.map(r => r.turnContext?.match(/晓枫|林池/u)?.[0]).sort(),["晓枫","林池"]);
  assert.ok(f.contacts.every(r => !/晓枫.*林池|林池.*晓枫/su.test(JSON.stringify(r))));
});

test("开场单侧提交后重启补投，接收方只答一次且仍无通用工具", async t => {
  const f = fixture(t);
  await f.meet("scene");
  const peerDb = (sql: string) => f.app.roleAccess.withStore(f.second.roleId, ({business:{db}}) => db.exec(sql));
  peerDb("CREATE TRIGGER interrupt_delivery BEFORE INSERT ON role_exchange_turns BEGIN SELECT RAISE(ABORT,'INTERRUPTED'); END");
  await f.reflect();
  const session = f.exchanges.list(1,0)[0]!;
  assert.equal(session.status,"active");
  assert.equal(f.autonomy.listWakes(f.second.roleId).length,0);
  peerDb("DROP TRIGGER interrupt_delivery");
  await f.app.close();
  const app = createBackendApp(f.app.config, {disablePresetAssistant:true,disableMemoryRuntime:true,
    now:f.now, timeZone:"Asia/Shanghai",modelPortFactory:() => f.model});
  try {
    const exchanges = app.conversation.exchanges;
    await until(() => exchanges.detail(session.sessionId).status === "completed","重启后补齐同一场会话");
    exchanges.recover(f.roleId);
    await app.conversation.waitForIdle(f.second.roleId);
    assert.equal(exchanges.list(5,0).length,1);
    assert.equal(exchanges.detail(session.sessionId).turns.length,2);
    assert.equal(f.contacts.length,2);
    assert.deepEqual(f.contacts[1]!.tools.map(t => t.name),["role_chat_reply"]);
  } finally { await app.close(); }
});

test("模型等待期间对方停止，已领取的机会不得发送", async t => {
  const request = deferred<void>(), release = deferred<void>();
  const f = fixture(t,{decide: async () => {
    request.resolve();
    await release.promise;
    return {topic:"问候",content:"周末好吗？"};
  }});
  await f.meet("scene");
  const decision = f.reflect();
  try {
    await Promise.race([request.promise,decision]);
    assert.equal(f.contacts.length,1);
    f.app.services.activity.requestStop(f.second.roleId);
  } finally { release.resolve(); }
  await decision;
  assert.equal(f.exchanges.list(1,0).length,0);
  assert.equal(f.autonomy.getBudget(f.second.roleId).usedPoints,0);
});
