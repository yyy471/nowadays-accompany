import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {createRoomFixture} from "../fixtures/room-fixture.js";
import {actorScene,namedRoomScene,updateRoomLedger,publicRoomLedger} from "../../src/application/conversation/room-ledger.js";

test("同名演员按角色编号更新位置，每人只读自己的潜台词",()=>{
  const a={roleId:"a",name:"阿蓝"},b={roleId:"b",name:"阿蓝"},cast=[a,b];
  const left=updateRoomLedger(actorScene(undefined,a,cast),{upsertPresent:[{name:a.name,position:"左侧",subtext:"私人甲"}]},a,cast);
  const right=updateRoomLedger(actorScene(publicRoomLedger(left),b,cast),{upsertPresent:[{name:b.name,position:"右侧",subtext:"私人乙"},{name:"role:a",action:"挥手",subtext:"越权"}]},b,cast);
  const publicState=publicRoomLedger(right);
  assert.deepEqual(publicState.positions.map(p=>[p.name,p.position]),[["role:a","左侧"],["role:b","右侧"]]);
  assert.equal(publicState.positions[0]?.action,"");
  assert.doesNotMatch(JSON.stringify(publicState),/私人|越权/);
  assert.deepEqual(actorScene(publicState,a,cast).present.map(p=>p.subtext),["私人甲",""]);
  assert.deepEqual(actorScene(publicState,b,cast).present.map(p=>p.subtext),["","私人乙"]);
});

test("个人记事跨棒归本人，公开位置按姓名展示，拒绝越权补写同伴或玩家", () => {
  const a = { roleId: "a", name: "小鱼" }, b = { roleId: "b", name: "小满" }, cast = [a, b];
  const first = updateRoomLedger(actorScene(undefined, a, cast), {
    upsertPresent: [
      { name: "小鱼", position: "门口", action: "刚敲门", holding: "钥匙", subtext: "私人打算", mood: "私人情绪" },
      { name: "用户", kind: "protagonist", position: "桌前", action: "越权点头", mood: "越权情绪" },
    ],
    upsertGoals: [{ title: "私人约定", progress: "尚待答复" }],
    spatialRelations: "两人并肩站着",
    relationshipAndTone: { relationshipDynamics: "私人看法" },
    characterProfiles: [{ name: "店员", knowledgeBoundary: "私人观察" }],
    appendNotes: ["私人便签"],
  }, a, cast);
  const publicState = publicRoomLedger(first);
  assert.doesNotMatch(JSON.stringify(publicState), /私人|越权/);
  const next = actorScene(publicState, b, cast);
  assert.doesNotMatch(JSON.stringify(next), /私人|刚敲门/);
  assert.deepEqual(namedRoomScene(next, cast).present.map(p => [p.name,p.position,p.holding]),
    [["小鱼","门口","钥匙"],["玩家","桌前",""]]);
  const other = updateRoomLedger(next, {
    upsertPresent: [
      { name: "小鱼", position: "越权改位置" }, { name: "npc:小鱼", mood: "越权改情绪" },
      { name: "role:a", action: "越权改动作" }, { name: "玩家", holding: "书" },
    ],
    appendNotes: ["小满自己的事"],
  }, b, cast);
  const mine = actorScene(publicRoomLedger(other), a, cast);
  assert.doesNotMatch(JSON.stringify(mine), /越权|小满自己的事/);
  assert.equal(mine.present.length, 2);
  assert.equal(mine.present[0]?.subtext, "私人打算");
  assert.equal(mine.present[0]?.mood, "私人情绪");
  assert.equal(mine.present[1]?.holding, "书");
  assert.equal(mine.goals[0]?.progress, "尚待答复");
  assert.equal(mine.characterProfiles[0]?.knowledgeBoundary, "私人观察");
  assert.equal(mine.relationshipAndTone.relationshipDynamics, "私人看法");
  assert.deepEqual(mine.notes, ["私人便签"]);
  const limited = updateRoomLedger(mine, {
    upsertGoals: [{ title: "私人约定", progress: "收到答复" }], appendNotes: ["禁止记录"],
  }, a, cast, { allowedBuiltinGroups: new Set(["goals"]) });
  assert.equal(limited.goals[0]?.progress, "收到答复");
  assert.deepEqual(limited.notes, ["私人便签"]);
  const left = actorScene(publicState, b, [b]);
  assert.equal(left.spatialRelations, "");
  const returned = actorScene(publicRoomLedger(left), a, cast).present.find(p => p.name === "role:a");
  assert.equal(returned?.subtext, "私人打算");
  assert.equal(returned?.mood, "私人情绪");
  assert.equal(returned?.position, "");
});

