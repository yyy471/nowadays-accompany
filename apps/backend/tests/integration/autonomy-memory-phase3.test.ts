import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { ContextAssembler } from "../../src/application/conversation/roleplay/context/context-assembler.js";
import { ContextDraft } from "../../src/application/conversation/roleplay/context/provider.js";
import { addInteractionHints } from "../../src/application/conversation/roleplay/context/evidence.js";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { api, start } from "../fixtures/fixture-http.js";
import { interactionMessage } from "../fixtures/interaction-evidence.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RelationshipEvolutionService } from "../../src/application/memory/relationship-evolution-service.js";
import { BehaviorContextFactory } from "../../src/application/memory/behavior-context-factory.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { DailyOutfitStore } from "../../src/storage/conversation/daily-outfit-store.js";
import { AppearanceStore } from "../../src/storage/media/appearance-store.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { createFixtureWithModel, deferred, seedEvent, ScriptedChatModel, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";

const now = "2026-11-08T02:00:00.000Z", date = "2026-11-08", zone = "Asia/Shanghai";
const options = { now: () => new Date(now), timeZone: zone, autonomyReflection: { enabled: false } };
const reply = (text: string): ModelEvent[] => [{ type:"text_delta", text }, { type:"completed", stopReason:"stop" }];
async function until(check: () => boolean) {
  const end = Date.now()+20_000;
  while (!check()) {
    assert.ok(Date.now() < end, "等待后台完成超时");
    await wait(10);
  }
}

test("20 个角色首活跨重启错峰，共享三项资源，前台和已到期提醒先行", async t => {
  let clock = Date.parse(now);
  const blocked = deferred<void>(), active = new Set<string>();
  let peak = 0, collisions = 0, calls = 0, foreground = 0;
  const model = {
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      if (request.turnContext?.includes("第一次开始活动")) {
        const id = request.resourceId!;
        if (active.has(id)) collisions++;
        active.add(id);
        peak = Math.max(peak,active.size);
        calls++;
        try { await blocked.promise; await wait(10); yield* reply("我先看一会书。"); }
        finally { active.delete(id); }
      } else {
        if (JSON.stringify(request.messages).includes("先聊聊")) foreground++;
        yield* reply("“好。”");
      }
    },
  };
  const opts = { ...options, now: () => new Date(clock) };
  const f = createFixtureWithModel(model,opts);
  let app = f.app;
  t.after(async () => { blocked.resolve(); await app.close(); await f.close(); });
  const resources = Array.from({length:3},(_,i) => app.services.resources.create({
    name:"离线"+i,kind:"model",config:{ protocol:"openai-chat",baseUrl:"http://offline.invalid/v1" },
  }).resourceId);
  const roles = Array.from({length:20},(_,i) => {
    const role = app.services.roles.createRole({displayName:"小雨"+i,definition:{text:"喜欢看书。"}});
    app.services.resources.replaceBindings(role.roleId,[{
      resourceId:resources[i%3]!,capability:"chat_model",modelName:"offline-"+i,enabled:true,
    }]);
    app.services.activity.resume(role.roleId);
    return role;
  });
  const scheduled = () => roles.map(r => app.services.autonomy.listWakes(r.roleId)
    .find(w => w.wakeId.startsWith("first-activation:"))!.scheduledAt);
  const first = scheduled();
  assert.ok(first.every(at => Date.parse(at)-clock >= 15_000 && Date.parse(at)-clock <= 120_000));
  assert.ok(new Set(first).size >= 18);
  await app.close();
  app = createBackendApp(f.app.config,{...opts,disableMemoryRuntime:true,disablePresetAssistant:true,modelPortFactory:()=>model});
  assert.deepEqual(scheduled(),first);
  const id = roles[0]!.roleId;
  const wake = app.services.autonomy.scheduleWake(id,{wakeAt:new Date(clock+1000).toISOString(),intent:"记得带花"},"desktop-user");
  clock += 1001;
  app.conversation.wakePendingWork(id);
  await until(() => app.services.autonomy.listWakes(id).find(w=>w.wakeId===wake.wakeId)?.status==="completed");
  assert.equal(calls,0);
  clock += 121_000;
  app.conversation.wakePendingWork();
  await until(() => calls >= 2);
  const queued = [...roles].reverse().find(r => app.services.autonomy.listWakes(r.roleId)[0]?.status === "pending")!;
  app.conversation.submitMessage(queued.roleId,queued.defaultWindowId,{submissionId:randomUUID(),content:"先聊聊",sourcePlatform:"nowadays"});
  await until(() => foreground === 1);
  assert.equal(calls,2);
  blocked.resolve();
  clock += 600_000;
  app.conversation.wakePendingWork();
  await until(() => calls === roles.length);
  await Promise.all(roles.map(r => app.conversation.waitForQuiescent(r.roleId)));
  assert.equal(peak,2);
  assert.equal(collisions,0);
  assert.deepEqual(roles.map(r => app.services.autonomy.listWakes(r.roleId)
    .find(w => w.wakeId.startsWith("first-activation:"))?.status),roles.map(()=>"completed"));
});

