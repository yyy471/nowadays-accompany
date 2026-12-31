import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PeerContacts } from "../../src/application/conversation/peer-contact.js";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import { applyPeerUpdates, peerContext, peerConversationContext, peerHistory } from "../../src/application/memory/peer-memory.js";
import { prefersDistance } from "../../src/application/memory/peer-relationship.js";
import { RoleAccess } from "../../src/application/role/role-access.js";
import type { PeerUpdate } from "../../src/domain/memory.js";
import { peerPerspective } from "../../src/domain/peer-impression.js";
import { rolePaths } from "../../src/infra/backend-paths.js";
import { AppStore } from "../../src/storage/core/app-store.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { upsertEvidence } from "../../src/storage/memory/evidence.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { PeerMemoryStore } from "../../src/storage/memory/peer-memory-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

const at = (minutes: number) => new Date(Date.parse("2026-07-06T09:00:00Z") + minutes * 60_000).toISOString();
const now = at(7 * 1440);

function setup(t: TestContext, side?: {business:RoleStore; owner:string; peer:string}) {
  const {business,owner,peer} = side ?? {business:new RoleStore(":memory:"),owner:randomUUID(),peer:randomUUID()};
  if (!side) t.after(() => business.close());
  const { db } = business, guest = randomUUID(), roomId = randomUUID();
  business.createRoleRecord({ roleId:owner, displayName:"简云", definitionText:"", definitionPayload:{}, initialState:{} });
  const store = new PeerMemoryStore(db,owner,now);
  let seq = 0;
  function turn(actorId: string, text: string, minute: number, to: string | null = actorId === owner ? peer : owner) {
    const sourceId = randomUUID(), occurredAt = at(minute);
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)")
      .run(sourceId,roomId,"值勤",1,++seq,actorId,actorId === peer ? "昌仪" : "简云",text,occurredAt);
    upsertEvidence(db,{roleId:owner,sourceId,sourceKind:"group_turn",windowId:null,executionId:null,taskId:null,
      sourceStatus:"completed",occurredAt,localDate:occurredAt.slice(0,10),
      room:{revision:1,actorId,witnessIds:[owner,peer],recipientIds:to ? [to] : [],channel:"phone"}},occurredAt);
    return db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(sourceId) as string;
  }
  function record(update: PeerUpdate) {
    const ids = update.sourceEvidenceIds;
    applyPeerUpdates(db,owner,now,[update],new Set(ids),peerHistory(db,owner,now,ids));
  }
  const group = (extra: string[] = [], retainProof?: (check: () => boolean) => void) =>
    peerContext(db,owner,{ actorId:owner,scope:{kind:"room",roomId,revision:1},presentIds:[owner,peer,"player",...extra],
      recipientIds:[] },now,{ cast:[{roleId:peer,name:"昌仪"}], ...(retainProof && {retainProof}) })!;
  const pair = () => peerConversationContext(db,owner,peer,now)!.shared;
  const latest = () => store.records([peer],1)[0]!;
  function exchange(minute: number, theirs: string, mine: string) {
    const sessionId = randomUUID();
    db.prepare("INSERT INTO role_exchange_sessions VALUES(?,?,?,?,?,?,'completed',2,2,?,?,NULL,0)")
      .run(sessionId,peer,owner,"昌仪","简云","商量",at(minute),at(minute + 1));
    return [theirs,mine].map((content,index) => {
      const sourceId = randomUUID(), occurredAt = at(minute + index);
      db.prepare("INSERT INTO role_exchange_turns VALUES(?,?,?,?,?,?,?)")
        .run(sessionId,index + 1,sourceId,index ? owner : peer,index ? "简云" : "昌仪",content,occurredAt);
      upsertEvidence(db,{roleId:owner,sourceKind:"role_exchange",sourceId,windowId:null,executionId:null,taskId:null,
        sourceStatus:"completed",occurredAt,localDate:occurredAt.slice(0,10)},occurredAt);
      return db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(sourceId) as string;
    });
  }
  return {db,owner,peer,guest,roomId,store,turn,record,group,pair,latest,exchange};
}