test("群聊同一棒分两段完成和新增目标，下一棒仍能读到本次结果", async () => {
  const prompts: string[] = [];
  const handover = "她把第一份文件交付到柜台。";
  const goals = Array.from({ length: 20 }, (_, i) => ({
    title: `私事${i + 1}`, status: i === 4 ? "completed" : "active",
  }));
  const patches = [
    [{ goals }],
    [{ upsertGoals: [
      { title: "私事1", status: "completed", progress: "第一份文件已交付", step: "done", basis: handover },
      { title: "私事2", status: "completed", progress: "已交付" },
    ] }, { upsertGoals: [{ title: "私事21" }] }],
  ];
  const f = createRoomFixture({ async *stream(req) {
    const current = patches[prompts.length] ?? [];
    prompts.push(req.turnContext ?? "");
    yield { type: "text_delta", text: prompts.length === 2 ? `*${handover}*“好。”` : "“好。”" };
    for (const patch of current) yield { type: "text_delta", text: `[[nd:scene]]${JSON.stringify(patch)}[[/nd:scene]]` };
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const rooms = f.app.services.rooms;
    const { defaultWindowId } = f.app.services.roles.getRole(f.roleId);
    f.app.roleAccess.withStore(f.roleId, s => s.business.updateWindowSettings({
      roleId: f.roleId, windowId: defaultWindowId, dialogueMode: "story", sceneLedgerEnabled: true,
    }));
    const id = rooms.create("大厅", [f.roleId, f.secondId]).roomId;
    rooms.presence(id, randomUUID(), f.secondId, false);
    for (const [index, text] of ["开始。", "继续。", "接着说。"].entries()) {
      rooms.submit(id, randomUUID(), text);
      const response = () => rooms.view(id).turns[2 * index + 1];
      for (let i = 0; i < 300 && response()?.status !== "completed"; i++) await delay(10);
      assert.equal(response()?.status, "completed");
    }
    assert.match(prompts[1]!, /私事5（已完成）/u);
    assert.match(prompts[2]!, /私事1（已完成，已做，据本人第\d+条：第一份文件已交付）.*私事2（进行中）.*私事21（进行中）/u);
    assert.doesNotMatch(prompts[2]!, /私事5（/u);
    assert.doesNotMatch(JSON.stringify(rooms.view(id)), /私事/u);
  } finally { await f.close(); }
});

test("配角明确离场同时清掉持续动作，私有档案不增添公开人物，其他席位再见时能接上", () => {
  const a = { roleId: "a", name: "小鱼" }, b = { roleId: "b", name: "小满" }, cast = [a, b];
  const start = updateRoomLedger(actorScene(undefined, a, cast), {
    upsertPresent: [{ name: "店员", kind: "npc", action: "看报", actionOngoing: true }],
    characterProfiles: [{ name: "店员", status: "present", knowledgeBoundary: "小鱼自己的观察" }],
    spatialRelations: "店员站在小鱼左手边",
  }, a, cast);
  assert.equal(publicRoomLedger(start).positions[0]?.name, "npc:店员");
  const visible = actorScene(publicRoomLedger(start), b, cast);
  assert.equal(visible.present[0]?.action, "看报");
  const left = updateRoomLedger(visible, { characterProfiles: [
    { name: "店员", status: "offscreen", offscreenLocation: "小满推测的去处" },
    { name: "老板", status: "present", knowledgeBoundary: "私人猜测" },
  ] }, b, cast);
  assert.equal(left.present.length, 0);
  assert.equal(left.spatialRelations, "");
  assert.doesNotMatch(JSON.stringify(publicRoomLedger(left)), /推测|老板|看报|私人/);
  const returned = actorScene(publicRoomLedger(left), a, cast);
  assert.equal(returned.characterProfiles[0]?.status, "offscreen");
  assert.doesNotMatch(JSON.stringify(returned), /小满推测/);
  const back = updateRoomLedger(returned, { upsertPresent: [{ name: "店员", position: "门口" }] }, a, cast);
  assert.equal(back.characterProfiles[0]?.status, "present");
  const seenAgain = actorScene(publicRoomLedger(back), b, cast);
  assert.equal(seenAgain.characterProfiles[0]?.status, "present");
  assert.equal(seenAgain.present.length, 1);
  assert.equal(seenAgain.present[0]?.action, "");
  assert.doesNotMatch(JSON.stringify(seenAgain), /小鱼自己的观察/);
});

test("经房间节点图提交公开场景，交棒隔离潜台词，撤回恢复棒前快照",async()=>{
  const requests:string[]=[];
  let ids:string[]=[];
  const f=createRoomFixture({async *stream(req){
    const i=requests.length;
    requests.push(JSON.stringify([req.system,req.turnContext,req.messages]));
    const patch={...(i===0 ? {timeAndScene:{location:"蓝色站台"}} : {}),
      upsertPresent:[{name:ids[i],position:"售票口",subtext:i===0?"手里藏着邀请函":"正打算改签"}]};
    if(i===1) yield {type:"text_delta",text:"[[nd:place=绿色站台;area=南侧;category=outdoor]]"};
    yield {type:"text_delta",text:"到了。[[nd:scene]]"+JSON.stringify(patch)+"[[/nd:scene]]"};
    if(i===1) yield {type:"text_delta",text:"[[nd:place=没有后续正文的地点]]"};
    yield {type:"completed",stopReason:"stop"};
  }});
  try{
    ids=[f.roleId,f.secondId];
    for(const roleId of ids){
      const {defaultWindowId}=f.app.services.roles.getRole(roleId);
      f.app.roleAccess.withStore(roleId,s=>s.business.updateWindowSettings({roleId,windowId:defaultWindowId,dialogueMode:"story",sceneLedgerEnabled:true}));
    }
    const rooms=f.app.services.rooms,id=rooms.create("站台",ids).roomId;
    const completed=async(index:number)=>{
      for(let i=0;i<200;i++){
        const t=rooms.view(id).turns[index];
        if(t?.status==="completed")return t;
        await delay(15);
      }
      assert.fail("场景棒未完成");
    };
    rooms.nominate(id,randomUUID(),f.roleId,null,null);
    const a=await completed(0);
    assert.equal(a.content,"到了。");
    assert.equal(a.afterLedger?.timeAndScene.location,"蓝色站台");
    rooms.nominate(id,randomUUID(),f.secondId,a.turnId,a.revision);
    rooms.presented(id,a.turnId,a.revision,a.segments.at(-1)!.segmentId);
    const b=await completed(1);
    assert.equal(b.afterLedger?.timeAndScene.location,"绿色站台");
    assert.equal(b.afterLedger?.timeAndScene.subLocation,"南侧");
    assert.equal(b.segments.at(-1)?.background?.location,"绿色站台");
    assert.equal(b.afterLedger?.positions.find(p=>p.name==="role:"+f.secondId)?.position,"售票口");
    assert.match(requests[1]!,/蓝色站台/);
    assert.doesNotMatch(requests[1]!,/手里藏着邀请函/);
    assert.doesNotMatch(JSON.stringify(rooms.view(id)),/手里藏着邀请函|正打算改签/);
    rooms.revise(id,randomUUID(),b.turnId,b.revision,"retract");
    assert.deepEqual(rooms.view(id).ledger,a.afterLedger);
  }finally{await f.close();}
});