test("20 个已过期的普通空闲周期重启后错峰，周期原样保留，明确提醒立即可领", async t => {
  let clock = Date.parse(now);
  const model = new ScriptedChatModel([reply("“带上钥匙。”")]);
  const opts = { now:()=>new Date(clock),timeZone:zone,autonomyReflection:{enabled:true} };
  const f = createFixtureWithModel(model,opts);
  let app=f.app;
  t.after(async()=>{ await app.close(); await f.close(); });
  const resourceId = app.services.resources.listBindings(f.roleId)[0]!.resourceId;
  const ids = Array.from({length:20},(_,i)=>{
    const {roleId} = app.services.roles.createRole({displayName:"旧角色"+i,definition:{text:"读书"}});
    app.roleAccess.withStore(roleId,({business})=>business.db.prepare(
      "UPDATE roles SET first_activation_pending=0,last_opportunity_at=? WHERE role_id=?").run(now,roleId));
    app.services.resources.replaceBindings(roleId,[{resourceId,capability:"chat_model",modelName:"offline",enabled:true}]);
    app.services.activity.resume(roleId);
    assert.equal(app.conversation.reflection.nextCandidate(roleId)?.due.kind,"idle");
    return roleId;
  });
  const cycles = () => ids.map(id=>app.roleAccess.withStore(id,({business})=>
    business.db.prepare("SELECT cycle_seq,last_event_key,next_idle_at FROM autonomy_rhythm").get()));
  const before = cycles();
  await app.close();
  clock+=6*3600_000;
  app=createBackendApp(f.app.config,{...opts,disableMemoryRuntime:true,disablePresetAssistant:true,modelPortFactory:()=>model});
  const delays=ids.map(id=>{
    assert.equal(app.conversation.reflection.dueReflection(id),null);
    return app.conversation.reflection.nextCandidate(id)!.wakeAtMs-clock;
  });
  assert.ok(delays.every(ms=>ms>=15_000 && ms<=120_000));
  assert.ok(new Set(delays).size>=18);
  assert.deepEqual(cycles(),before);
  const id=ids[0]!;
  const reminder=app.services.autonomy.scheduleWake(id,{wakeAt:new Date(clock+1000).toISOString(),intent:"带钥匙"},"desktop-user");
  clock+=1001;
  app.conversation.wakePendingWork(id);
  await until(()=>app.services.autonomy.listWakes(id).find(w=>w.wakeId===reminder.wakeId)?.status==="completed");
  clock+=120_000;
  for (const other of ids.slice(1)) assert.equal(app.conversation.reflection.dueReflection(other)?.kind,"idle");
});

function wardrobe(f: Fixture) {
  const { roleId } = f;
  return withStorage(f,({business})=>{
    const store = new AppearanceStore(business.db,roleId);
    const add = (name:string) => store.createOutfitWithAssets({ name,description:null,assets:[],now }).outfitId;
    const prior = add("雨衣"), next = add("毛衣");
    business.setState({roleId,state:{outfitId:prior,outfitReviewedOn:"2026-11-07",mood:"轻松，私人备忘不能进提示"}});
    return {prior,next};
  });
}

