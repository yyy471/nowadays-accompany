import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { listen } from "../../src/bootstrap/app.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import type { RoomTurn } from "../../src/domain/room-turn.js";
import { continuityContext } from "../../src/application/conversation/room-continuity.js";
import { warmRoomSummary } from "../../src/application/conversation/room-actor.js";

function create(t:TestContext) {
  const room = new RoomStore(":memory:",{roomId:"r",name:"车站",createdAt:"2026-11-11",metadataRevision:0,
    directorModelName:null,directorResourceId:null},{version:0,seats:["a","b","c"].map(roleId =>
    ({roleId,name:roleId,present:true,assetId:null})),ready:false,pending:null,presented:null,waitReason:null,used:0});
  t.after(()=>{room.db.close();});
  function add(content:string,patch:Partial<RoomTurn>={}) {
    const turn:RoomTurn = { turnId:randomUUID(), seq:0, revision:1, speakerRoleId:"a", name:"a",kind:"role",channel:"scene",
      trigger:"director", content,segments:[{segmentId:randomUUID(),text:content,kind:"speech"}],assetId:null,
      status:"completed",sealed:true,deliveryPending:false,witnesses:["a","b","c"],createdAt:"2026-11-11",...patch };
    room.insert(turn);
    return turn;
  }
  return {room,add};
}
async function until(check:()=>boolean) {
  for (let i=0;i<800;i++) { if (check()) return; await delay(10); }
  assert.fail("等待群聊结算超时");
}

test("原件同事务投影，脉冲每方向两条、六次互动过期，撤回重算且不可跨见证", t => {
  const {room,add}=create(t);
  const audience=["a","b"];
  const reaction=()=>add("我支持你。",{addressedTo:["b"],witnesses:audience});
  assert.throws(room.db.transaction(()=>{ reaction(); throw Error("rollback"); }));
  assert.equal(room.pulses(audience).length,0);
  reaction(); reaction();
  const apology=add("对不起。",{addressedTo:["b"],witnesses:audience});
  assert.deepEqual(room.pulses(audience).map(p=>p.kind),["道歉","支持"]);
  assert.equal(room.pulses(["c"]).length,0);
  room.invalidate(apology,"2026-11-11");
  room.update({...apology,deleted:true});
  assert.deepEqual(room.pulses(audience).map(p=>p.createdSequence),[2,1]);
  for (let i=0;i<5;i++) add("收到。");
  assert.equal(room.pulses(audience).length,1);
  add("又一声钟响。",{kind:"narrator",speakerRoleId:null});
  assert.equal(room.pulses(audience).length,1);
  add("走吧。");
  assert.equal(room.pulses(audience).length,0);
});

test("物件按本人最后所见折叠，后来的取走不泄露给缺席者，撤回恢复", t => {
  const {room,add}=create(t);
  const action=(text:string,who:string,witnesses:string[])=>add(text,{speakerRoleId:who,witnesses,
    segments:[{text,kind:"narration",segmentId:randomUUID()}]});
  action("我把雨伞放在门口。","a",["a","b","c"]);
  const taken=action("我拿走了雨伞。","b",["a","b"]);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_continuity_index WHERE act_json IS NOT NULL").pluck().get(), 0);
  assert.deepEqual(room.db.prepare("SELECT DISTINCT payload FROM room_continuity_facts").pluck().all(), ["{}"]);
  const now=(ids:string[])=>room.continuity.facts(ids,42).filter(f=>f.domain==="item");
  assert.equal(now(["a"])[0]?.actor,"b");
  assert.match(now(["c"])[0]!.excerpt,/门口/);
  assert.doesNotMatch(JSON.stringify(now(["a","c"])),/拿走/);
  room.invalidate(taken,"2026-11-11"); room.update({...taken,deleted:true});
  assert.equal(now(["a"])[0]?.state,"placed");
});

