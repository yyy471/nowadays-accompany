import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { applyPeerUpdates, peerHistory } from "../../src/application/memory/peer-memory.js";
import { PeerMemoryStore } from "../../src/storage/memory/peer-memory-store.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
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
  async function speak(roomId:string,id:string,name:string,question:string,answer:string,channel:"phone"|"scene") {
    clock += 100;
    line = answer;
    rooms.submit(roomId,randomUUID(),name + "，" + question,channel);
    await until(() => rooms.view(roomId).turns.at(-1)?.speakerRoleId === id &&
      rooms.view(roomId).turns.at(-1)?.status === "completed", "群成员应按点名发言");
    rooms.end(roomId,randomUUID());
    line = "自主反思的私密记录";
  }
  async function plan(separate = false) {
    const third = add("闻溪");
    const members = [roleId,second.roleId,third.roleId];
    const {roomId} = rooms.create("朗读会",members,null,"isolated",{channel:"phone"});
    await speak(roomId,roleId,"阿澄","周六下午我来主持。",separate ? "我也参加。" : "我来拟开场提纲。","phone");
    await speak(roomId,second.roleId,"晓枫","你呢？",separate ? "我也同意。" : "我同意，我来选曲。","phone");
    await speak(roomId,third.roleId,"闻溪","你觉得呢？","好，场地我来安排。","phone");
    if (separate) {
      await speak(roomId,roleId,"阿澄","开场呢？","我来拟开场提纲。","phone");
      await speak(roomId,second.roleId,"晓枫","配乐呢？","我来选曲。","phone");
    }
    const at = now().toISOString();
    const sourceIds = new Map<string,string[]>();
    for (const id of members) {
      app.roleAccess.withStore(id,({business:{db}}) => {
        const sources = db.prepare(`SELECT e.evidence_id FROM group_turn_mirrors t JOIN evidence_records e
          ON t.turnId=e.source_id WHERE t.roomId=? AND e.role_id=? AND (t.speakerRoleId IS NOT NULL OR t.seq=1)
          ORDER BY e.role_sequence`).pluck().all(roomId,id) as string[];
        assert.equal(sources.length,separate ? 6 : 4);
        sourceIds.set(id,sources);
        const own = separate ? sources.slice(0,4).concat(sources.slice(4+members.indexOf(id),5+members.indexOf(id))) : sources;
        applyPeerUpdates(db,id,at,[{kind:"agreed",description:id===roleId ? "我们约好分工办朗读会" : "大家商定一起朗读",
          sourceEvidenceIds:own,...(separate && id===second.roleId && {preparationQuote:"我来选曲"}),
          ...(id===roleId && {preparationQuote:"我来拟开场提纲"})}],new Set(sources),[]);
        assert.equal(new PeerMemoryStore(db,id,at).records(members,1)[0]?.participants.length,4);
      });
    }
    return {third,members,roomId,sourceIds};
  }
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
    calls, contacts, add, second, meet, speak, plan, reflect, direct, autonomy, exchanges: app.conversation.exchanges };
}

test("一份四人计划在无新用户来信下分次筹备，只带本人的作品去见另一位当事人",async t => {
  const f = fixture(t,{decide:async opening => opening
    ? {topic:"筹备",content:"我只私下问你时间合适吗？",preparation:"开场提纲：朗读、感想、问答。"}
    : {content:"我的私人答复在这里。",endConversation:true}});
  const {members,roomId} = await f.plan();
  const {roleId,contacts,exchanges,app} = f;
  const complete = async (n:number) => {
    await until(() => exchanges.list(4,0).filter(s => s.status==="completed").length === n,"应完成第"+n+"场准备");
    await Promise.all(members.map(id => app.conversation.waitForIdle(id)));
  };
  await f.reflect();
  await complete(1);
  const first = exchanges.list(1,0)[0]!;
  assert.match(contacts[0]!.turnContext!,/本人明确认领.*我来拟开场提纲/);
  assert.match(exchanges.detail(first.sessionId).turns[0]!.content,/私下问你.*\n开场提纲/);
  assert.doesNotMatch(JSON.stringify(contacts[1]!.tools),/preparation/);
  await f.reflect(roleId,24);
  await complete(2);
  assert.notEqual(exchanges.list(1,0)[0]!.targetRoleId,first.targetRoleId);
  assert.match(contacts[2]!.turnContext!,/本人已准备.*朗读、感想、问答/);
  assert.doesNotMatch(JSON.stringify(contacts[2]),/只私下问你|私人答复/);
  await f.reflect(roleId,24);
  assert.equal(exchanges.list(4,0).length,2);
  f.calls.length=0;
  await f.speak(roomId,roleId,"阿澄","开场怎么安排？","可以先朗读。","scene");
  const present = f.calls.find(r => r.turnContext?.includes("本棒发言人：阿澄"));
  assert.match(present?.turnContext ?? "",/本人准备的材料.*朗读、感想、问答/);
  assert.doesNotMatch(JSON.stringify(present),/只私下问你|私人答复|已兑现/);
  const guest = f.add("明理");
  const next = app.services.rooms.create("茶会",[...members,guest.roleId]);
  f.calls.length=0;
  await f.speak(next.roomId,roleId,"阿澄","现在呢？","先坐一会儿。","scene");
  assert.doesNotMatch(JSON.stringify(f.calls),/朗读、感想、问答|私人答复|只私下问你/);
});