for (const crash of ["charged","selected","manual","deleted"] as const) {
  test("日审重启只结算一次，校验版本和衣柜后补交 "+crash, async t => {
    const model = new ScriptedChatModel([]);
    const f = createFixtureWithModel(model,options);
    const {roleId} = f;
    let app = f.app;
    t.after(async () => { await app.close(); await f.close(); });
    const {prior,next} = wardrobe(f);
    withStorage(f,({business})=>{
      const db = business.db;
      const version = business.getRole(roleId).stateVersion;
      const reviews = new DailyOutfitStore(db,roleId,date);
      const claim = () => reviews.charge(version,now,zone,{protocol:"openai-chat",resourceId:randomUUID(),modelName:"offline"});
      const id = claim();
      assert.ok(id);
      assert.equal(claim(),null);
      if (crash === "charged") return;
      new ConversationStore(db,roleId).finishModelCall({modelCallId:id,status:"succeeded",errorCode:null,now});
      assert.equal(reviews.select(id,next,now),true);
      if (crash === "manual") business.setState({roleId,state:{outfitId:prior}});
      if (crash === "deleted") db.prepare("UPDATE outfits SET deleted_at=? WHERE outfit_id=?").run(now,next);
    });
    for(let i=0;i<2;i++) {
      await app.close();
      app = createBackendApp(f.app.config,{...options,disableMemoryRuntime:true,disablePresetAssistant:true,modelPortFactory:()=>model});
      await wait(20);
      assert.equal(app.services.autonomy.getBudget(roleId).usedPoints,1);
      assert.equal(model.requests.length,0);
      assert.equal(app.services.roles.getState(roleId).state.outfitId,crash==="selected" ? next : prior);
      assert.equal(withStorage(f,({business})=>new DailyOutfitStore(business.db,roleId,date).review()?.status),
        crash==="selected" ? "applied" : crash==="charged" ? "interrupted" : "stale");
    }
  });
}

test("领取调用失败原子回滚日审和扣点", async t => {
  const f = createFixtureWithModel(new ScriptedChatModel([]),options);
  t.after(()=>f.close());
  const {roleId} = f;
  wardrobe(f);
  withStorage(f,({business})=>{
    const db = business.db;
    const reviews = new DailyOutfitStore(db,roleId,date);
    db.exec("CREATE TEMP TRIGGER refuse_call BEFORE INSERT ON model_calls BEGIN SELECT RAISE(ABORT,'OFFLINE_FAULT'); END");
    assert.throws(()=>reviews.charge(business.getRole(roleId).stateVersion,now,zone,
      {protocol:"openai-chat",resourceId:randomUUID(),modelName:"offline"}),/OFFLINE_FAULT/u);
    assert.equal(reviews.review(),undefined);
    assert.equal(db.prepare("SELECT count(*) FROM model_calls").pluck().get(),0);
  });
  assert.equal(f.app.services.autonomy.getBudget(roleId).usedPoints,0);
});

test("用户先换装再启动时不再付费选衣", async t => {
  const model = new ScriptedChatModel([]);
  const f = createFixtureWithModel(model,options);
  t.after(()=>f.close());
  f.app.services.activity.requestStop(f.roleId);
  const {next} = wardrobe(f);
  f.app.services.roles.setState(f.roleId,{state:{outfitId:next}});
  f.app.services.activity.resume(f.roleId);
  await wait(20);
  assert.equal(f.app.services.roles.getState(f.roleId).state.outfitId,next);
  assert.equal(f.app.services.autonomy.getBudget(f.roleId).usedPoints,0);
  assert.equal(model.requests.length,0);
});

