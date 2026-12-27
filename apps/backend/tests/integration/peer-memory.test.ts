import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import { applyPeerUpdates, knownPeers, peerContext, peerConversationContext, peerHistory } from "../../src/application/memory/peer-memory.js";
import { directAudience, type ExperienceAudience } from "../../src/domain/experience-visibility.js";
import type { PeerUpdate } from "../../src/domain/memory.js";
import { upsertEvidence } from "../../src/storage/memory/evidence.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { PeerMemoryStore } from "../../src/storage/memory/peer-memory-store.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

const now = "2026-10-28T12:00:00.000Z";

function setup(t: TestContext, model?: Parameters<typeof createRoomFixture>[0]) {
  const { app, roleId: me, secondId: other, close, windowId } = createRoomFixture(model);
  const lease = app.roleAccess.borrow(me);
  t.after(async () => { lease.release(); await close(); });
  const db = lease.storage.business.db;
  const third = randomUUID(), room = randomUUID();
  const store = new PeerMemoryStore(db,me,now);
  let seq = 0;
  function said(actorId: string, text: string, options: {
    room?: string; to?: string[]; witnesses?: string[]; at?: string; storyTime?: string; name?: string; scene?: boolean;
  } = {}) {
    const time = options.at ?? new Date(Date.parse(now)-60000 + ++seq).toISOString();
    const sourceId = randomUUID();
    const name = options.name ?? (actorId === me ? "阿澄" : actorId === other ? "晓枫" : "同事");
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)").run(sourceId,options.room ?? room,"小组",1,seq,
      actorId === "player" ? null : actorId,name,text,time);
    upsertEvidence(db,{roleId:me,sourceKind:"group_turn",sourceId,windowId:null,executionId:null,taskId:null,
      sourceStatus:"completed",occurredAt:time,localDate:time.slice(0,10),room:{
        revision:1,actorId,witnessIds:options.witnesses ?? [me,other],recipientIds:options.to ?? [],
        ...(options.storyTime && {storyTime:options.storyTime}),channel:options.scene ? "scene" : "phone",
      }},time);
    return db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(sourceId) as string;
  }
  function group(ids = [other], storyTime?: string) {
    const audience: ExperienceAudience = { actorId:me, scope:{kind:"room",roomId:"another",revision:1},
      ...(storyTime && {storyTime}), presentIds:[me,...ids,"player"],recipientIds:[] };
    return peerContext(db,me,audience,now,{cast:ids.map(roleId => ({roleId,name:roleId === other ? "晓枫" : "同事"}))});
  }
  const dm = (userLine: string) => peerContext(db,me,directAudience(me,windowId,"scene"),now,{userLine});
  function record(update: PeerUpdate, submitted = update.sourceEvidenceIds) {
    const history = peerHistory(db,me,now,submitted);
    applyPeerUpdates(db,me,now,[update],new Set(submitted),history);
  }
  return { db,me,other,third,store,said,group,dm,record,room,rooms:app.services.rooms };
}

test("只有亲历过同伴发言才相识，改名按身份，重名不猜，失效和未来的原件均不采纳", t => {
  const { db,me,other,third,said,group,dm } = setup(t);
  said(me,"我听说过晓枫。");
  assert.deepEqual(knownPeers(db,me,now),[]);
  said(other,"缺席时的发言",{witnesses:[me]});
  assert.equal(group(),undefined);
  const seen = said(other,"蓝盒在这里。",{name:"旧名",storyTime:"2026-10-18T10:00:00.000Z"});
  assert.equal(group([other],"2026-10-17T10:00:00.000Z"),undefined);
  assert.match(group()!,/晓枫.*手机群聊/u);
  assert.doesNotMatch(group()!,/蓝盒|旧名/);
  assert.equal(group([third]),undefined);
  assert.equal(dm("你好"),undefined);
  assert.match(dm("你还记得旧名吗？")!,/蓝盒/);
  said(third,"不是刚才那个人",{name:"旧名",witnesses:[me,third]});
  assert.equal(dm("你对旧名有什么印象？"),undefined);
  new ExperienceReferenceStore(db).revoke(me,seen,"removed",now);
  assert.equal(group(),undefined);
  said(other,"将在以后发生",{at:"2027-01-01T00:00:00.000Z"});
  assert.equal(group(),undefined);
});

test("单聊按完整姓名消歧，嵌在长名或普通单词里的短名不能带出另一人的见闻",t => {
  const {me,other,third,said,dm} = setup(t);
  const say = (id:string,name:string,text:string) =>
    said(id,text,{name,witnesses:[me,id,"player"]});
  say(other,"晓枫","我带走了钥匙。");
  say(third,"林晓枫","我只见过地图。");
  assert.match(dm("林晓枫说什么了？")!,/地图/);
  assert.doesNotMatch(dm("林晓枫说什么了？")!,/钥匙/);
  assert.match(dm("林晓枫和晓枫呢？")!,/地图.*钥匙/);
  say(randomUUID(),"林晓枫","另一位同名的人。");
  assert.equal(dm("林晓枫呢？"),undefined);
  say(randomUUID(),"Ann","我在整理书。");
  assert.equal(dm("Any plans for the anniversary?"),undefined);
  assert.match(dm("ＡＮＮ 在吗？")!,/整理书/);
});