test("240 棒中桥接 61–160 的改约和物件，不把缺口或私人经历算入检查点", async t => {
  const {room,add}=create(t);
  const ids=["a","b"];
  for(let i=1;i<=240;i++) {
    if (i===93) add("取消周六的旧约。");
    else if (i===98) add("取消保密暗号。",{witnesses:["a"]});
    else if (i===102) add("行李放在车站东门。");
    else add("在路上。");
  }
  const before=room.read();
  const job=room.prepareSummary("a",ids)!;
  assert.equal(room.commitSummary(job,60,"前六十棒"),true);
  assert.equal(room.commitSummary(job,60,"迟到结果"),false);
  assert.deepEqual(room.read(),before);
  const next=room.prepareSummary("a",ids)!;
  assert.equal(next.previous.through,60);
  assert.equal(next.turns[0]!.seq,61);
  const bridge=continuityContext(room,{...room.latest()!,seq:241,witnesses:ids},60,161);
  assert.match(bridge,/取消周六/);
  assert.match(bridge,/东门/);
  assert.doesNotMatch(bridge,/保密暗号/);
  assert.equal(room.summaryFor("a",["a","c"],0).through,0);
  assert.equal(await warmRoomSummary("a",next.previous.summary,next.turns,async()=>""),undefined);
  assert.equal(room.summaryFor("a",ids,0).through,60);
  const changedWitness = next.turns[1]!;
  room.update({...changedWitness,witnesses:["a"]});
  assert.equal(room.summaryCurrent(next),false);
  assert.equal(room.commitSummary(next,20,"见证变更前的结论"),false);
  room.update(changedWitness);
  assert.equal(room.summaryCurrent(next),true);
  const altered = next.turns[2]!;
  room.update({...altered,revision:2,content:"更正"});
  assert.equal(room.commitSummary(next,20,"改版前的结论"),false);
  const retry=room.prepareSummary("a",ids)!;
  room.save({...before,seats:before.seats.map(s=>({...s,stageId:"next"}))});
  assert.equal(room.commitSummary(retry,20,"旧阶段"),false);
  const audience=room.prepareSummary("a",ids)!;
  room.save({...before,audienceEpoch:1});
  assert.equal(room.commitSummary(audience,20,"旧听众"),false);
});

test("用户公开定位传到导演但不附证据、私有席位或整卡，版本冲突不覆盖",async t=>{
  const requests:string[]=[];
  const f=createRoomFixture({async *stream(req){
    if(req.system.includes("你是群聊导演")) requests.push(String(req.messages[0]!.content));
    yield {type:"text_delta",text:'{"yieldToPlayer":true}'};
    yield {type:"completed",stopReason:"stop"};
  }});
  t.after(()=>f.close());
  const rooms=f.app.services.rooms;
  const r=rooms.create("讨论",[f.roleId,f.secondId]);
  const result=rooms.setPublicPosition(r.roomId,randomUUID(),f.roleId,r.version,{publicRole:"领队",publicInterest:"赶车"});
  assert.equal(result.seats[0]!.publicPosition?.publicRole,"领队");
  assert.throws(()=>rooms.setPublicPosition(r.roomId,randomUUID(),f.roleId,r.version,{publicRole:"过时"}),{code:"ROOM_STATE_CHANGED"});
  rooms.submit(r.roomId,randomUUID(),"这件事怎么办？");
  await until(()=>!!requests.length);
  assert.match(requests[0]!,/领队.*赶车/);
  assert.doesNotMatch(requests[0]!,/personaOnly|sourceRefs|privateScene|stageId|subtext|mood|你是晓枫/);
});

test("首答后 B 明确质疑 A，可多回敬一次，每次都等待末段确认，撤回退回敬额度",async t=>{
  let calls=0;
  const f=createRoomFixture({async *stream(req){
    const director=req.system.includes("你是群聊导演");
    const text=director ? JSON.stringify({nextSpeakerRoleId:JSON.parse(String(req.messages[0]!.content)).seats[0].roleId}) :
      ["“我看过车票了。”","“阿澄，你确定吗？”","“我确定。”"][calls++] ?? "“好的。”";
    yield {type:"text_delta",text};
    yield {type:"completed",stopReason:"stop"};
  }});
  const rooms=f.app.services.rooms;
  const r=rooms.create("核实",[f.roleId,f.secondId]),id=r.roomId;
  const store=new RoomStore(join(f.app.config.dataRoot,"rooms",id,"room.sqlite"),r);
  t.after(async()=>{store.db.close(); await f.close();});
  rooms.submit(id,randomUUID(),"请阿澄先答。");
  for (const [index,roleId] of [f.roleId,f.secondId,f.roleId].entries()) {
    await until(()=>rooms.view(id).turns[index+1]?.status==="completed");
    const turn=store.latest()!;
    assert.equal(turn.speakerRoleId,roleId);
    assert.equal(turn.trigger,"director");
    assert.equal(calls,index+1);
    if (index<2) rooms.presented(id,turn.turnId,turn.revision,turn.segments.at(-1)!.segmentId);
  }
  assert.equal(store.read().exchange?.actorUsed,2);
  assert.equal(store.read().exchange?.returnUsed,1);
  assert.equal(store.latest()!.beatFunction,"return");
  assert.equal(store.pulses([f.roleId,f.secondId])[0]?.kind,"质疑");
  rooms.revise(id,randomUUID(),store.latest()!.turnId,1,"retract");
  assert.equal(store.read().exchange?.returnUsed,0);
  assert.equal(store.read().exchange?.actorUsed,2);
});