test("有限选衣信息，下一次现实群点名才换装，保留手动和剧情席位", async t => {
  let selected = "";
  const prompts: string[] = [];
  const f = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("为角色选今日衣服")) {
        prompts.push(JSON.stringify(request.messages));
        yield* reply(JSON.stringify({outfitId:selected}));
      } else yield* reply("“来啦。”");
    },
  },options);
  t.after(()=>f.close());
  const { roleId } = f, {activity,autonomy,rooms} = f.app.services;
  activity.requestStop(roleId);
  const {prior,next} = wardrobe(f);
  selected = next;
  const base = await start(f);
  const list = [];
  for (const name of ["现实","剧情","手动"]) {
    const created = await api(base,"POST","/v1/rooms",{name,roleIds:[roleId],channel:"scene",
      dialogueMode:name==="剧情" ? "story" : "chat"});
    assert.equal(created.status,201,created.raw);
    const roomId = String(created.body.roomId), store = rooms.mobileStore(roomId);
    if (name==="手动") {
      const state = store.read();
      state.seats[0]!.outfitLocked = true;
      store.save(state);
    }
    list.push({roomId,store,name});
  }
  for(const [i,intent] of ["私密委托会议地点春水街","运动跑步","出门买花"].entries())
    autonomy.scheduleWake(roleId,{wakeAt:new Date(Date.parse(now)+60_000*(i+1)).toISOString(),intent},i===0?"desktop-user":undefined);
  activity.resume(roleId);
  await until(()=>f.app.services.roles.getState(roleId).state.outfitId===next);
  assert.equal(prompts.length,1);
  assert.doesNotMatch(prompts[0]!,/私密委托|春水街|私人备忘|出门买花|运动跑步/);
  const payload = JSON.parse(JSON.parse(prompts[0]!)[0].content);
  assert.equal(payload.weekday,"星期日");
  assert.equal(payload.date,date);
  assert.equal(payload.currentOutfitId,prior);
  assert.deepEqual(payload.scheduleCategories,["提醒","运动"]);
  for(const {roomId,store,name} of list) {
    assert.equal(store.read().seats[0]?.outfitId,prior);
    rooms.nominate(roomId,randomUUID(),roleId,null,null);
    await until(()=>store.latest()?.status==="completed" && !rooms.isRunning(roleId));
    const turn = store.latest()!;
    assert.equal(turn.preSeat?.outfitId,name==="现实"?next:prior);
    assert.equal(store.read().seats[0]?.outfitId,name==="现实"?next:prior);
    assert.doesNotMatch(JSON.stringify(turn.preSeat),/春水街|私人备忘|运动跑步/);
  }
});

test("HTTP 创建现实群并点名，未修改房间存储也能同步日审穿搭", async t => {
  const f = createFixtureWithModel(new ScriptedChatModel([reply("“早。”")]),options);
  t.after(()=>f.close());
  const { roleId } = f, {prior,next}=wardrobe(f);
  const base = await start(f);
  const created = await api(base,"POST","/v1/rooms",{name:"日常",roleIds:[roleId],dialogueMode:"chat"});
  assert.equal(created.status,201);
  const id = String(created.body.roomId);
  const store = f.app.services.rooms.mobileStore(id);
  assert.equal(store.read().seats[0]?.outfitId,prior);
  withStorage(f,({business})=>{
    const reviews = new DailyOutfitStore(business.db,roleId,date);
    const version = business.getRole(roleId).stateVersion;
    business.db.transaction(()=>{
      assert.ok(reviews.single(version,now,next));
      business.setState({roleId,expectedVersion:version,state:{outfitId:next,outfitReviewedOn:date}});
      assert.ok(reviews.settle("applied",now));
    })();
  });
  const nominated = await api(base,"POST","/v1/rooms/"+id+"/nominate",
    {idempotencyKey:randomUUID(),roleId,basedOnTurnId:null,basedOnRevision:null,channel:"scene"});
  assert.equal(nominated.status,200,nominated.raw);
  await until(()=>store.latest()?.status==="completed");
  assert.equal(store.latest()?.preSeat?.outfitId,next);
  assert.equal(store.read().ledger?.timeAndScene.clockMode,"realtime");
});

