import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import type { FactCandidate } from "../../src/domain/memory-fact.js";
import { registerMessageEvidence } from "../../src/storage/memory/evidence.js";
import { MemoryFactStore } from "../../src/storage/memory/memory-fact-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

const start = "2026-12-01T00:00:00.000Z", later = "2026-12-02T00:00:00.000Z", end = "2026-12-09T00:00:00.000Z";
const current = {timeDomain:"real_utc", at:end} as const;

function setup(t: TestContext) {
  const business = new RoleStore(":memory:");
  t.after(() => business.close());
  const roleId = randomUUID(), {db} = business;
  const {window} = business.createRoleRecord({roleId,displayName:"旅人",definitionText:"旅人",definitionPayload:{},initialState:{}});
  const store = new MemoryStore(db);
  const ids = ["住北京", "更正为上海", "另一个人"].map(content => {
    const {message} = business.submitMessage(roleId,window.windowId,{content,submissionId:randomUUID(),sourcePlatform:"nowadays"});
    registerMessageEvidence(db,{roleId,messageIds:[message.messageId],executionId:null});
    return store.listEvidence(roleId).at(-1)!.evidenceId;
  });
  const candidate: FactCandidate = {subjectId:"player",predicate:"住址",value:"北京",scopeKey:"direct",cardinality:"single",
    modality:"fact",timeDomain:"real_utc",validFrom:start,confidence:0.7,sourceEvidenceIds:[ids[0]!]};
  return {store,db,roleId,ids,candidate,facts:new MemoryFactStore(db,roleId)};
}

test("AUDN 单值改口同时关闭经历与认知，历史可追溯，用户锁定和删除压过后台", t => {
  const {facts,candidate,ids} = setup(t);
  const before = facts.apply({kind:"add",candidate},start)!;
  assert.deepEqual(facts.apply({kind:"noop",matchedId:before.factVersionId},start),before);
  const corrected = {...candidate,value:"上海",validFrom:later,locked:true,sourceEvidenceIds:[ids[1]!]};
  const updated = facts.apply({kind:"update",previousId:before.factVersionId,candidate:corrected},end,"user")!;
  assert.deepEqual(facts.current(current).map(f=>f.value),["上海"]);
  const old = facts.history("player","住址")[0]!;
  assert.equal(old.validTo,later);
  assert.equal(old.recordedTo,end);
  assert.equal(old.status,"superseded");
  assert.equal(facts.current({...current,at:start,recordedAt:later})[0]?.value,"北京");
  assert.equal(facts.current({...current,at:later,recordedAt:later})[0]?.value,"北京");
  assert.throws(() => facts.apply({kind:"add",candidate:{...candidate,sourceEvidenceIds:[ids[2]!]}},end),/PROTECTED/);
  assert.throws(() => facts.apply({kind:"delete",previousId:updated.factVersionId,reason:"覆盖"},end),/PROTECTED/);
  facts.apply({kind:"delete",previousId:updated.factVersionId,reason:"删除"},end,"user");
  assert.deepEqual(facts.current(current),[]);
  assert.throws(() => facts.apply({kind:"add",candidate:{...corrected,locked:false}},end),/REVOKED/);
});

test("剧情坐标与 UTC 各自排序，计划不升级为事实，短时状态过期，转述、猜测和否认不算确认", t => {
  const {facts,candidate} = setup(t);
  const add = (patch: Partial<FactCandidate>) => facts.apply({kind:"add",candidate:{...candidate,...patch}},start)!;
  const original = add({});
  const plot = add({timeDomain:"story",validFrom:"第03天",value:"上海"});
  assert.deepEqual(facts.current({timeDomain:"story",at:"第10天"}),[plot]);
  assert.deepEqual(facts.current(current),[original]);
  assert.throws(() => facts.apply({kind:"update",previousId:plot.factVersionId,candidate},later),/IDENTITY/);
  assert.throws(() => add({validFrom:"第02天"}),/UTC_TIME/);
  add({modality:"plan",predicate:"约定",value:"明天见"});
  assert.throws(()=>add({modality:"fact",predicate:"约定",value:"已经见面",validFrom:later}),/CONFIRMATION_REQUIRED/);
  add({modality:"transient",predicate:"身体",value:"胃痛",validTo:later});
  for (const modality of ["speculation","reported","denial"] as const) assert.notEqual(add({modality}).status,"active");
  assert.equal(facts.current({...current,at:start}).length,3);
  assert.deepEqual(facts.current(current).map(f=>f.modality).sort(),["fact","plan"]);
  assert.equal(facts.history("player","身体").length,1);
});