test("摘要在空闲时才派发，新的前台输入中止预热，迟到结果不可推进游标",async t=>{
  let actors=0,started=0,aborted=0;
  const f=createRoomFixture({async *stream(req){
    let text="“前台收到。”";
    if(req.system.includes("简短摘要")) {
      req.beforeDispatch?.();
      started++;
      await new Promise<void>(resolve=>{
        if(req.signal?.aborted) resolve();
        else req.signal!.addEventListener("abort",()=>resolve(),{once:true});
      });
      aborted++;
      text="过时的总结";
    } else if(req.system.includes("你是群聊导演")) text='{"yieldToPlayer":true}';
    else if(req.turnContext?.includes("本棒发言人")) actors++;
    yield {type:"text_delta",text};
    yield {type:"completed",stopReason:"stop"};
  }});
  const rooms=f.app.services.rooms,ids=[f.roleId,f.secondId];
  const r=rooms.create("留给前台",ids),id=r.roomId;
  const store=new RoomStore(join(f.app.config.dataRoot,"rooms",id,"room.sqlite"),r);
  t.after(async()=>{store.db.close(); await f.close();});
  store.db.transaction(()=>{
    for(let i=0;i<60;i++) store.insert({turnId:randomUUID(),seq:0,revision:1,kind:"user",trigger:"user",
      speakerRoleId:null,name:"玩家",content:"经过第"+i+"站。",segments:[],sealed:true,assetId:null,
      deliveryPending:false,status:"completed",witnesses:ids,createdAt:new Date().toISOString()});
  })();
  rooms.submit(id,randomUUID(),"阿澄，你听见了吗？");
  await until(()=>actors===1);
  assert.equal(started,0);
  await until(()=>started===1);
  rooms.input(id,"keyboard",true);
  rooms.submit(id,randomUUID(),"阿澄，现在呢？");
  await until(()=>actors===2 && aborted===1);
  assert.equal(store.summaryFor(f.roleId,ids,0).through,0);
  assert.equal(started,1);
});

test("公开定位 API 按房间校验码点、版本、幂等性和白名单，清空恢复默认",async t=>{
  const f=createRoomFixture();
  t.after(()=>f.close());
  const rooms=f.app.services.rooms;
  const roleId=f.roleId, room=rooms.create("出行",[roleId]), other=rooms.create("日常",[roleId]);
  const port=await listen(f.app.server,0,"127.0.0.1");
  const url="http://127.0.0.1:"+port+"/v1/rooms/"+room.roomId+"/public-position";
  const send=(body:object)=>fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  const body={roleId,idempotencyKey:randomUUID(),expectedVersion:room.version,publicRole:"船".repeat(48),publicInterest:"🌊".repeat(36)};
  for(const extra of [{publicRole:"船".repeat(49)},{publicInterest:"🌊".repeat(37)},{mood:"不能公开"},{visibleStyle:"[[nd:voice=x]]"}])
    assert.equal((await send({...body,...extra})).status,400);
  assert.equal((await send(body)).status,200);
  assert.equal((await send(body)).status,200);
  const snapshot=rooms.view(room.roomId);
  assert.equal(snapshot.version,room.version+1);
  assert.equal(snapshot.seats[0]?.publicPosition?.publicInterest,body.publicInterest);
  assert.deepEqual(rooms.view(other.roomId).seats[0]?.publicPosition,{});
  assert.equal((await send({...body,idempotencyKey:randomUUID()})).status,409);
  assert.equal((await send({roleId,idempotencyKey:randomUUID(),expectedVersion:snapshot.version})).status,200);
  assert.deepEqual(rooms.view(room.roomId).seats[0]?.publicPosition,{});
});