test("温室值勤跨日整理时，弄清原因和对方道歉不替本人放下介意或解除联系界限", async t => {
  const {db,owner,peer,guest,roomId,store,turn,group,latest} = setup(t);
  const memory = new MemoryStore(db);
  const service = new MemoryService(memory,{ async form(input) {
    const sourceEvidenceIds = input.evidence.map(e => e.evidenceId);
    const previousId = input.peerHistory?.[0]?.id;
    return {operations:[],peerUpdates:[previousId
      ? {kind:"impression",description:"我们已经和解，可以重新来往。",stance:"愿意靠近",understanding:"reconciled",previousId,sourceEvidenceIds}
      : {kind:"impression",description:"不清楚她为何动了我的试验箱。",stance:"希望保持距离",understanding:"uncertain",sourceEvidenceIds}
    ]};
  }},{now:() => new Date(now)});
  const settle = async () => {
    const throughSequence = memory.pendingRoomEvidenceStats(owner)[0]!.lastSequence;
    const result = await service.runPending(owner,{scope:{kind:"room",roomId,throughSequence}});
    assert.equal(result.evidenceProcessed,2);
  };
  turn(peer,"你的试验箱我挪了。",0);
  turn(owner,"怎么不等我回来？先别联系我。",1);
  await settle();
  assert.equal(prefersDistance(store,peer),true);
  turn(peer,"架子断了，我才搬去隔间。没先问你，对不起。",1440);
  const reply = turn(owner,"原因我弄明白了。可我还介意你没等我答复。先别联系我。",1441);
  await settle();
  let valid = () => false;
  const text = group([],check => { valid = check; });
  assert.equal(latest().understanding,"clarified",text);
  assert.equal(prefersDistance(store,peer),true);
  assert.doesNotMatch(text,/和解|愿意靠近/u);
  assert.match(text,/架子断了.*还介意你没等我答复/u);
  assert.doesNotMatch(group([guest]),/试验箱|架子断了|介意|弄明白/u);
  assert.ok(valid());
  new ExperienceReferenceStore(db).revoke(owner,reply,"removed",now);
  assert.ok(!valid());
  assert.doesNotMatch(group(),/弄清原委|架子断了|介意/u);
});

test("私下重谈署名，单方释怀、恢复联系与愿意和解各有自己的时间和听众", t => {
  const {owner,peer,turn,record,group,pair,latest,exchange,store} = setup(t);
  record({kind:"impression",stance:"愿意靠近",description:"想再一起写点东西",
    sourceEvidenceIds:[turn(peer,"一起写新篇？",0),turn(owner,"好，我来起头。",1)]});
  record({kind:"impression",stance:"希望保持距离",description:"署名出了岔子",understanding:"uncertain",
    sourceEvidenceIds:exchange(30,"我把署名删了。","你先别找我。")});
  assert.match(group(),/希望保持距离/u);
  assert.doesNotMatch(group(),/署名|先别找我/u);
  const update = (minute:number, mine:string) => record({kind:"impression",previousId:latest().id,
    description:"我们已经和好。",understanding:"reconciled",stance:"相处自在",
    sourceEvidenceIds:exchange(minute,"是我漏抄了笔名，对不起。",mine)});
  update(1440,"我不再介意了。");
  assert.equal(prefersDistance(store,peer),true);
  assert.match(pair(),/已释怀/u);
  assert.doesNotMatch(pair(),/愿意和解|已经和好/u);
  update(2880,"我愿意跟你和解。你可以再联系我。");
  assert.equal(prefersDistance(store,peer),false);
  assert.equal(latest().understanding,"reconciled");
  assert.match(pair(),/愿意和解/u);
  assert.doesNotMatch(group(),/和解|笔名|释怀|再联系我/u);
});