test("各自另记本人分工仍可筹备，接话用自己的现行约定，双方均能看到共同确认的条件", async t => {
  const f = fixture(t,{decide:async opening => opening
    ? {topic:"朗读",content:"你希望怎么开场？"} : {content:"先用一小段配乐。",endConversation:true}});
  const {third} = await f.plan(true);
  f.app.services.activity.requestStop(third.roleId);
  await f.reflect();
  await until(() => f.exchanges.list(1,0)[0]?.status==="completed","共同筹备应当完成");
  const [start,reply] = f.contacts.map(r => r.turnContext ?? "");
  assert.match(start!,/我们约好分工办朗读会.*本人明确认领.*我来拟开场提纲.*周六下午/);
  assert.match(reply!,/本次共同筹备.*大家商定一起朗读.*本人明确认领.*我来选曲.*周六下午/);
  assert.doesNotMatch(reply!,/我们约好分工办朗读会/);
  assert.doesNotMatch(JSON.stringify(f.contacts[1]!.tools),/preparation/);
});

test("接话期间发起人的计划原件被撤回，拒绝沿用旧条件回复或带回成果",async t => {
  const release = deferred<void>();
  const f = fixture(t,{decide:async opening => {
    if (opening) return {topic:"朗读",content:"一起看下这段吧。",preparation:"共同开场稿"};
    await release.promise;
    return {content:"还按原来的时间。",endConversation:true};
  }});
  const {roomId,members} = await f.plan();
  const waiting = f.reflect();
  try {
    await until(() => f.contacts.length===2,"等待对方回复");
    // 对方自己的记录仍在，只撤回发起人一侧的依据。
    f.app.roleAccess.withStore(f.roleId,({business:{db}}) => {
      const at=f.now().toISOString();
      const prior=new PeerMemoryStore(db,f.roleId,at).records(members,1)[0]!;
      const original=prior.sources.find(s=>s.actorId===f.roleId)!;
      new ExperienceReferenceStore(db).revoke(f.roleId,original.evidenceId,"removed",at);
    });
  } finally {
    release.resolve();
    await waiting;
  }
  await until(() => f.exchanges.list(1,0)[0]?.status!=="active","失效后应停止本次会话");
  const s=f.exchanges.list(1,0)[0]!;
  assert.notEqual(s.status,"completed");
  assert.equal(f.exchanges.detail(s.sessionId).turns.length,1);
  await Promise.all(members.map(id=>f.app.conversation.waitForIdle(id)));
  f.calls.length=0;
  await f.speak(roomId,f.roleId,"阿澄","说说看？","重新想想。","scene");
  assert.doesNotMatch(JSON.stringify(f.calls),/共同开场稿|还按原来的时间/);
});

test("筹备开场等待期间对方撤销共同依据，即使仍然相识也不能寄出旧材料",async t => {
  const release = deferred<void>();
  const f = fixture(t,{decide:async () => {
    await release.promise;
    return {topic:"准备",content:"写好了。",preparation:"待确认的提纲"};
  }});
  const {members,sourceIds} = await f.plan(true);
  const waiting = f.reflect();
  try {
    await until(() => f.contacts.length === 1,"进入筹备开场");
    assert.match(f.contacts[0]!.turnContext!,/本人明确认领/);
    for (const id of members.slice(1)) f.app.roleAccess.withStore(id,({business:{db}}) => {
      // 对方自己的简记没有引用这句。即便共同确认仍在，也必须核对本人分工的原件。
      assert.ok(new ExperienceReferenceStore(db).revoke(id,sourceIds.get(id)![4]!,"removed",f.now().toISOString()));
    });
  } finally {
    release.resolve();
    await waiting;
  }
  assert.equal(f.exchanges.list(1,0).length,0);
});