test("同名各自保留稳定身份，多值并存，重复和衍生来源不能放大置信度", t => {
  const {facts,candidate,ids,store,roleId,db} = setup(t);
  const add = (patch: Partial<FactCandidate>) => facts.apply({kind:"add",candidate:{...candidate,...patch}},start)!;
  add({subjectId:"person:1",predicate:"昵称",value:"小林"});
  add({subjectId:"person:2",predicate:"昵称",value:"小林"});
  assert.equal(facts.current({...current,predicate:"昵称"}).length,2);
  const unknown = ids.slice(0,2).map(id => facts.applyProposal({kind:"add",candidate:{...candidate,subjectId:"小林",
    predicate:"工作地点",sourceEvidenceIds:[id]}},start)!);
  assert.notEqual(unknown[0]!.subjectId,unknown[1]!.subjectId);
  assert.ok(unknown.every(item => item.subjectId.startsWith("unresolved:")));
  for (const value of ["茶","咖啡"]) add({cardinality:"multiple",predicate:"兴趣",value});
  assert.equal(facts.current({...current,predicate:"兴趣"}).length,2);
  assert.throws(()=>add({sourceEvidenceIds:[ids[0]!,ids[0]!]}),/DUPLICATE_SOURCE/);
  const one = add({});
  assert.equal(add({confidence:1}).confidence,one.confidence);
  const two = add({confidence:1,sourceEvidenceIds:[ids[1]!]});
  assert.equal(two.confidence,one.confidence);
  assert.equal(two.sourceEvidenceIds.length,2);
  const event = store.createEvent({roleId,title:"同名",summary:"一条",subjectiveExperience:"",occurredAtStart:start,
    occurredAtEnd:null,experienceDate:start.slice(0,10),tags:{},evidenceIds:[ids[1]!],currentRound:1,now:start});
  const {summary} = store.refineEvent({roleId,events:[{eventId:event.eventId,expectedVersion:1}],summary:"再总结",now:start});
  store.correctSummary({roleId,summaryId:summary.summaryId,expectedVersion:1,summary:"再总结一次",changeSource:"user_correction",now:end});
  assert.throws(()=>add({sourceEvidenceIds:[summary.summaryId]}),/SOURCE_INVALID/);
  assert.equal(db.prepare("SELECT count(*) FROM experience_references").pluck().get(),3);
  assert.equal(db.prepare("SELECT count(*) FROM experience_derivations WHERE target_kind='daily_summary'").pluck().get(),1);
  assert.equal(facts.get(two.factVersionId)?.sourceEvidenceIds.length,2);
});

test("整理器的候选走宿主校验，模型伪造用户锁或借用批次外依据不能写入", async t => {
  const {store,roleId,candidate,facts} = setup(t);
  let forged = true;
  const service = new MemoryService(store,{async form(input) {
    return {operations:[],decisions:[{kind:"add",candidate:{...candidate,locked:forged,sourceEvidenceIds:[input.evidence[0]!.evidenceId]}}]};
  }},{now:()=>new Date(end)});
  service.enqueueManual(roleId);
  assert.equal((await service.runBatch(roleId,{includeAllPending:true})).status,"failed");
  assert.deepEqual(facts.current(current),[]);
  forged = false;
  store.getDatabase().exec("UPDATE evidence_processing SET next_retry_at=NULL");
  service.enqueueManual(roleId);
  assert.equal((await service.runBatch(roleId,{includeAllPending:true})).status,"completed");
  assert.equal(facts.current(current)[0]?.value,"北京");
});
