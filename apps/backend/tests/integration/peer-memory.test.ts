import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import { applyPeerUpdates, knownPeers, peerContext, peerConversationContext, peerHistory, planDetails } from "../../src/application/memory/peer-memory.js";
import { directAudience, experiencePermission, type ExperienceAudience } from "../../src/domain/experience-visibility.js";
import type { PeerUpdate } from "../../src/domain/memory.js";
import { upsertEvidence } from "../../src/storage/memory/evidence.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { PeerMemoryStore } from "../../src/storage/memory/peer-memory-store.js";
import { ownPlans } from "../../src/application/memory/peer-plan.js";
import { prefersDistance } from "../../src/application/memory/peer-relationship.js";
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
    room?: string; to?: string[]; witnesses?: string[]; at?: string; storyTime?: string; name?: string; scene?: boolean; playerWitnessed?: boolean;
  } = {}) {
    const time = options.at ?? new Date(Date.parse(now)-60000 + ++seq).toISOString();
    const sourceId = randomUUID();
    const name = options.name ?? (actorId === me ? "阿澄" : actorId === other ? "晓枫" : "同事");
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)").run(sourceId,options.room ?? room,"小组",1,seq,
      actorId === "player" ? null : actorId,name,text,time);
    upsertEvidence(db,{roleId:me,sourceKind:"group_turn",sourceId,windowId:null,executionId:null,taskId:null,
      sourceStatus:"completed",occurredAt:time,localDate:time.slice(0,10),room:{
        revision:1,actorId,...(options.playerWitnessed !== undefined && { playerWitnessed: options.playerWitnessed }),witnessIds:options.witnesses ?? [me,other],recipientIds:options.to ?? [],
        ...(options.storyTime && {storyTime:options.storyTime}),channel:options.scene ? "scene" : "phone",
      }},time);
    return db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(sourceId) as string;
  }
  function group(ids = [other], storyTime?: string, retainProof?: (check: () => boolean) => void) {
    const audience: ExperienceAudience = { actorId:me, scope:{kind:"room",roomId:"another",revision:1},
      ...(storyTime && {storyTime}), presentIds:[me,...ids,"player"],recipientIds:[] };
    return peerContext(db,me,audience,now,{cast:ids.map(roleId => ({roleId,name:roleId === other ? "晓枫" : "同事"})),
      ...(retainProof && {retainProof})});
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
        {kind:"agreed",description:"三人约好周末分工",preparationQuote:"我来扫描",sourceEvidenceIds:[a,b,c]},
        {kind:"agreed",description:"假冒共识",sourceEvidenceIds:[a]},
      ]};
  }},{now:() => new Date(now)});
  const result = await service.runPending(me,{scope:{kind:"room",roomId:room,throughSequence:store.pendingRoomEvidenceStats(me)[0]!.lastSequence}});
  assert.equal(result.evidenceProcessed,3);
  const same = group([other,third])!;
  assert.equal(new PeerMemoryStore(db,me,now).records([other],2,"agreed")[0]?.preparationQuote,"我来扫描");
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

test("筹备必须本人认领，同场旁人和旧版分工不能替自己声明要做的事", t => {
  const {me,other,said,record,store} = setup(t);
  const a = said(other,"我来起草。"), b = said(me,"好，明天见。");
  record({kind:"agreed",sourceEvidenceIds:[a,b],preparationQuote:"我来起草",description:"约好明天见。"});
  const [agreed] = store.records([other],1);
  assert.ok(agreed);
  assert.equal(agreed.preparationQuote,null);
  const c = said(me,"我来排练。"), d = said(other,"那就后天见。");
  record({kind:"agreed",previousId:agreed.id,sourceEvidenceIds:[c,d],preparationQuote:"我来排练",description:"改在后天排练。"});
  const updated = store.records([other],1)[0]!;
  assert.equal(updated.preparationQuote,"我来排练");
  assert.deepEqual(ownPlans(store,me,[other]).map(p => p.id),[updated.id]);
  const details = JSON.stringify(planDetails(store,updated,me));
  assert.match(details,/后天见/);
  assert.doesNotMatch(details,/明天见|我来起草/);
  const e = said(me,"只见面。"), f = said(other,"好，不排练了。");
  record({kind:"agreed",previousId:updated.id,sourceEvidenceIds:[e,f],preparationQuote:"我来排练",description:"照常见面。"});
  assert.equal(store.records([other],1)[0]?.preparationQuote,null);
  const g = said(me,"我来写剧本。",{storyTime:"新历二年"}), h = said(other,"说好了。",{storyTime:"新历二年"});
  record({kind:"agreed",sourceEvidenceIds:[g,h],preparationQuote:"我来写剧本",description:"写剧本。"});
  assert.equal(store.records([other],1)[0]?.preparationQuote,"我来写剧本");
  assert.deepEqual(ownPlans(store,me,[other]),[],"剧情时钟里的分工不按现实时间触发");
});

