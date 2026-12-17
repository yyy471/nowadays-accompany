import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { loadAgentTools } from "../../src/application/conversation/agent-tools.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { rethinkSchema, type MemoryRethinkResult } from "../../src/domain/memory-rethink.js";
import { registerMessageEvidence } from "../../src/storage/memory/evidence.js";
import { createFixture } from "../fixtures/conversation-fixture.js";
import { teaEvidence } from "../fixtures/interaction-evidence.js";

test("反思巩固只收候选，按原件过三道门，重复十次不增信、不改卡、不替用户认领自述", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const {app,roleId,windowId} = f;
  const {tea,own,workspaceDir,card} = app.roleAccess.withStore(roleId,({business,paths}) => {
    const tea = teaEvidence(business,roleId,windowId);
    const id = randomUUID();
    const now = new Date().toISOString();
    business.db.prepare(`INSERT INTO messages(message_id,window_id,sender,content,source_platform,status,sequence,created_at,updated_at)
      VALUES (?,?,'assistant','他喜欢蓝莓','nowadays','completed',99,?,?)`).run(id,windowId,now,now);
    registerMessageEvidence(business.db,{roleId,messageIds:[id],executionId:null,timeZone:"UTC",now});
    const own = business.db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(id) as string;
    return {tea,own,workspaceDir:paths.workspaceDir,card:business.getRole(roleId).definition};
  });
  const catalog = await loadAgentTools({roleId,roleAccess:app.roleAccess,appRoot:f.root,workspaceDir,appStore:app.appStore,
    audience:directAudience(roleId,windowId,"scene"),memory:app.services.memory,reflection:true});
  t.after(() => catalog.close());
  const tool = catalog.tools.find(t => t.name==="memory_write")!;
  const p = tea.sourceEvidenceIds[0]!;
  const fact = {subjectId:"player",predicate:"饮品",value:"红茶",confidence:0.55,scopeKey:"direct",modality:"fact" as const,
    timeDomain:"real_utc" as const,cardinality:"single" as const,validFrom:"2026-11-01T08:00:00.000Z",sourceEvidenceIds:[p]};
  const result:MemoryRethinkResult = {
    factCandidates:[fact,{...fact,predicate:"水果",value:"蓝莓",sourceEvidenceIds:[own]},
      {...fact,predicate:"无原件",sourceEvidenceIds:[randomUUID()]}],
    threadCandidates:[{kind:"open_loop",description:"下次一起喝红茶",subjectIds:["player"],salience:0.8,sourceEvidenceIds:[p]}],
    preferenceCandidates:[tea],unresolvedConflicts:["还需确认是哪家茶店"],
  };
  assert.equal(rethinkSchema.safeParse({...result,roleCard:"替换"}).success,false);
  const context = {roleId,windowId,executionId:randomUUID(),taskId:null,signal:new AbortController().signal};
  assert.equal((await tool.execute({action:"rethink",rethink:result},context)).status,"failed");
  for (let i=0;i<10;i++) {
    const outcome = await tool.execute({action:"rethink",rethink:result},{...context,autonomous:true});
    assert.deepEqual(outcome.adaptedResult,{action:"rethink",submitted:true});
  }
  app.roleAccess.withStore(roleId,({business}) => {
    const db = business.db;
    assert.deepEqual(db.prepare("SELECT predicate,confidence FROM memory_fact_versions").all(),[{predicate:"饮品",confidence:0.55}]);
    assert.equal(db.prepare("SELECT count(*) FROM memory_fact_sources").pluck().get(),1);
    assert.equal(db.prepare("SELECT count(*) FROM character_thread_sources").pluck().get(),1);
    assert.equal(db.prepare("SELECT count(*) FROM learned_preference_sources").pluck().get(),3);
    assert.equal(db.prepare("SELECT count(*) FROM diaries").pluck().get(),0);
    assert.deepEqual(business.getRole(roleId).definition,card);
  });
});