test("看台上的说明不能倒用之前的答复、别人的台词或给玩家的答复，同刻按发言序核验", t => {
  const {owner,peer,turn,record,group,latest} = setup(t);
  record({kind:"impression",description:"我不知道他为什么剪掉横幅。",understanding:"uncertain",
    sourceEvidenceIds:[turn(peer,"横幅我剪了。",0)]});
  const prior = latest().id;
  const clarify = (sources:string[]) => record({kind:"impression",description:"知道横幅挡住出口了。",
    previousId:prior,understanding:"clarified",sourceEvidenceIds:sources});
  const before = turn(owner,"我明白了。",14);
  const explain = turn(peer,"横幅挡着疏散口。",14);
  clarify([explain,before]);
  clarify([explain,turn(owner,"领队说：「我明白了。」",15)]);
  clarify([explain,turn(owner,"我弄清楚了。",16,"player")]);
  assert.equal(latest().id,prior);
  const again = turn(peer,"巡查记录在这里。",20);
  const answer = turn(owner,"（抬眼）「我弄清楚了。」",20);
  clarify([answer,again]);
  assert.equal(latest().understanding,"clarified");
  assert.match(group(),/巡查记录.*我弄清楚了/u);
});

test("旧库误写的和解要回查本次新话，压过近况后仍能看见原话和保留意见", t => {
  const {db,owner,peer,turn,record,group,pair,latest,store} = setup(t);
  record({kind:"impression",description:"上次的意见说完了。",stance:"希望保持距离",
    sourceEvidenceIds:[turn(peer,"灯是我关的。",0),turn(owner,"我释怀了。但先不要联系我。",1)]});
  const prior = latest();
  const ids = [turn(peer,"我不再介意临时关灯了。",1440),turn(owner,"我听懂了。可我还是介意。",1441)];
  const saved = store.append({id:randomUUID(),kind:"impression",participants:prior.participants,previousId:prior.id,
    stance:"愿意靠近",understanding:"reconciled",description:"两个人已和好。",
    sources:[...prior.sources,...store.sources(ids).values()],occurredAt:at(1441)});
  assert.equal(saved,true);
  for (let i = 0; i < 4; i++) {
    turn(peer,"今天第"+i+"次点灯。",2000 + i * 2);
    turn(owner,"灯罩还在。",2001 + i * 2);
  }
  assert.doesNotMatch(group(),/和好|愿意和解|愿意靠近/u);
  assert.match(pair(),/我不再介意临时关灯.*我还是介意/u);
  assert.equal(prefersDistance(store,peer),true);
  assert.doesNotMatch(JSON.stringify(peerHistory(db,owner,now,ids)),/reconciled|已和好/u);
  db.prepare("UPDATE group_turn_mirrors SET revision=2 WHERE seq=4").run();
  assert.doesNotMatch(pair(),/临时关灯|我还是介意/u);
});

test("情绪归本人，反问、附加条件、引述、保留意见及接受道歉不等于释怀", () => {
  for (const line of ["我接受你的道歉。","我释怀了？","他说，我原谅你了。","如果你赔偿，我不再生气了。",
    "我已经放下了，前提是原稿交回来。","我已经释怀了。但我心里还过不去。","（替人转述）「我已经原谅你。」"]) {
    assert.equal(peerPerspective(line).released,false,line);
  }
  assert.equal(peerPerspective("「我不再生你的气了。」").released,true);
  assert.equal(peerPerspective("「我不再生你的气了。」").reconciled,false);
});

