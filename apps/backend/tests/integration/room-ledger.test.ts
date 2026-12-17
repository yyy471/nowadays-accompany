import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import type { RoomSeat } from "../../src/domain/room-turn.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {createRoomFixture} from "../fixtures/room-fixture.js";
import {actorScene,namedRoomScene,updateRoomLedger,publicRoomLedger,preparePublicRoomScene} from "../../src/application/conversation/room-ledger.js";

function yesterday(a: RoomSeat, cast: RoomSeat[]) {
  const scene = updateRoomLedger(actorScene(undefined, a, cast), {
    timeAndScene: { location: "车站", fixedAppearance: "木长椅", storyTime: "昨夜", weather: "大雨", lightingAndEnv: "霓虹灯" },
    upsertPresent: [
      { name: a.name, position: "门口", holding: "车票", action: "等车", actionOngoing: true, subtext: "私下的打算" },
      { name: "店员", kind: "npc", position: "柜台", action: "挥手" },
    ],
    roleAttire: { state: "custom", effectiveClothing: "灰风衣" },
    upsertGoals: [{ title: "私下的承诺", progress: "等答复" }],
    characterProfiles: [{ name: "店员", knowledgeBoundary: "私下的观察" }],
    relationshipAndTone: { relationshipDynamics: "私下的印象" },
    spatialRelations: "面对面",
  }, a, cast);
  scene.userLocked.windowRules = ["不许改锁定"];
  return publicRoomLedger(scene);
}

