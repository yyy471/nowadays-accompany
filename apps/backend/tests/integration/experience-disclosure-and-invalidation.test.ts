import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadAgentTools } from "../../src/application/conversation/agent-tools.js";
import { MemoryQueryService } from "../../src/application/memory/memory-query-service.js";
import { MemoryInvalidationService } from "../../src/application/memory/memory-invalidation-service.js";
import { ExperienceResolver } from "../../src/application/memory/experience-resolver.js";
import { directAudience, type ExperienceAudience } from "../../src/domain/experience-visibility.js";
import type { FactCandidate } from "../../src/domain/memory-fact.js";
import { MemoryFactStore } from "../../src/storage/memory/memory-fact-store.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { registerMessageEvidence } from "../../src/storage/memory/evidence.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

const now = "2026-12-01T00:00:00.000Z";
const later = "2026-12-09T00:00:00.000Z";
const current = {timeDomain:"real_utc",at:later} as const;

function direct(f: ReturnType<typeof createRoomFixture>, content: string) {
  return f.app.roleAccess.withStore(f.roleId, ({business}) => {
    const {message} = business.submitMessage(f.roleId,f.windowId,{content,submissionId:randomUUID(),sourcePlatform:"nowadays"});
    registerMessageEvidence(business.db,{roleId:f.roleId,messageIds:[message.messageId],executionId:null,now});
    const evidenceId = business.db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(message.messageId) as string;
    return {messageId:message.messageId,evidenceId};
  });
}