test("个人印象和多方约定来自真实整理批次，换群复核每一位听众，角色互聊只取双方可知内容",async t => {
  const {db,me,other,third,room,said,group,dm} = setup(t);
  const a = said(other,"我愿意周末整理底片。",{witnesses:[me,other,third]});
  const b = said(me,"好，我来扫描。",{witnesses:[me,other,third]});
  const c = said(third,"我来装订，说好了。",{witnesses:[me,other,third]});
  const store = new MemoryStore(db);
  const service = new MemoryService(store,{async form(input) {
    const first = input.evidence[0]!;
    return {operations:[{op:"create_event",localKey:"meet",title:"分工",summary:"大家商定分工",
      evidenceIds:input.evidence.map(e => e.evidenceId),occurredAtStart:first.occurredAt,experienceDate:first.localDate}],
      peerUpdates:[
        {kind:"impression",description:"一起做事时我愿意多听她的意见",stance:"愿意靠近",sourceEvidenceIds:[a,b]},
        {kind:"agreed",description:"三人约好周末分工",sourceEvidenceIds:[a,b,c]},
        {kind:"agreed",description:"假冒共识",sourceEvidenceIds:[a]},
      ]};
  }},{now:() => new Date(now)});
  const result = await service.runPending(me,{scope:{kind:"room",roomId:room,throughSequence:store.pendingRoomEvidenceStats(me)[0]!.lastSequence}});
  assert.equal(result.evidenceProcessed,3);
  const same = group([other,third])!;
  assert.match(same,/三人约好周末分工/);
  assert.match(same,/多听她的意见/);
  assert.doesNotMatch(same,/假冒共识|扫描|底片/);
  const guests = group([other,third,randomUUID()])!;
  assert.match(guests,/愿意靠近/);
  assert.doesNotMatch(guests,/周末分工|多听她的意见|底片/);
  assert.match(dm("晓枫怎么样？")!,/多听她的意见/);
  assert.doesNotMatch(peerConversationContext(db,me,other,now)!.shared,/三人约好|我来装订/);
  assert.equal(peerConversationContext(db,me,randomUUID(),now),undefined);
});

test("同伴间的印象可随反例变化，两个渠道都有过来往，改口不改变性格和其他人的记忆",t => {
  const { me,other,said,group,record,store } = setup(t);
  const first = said(other,"我替你把这件事定了。",{to:[me]});
  const response = said(me,"请先问过我。",{to:[other]});
  record({kind:"impression",description:"相处时我需要说明自己的界限",stance:"有些顾虑",sourceEvidenceIds:[first,response]});
  const original = store.records([other],1)[0]!;
  assert.match(group()!,/有些顾虑/);
  const apology = said(other,"这次先等你的意思。",{to:[me],scene:true});
  const answer = said(me,"这样我就放心了。",{scene:true});
  record({kind:"impression",description:"最近她会先征求我的意见",stance:"相处自在",
    previousId:original.id,sourceEvidenceIds:[apology,answer]});
  const result = group()!;
  assert.match(result,/最近她会先征求/);
  assert.match(result,/手机群聊/);
  assert.match(result,/同场群聊/);
  assert.doesNotMatch(result,/有些顾虑|说明自己的界限/);
  assert.match(group([other,randomUUID()])!,/相处自在/);
});

test("旁观他人邀约不成为当事人，不能跨房拼凑同意，已谢绝的提议不能单方面恢复",t => {
  const { me,other,third,said,record,store } = setup(t);
  const bystander = said(other,"请你帮我录音？",{to:[third],witnesses:[me,other,third]});
  record({kind:"proposed",description:"别人的邀约",sourceEvidenceIds:[bystander]});
  const ask = said(other,"我们明天一起去看看？",{to:[me]});
  const unrelated = said(me,"我同意。",{room:randomUUID(),to:[other]});
  record({kind:"agreed",description:"混入别房的回复",sourceEvidenceIds:[ask,unrelated]});
  assert.deepEqual(store.records([other],5),[]);
  record({kind:"proposed",description:"明天去看看",sourceEvidenceIds:[ask]});
  const prior = store.records([other],1)[0]!;
  const no = said(me,"下周有事，先不去了。");
  record({kind:"declined",description:"这次不去",previousId:prior.id,sourceEvidenceIds:[no]});
  const declined = store.records([other],1)[0]!;
  assert.equal(declined.kind,"declined");
  record({kind:"agreed",description:"猜测同意",previousId:declined.id,sourceEvidenceIds:[ask,no]});
  assert.equal(store.records([other],1)[0]!.kind,"declined");
});