function sceneFixture(t: TestContext) {
  const directors: string[] = [], actors: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      directors.push(String(req.messages.at(-1)?.content));
      yield { type: "text_delta", text: '{"yieldToPlayer":true}' };
    } else {
      actors.push(req.turnContext ?? "");
      const patch = { timeAndScene: { storyTime: "上午", weather: "放晴" },
        upsertPresent: [{ name: "阿澄", position: "新站台", action: "等下一班", actionOngoing: true }] };
      yield { type: "text_delta", text: "走吧。[[nd:scene]]" + JSON.stringify(patch) + "[[/nd:scene]]" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  const { rooms, roles } = f.app.services;
  const ids = [f.roleId, f.secondId];
  for (const roleId of ids) f.app.roleAccess.withStore(roleId, s => s.business.updateWindowSettings({
    roleId, windowId: roles.getRole(roleId).defaultWindowId, dialogueMode: "story", sceneLedgerEnabled: true,
  }));
  const { roomId } = rooms.create("车站", ids);
  const db = new RoomStore(join(f.app.config.dataRoot, "rooms", roomId, "room.sqlite"), rooms.list()[0]!);
  t.after(async () => { db.db.close(); await f.close(); });
  const state = db.read();
  state.ledger = yesterday(state.seats[0]!, state.seats);
  db.save(state);
  async function completed(index: number, revision = 1) {
    for (let i = 0; i < 200; i++) {
      const turn = rooms.view(roomId).turns[index];
      if (turn?.status === "completed" && turn.revision === revision) return turn;
      await delay(15);
    }
    assert.fail("未收到演员回复");
  }
  return { ...f, roomId, rooms, db, directors, actors, completed, old: state.ledger };
}

test("room_explicit_next_day_clears_transient_scene_once", async t => {
  const { rooms, roomId, db, old, app } = sceneFixture(t);
  t.mock.method(app.conversation, "isRunning", () => true);
  const key = randomUUID(), text = "阿澄，【次日清晨】你到哪了？";
  const turn = rooms.submit(roomId, key, text).turns[0]!;
  assert.deepEqual(turn.before?.ledger, old);
  assert.deepEqual(turn.boundary, { sourceTurnId: turn.turnId, sourceRevision: 1, generation: 1, reason: "explicit_later_scene" });
  assert.deepEqual(db.read().boundary, turn.boundary);
  const after = turn.afterLedger!;
  assert.deepEqual(after, db.read().ledger);
  assert.doesNotMatch(JSON.stringify(after), /昨夜|大雨|霓虹灯|门口|等车|柜台|挥手|面对面|actionOngoing/);
  assert.equal(after.timeAndScene.fixedAppearance, "木长椅");
  assert.equal(after.positions[0]?.holding, "车票");
  rooms.submit(roomId, key, text);
  assert.equal(db.read().boundary?.generation, 1);
  rooms.revise(roomId, randomUUID(), turn.turnId, 1, "retract");
  assert.deepEqual(db.read().ledger, old);
  assert.equal(db.read().boundary, undefined);
});

test("room_second_actor_keeps_new_scene_from_first_actor", async t => {
  const { rooms, roomId, secondId, completed, actors } = sceneFixture(t);
  rooms.submit(roomId, randomUUID(), "【第二天】。阿澄，你先说。");
  const a = await completed(1);
  rooms.nominate(roomId, randomUUID(), secondId, a.turnId, a.revision);
  rooms.presented(roomId, a.turnId, a.revision, a.segments.at(-1)!.segmentId);
  const b = await completed(2);
  assert.equal(b.before?.boundary?.generation, 1);
  assert.deepEqual(b.before?.ledger, a.afterLedger);
  assert.match(actors[1]!, /新站台/);
  assert.match(actors[1]!, /放晴/);
  assert.match(actors[1]!, /等下一班/);
  assert.doesNotMatch(actors[1]!, /私下的/);
});

test("room_director_reads_post_boundary_ledger", async t => {
  const { rooms, roomId, directors } = sceneFixture(t);
  rooms.submit(roomId, randomUUID(), "【翌日】大家都在吗？");
  for (let i = 0; i < 100 && !directors.length; i++) await delay(10);
  assert.match(directors[0]!, /木长椅/);
  assert.doesNotMatch(directors[0]!, /昨夜|大雨|霓虹灯|等车|面对面|私下的/);
});

test("room_future_appointment_is_not_time_jump", t => {
  const { rooms, roomId, db, old, app } = sceneFixture(t);
  t.mock.method(app.conversation, "isRunning", () => true);
  for (const text of ["明天见。", "假设明天放晴。", "明天要不要去？", "次日，你要不要来？", "他说：“第二天，雨停了。”"]) {
    rooms.submit(roomId, randomUUID(), text);
    assert.deepEqual(db.read().ledger, old);
    assert.equal(db.read().boundary, undefined);
  }
});

test("room_real_midnight_does_not_advance_story", t => {
  let now = new Date("2026-12-16T15:59:59Z");
  const f = createFixtureWithModel({ async *stream() { throw new Error("UNEXPECTED_CHAT"); } }, { now: () => now });
  t.mock.method(f.app.conversation, "isRunning", () => true);
  const { rooms } = f.app.services;
  const { roomId } = rooms.create("夜车", [f.roleId]);
  const db = new RoomStore(join(f.app.config.dataRoot, "rooms", roomId, "room.sqlite"), rooms.list()[0]!);
  t.after(async () => { db.db.close(); await f.close(); });
  const state = db.read();
  state.ledger = yesterday(state.seats[0]!, state.seats);
  db.save(state);
  rooms.submit(roomId, randomUUID(), "还在吗？");
  now = new Date("2026-12-16T16:00:01Z");
  rooms.submit(roomId, randomUUID(), "还在。");
  assert.deepEqual(db.read().ledger, state.ledger);
  assert.equal(db.read().boundary, undefined);
});

test("room_regeneration_uses_original_boundary_snapshot", async t => {
  const { rooms, roomId, db, completed, actors } = sceneFixture(t);
  rooms.submit(roomId, randomUUID(), "【次日】。阿澄，你先说。");
  const first = await completed(1);
  assert.equal(first.before?.boundary?.generation, 1);
  assert.equal(first.afterLedger?.timeAndScene.weather, "放晴");
  rooms.revise(roomId, randomUUID(), first.turnId, 1, "regenerate");
  const redo = await completed(1, 2);
  assert.deepEqual(redo.before, first.before);
  assert.deepEqual(db.read().boundary, first.before?.boundary);
  assert.doesNotMatch(actors[1]!, /放晴|昨夜|等车/);
  rooms.revise(roomId, randomUUID(), first.turnId, 2, "retract");
  assert.deepEqual(db.read().ledger, first.before?.ledger);
  assert.deepEqual(db.read().boundary, first.before?.boundary);
});

test("room_boundary_preserves_private_goals_and_attire", t => {
  const { db, old } = sceneFixture(t);
  const { seats } = db.read();
  const before = structuredClone(old);
  const next = preparePublicRoomScene(old, seats, true);
  const actor = actorScene(next, seats[0], seats);
  assert.deepEqual(old, before);
  assert.equal(actor.goals[0]?.title, "私下的承诺");
  assert.equal(actor.roleAttire?.effectiveClothing, "灰风衣");
  assert.equal(actor.characterProfiles[0]?.knowledgeBoundary, "私下的观察");
  assert.deepEqual(actor.userLocked, old.userLocked);
  assert.equal(actor.timeAndScene.location, "车站");
});

test("room_boundary_does_not_expose_private_scene", t => {
  const { rooms, roomId, db, app } = sceneFixture(t);
  t.mock.method(app.conversation, "isRunning", () => true);
  rooms.submit(roomId, randomUUID(), "【次日】阿澄，你来。");
  const { seats, ledger } = db.read();
  assert.match(JSON.stringify(seats[0]), /私下的/);
  assert.doesNotMatch(JSON.stringify([rooms.view(roomId), actorScene(ledger, seats[1], seats)]), /私下的|灰风衣/);
});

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