test("旧群未确认发布期间不追改席位，交棒后只更新新快照", async t => {
  const f = createFixtureWithModel(new ScriptedChatModel([reply("“第一棒。”"),reply("“第二棒。”")]),options);
  t.after(()=>f.close());
  const { roleId } = f, { rooms } = f.app.services, {prior,next} = wardrobe(f);
  const {roomId} = rooms.create("现实旧房",[roleId],null,"isolated",{dialogueMode:"chat"});
  const store = rooms.mobileStore(roomId), state = store.read();
  delete state.seats[0]!.inheritedOutfitId;
  store.save(state);
  rooms.nominate(roomId,randomUUID(),roleId,null,null);
  await until(()=>store.latest()?.status==="completed" && !rooms.isRunning(roleId));
  const before = store.latest()!;
  assert.equal(before.seatSnapshot?.outfitId,prior);
  withStorage(f,({business})=>{
    const reviews = new DailyOutfitStore(business.db,roleId,date);
    const version = business.getRole(roleId).stateVersion;
    business.db.transaction(()=>{
      assert.equal(reviews.single(version,now,next),true);
      business.setState({roleId,expectedVersion:version,state:{outfitId:next,outfitReviewedOn:date}});
      assert.equal(reviews.settle("applied",now),true);
    })();
  });
  rooms.nominate(roomId,randomUUID(),roleId,before.turnId,before.revision,"scene");
  assert.equal(store.read().seats[0]?.outfitId,prior);
  assert.deepEqual(store.latest()?.seatSnapshot,before.seatSnapshot);
  rooms.presented(roomId,before.turnId,before.revision,before.segments.at(-1)!.segmentId);
  await until(()=>store.latest()?.turnId!==before.turnId && store.latest()?.status==="completed");
  assert.equal(store.latest()?.preSeat?.outfitId,next);
  assert.deepEqual(store.find(before.turnId)?.seatSnapshot,before.seatSnapshot);
});

const old = "我们每次回家都会一起折纸飞机，喝桂花茶。";
function remember(f: Fixture,content=old,occurredAt="2026-08-19T01:00:00.000Z") {
  return seedEvent(f,{content,title:"一起度过的下午",summary:content,occurredAt,channel:"scene"});
}
function receipts(f: Fixture) {
  return withStorage(f,({business})=>business.db.prepare(
    "SELECT status,message_id,event_id FROM memory_surface_receipts ORDER BY rowid").all()) as
    {status:string;message_id:string|null;event_id:string}[];
}
async function send(f: Fixture,content:string) {
  f.app.conversation.submitMessage(f.roleId,f.windowId,{content,sourcePlatform:"nowadays",submissionId:randomUUID(),channel:"scene"});
  await f.app.conversation.waitForQuiescent(f.roleId);
}

test("怀旧先否决边界和紧急情况，长篇重逢无需复用旧事关键词", async t => {
  const f = createFixtureWithModel(new ScriptedChatModel([]),options);
  t.after(()=>f.close());
  const { roleId,windowId } = f;
  const event = remember(f);
  const project = (userLine:string) => withStorage(f,({business})=>{
    const {executionId} = business.createExecution({roleId,windowId,triggerType:"user_message"});
    const behavior = new BehaviorContextFactory(business.db,roleId,directAudience(roleId,windowId,"scene"),
      {mode:"direct",userLine,query:userLine},{executionId,timeZone:zone});
    const result = behavior.create({briefs:[]},now,0);
    business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    return "nostalgia" in result ? result.nostalgia : undefined;
  });
  const long = "好久不见。我终于回来了，拖着满是灰尘的行李箱，在门口站了很久才想起来敲门。" +
    "街灯的光穿过树梢，木地板吱呀作响，窗台上的薄荷长得比记忆中高了许多。".repeat(4);
  for (const stop of ["不要再提以前的事。","我不想再听你提以前的事了。","我不想让你再提以前的事了。","别老提以前的事。","别动不动就提以前的事。","别再提","不想再提","别聊以前","不想聊过去","换个话题","心情不好","情绪低落","很沮丧",
    "快报警！","快打 110！","快打１１０！","快打１２０！","快打１１９！","我喘不上气了，快打120！","报警","急救","救命","出事","着火","摔倒","受伤","急需","紧急","快帮我","请你帮我查路线"]) {
    assert.equal(project("今天也在折纸飞机、喝桂花茶，"+stop),undefined,stop);
    assert.equal(project(long+stop),undefined,stop);
  }
  assert.equal(project(long.repeat(5)),undefined);
  assert.deepEqual(receipts(f),[]);
  assert.match(String(project(long)),/折纸飞机/u);
  assert.deepEqual(receipts(f).map(r=>r.event_id),[event.eventId]);
});