test("两人私下认领的事项可以继续准备，私约不外传，筹备会话不能自行串起新行动",async t => {
  let initial = true;
  const f = fixture(t,{decide:async opening => opening
    ? {topic:"练习",content:"我来写练习卡。",...(!initial && {preparation:"双人练习卡第一稿"})}
    : {content:"好，到时我来试用。",endConversation:true}});
  const roomId = await f.meet("scene");
  const {roleId,second,exchanges,app} = f;
  async function agree(n:number) {
    await until(() => exchanges.list(3,0).filter(s => s.status==="completed").length===n,"应完成私下往来");
    await app.conversation.waitForIdle(second.roleId);
    const sessionId = exchanges.list(1,0)[0]!.sessionId;
    const at = f.now().toISOString();
    for (const id of [roleId,second.roleId]) app.roleAccess.withStore(id,({business:{db}}) => {
      const ids = db.prepare(`SELECT e.evidence_id FROM role_exchange_turns t JOIN evidence_records e ON e.source_id=t.exchangeId
        WHERE t.sessionId=? AND e.role_id=? ORDER BY t.turnIndex`).pluck().all(sessionId,id) as string[];
      assert.equal(ids.length,2);
      applyPeerUpdates(db,id,at,[{kind:"agreed",description:id===roleId ? "我们私下约好制作练习卡" : "我会试用练习卡",
        sourceEvidenceIds:ids,...(id===roleId && {preparationQuote:"我来写练习卡"})}],new Set(ids),peerHistory(db,id,at,ids));
      assert.equal(new PeerMemoryStore(db,id,at).records([id===roleId ? second.roleId : roleId],4,"agreed").length,n);
    });
  }
  await f.reflect();
  await agree(1);
  initial = false;
  await f.reflect(roleId,24);
  await agree(2);
  assert.match(f.contacts[2]!.turnContext!,/本人明确认领.*我来写练习卡/);
  assert.match(exchanges.detail(exchanges.list(1,0)[0]!.sessionId).turns[0]!.content,/双人练习卡第一稿/);
  await f.reflect(roleId,24);
  assert.equal(f.contacts.length,4);
  f.calls.length=0;
  await f.speak(roomId,roleId,"阿澄","新进展呢？","有空再聊。","phone");
  app.conversation.submitMessage(roleId,f.windowId,{content:"晓枫最近好吗？",channel:"scene",
    sourcePlatform:"nowadays",submissionId:randomUUID()});
  await app.conversation.waitForIdle(roleId);
  assert.doesNotMatch(JSON.stringify(f.calls),/练习卡|私下约好/);
});

test("任一方表达了希望保持距离，另一方的空闲反思也不会发起联系",async t => {
  const f = fixture(t);
  await f.meet("phone");
  const id = f.second.roleId;
  f.app.roleAccess.withStore(id,({business:{db}}) => {
    const at = f.now().toISOString();
    const memory = new PeerMemoryStore(db,id,at);
    const ids = [...memory.recent(f.roleId,id,"room",1),...memory.recent(id,f.roleId,"room",1)].map(s => s.evidenceId);
    applyPeerUpdates(db,id,at,[{kind:"impression",stance:"希望保持距离",description:"我希望暂不联系",
      sourceEvidenceIds:ids}],new Set(ids),[]);
    assert.equal(new PeerMemoryStore(db,id,at).records([f.roleId],1)[0]?.stance,"希望保持距离");
  });
  await f.reflect();
  await f.reflect(id);
  assert.equal(f.contacts.length,0);
});

test("久别只提供一次重新联系的机会，不自行写成疏远，也不由新的私聊反复触发",async t => {
  const f = fixture(t);
  await f.meet("phone");
  await f.reflect();
  await until(() => f.exchanges.list(1,0)[0]?.status === "completed","先建立一次双向往来");
  await f.app.conversation.waitForIdle(f.second.roleId);
  await f.reflect(f.roleId,29*24);
  assert.equal(f.contacts.length,2);
  await f.reflect(f.roleId,2*24);
  await until(() => f.contacts.length===4,"有双向往来的熟人可以重新联系");
  assert.match(f.contacts[2]!.turnContext!,/往来的天数.*31/);
  assert.match(f.contacts[2]!.turnContext!,/重新联系/);
  assert.doesNotMatch(JSON.stringify(f.contacts[2]!.tools),/preparation/);
  await f.app.conversation.waitForIdle(f.second.roleId);
  await f.reflect(f.second.roleId,32*24);
  await f.reflect(f.roleId,32*24);
  assert.equal(f.contacts.length,4);
});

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