test("同一整理批次能接续约定和履行、疑问和澄清，局部编号不跨批或绕过证据校验",t => {
  const {me,db,other,store,said,group} = setup(t);
  const a = said(me,"我来起草。"), b = said(other,"好的，我负责印刷。");
  const c = said(me,"稿子给你了。"), d = said(other,"收到了，已经印好了。");
  const e = said(other,"我得先走。"), f = said(me,"你不高兴了吗？");
  const g = said(other,"没有，赶车呢。"), h = said(me,"原来如此，是我多想了。");
  const input: PeerUpdate[] = [
    {kind:"agreed",localKey:"plan",description:"商定印刷",preparationQuote:"我来起草",sourceEvidenceIds:[a,b]},
    {kind:"fulfilled",previousId:"plan",description:"重复原约冒充履行",sourceEvidenceIds:[b]},
    {kind:"fulfilled",previousId:"plan",description:"稿件印好了",sourceEvidenceIds:[c,d]},
    {kind:"impression",localKey:"doubt",understanding:"uncertain",description:"我担心说错了话",sourceEvidenceIds:[e,f]},
    {kind:"impression",previousId:"doubt",understanding:"clarified",description:"只是赶车",sourceEvidenceIds:[g,h]},
  ];
  applyPeerUpdates(db,me,now,input,new Set([a,b,c,d,e,f,g,h]),[]);
  assert.deepEqual(ownPlans(store,me,[other]),[]);
  const text=group()!;
  assert.match(text,/已兑现.*稿件印好了/);
  assert.match(text,/只是赶车.*已弄清原委/);
  assert.doesNotMatch(text,/冒充|担心/);
  const i = said(other,"明天见。");
  applyPeerUpdates(db,me,now,[{kind:"impression",previousId:"doubt",description:"跨批引用",sourceEvidenceIds:[i]}],new Set([i]),[]);
  assert.doesNotMatch(group()!,/跨批引用/);
});

test("个人误会可被后来的双向回应澄清，旁观者和重复使用旧发言不能替本人和解",t => {
  const {db,me,other,said,record,store,group} = setup(t);
  const a = said(other,"我要先走了。"), b = said(me,"是不是我说错了什么？");
  record({kind:"impression",understanding:"uncertain",description:"我担心对方生气了",sourceEvidenceIds:[a,b]});
  const doubt = store.records([other],1)[0]!;
  const explain = said(other,"是我赶车，没来得及解释。",{scene:true});
  const confirm = said(me,"原来是这样，我误会了。",{scene:true});
  const update:PeerUpdate = {kind:"impression",understanding:"clarified",description:"我已理解对方当时有急事",
    previousId:doubt.id,sourceEvidenceIds:[explain,b]};
  record(update);
  assert.match(group()!,/尚存疑问/);
  record({...update,sourceEvidenceIds:[explain,confirm]});
  assert.match(group()!,/已弄清原委/);
  assert.doesNotMatch(group()!,/尚存疑问|生气/);
  const later = store.records([other],1)[0]!;
  const offer = said(other,"有机会我们再聊吧。");
  record({...update,previousId:later.id,understanding:"reconciled",sourceEvidenceIds:[offer]});
  assert.equal(store.records([other],1)[0]?.id,later.id);
  const answer = said(me,"好啊，我也释怀了。");
  record({...update,previousId:later.id,understanding:"reconciled",sourceEvidenceIds:[offer,answer]});
  assert.match(group()!,/我当时已释怀/);
  assert.doesNotMatch(group()!,/愿意和解/);
  assert.match(peerConversationContext(db,me,other,now)!.shared,/有机会我们再聊吧.*好啊，我也释怀了/);
  assert.doesNotMatch(group([other,randomUUID()])!,/和解|急事|疑问/);
});