test("重逢只给一条旧事，只有正式表达后冷却，主动追问和三十天后可再查回", async t => {
  let clock = Date.parse(now);
  const model = new ScriptedChatModel([reply("“欢迎回来。”"),reply("“上次我们一起折了纸飞机，还喝了桂花茶。”"),
    reply("“好。”"),reply("“我记得。”"),reply("“欢迎回来。”")]);
  const f = createFixtureWithModel(model,{...options,now:()=>new Date(clock)});
  t.after(()=>f.close());
  remember(f);
  await send(f,"我回来了");
  assert.equal(receipts(f)[0]?.status,"retained");
  assert.equal(model.requests[0]?.turnContext?.match(/【旧日片段】/gu)?.length,1);
  await send(f,"今天又在折纸飞机，喝桂花茶");
  assert.equal(receipts(f)[1]?.status,"mentioned");
  assert.ok(receipts(f)[1]?.message_id);
  clock += 29*86_400_000;
  await send(f,"今天又在折纸飞机，喝桂花茶");
  assert.equal(receipts(f).length,2);
  await send(f,"还记得纸飞机和桂花茶吗？");
  assert.equal(receipts(f)[2]?.status,"retained");
  clock += 86_400_001;
  await send(f,"今天又在折纸飞机，喝桂花茶");
  assert.equal(receipts(f)[3]?.status,"retained");
});

test("经过 120 轮无关对话，重读同一作品仍可找到当时的兴趣，最多保留一条", async t => {
  const model = new ScriptedChatModel([reply("“想接着读哪一段？”")]);
  const f = createFixtureWithModel(model,options);
  t.after(()=>f.close());
  const { roleId,windowId } = f;
  const event = remember(f,"我们一起读过《银河铁道之夜》，我一直喜欢里面的小火车。");
  withStorage(f,({business})=>{
    const db = business.db, memories = new MemoryStore(db), conversations = new ConversationStore(db,roleId);
    db.transaction(()=>{
      for (let i=0;i<120;i++) {
        const at = new Date(Date.parse("2026-09-01T01:00:00.000Z")+i*60_000).toISOString();
        const { executionId } = business.createExecution({roleId,windowId,triggerType:"user_message"});
        db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
        const text = "我们一起收拾了第"+i+"个纸箱。";
        const evidenceId = interactionMessage(business,roleId,windowId,text,at);
        db.prepare("UPDATE messages SET processed_by_execution_id=? WHERE message_id=(SELECT source_id FROM evidence_records WHERE evidence_id=?)")
          .run(executionId,evidenceId);
        conversations.appendProactiveMessage({windowId,executionId,content:"放在左边吧。",now:at});
        memories.createEvent({roleId,title:"收拾箱子",summary:text,subjectiveExperience:"",occurredAtStart:at,
          occurredAtEnd:null,experienceDate:"2026-09-01",tags:{},evidenceIds:[evidenceId],currentRound:i,now:at});
      }
    })();
  });
  await send(f,"我又在读《银河铁道之夜》了");
  assert.deepEqual(receipts(f).map(r=>r.event_id),[event.eventId]);
  assert.equal(model.requests[0]?.turnContext?.match(/【旧日片段】/gu)?.length,1);
});