test("同伴联系以本人后来主动表态为准，新群聊印象和旧邀请不能解除私下界限", t => {
  const {owner,peer,turn,record,group,latest,exchange,store} = setup(t);
  const old = turn(owner,"你可以再联系我。",0);
  record({kind:"impression",stance:"希望保持距离",description:"不想私下再谈借车的事。",
    sourceEvidenceIds:exchange(10,"车钥匙我送回来了。","先别联系我。")});
  for (const [index,line] of ["白板擦好了。","我有空去取粉笔。","你可以再联系我。","如果排班改了，你可以联系我。",null].entries()) {
    const notice = turn(peer,"教室已开门。",20 + 2 * index);
    const answer = line ? turn(owner,line,21 + 2 * index,index === 2 ? "player" : peer) : old;
    record({kind:"impression",description:"一起准备教室。",stance:"相处自在",sourceEvidenceIds:[notice,answer]});
    assert.ok(latest().sources.some(s => s.evidenceId === notice));
    assert.equal(latest().description,"一起准备教室。");
    assert.equal(latest().stance,null);
    assert.equal(prefersDistance(store,peer),true,line ?? "旧邀请");
    assert.doesNotMatch(group(),/借车|钥匙|相处自在/u);
  }
  let valid = () => false;
  assert.match(group([],check => {valid = check;}),/希望保持距离/u);
  assert.ok(valid());
  record({kind:"impression",stance:"愿意靠近",description:"愿意再单独联络。",
    sourceEvidenceIds:[turn(peer,"换班的事能私下说吗？",40),turn(owner,"你可以再联系我。",41)]});
  assert.equal(prefersDistance(store,peer),false);
  assert.match(group(),/愿意靠近/u);
  assert.ok(!valid());
});

test("同伴联系接续旧事时按有效表态核对，不因另一个话题的旧分寸反复开关", t => {
  const {db,owner,peer,turn,record,latest,group,store} = setup(t);
  record({kind:"impression",description:"不愿被追问。",stance:"希望保持距离",
    sourceEvidenceIds:[turn(peer,"下次还来吗？",0),turn(owner,"先不要联系我。",1)]});
  const first = latest().id;
  record({kind:"impression",description:"我愿意再聊。",stance:"愿意靠近",
    sourceEvidenceIds:[turn(peer,"我还留着节目单。",2),turn(owner,"你可以再找我。",3)]});
  assert.equal(prefersDistance(store,peer),false);
  record({kind:"impression",description:"他告诉我换了场地。",previousId:first,sourceEvidenceIds:[turn(peer,"场地换了。",4)]});
  assert.equal(prefersDistance(store,peer),false);
  assert.match(group(),/愿意靠近/u);
  record({kind:"impression",description:"我想停一停。",stance:"希望保持距离",previousId:latest().id,
    sourceEvidenceIds:[turn(peer,"去新场地吗？",5),turn(owner,"请别再给我发消息。",6)]});
  assert.equal(prefersDistance(store,peer),true);
  const invitation = turn(peer,"能把座位号发给你吗？",7), reply = turn(owner,"你可以再给我发消息。",7);
  record({kind:"impression",description:"我愿意收消息。",stance:"仍在观察",previousId:latest().id,
    sourceEvidenceIds:[invitation,reply]});
  assert.equal(prefersDistance(store,peer),false);
  new ExperienceReferenceStore(db).revoke(owner,reply,"removed",now);
  assert.equal(prefersDistance(store,peer),true);
  let valid = () => false;
  assert.match(group([],check => {valid = check;}),/希望保持距离/u);
  assert.ok(valid());
});

test("玩家也在场时，对未指明听众的邀请不恢复同伴私聊，定向邀请有效", t => {
  const {owner,peer,turn,record,store} = setup(t);
  record({kind:"impression",description:"最近不便来往。",stance:"希望保持距离",
    sourceEvidenceIds:[turn(peer,"帮你打听下船期？",0),turn(owner,"我想静几天。",1)]});
  for (const [i,to] of [null,"player",peer].entries()) {
    record({kind:"impression",description:"在群里商量了返航的事。",stance:"愿意靠近",
      sourceEvidenceIds:[turn(peer,"新航班出来了。",2*i+2),turn(owner,"你以后可以给我发消息。",2*i+3,to)]});
    assert.equal(prefersDistance(store,peer),to !== peer);
  }
});

test("同伴简记不能替两人宣判信任恢复或关系破裂，本人的联系界限独立保留", t => {
  const {owner,peer,turn,record,group,store} = setup(t);
  record({kind:"impression",description:"两人已恢复信任。",stance:"相处自在",
    sourceEvidenceIds:[turn(peer,"租来的画架是新的。",0),turn(owner,"放外间吧。",1)]});
  assert.doesNotMatch(group(),/已恢复信任|相处自在/u);
  record({kind:"impression",description:"双方关系彻底破裂。",stance:"希望保持距离",
    sourceEvidenceIds:[turn(peer,"我去找你核对颜料。",2),turn(owner,"暂时别来找我。",3)]});
  assert.equal(prefersDistance(store,peer),true);
  assert.doesNotMatch(group(),/彻底破裂/u);
});