test("筹备私信和材料不触发同名世界书，不进入单聊或无输入续写，明说关键词后仍分别命中", async t => {
  const f = fixture(t,{decide:async opening => opening
    ? {topic:"开场",content:"先私下确认一个细节。",preparation:"用蓝色折页开场。"}
    : {content:"背面的字我单独回你。",endConversation:true}});
  const {app,roleId,second,windowId} = f;
  const {members} = await f.plan();
  const {roles,rooms} = app.services;
  for (const [id,content] of [[roleId,"个人书的矮柜"],[second.roleId,"共享书的画架"]] as const) {
    roles.putWorldbooks(id,0,[{id:"book",name:"手册",enabled:true,entries:[
      {id:"entry",title:"展陈",keywords:["蓝色折页"],enabled:true,visibility:"known",content,
        activation:{stickyTurns:1,cooldownTurns:3}},
    ]}]);
  }
  const states = () => app.roleAccess.withStore(roleId,({business:{db}}) => db.prepare(
    "SELECT * FROM worldbook_activation_states WHERE role_id=? ORDER BY scope_key,entry_id").all(roleId));
  await f.reflect();
  await until(() => f.exchanges.list(1,0)[0]?.status==="completed","应当完成筹备");
  await Promise.all(members.map(id => app.conversation.waitForIdle(id)));
  assert.doesNotMatch(JSON.stringify(f.contacts),/个人书的矮柜|共享书的画架|worldbook_lookup/);
  const {roomId} = rooms.create("聚会",members,null,"isolated",{
    channel:"phone",sharedWorldbook:{roleId:second.roleId,bookId:"book",revision:1},
  });
  f.calls.length=0;
  await f.speak(roomId,roleId,"阿澄","你打算怎么开场？","我整理好了一份稿子。","phone");
  const actor = f.calls.find(r=>r.turnContext?.includes("本棒发言人：阿澄"));
  assert.match(actor?.turnContext??"",/本人准备的材料.*蓝色折页/);
  assert.doesNotMatch(JSON.stringify(f.calls),/先私下确认|背面的字|个人书的矮柜|共享书的画架/);
  assert.deepEqual(states(),[]);
  const direct = async (content:string) => {
    f.calls.length=0;
    app.conversation.submitMessage(roleId,windowId,{content,channel:"scene",sourcePlatform:"nowadays",submissionId:randomUUID()});
    await app.conversation.waitForIdle(roleId);
    assert.ok(f.calls.length);
    return JSON.stringify(f.calls);
  };
  const dm = await direct("晓枫最近怎么样？");
  assert.match(dm,/与同伴的来往/);
  assert.doesNotMatch(dm,/蓝色折页|先私下确认|背面的字|个人书的矮柜|共享书的画架/);
  app.roleAccess.withStore(roleId,({business})=>business.updateWindowSettings({
    roleId,windowId,dialogueMode:"story",storyAutoContinue:true,
  }));
  f.calls.length=0;
  app.conversation.submitStoryContinue(roleId,windowId,{submissionId:randomUUID()});
  await app.conversation.waitForIdle(roleId);
  assert.ok(f.calls.length);
  assert.doesNotMatch(JSON.stringify(f.calls),/与同伴的来往|我的筹备|蓝色折页|先私下确认|背面的字|个人书的矮柜|共享书的画架/);
  assert.deepEqual(states(),[]);
  f.calls.length=0;
  await f.speak(roomId,roleId,"阿澄","蓝色折页放哪？","先放桌上。","scene");
  assert.match(JSON.stringify(f.calls),/共享书的画架/);
  assert.doesNotMatch(JSON.stringify(f.calls),/个人书的矮柜/);
  const story = await direct("蓝色折页在哪里？");
  assert.match(story,/个人书的矮柜/);
  assert.doesNotMatch(story,/共享书的画架|背面的字/);
  assert.equal(states().length,2);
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
    // 任一方未来数天的私人预约不能拦截今天的互聊，也不得出现在发起或接话上下文。
    app.services.autonomy.scheduleWake(id,{
      wakeAt:new Date(f.now().getTime()+(id===roleId?3:7)*24*hour).toISOString(),intent:"私密预约银杏巷",
    },"desktop-user");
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
    assert.doesNotMatch(JSON.stringify(req), /蓝色松针|保密暗号|私下留言|自主反思的私密记录|金色编号|内部小组|只有我知道的图章|私密预约银杏巷|私人日程|独处摘记/);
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