test("巡演剧团的误会须双方各自确认，重遇相似情境才可带出修复倾向", async t => {
  const model = new ScriptedChatModel([reply("“嗯。”"),reply("“你慢慢说。”")]);
  const f = createFixtureWithModel(model,options);
  t.after(()=>f.close());
  const {roleId,windowId} = f;
  const event = remember(f,"我们因为剧团的幕布和聚光灯闹了误会。我当时误会你了。");
  await send(f,"今天在剧团又看到了幕布和聚光灯。");
  assert.equal(receipts(f).length,0);
  assert.doesNotMatch(model.requests[0]?.turnContext ?? "",/【旧日片段】/u);
  withStorage(f,({business})=>{
    const db = business.db;
    const executionId = db.prepare("SELECT processed_by_execution_id FROM messages WHERE message_id=?").pluck().get(event.messageId) as string;
    const message = new ConversationStore(db,roleId).appendProactiveMessage({
      windowId,executionId,content:"我们终于说开了。",now:"2026-08-19T01:01:00.000Z"});
    const replyId = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(message.messageId) as string;
    const episode = new RelationshipEvolutionService(db,roleId).propose(directAudience(roleId,windowId,"scene"),
      "repair","剧团的灯光",[event.evidenceId,replyId],now);
    assert.equal(episode?.status,"active");
  });
  await send(f,"今天又在剧团整理幕布和聚光灯。");
  assert.equal(receipts(f)[0]?.event_id,event.eventId);
  assert.match(model.requests[1]?.turnContext ?? "",/旧日片段】.*玩家承认自己理解有误，你认为已经说开.*幕布和聚光灯/u);
});

test("同月日回忆受预算和撤回约束，紧急请求、弱词或情绪边界不插话", async t => {
  const f = createFixtureWithModel(new ScriptedChatModel([]),options);
  t.after(()=>f.close());
  const {roleId,windowId} = f;
  const event = remember(f,"今天我们第一次一起在青石桥放了纸船。","2025-11-08T01:00:00.000Z");
  const project = (userLine:string,keep=false) => withStorage(f,({business})=>{
    const {executionId} = business.createExecution({roleId,windowId,triggerType:"user_message"});
    const behavior = new BehaviorContextFactory(business.db,roleId,directAudience(roleId,windowId,"scene"),
      {mode:"direct",userLine,query:userLine},{executionId,timeZone:zone});
    const projection = behavior.create({briefs:[]},now,0);
    const hint = "nostalgia" in projection ? projection.nostalgia : undefined;
    if (typeof hint === "string") {
      const draft = new ContextDraft();
      draft.add("stablePrefix","role","必需","仅保留角色设定");
      addInteractionHints({nostalgia:hint},draft);
      const prompt = new ContextAssembler().assemble(draft.blocks);
      const input = {protocol:"openai-chat" as const,baseUrl:"http://offline.invalid",prompt,
        request:{modelName:"offline",system:prompt.required,tools:[],messages:[]},evidenceQuery:"",resuming:false,
        maxOutputChars:64,maxInputChars:4096};
      const full = selectAgentContext(input);
      const actual = keep ? full : selectAgentContext({...input,maxInputChars:full.budgetUsed-1});
      assert.equal(actual.promptBudgetReport.retainedBlocks.includes("memory.nostalgia"),keep);
      behavior.accepted(actual.promptBudgetReport.retainedBlocks,now);
    }
    business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    return hint;
  });
  for(const line of ["今天去青石桥，帮我查路线","我回来了，别提以前","救命！我回来了","今天也一起"])
    assert.equal(project(line),undefined);
  const text = project("我回来了");
  assert.ok(typeof text==="string" && text.length<=180 && text.includes("青石桥"));
  assert.equal(receipts(f)[0]?.status,"recalled");
  assert.equal(project("我回来了",true),text);
  assert.equal(receipts(f)[1]?.status,"retained");
  withStorage(f,({business})=>new ExperienceReferenceStore(business.db).revoke(roleId,event.evidenceId,"withdrawn",now));
  assert.equal(project("我回来了"),undefined);
  assert.equal(receipts(f).length,2);
});