test("提议、接受、改约和兑现分别需要新依据，第三人不得代答，失效使整条后续不再生效",t => {
  const {db,me,other,third,said,store,record,group} = setup(t);
  const proposal = said(me,"周三一起清点藏书？",{to:[other]});
  const offer: PeerUpdate = {kind:"proposed",description:"周三清点",sourceEvidenceIds:[proposal]};
  record(offer);
  record(offer);
  const latest = () => store.records([other],10);
  assert.equal(latest().length,1);
  const previousId = latest()[0]!.id;
  const proxy = said(third,"她同意了",{to:[me],witnesses:[me,other,third]});
  record({kind:"agreed",description:"第三人代答",sourceEvidenceIds:[proxy],previousId});
  const yes = said(other,"周三可以。",{to:[me]});
  record({kind:"agreed",description:"猜测",sourceEvidenceIds:[yes],previousId},[proxy]);
  assert.equal(latest()[0]?.kind,"proposed");
  record({kind:"agreed",description:"周三清点",sourceEvidenceIds:[yes],previousId});
  const agreement = latest()[0]!;
  assert.equal(agreement.kind,"agreed");
  const change = said(me,"改到周四怎么样？",{to:[other]});
  record({kind:"agreed",description:"周四清点",sourceEvidenceIds:[change],previousId:agreement.id});
  assert.match(group()!,/周三清点/);
  const accept = said(other,"好，那就周四。",{to:[me]});
  record({kind:"agreed",description:"周四清点",sourceEvidenceIds:[change,accept],previousId:agreement.id});
  assert.doesNotMatch(group()!,/周三/);
  const done = said(other,"刚刚我们已经点完了。",{scene:true});
  record({kind:"fulfilled",description:"周四清点完成",sourceEvidenceIds:[done],previousId:latest()[0]!.id});
  assert.match(group()!,/已兑现.*周四清点完成/);
  new ExperienceReferenceStore(db).revoke(me,yes,"removed",now);
  assert.deepEqual(latest(),[]);
  assert.doesNotMatch(group()!,/清点/);
});

test("仅有同伴记忆时，模型等待期间原件撤回，第一句现场发言也不能提前发布", async t => {
  let recognized = false;
  const { rooms,me,other,db,said } = setup(t,{async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      yield {type:"text_delta",text:"{}"};
    } else {
      recognized = [req.system,req.turnContext].join("\n").includes("【与同伴的来往】");
      new ExperienceReferenceStore(db).revoke(me,source,"removed",now);
      yield {type:"text_delta",text:"我认得你。那次我们聊过。"};
      await delay(30);
    }
    yield {type:"completed",stopReason:"stop"};
  }});
  const source = said(other,"我们聊过。",{at:"2025-01-01T00:00:00.000Z"});
  const {roomId} = rooms.create("站台",[me,other]);
  let published = false;
  const off = rooms.subscribe(roomId,() => { if (rooms.view(roomId).turns[1]?.segments.length) published = true; });
  try {
    rooms.submit(roomId,randomUUID(),"阿澄，认得她吗？","scene");
    for (let i=0;i<300;i++) {
      const turn = rooms.view(roomId).turns[1];
      if (turn && turn.status !== "generating") break;
      await delay(15);
    }
    const turn = rooms.view(roomId).turns[1]!;
    assert.equal(recognized,true);
    assert.equal(published,false);
    assert.equal(turn.status,"failed");
    assert.equal(turn.content,"");
  } finally { off(); }
});

test("本人接话时识别旧同伴，另一人不继承他的历史，群聊原话不交给新群或导演",async t => {
  const wire: string[] = [];
  const f = createRoomFixture({async *stream(req) {
    wire.push([req.system,req.turnContext].join("\n"));
    yield {type:"text_delta",text:req.system.includes("你是群聊导演") ? "{}" : "路标背面写着青鸟四七。"};
    yield {type:"completed",stopReason:"stop"};
  }});
  t.after(() => f.close());
  const {app,roleId,secondId} = f;
  const {rooms} = app.services;
  const speak = async (name: string, actor: string, channel: "scene"|"phone") => {
    const {roomId} = rooms.create(name,[roleId,secondId]);
    wire.length = 0;
    rooms.submit(roomId,randomUUID(),actor+"，说说你的看法？",channel);
    for (let i=0;i<300 && rooms.view(roomId).turns[1]?.status!=="completed";i++) await delay(15);
    const first = rooms.view(roomId).turns[1]!;
    assert.equal(first.status,"completed");
    assert.equal(first.speakerRoleId,actor === "晓枫" ? secondId : roleId);
    rooms.end(roomId,randomUUID());
    return wire.find(p => p.includes("本棒发言人："+actor))!;
  };
  assert.doesNotMatch(await speak("走访","晓枫","phone"),/【与同伴的来往】/);
  const next = await speak("校对","阿澄","scene");
  assert.match(next,/【与同伴的来往】.*\n.*晓枫/);
  assert.doesNotMatch(next,/青鸟四七|走访/);
  assert.ok(wire.filter(s => s.includes("你是群聊导演")).every(s => !s.includes("【与同伴的来往】")));
});