test("真实封存只投给原见证者，群聊新成员不能经演员、导演、摘要、向量和证据工具取得秘密", async t => {
  const wire: string[] = [], personal: string[] = [];
  let actor = "";
  const f = createRoomFixture({async *stream(req) {
    const director = req.system.includes("你是群聊导演");
    const reflecting = req.system.includes("私人记忆判断");
    (reflecting ? personal : wire).push(JSON.stringify(req));
    yield {type:"text_delta",text:director ? JSON.stringify({nextSpeakerRoleId:actor,addressedTo:["player"]})
      : reflecting ? '{"mode":"skip"}' : "好。"};
    yield {type:"completed",stopReason:"stop"};
  }});
  t.after(()=>f.close());
  const {app,roleId,secondId} = f;
  const sent = app.conversation.submitMessage(roleId,f.windowId,{
    content:"私聊车站暗号是白帆842。",submissionId:randomUUID(),sourcePlatform:"nowadays",
  });
  await app.conversation.waitForIdle(roleId);
  wire.length=0;
  const privateMessage = app.roleAccess.withStore(roleId, s=>({evidenceId:s.business.db.prepare(
    "SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(sent.message.messageId) as string}));
  app.roleAccess.withStore(roleId, s => {
    new MemoryStore(s.business.db).createEvent({roleId,title:"车站暗号",summary:"白帆842",subjectiveExperience:"",
      occurredAtStart:now,occurredAtEnd:null,experienceDate:now.slice(0,10),tags:{},evidenceIds:[privateMessage.evidenceId],currentRound:1,now});
  });
  actor = roleId;
  const rooms = app.services.rooms;
  const {roomId} = rooms.create("车站",[roleId,secondId]);
  rooms.presence(roomId,randomUUID(),secondId,false);
  const turn = rooms.submit(roomId,randomUUID(),"车站暗号是红雨伞731。").turns[0]!;
  const wait = async (index:number) => {
    for (let i=0; i<300 && rooms.view(roomId).turns[index]?.status!=="completed"; i++) await delay(20);
    assert.equal(rooms.view(roomId).turns[index]?.status,"completed");
  };
  await wait(1);
  const audience: ExperienceAudience = {actorId:roleId,scope:{kind:"room",roomId,revision:1},
    presentIds:[roleId,secondId,"player"],recipientIds:["player"]};
  assert.equal(app.roleAccess.withStore(secondId,s => s.business.db.prepare("SELECT count(*) FROM group_turn_mirrors").pluck().get()),0);
  const {evidenceId,eventId,summaryId,workspaceDir} = app.roleAccess.withStore(roleId,s => {
    const db=s.business.db, memory=new MemoryStore(db);
    const evidenceId = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(turn.turnId) as string;
    const ref = new ExperienceReferenceStore(db).get(roleId,evidenceId)!;
    assert.equal(ref.sourceRevision,turn.revision);
    assert.deepEqual(new Set(ref.witnessIds),new Set([roleId,"player"]));
    const {eventId}=memory.createEvent({roleId,title:"车站暗号",summary:"红雨伞731",subjectiveExperience:"",
      occurredAtStart:now,occurredAtEnd:null,experienceDate:now.slice(0,10),tags:{},evidenceIds:[evidenceId],currentRound:1,now});
    const {summary}=memory.refineEvent({roleId,events:[{eventId,expectedVersion:1}],summary:"车站暗号红雨伞731",now});
    return {evidenceId,eventId,summaryId:summary.summaryId,workspaceDir:s.paths.workspaceDir};
  });
  const embedded:string[]=[];
  const memory = new MemoryQueryService(app.roleAccess,{resolveEmbeddingPort:()=>({modelKey:"all-equal",async embed(texts) {
    embedded.push(...texts);
    return texts.map(()=>new Float32Array([1,0]));
  }})});
  t.after(()=>memory.close());
  assert.equal((await memory.searchHybrid(roleId,{query:"车站暗号"},{mode:"agent",audience})).items.length,0);
  assert.doesNotMatch(JSON.stringify(embedded),/红雨伞731/);
  const original = {...audience,presentIds:[roleId,"player"]};
  assert.equal((await memory.searchHybrid(roleId,{query:"同义改写"},{mode:"agent",audience:original})).items[0]?.id,summaryId);
  assert.equal((await memory.searchHybrid(roleId,{query:"同义改写"},{mode:"agent",audience})).items.length,0);
  const catalog = await loadAgentTools({roleId,roleAccess:app.roleAccess,appStore:app.appStore,appRoot:f.root,workspaceDir,memory,audience});
  t.after(()=>catalog.close());
  const query=catalog.tools.find(tool=>tool.name==="memory_query")!;
  assert.ok(!catalog.tools.some(tool=>tool.name==="history_lookup"));
  for (const args of [{action:"summary",summaryId},{action:"summary_evidence",summaryId},{action:"event",eventId},{action:"evidence",evidenceId}]) {
    const result=await query.execute(args,{roleId,windowId:roomId,executionId:randomUUID(),taskId:null,signal:new AbortController().signal});
    assert.equal(result.status,"failed");
    assert.doesNotMatch(JSON.stringify(result),/红雨伞731/);
  }
  personal.length=wire.length=0;
  rooms.presence(roomId,randomUUID(),secondId,true);
  rooms.submit(roomId,randomUUID(),"车站暗号呢？");
  await wait(3);
  assert.ok(wire.length>=2);
  assert.doesNotMatch(wire.join(""),/红雨伞731|白帆842/);
  assert.equal(personal.length, 1);
  assert.match(personal[0]!, /白帆842/);
  assert.doesNotMatch(personal[0]!, /红雨伞731/);
  assert.equal(app.roleAccess.withStore(roleId,s=>new ExperienceResolver(s.business.db,roleId).evidence(privateMessage.evidenceId)),true);
  assert.throws(()=>memory.getEvidence(roleId,privateMessage.evidenceId,{visibleMessagesOnly:true,audience}),
    {code:"MEMORY_EVIDENCE_NOT_VISIBLE"});
  app.roleAccess.withStore(roleId,s=>{
    const invalidation = new MemoryInvalidationService(s.business.db,roleId);
    const resolver = new ExperienceResolver(s.business.db,roleId,original);
    invalidation.invalidateRoom(roomId,turn.seq,turn.revision+1,later);
    assert.equal(resolver.evidence(evidenceId),true);
    invalidation.invalidateRoom(roomId,turn.seq,turn.revision,later);
    assert.equal(resolver.evidence(evidenceId),false);
    assert.equal(resolver.canRead("daily_summary",summaryId),false);
    assert.ok(invalidation.drain(later)>0);
    invalidation.invalidateRoom(roomId,turn.seq,turn.revision,later);
    assert.equal(invalidation.drain(later),0);
  });
});

test("同一事务撤销，唯一来源即时阻断，独立佐证与用户锁定保留，后台可幂等重放", async t => {
  const f=createRoomFixture();
  t.after(()=>f.close());
  const first=direct(f,"咖啡已经戒了"), second=direct(f,"再确认没有喝咖啡");
  const {app,roleId}=f;
  app.roleAccess.withStore(roleId,({business:{db}})=>{
    const facts=new MemoryFactStore(db,roleId), memory=new MemoryStore(db);
    const invalidation=new MemoryInvalidationService(db,roleId);
    const candidate:FactCandidate={subjectId:"player",predicate:"咖啡",value:"戒了",modality:"fact",cardinality:"single",
      timeDomain:"real_utc",scopeKey:"direct",validFrom:now,confidence:0.8,sourceEvidenceIds:[first.evidenceId]};
    const only=facts.apply({kind:"add",candidate},now)!;
    const locked=facts.apply({kind:"add",candidate:{...candidate,locked:true,predicate:"本人锁定"}},now,"user")!;
    const both=facts.apply({kind:"add",candidate:{...candidate,predicate:"饮食",sourceEvidenceIds:[first.evidenceId,second.evidenceId]}},now)!;
    const {eventId}=memory.createEvent({roleId,title:"咖啡",summary:"咖啡已经戒了",subjectiveExperience:"",
      occurredAtStart:now,occurredAtEnd:null,experienceDate:now.slice(0,10),tags:{},evidenceIds:[first.evidenceId],currentRound:1,now});
    const remove=()=>db.prepare("UPDATE messages SET deleted_at=?,updated_at=? WHERE message_id=?").run(later,later,first.messageId);
    assert.throws(db.transaction(()=>{remove(); throw Error("ROLLBACK");}),/ROLLBACK/);
    assert.equal(db.prepare("SELECT count(*) FROM memory_derivation_invalidations").pluck().get(),0);
    assert.equal(facts.current(current).length,3);
    remove();
    assert.ok(db.prepare("SELECT 1 FROM memory_derivation_invalidations WHERE state='pending' AND target_id=?").get(eventId));
    assert.deepEqual(facts.current(current).map(f=>f.factVersionId),[both.factVersionId]);
    assert.equal(facts.get(only.factVersionId)?.status,"active");
    assert.equal(new ExperienceResolver(db,roleId).canRead("event",eventId),false);
    assert.deepEqual(app.services.memory.search(roleId,{query:"咖啡"}).items,[]);
    assert.throws(()=>app.services.memory.getEvidence(roleId,first.evidenceId),{code:"MEMORY_EVIDENCE_NOT_VISIBLE"});
    assert.equal(invalidation.drain(later),4);
    assert.equal(invalidation.drain(later),0);
    assert.equal(facts.get(only.factVersionId)?.status,"revoked");
    assert.equal(facts.get(locked.factVersionId)?.locked,true);
    assert.equal(facts.get(locked.factVersionId)?.status,"active");
    assert.deepEqual(facts.current(current)[0]?.sourceEvidenceIds,[second.evidenceId]);
    assert.equal(memory.getSearchDocument(roleId,"event",eventId),null);
    db.prepare("DELETE FROM messages WHERE message_id=?").run(second.messageId);
    assert.deepEqual(facts.current(current),[]);
    invalidation.drain(later);
    assert.equal(facts.get(both.factVersionId)?.status,"revoked");
  });
});

test("包含多条原话的旧结论退出投影，重启恢复只把剩余依据交回整理器", t=>{
  const f=createRoomFixture();
  t.after(()=>f.close());
  const {app,roleId}=f;
  const a=direct(f,"已撤销的具体地址"), b=direct(f,"周末有安排");
  const event=app.roleAccess.withStore(roleId,({business:{db}})=>{
    const memory=new MemoryStore(db);
    const {eventId}=memory.createEvent({roleId,title:"周末",summary:"周末在已撤销的具体地址见面",subjectiveExperience:"",
      occurredAtStart:now,occurredAtEnd:null,experienceDate:now.slice(0,10),tags:{},evidenceIds:[a.evidenceId,b.evidenceId],currentRound:1,now});
    db.prepare("UPDATE evidence_processing SET status='processed' WHERE evidence_id IN (?,?)").run(a.evidenceId,b.evidenceId);
    new MemoryInvalidationService(db,roleId).revoke(a.evidenceId,"withdrawn",later);
    return eventId;
  });
  assert.deepEqual(app.services.memory.search(roleId,{query:"周末"}).items,[]);
  app.services.memory.recoverPendingDiaries(roleId);
  app.roleAccess.withStore(roleId,({business:{db}})=>{
    assert.deepEqual(db.prepare("SELECT evidence_id FROM evidence_processing WHERE status='pending'").pluck().all(),[b.evidenceId]);
    const store=new MemoryStore(db);
    assert.ok(store.listPendingTriggers(roleId).some(t=>t.kind==="manual"));
    assert.equal(store.getSearchDocument(roleId,"event",event),null);
    assert.equal(new ExperienceResolver(db,roleId).canRead("event",event),false);
  });
});

test("向量请求等待期间撤回，回填与投递均不再包含旧原话",async t=>{
  const f=createRoomFixture();
  t.after(()=>f.close());
  const {roleId,app}=f, source=direct(f,"红雨伞731");
  app.roleAccess.withStore(roleId,s=>new MemoryStore(s.business.db).createEvent({roleId,title:"秘密",summary:"红雨伞731",
    subjectiveExperience:"",occurredAtStart:now,occurredAtEnd:null,experienceDate:now.slice(0,10),tags:{},
    evidenceIds:[source.evidenceId],currentRound:0,now}));
  const sent:string[]=[];
  const service=new MemoryQueryService(app.roleAccess,{resolveEmbeddingPort:()=>({modelKey:"delayed",async embed(texts){
    sent.push(...texts);
    app.roleAccess.withStore(roleId,s=>new MemoryInvalidationService(s.business.db,roleId).revoke(source.evidenceId,"withdrawn",later));
    return texts.map(()=>new Float32Array([1,0]));
  }})});
  t.after(()=>service.close());
  const result=await service.searchHybrid(roleId,{query:"秘密"},{mode:"auto"});
  assert.deepEqual(result.items,[]);
  assert.deepEqual(sent,["秘密"]);
});

test("DL-204 编辑、重生成、软删除分别使旧锚失效，旧工具回执不能再投递", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const {app,roleId,windowId} = f;
  const conversation = app.conversation;
  const sent = conversation.submitMessage(roleId, windowId, {content:"旧地址",submissionId:randomUUID(),sourcePlatform:"nowadays"});
  await conversation.waitForIdle(roleId);
  const anchors = () => app.roleAccess.withStore(roleId, s => s.business.db.prepare(`SELECT r.evidence_id id,
    r.source_id messageId,r.actor_id actor,r.status,r.source_revision revision,r.content_hash hash
    FROM experience_references r WHERE r.scope_kind='direct' ORDER BY rowid`).all() as
    {id:string;messageId:string;actor:string;status:string;revision:number;hash:string}[]);
  const old = anchors().find(a => a.messageId === sent.message.messageId)!;
  const reply = anchors().find(a => a.actor === roleId)!;
  assert.equal(old.status,"completed");
  conversation.editLatestUserMessage(roleId,windowId,old.messageId,"新地址");
  const edited = anchors().find(a => a.messageId === old.messageId && a.status==="completed")!;
  assert.notEqual(edited.id,old.id);
  assert.notEqual(edited.hash,old.hash);
  assert.equal(edited.revision,2);
  assert.equal(anchors().find(a=>a.id===old.id)?.status,"revoked");
  app.roleAccess.withStore(roleId,s=>{
    const resolver = new ExperienceResolver(s.business.db,roleId,directAudience(roleId,windowId,"scene"));
    const cached = {role:"tool",toolCallId:"wire",toolName:"memory_query",
      content:JSON.stringify({status:"success",result:{action:"evidence",evidenceId:old.id,content:"旧地址"}})} as const;
    const outgoing = resolver.projectMessages([cached],later);
    assert.doesNotMatch(JSON.stringify(outgoing),/旧地址/);
    assert.match(JSON.stringify(outgoing),/MEMORY_EVIDENCE_NOT_VISIBLE/);
    assert.equal(resolver.evidence(edited.id),true);
  });
  conversation.regenerateLatestReply(roleId,windowId,reply.messageId);
  await conversation.waitForIdle(roleId);
  assert.equal(anchors().find(a=>a.id===reply.id)?.status,"revoked");
  const regenerated = anchors().find(a=>a.actor===roleId && a.status==="completed")!;
  assert.notEqual(regenerated.id,reply.id);
  conversation.softDeleteLatestMessage(roleId,windowId,regenerated.messageId);
  assert.equal(anchors().find(a=>a.id===regenerated.id)?.status,"revoked");
});

test("同名等向量各自召回，用户改口后只投影新事实，剧情提示不回退到现实日期", async t=>{
  const f=createRoomFixture();
  t.after(()=>f.close());
  const {app,roleId,windowId}=f;
  const a=direct(f,"小林住在北京"), b=direct(f,"小林住在上海");
  const audience=directAudience(roleId,windowId,"scene");
  const query=new MemoryQueryService(app.roleAccess,{now:()=>new Date(later),resolveEmbeddingPort:()=>({
    modelKey:"same",async embed(texts){return texts.map(()=>new Float32Array([1,0]));},
  })});
  t.after(()=>query.close());
  app.roleAccess.withStore(roleId,s=>{
    const {db}=s.business, facts=new MemoryFactStore(db,roleId), memory=new MemoryStore(db);
    const c:FactCandidate={subjectId:"player",predicate:"住址",value:"北京",modality:"fact",cardinality:"single",
      timeDomain:"real_utc",scopeKey:"direct",validFrom:now,confidence:0.8,sourceEvidenceIds:[a.evidenceId]};
    const old=facts.apply({kind:"add",candidate:c},now)!;
    memory.createEvent({roleId,title:"住址",summary:"住在北京",subjectiveExperience:"",occurredAtStart:now,
      occurredAtEnd:null,experienceDate:now.slice(0,10),tags:{},evidenceIds:[a.evidenceId],currentRound:1,now});
    facts.apply({kind:"update",previousId:old.factVersionId,candidate:{...c,value:"上海",sourceEvidenceIds:[b.evidenceId]}},later,"user");
    facts.apply({kind:"add",candidate:{...c,timeDomain:"story",validFrom:"第01天",value:"杭州"}},later);
    const projected=new ExperienceResolver(db,roleId,{...audience,storyTime:"第02天"}).prompt({briefs:[],factSearch:"住址",facts:[old]},later);
    assert.match(projected.memoryFacts.join(""),/杭州/);
    assert.doesNotMatch(projected.memoryFacts.join(""),/上海|北京/);
  });
  const corrected=await query.searchHybrid(roleId,{query:"住址"},{mode:"auto",audience});
  assert.deepEqual(corrected.facts?.map(f=>f.value),["上海"]);
  assert.doesNotMatch(JSON.stringify(corrected),/北京/);
  for (const city of ["杭州","南京"]) {
    const {evidenceId}=direct(f,"小林在"+city);
    app.roleAccess.withStore(roleId, s=>{
      const facts=new MemoryFactStore(s.business.db,roleId);
      facts.applyProposal({kind:"add",candidate:{subjectId:"小林",predicate:"昵称",value:"小林",modality:"fact",
        cardinality:"single",timeDomain:"real_utc",scopeKey:"direct",validFrom:now,confidence:0.8,sourceEvidenceIds:[evidenceId]}},now);
      new MemoryStore(s.business.db).createEvent({roleId,title:"小林",summary:"探望小林",subjectiveExperience:"",
        occurredAtStart:now,occurredAtEnd:null,experienceDate:now.slice(0,10),tags:{},evidenceIds:[evidenceId],currentRound:1,now});
    });
  }
  const results=await query.searchHybrid(roleId,{query:"小林"},{mode:"agent",audience});
  assert.equal(new Set(results.facts?.map(f=>f.subjectId)).size,2);
  assert.equal(new Set(results.items.filter(i=>i.title==="小林").map(i=>i.id)).size,2);
});