test("共同圈子只列三人共同见证的发言，不用跨群传闻、旁听者或已撤回原文推断",t => {
  const {db,me,other,third,said,group,dm} = setup(t);
  const ids = [me,other,third,"player"];
  said(me,"我来开门。",{witnesses:ids});
  said(other,"我到了。",{witnesses:ids});
  said(third,"别群的近况。",{witnesses:ids,room:randomUUID()});
  assert.doesNotMatch(group([other,third])!,/曾与我共同交流/);
  const joint = said(third,"我也到了。",{witnesses:ids});
  const seen = group([other,third])!;
  assert.match(seen,/曾与我共同交流/);
  assert.doesNotMatch(seen,/我也到了|别群的近况/);
  assert.match(dm("晓枫呢？")!,/曾与我共同交流.*同事/);
  const another = randomUUID();
  db.transaction(() => {
    for (let i=0;i<100;i++) said(me,"别群日常。",{room:another,witnesses:[me,third,"player"]});
  })();
  assert.match(dm("晓枫呢？")!,/曾与我共同交流.*同事/);
  assert.doesNotMatch(group([other,third,randomUUID()])!,/曾与我共同交流/);
  new ExperienceReferenceStore(db).revoke(me,joint,"removed",now);
  assert.doesNotMatch(group([other,third])!,/曾与我共同交流/);
});

test("同伴间的印象可随反例变化，两个渠道都有过来往，改口不改变性格和其他人的记忆",t => {
  const { me,other,said,group,record,store } = setup(t);
  const first = said(other,"我替你把这件事定了。",{to:[me]});
  const response = said(me,"请先问过我。",{to:[other]});
  record({kind:"impression",description:"相处时我需要说明自己的界限",stance:"有些顾虑",sourceEvidenceIds:[first,response]});
  const original = store.records([other],1)[0]!;
  assert.match(group()!,/有些顾虑/);
  const apology = said(other,"这次先等你的意思。",{to:[me],scene:true});
  record({kind:"impression",description:"她说会等我的回复",stance:"相处自在",
    previousId:original.id,sourceEvidenceIds:[apology]});
  assert.match(group()!,/有些顾虑/);
  const followUp = said(other,"这周末你觉得怎么样？",{to:[me],scene:true});
  const answer = said(me,"这样我就放心了。",{scene:true});
  record({kind:"impression",description:"最近她会先征求我的意见",stance:"相处自在",
    previousId:store.records([other],1)[0]!.id,sourceEvidenceIds:[followUp,answer]});
  const result = group()!;
  assert.match(result,/最近她会先征求/);
  assert.match(result,/手机群聊/);
  assert.match(result,/同场群聊/);
  assert.doesNotMatch(result,/有些顾虑|说明自己的界限/);
  assert.match(group([other,randomUUID()])!,/相处自在/);
});