test("群内继续谈、受限的邀请和开放单独联系，分别按本人的完整条件生效", t => {
  const {owner,peer,turn,record,store} = setup(t);
  record({kind:"impression",description:"不想私下听排练进度。",stance:"希望保持距离",
    sourceEvidenceIds:[turn(peer,"分声部的谱子发给你？",0),turn(owner,"先别给我发。",1)]});
  const lines = ["我们可以继续聊。", "你可以找我，但仅在群里。", "你可以再联系我。私聊就免了。",
    "不许单独联系。我们可以继续聊。", "我们可以重新私聊了。"];
  for (const [i,line] of lines.entries()) {
    record({kind:"impression",description:"谈到排练。",stance:"相处自在",
      sourceEvidenceIds:[turn(peer,"声部重新分过了。",i*2+2),turn(owner,line,i*2+3)]});
    assert.equal(prefersDistance(store,peer),i < lines.length-1,line);
  }
});

test("同伴联系重启后复核旧库多条独立印象，双向私聊只在本人解禁原件有效时放行", async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(),"peer-contact-"));
  const app = new AppStore(":memory:"), access = new RoleAccess(app,temp.path);
  const contacts = new PeerContacts(app,access,() => new Date(now),() => true);
  t.after(async () => { await access.closeAll(); app.close(); temp.remove(); });
  const owner = randomUUID(), peer = randomUUID();
  function side(a:string,b:string) {
    app.createRoleIndex({roleId:a,relativeDir:a,initPayload:{displayName:"值班员",definition:{text:"",payload:{}},state:{}}});
    new RoleStorage(rolePaths(temp.path,a)).close();
    app.markRoleReady(a);
    return access.withStore(a,({business}) => setup(t,{business,owner:a,peer:b}));
  }
  const {turn,record,store} = side(owner,peer);
  side(peer,owner).turn(owner,"票根放在抽屉里。",2);
  record({kind:"impression",description:"要求暂停联系。",stance:"希望保持距离",
    sourceEvidenceIds:[turn(peer,"我晚点再问。",0),turn(owner,"先不要联系我。",1)]});
  // 旧版错误地接受了多条无 previousId 的正面印象。原件和指纹都真实有效。
  for (let i=0; i<33; i++) {
    const ids = [turn(peer,"下场快开始了。",4 + i*2),turn(owner,"已经检票了。",5 + i*2)];
    const sources = store.sources(ids);
    assert.ok(store.append({id:randomUUID(),kind:"impression",participants:[owner,peer],stance:"相处自在",
      description:"配合检票。",sources:ids.map(id => sources.get(id)!),occurredAt:at(5 + i*2)}));
  }
  const consent = [turn(peer,"要不要给你发换岗表？",100),turn(owner,"你可以再给我发消息。",101)];
  await access.evict(owner);
  const open = (a:string,b:string) => access.withStore(a,({business}) => contacts.context(business.db,a,b,now,{}));
  const blocked = () => {
    assert.throws(() => open(owner,peer),{code:"ROLE_CONTACT_UNAVAILABLE"});
    assert.throws(() => open(peer,owner),{code:"ROLE_CONTACT_UNAVAILABLE"});
  };
  blocked();
  access.withStore(owner,({business:{db}}) => applyPeerUpdates(db,owner,now,[{kind:"impression",
    description:"重新接受联系。",stance:"仍在观察",sourceEvidenceIds:consent}],new Set(consent),[]));
  await access.evict(owner);
  assert.ok(open(owner,peer).shared);
  assert.ok(open(peer,owner).shared);
  access.withStore(owner,({business:{db}}) => new ExperienceReferenceStore(db).revoke(owner,consent[1]!,"removed",now));
  blocked();
});