test("未改变相处分寸的长期见闻不会挤掉本人边界，明确改口后允许重联", t => {
  const {me,other,said,record,store,group} = setup(t);
  record({kind:"impression",description:"暂时不联系",stance:"希望保持距离",
    sourceEvidenceIds:[said(other,"能聊聊吗？"),said(me,"我想静一静。")]});
  for(let i=0;i<30;i++) {
    record({kind:"impression",description:"我知道她在准备活动",sourceEvidenceIds:[said(other,"今天也在准备。")]});
  }
  assert.equal(prefersDistance(store,other),true);
  assert.match(group()!,/希望保持距离/);
  record({kind:"impression",description:"可以聊了",stance:"相处自在",
    sourceEvidenceIds:[said(other,"我们改天聊？"),said(me,"我现在就有空。")]});
  assert.equal(prefersDistance(store,other),true);
  record({kind:"impression",description:"允许私下联系",stance:"相处自在",
    sourceEvidenceIds:[said(other,"我能单独发给你么？"),said(me,"你可以私聊我。",{to:[other]})]});
  assert.equal(prefersDistance(store,other),false);
  assert.doesNotMatch(group()!,/希望保持距离/);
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
  let stillValid = () => false;
  group([other],undefined,check => { stillValid = check; });
  assert.ok(stillValid());
  const change = said(me,"改到周四怎么样？",{to:[other]});
  record({kind:"agreed",description:"周四清点",sourceEvidenceIds:[change],previousId:agreement.id});
  assert.match(group()!,/周三清点/);
  const accept = said(other,"好，那就周四。",{to:[me]});
  record({kind:"agreed",description:"周四清点",sourceEvidenceIds:[change,accept],previousId:agreement.id});
  assert.equal(stillValid(),false,"原件仍在，但等待期间已改约，不能再沿用旧版本发言");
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

test("分区证据只承认显式的玩家见证，旧调用默认保留玩家", t => {
  const { db, me, other, said } = setup(t);
  const store = new ExperienceReferenceStore(db);
  const otherZone = store.get(me, said(other, "另一组看到了钥匙。", {
    scene: true, witnesses: [me, other, "player"], to: ["player"], playerWitnessed: false,
  }))!;
  assert.ok(!otherZone.witnessIds.includes("player") && !otherZone.recipientIds.includes("player"));
  const permission = experiencePermission(otherZone, directAudience(me, "window", "scene"));
  assert.equal(permission.mayKnow, true);
  assert.equal(permission.mayDisclose, false);
  const legacy = store.get(me, said(other, "原有同场发言。"))!;
  assert.equal(experiencePermission(legacy, directAudience(me, "window", "scene")).mayDisclose, true);
});

test("关系按最新版本验真后翻页，32 条不可见新记录不挤出旧交集，隐蔽取消不复活旧约",t=>{
  const {db,me,other,third,said,group,record,store}=setup(t);
  const a=said(me,"我们约好去车站。",{witnesses:[me,other,third]});
  const b=said(other,"好，我去车站。",{witnesses:[me,other,third]});
  record({kind:"agreed",description:"共同约好去车站",sourceEvidenceIds:[a,b]});
  const id=store.records([other],1)[0]!.id;
  for(let i=0;i<35;i++) record({kind:"impression",description:"不公开的印象"+i,
    sourceEvidenceIds:[said(other,"仅两人的经历"+i)]});
  assert.match(group([other,third])!,/共同约好去车站/);
  assert.doesNotMatch(group([other,third])!,/不公开的印象/);
  const cancel=said(other,"取消车站见面。");
  applyPeerUpdates(db,me,now,[{kind:"cancelled",previousId:id,sourceEvidenceIds:[cancel],description:"私下取消车站约定"}],
    new Set([cancel]),[{id,kind:"agreed",description:"共同约好去车站",participants:["本人","晓枫"]}]);
  assert.equal(store.current([other],id),undefined);
  assert.doesNotMatch(group([other,third])!,/共同约好去车站|私下取消车站约定/);
});

for (const mode of ["首段候选","末段候选","中途延后","见证改变"] as const)
  test("多段关系归并只接受同版全覆盖的非延后片段 · "+mode,async t=>{
    const {db,me,other,room,said,store}=setup(t);
    const id=said(other,"第一句我是领队。" + "💡沿着河岸散步。".repeat(20)+"我愿意一起走。");
    const memory = new MemoryStore(db);
    const seen:number[]=[];
    const service=new MemoryService(memory,{ async form(input) {
      const part=input.evidence[0]!;
      seen.push(part.segmentIndex);
      assert.equal(store.records([other],5).length,0);
      if (mode==="见证改变" && part.segmentIndex===1)
        db.prepare("INSERT INTO experience_participants(evidence_id,participant_id,relation) VALUES(?,?,'witness')").run(id,randomUUID());
      if (mode==="中途延后" && part.segmentIndex===1)
        return {operations:[{op:"defer",evidenceIds:[id]}]};
      return { operations:[], peerUpdates:part.segmentIndex===(mode==="末段候选"?part.segmentCount-1:0)
        ? [{kind:"impression",description:"一起散步",sourceEvidenceIds:[id]}] : [] };
    }},{budgetChars:48,outputReserveChars:0,now:()=>new Date(now)});
    const result=await service.runBatch(me,{scope:{kind:"room",roomId:room,throughSequence:memory.pendingRoomEvidenceStats(me)[0]!.lastSequence}});
    assert.ok(seen.length>=2,JSON.stringify(result));
    assert.notEqual(result.status,"failed",JSON.stringify(result));
    assert.equal(store.records([other],5).length,mode==="首段候选" || mode==="末段候选" ? 1 : 0);
  });
