import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { roomEnvironmentAnchor } from "../../src/domain/room-environment-anchor.js";
import { roomEnvironmentBook, roomTurnWorldbook } from "../../src/application/conversation/room-worldbook.js";
import { publicRoomLedger } from "../../src/application/conversation/room-ledger.js";
import { MobileRoomGrants } from "../../src/application/mobile/mobile-room-grants.js";
import { defaultStageCardDialoguePresetConfig } from "../../src/domain/dialogue-preset.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";
import type { AudienceView, MobileRoomScope } from "../../src/domain/room-turn.js";
import type { Worldbook } from "../../src/domain/worldbook.js";
import { FakeSceneImageGenerator } from "../../src/scene/fake-generator.js";
import { deferred } from "../fixtures/conversation-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

async function until(done: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (done()) return;
    await delay(20);
  }
  assert.fail("ROOM_TEST_TIMEOUT");
}

function scene(holding = "") {
  const ledger = publicRoomLedger(createEmptyWindowSceneState("story"));
  Object.assign(ledger.timeAndScene, { location: "书店", subLocation: "南厅", storyTime: "周三下午", weather: "雨",
    lightingAndEnv: "斜照的暖光" });
  if (holding) ledger.spatialRelations = "背靠同伴";
  return ledger;
}

function images(t: TestContext) {
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const prompts: string[] = [], directors: string[] = [], actors: string[] = [];
  const fake = new FakeSceneImageGenerator();
  let chosen = "";
  const f = createRoomFixture({ async *stream(request) {
    const director = request.system.includes("你是群聊导演");
    (director ? directors : actors).push(JSON.stringify(request));
    yield { type: "text_delta", text: director ? JSON.stringify({ nextSpeakerRoleId: chosen, addressedTo: ["player"] }) :
      '*晓枫走到窗前。*“我听见了。”' };
    yield { type: "completed", stopReason: "stop" };
  } }, true, { async generate(input) {
    prompts.push(input.prompt);
    const gate = deferred<void>();
    gates.push(gate);
    await gate.promise;
    const { signal, ...request } = input;
    return fake.generate(request);
  } });
  t.after(async () => { gates.forEach(g => g.resolve()); await f.close(); });
  chosen = f.secondId;
  const { rooms, roles } = f.app.services;
  const pub: Worldbook["entries"][number] = { id: "known", title: "书店", enabled: true, visibility: "known",
    keywords: ["书店", "KEYWORD_LIST_71"], content: "入口有蓝色拱门。秘密暗号为 803。", place: { category: "indoor" } };
  const book: Worldbook = { id: "site", name: "仅选中此书", enabled: true, entries: [
    pub, { ...pub, id: "author", visibility: "author_only", content: "紫色隐私墙" },
    { ...pub, id: "closed", enabled: false, content: "黑色废弃窗" },
    { ...pub, id: "phone", channels: ["phone"], content: "手机专用窗" },
    { ...pub, id: "blocked", activation: { requireAll: ["海边"] }, content: "条件不符的墙" },
  ] };
  roles.putWorldbooks(f.roleId, 0, [book, { ...book, id: "personal", entries: [{ ...pub, content: "未共享的地下室木门" }] }]);
  roles.putWorldbooks(chosen, 0, [{ ...book, id: "own", entries: [{ ...pub, title: "书商", id: "actor",
    place: undefined, content: "本席个人可知_42" }] }]);
  const ref = { roleId: f.roleId, bookId: book.id, revision: 1 };
  const { roomId: id } = rooms.create("书店", [f.roleId, chosen], null, "isolated", { sharedWorldbook: ref });
  const store = rooms.mobileStore(id);
  store.save({ ...store.read(), ledger: scene() });
  async function speak() {
    rooms.submit(id, randomUUID(), "大家在书店里看到了什么？", "scene");
    await until(() => store.latest()?.kind === "role" && store.latest()?.status === "completed");
    const turn = store.latest()!;
    return () => rooms.generateScene(id, turn.turnId, turn.revision, "background");
  }
  const job = () => store.db.prepare("SELECT status,input_hash hash FROM room_image_jobs ORDER BY rowid DESC LIMIT 1")
    .get() as { status: string; hash: string };
  return { ...f, rooms, id, store, roles, ref, book, speak, job, gates, prompts, directors, actors };
}

test("钟楼个人渲染不污染公共分类，共享地点只结算一次并占用全棒联想额度", t => {
  const f = createRoomFixture();
  t.after(()=>f.close());
  const access = f.app.roleAccess, owner=f.roleId, guest=f.secondId;
  const site:Worldbook["entries"][number] = {id:"tower",title:"钟楼",keywords:["天文台"],enabled:true,
    visibility:"known",content:"钟楼有金色尖顶。",place:{category:"cafe"},aliases:["金钟"],semanticPolicy:"aliases",
    activation:{cooldownTurns:2}};
  const personal = {...site,id:"other",title:"河畔",content:"第二条联想",place:undefined,activation:undefined};
  f.app.services.roles.putWorldbooks(owner,0,[{id:"book",name:"地点",enabled:true,entries:[site]}]);
  f.app.services.roles.putWorldbooks(guest,0,[{id:"mine",name:"个人",enabled:true,entries:[personal]}]);
  const ref = {roleId:owner,bookId:"book",revision:1};
  const actor = (roleId:string,sharedWorldbook:typeof ref|null,env?:ReturnType<typeof roomEnvironmentAnchor>) =>
    access.withStore(roleId,({business})=>roomTurnWorldbook(business.db,{access,roleId,roomId:"r",turnId:randomUUID(),
      turnSeq:env?.usage?.turn ?? 1,executionId:randomUUID(),channel:"scene",sharedWorldbook,
      sharedPlace:env?.activation,sources:[{text:sharedWorldbook ? "金钟" : "无触发"}]}));
  const own = actor(owner,null);
  assert.equal(own.automatic.length,0);
  const background = own.resolveBackground({location:"钟楼",subLocation:"",category:"neutral"});
  assert.equal(background.category,"cafe");
  const ledger = publicRoomLedger(createEmptyWindowSceneState("story"));
  ledger.timeAndScene.location="钟楼";
  const input = {zoneId:"z",zoneLabel:"现场",sceneGeneration:0,audienceEpoch:1,ledger,background,speech:"金钟"};
  assert.equal(roomEnvironmentAnchor(input).anchor.backgroundCategory,"neutral");
  const shared = {ref,book:roomEnvironmentBook(access,ref)!};
  const first = roomEnvironmentAnchor({...input,shared});
  assert.equal(first.anchor.backgroundCategory,"cafe");
  assert.equal(first.activation?.association,true);
  assert.equal(actor(guest,ref,first).automatic.length,0);
  const second = roomEnvironmentAnchor({...input,shared,prior:first.usage});
  assert.equal(second.anchor.backgroundCategory,"neutral");
  assert.equal(second.activation,undefined);
  for (const id of [owner,guest]) {
    const plan = actor(id,ref,second);
    assert.doesNotMatch(JSON.stringify([plan.automatic,plan.access.snapshot]),/金色尖顶/u);
    assert.equal(plan.resolveBackground({location:"钟楼",subLocation:""}).category,"neutral");
    assert.equal(plan.automatic.filter(m=>m.association).length,id===guest ? 1 : 0);
  }
  // 环境已生成、演员尚未接棒时变更授权，不能沿用原来的分类或重新分配联想额度。
  f.app.services.roles.putWorldbooks(owner, 1, []);
  const stale = actor(guest, ref, first);
  assert.equal(stale.access.isCurrent(), false);
  assert.equal(stale.automatic.length, 0);
  assert.equal(stale.resolveBackground({ location: "钟楼", subLocation: "" }).category, "neutral");
});

test("首抵达地点生图复用同棒冻结结果，个人联想已耗额度不重复触发且冷却持久生效", async t => {
  for (const withPersonal of [true, false]) {
    const prompts: string[] = [];
    const fake = new FakeSceneImageGenerator();
    let replyIndex = 0;
    const f = createRoomFixture({ async *stream(request) {
      if (request.system.includes("你是群聊导演")) {
        yield { type: "text_delta", text: JSON.stringify({ nextSpeakerRoleId: f.secondId, addressedTo: ["player"] }) };
      } else {
        replyIndex++;
        yield { type: "text_delta", text: replyIndex === 1
          ? '*晓枫推开门走进钟楼。*“到了。”[[nd:scene]]{"timeAndScene":{"location":"钟楼"}}[[/nd:scene]]'
          : '*晓枫抬头看了眼屋顶。*“就在这里。”' };
      }
      yield { type: "completed", stopReason: "stop" };
    } }, true, { async generate(input) {
      prompts.push(input.prompt);
      const { signal, ...request } = input;
      return fake.generate(request);
    } });
    t.after(() => f.close());
    const { rooms, roles } = f.app.services;
    const owner = f.roleId, guest = f.secondId;
    const storyPreset = defaultStageCardDialoguePresetConfig();
    roles.saveRoleDialoguePreset(guest, {
      builtinGroups: storyPreset.builtinGroups,
    });
    const sharedEntry: Worldbook["entries"][number] = {
      id: "tower", title: "钟楼", keywords: ["天文台"], enabled: true, visibility: "known",
      content: "钟楼有金色尖顶。", place: { category: "cafe" }, aliases: ["金钟"], semanticPolicy: "aliases",
      activation: { cooldownTurns: 2 },
    };
    roles.putWorldbooks(owner, 0, [{ id: "book", name: "共享地点", enabled: true, entries: [sharedEntry] }]);
    if (withPersonal) {
      roles.putWorldbooks(guest, 0, [{ id: "mine", name: "个人联想", enabled: true, entries: [
        { ...sharedEntry, id: "own-bell", title: "旧钟记忆", content: "个人金钟回忆", place: undefined, activation: undefined },
      ] }]);
    }
    const ref = { roleId: owner, bookId: "book", revision: 1 };
    const { roomId: id } = rooms.create("空场", [owner, guest], null, "isolated", { dialogueMode: "story", sharedWorldbook: ref });
    const store = rooms.mobileStore(id);
    // 第 1 棒：初始地点为空，演员回复中首次抵达钟楼。
    rooms.submit(id, randomUUID(), "听见金钟响了吗？", "scene");
    await until(() => store.latest()?.kind === "role" && store.latest()?.status === "completed");
    const firstTurn = store.latest()!;
    assert.equal(firstTurn.afterLedger?.timeAndScene.location, "钟楼");
    await rooms.generateScene(id, firstTurn.turnId, firstTurn.revision, "background");
    assert.match(prompts[0]!, /当前地点：钟楼/u);
    if (withPersonal) {
      // 个人联想已占本棒额度，同棒生图不得再次命中共享地点联想。
      assert.doesNotMatch(prompts[0]!, /金色尖顶/u);
      assert.equal(firstTurn.environmentUsage?.activatedEntryId, null);
      assert.equal(firstTurn.environmentUsage?.associationUsed, true);
    } else {
      // 无个人联想时首次抵达可激活一次并持久化冷却，下一棒遵守 2 轮冷却不再命中。
      assert.match(prompts[0]!, /金色尖顶/u);
      assert.equal(firstTurn.environmentUsage?.activatedEntryId, "tower");
      assert.equal(firstTurn.environmentUsage?.states.length, 1);
      rooms.submit(id, randomUUID(), "金钟还在响。", "scene");
      await until(() => store.latest()?.seq === firstTurn.seq + 2 && store.latest()?.status === "completed");
      const secondTurn = store.latest()!;
      assert.equal(secondTurn.environmentUsage?.activatedEntryId, null);
      await rooms.generateScene(id, secondTurn.turnId, secondTurn.revision, "background");
      assert.doesNotMatch(prompts[1]!, /金色尖顶/u);
    }
  }
});

test("导演、演员、背景图共用获准地点，个人书只到本席，同文新修订须重新选择且改变哈希", async t => {
  const { directors, actors, prompts, speak, gates, job, rooms, id, ref, roles, book, store } = images(t);
  const draw = await speak();
  assert.match(directors.join(""), /蓝色拱门/u);
  assert.match(actors.join(""), /本区公共环境.*蓝色拱门/u);
  assert.match(actors.join(""), /本席个人可知_42/u);
  assert.equal(store.environmentUsageBefore()?.turn, 1);
  const one = draw();
  await until(() => gates.length === 1);
  assert.match(prompts[0]!, /背景层禁止出现人物.*\n当前地点：书店\n当前区域：现场 · 南厅/u);
  for (const word of ["蓝色拱门", "周三下午", "斜照的暖光", "天气：雨", "走到窗前"]) assert.ok(prompts[0]!.includes(word));
  assert.doesNotMatch([...directors, ...prompts].join(""), /KEYWORD_LIST_71|本席个人可知|紫色隐私墙|黑色废弃窗|手机专用窗|条件不符|未共享的地下室|秘密暗号|visibility|sourceRefs|imageId/u);
  assert.doesNotMatch(prompts[0]!, /我听见了/u);
  gates[0]!.resolve();
  await one;
  const hash = job().hash;
  assert.equal(job().status, "succeeded");
  roles.putWorldbooks(ref.roleId, 1, [book]);
  assert.ok(rooms.view(id).sharedWorldbook?.stale);
  rooms.setWorldbook(id, { ...ref, revision: 2 }, store.read().version);
  const two = draw();
  await until(() => gates.length === 2);
  gates[1]!.resolve();
  await two;
  assert.equal(prompts[1], prompts[0]);
  assert.notEqual(job().hash, hash);
  assert.equal(store.latest()?.scene?.inputHash, job().hash);
});

test("图片派发前共享书失效不请求模型，结果提交前换区或更换素材配置均丢弃", async t => {
  const { speak, roles, book, ref, gates, rooms, id, job, store, app } = images(t);
  const draw = await speak();
  const queued = draw();
  roles.putWorldbooks(ref.roleId, 1, [book]);
  await queued;
  assert.equal(gates.length, 0);
  assert.equal(job().status, "discarded");
  assert.equal(store.latest()?.scene, undefined);
  const generating = draw();
  await until(() => gates.length === 1);
  const settings = app.services.sceneImageSettings, actor = store.latest()!.speakerRoleId!;
  settings.save(actor, { ...settings.get(actor).settings!, modelPath: "changed.safetensors" });
  gates[0]!.resolve();
  await generating;
  assert.equal(job().status, "discarded");
  const moving = draw();
  await until(() => gates.length === 2);
  rooms.move(id, randomUUID(), store.read().version, { members: ["player", actor], destination: { name: "街口" } });
  gates[1]!.resolve();
  await moving;
  assert.equal(job().status, "discarded");
  assert.equal(store.db.prepare("SELECT count(*) FROM room_scene_images").pluck().get(), 0);
});

function carrying(t: TestContext, f = createRoomFixture()) {
  t.after(() => f.close());
  const { rooms } = f.app.services, a = f.roleId, b = f.secondId;
  const { roomId: id } = rooms.create("车站", [a, b]);
  const store = rooms.mobileStore(id), state = store.read();
  const ledger = scene("背包");
  ledger.positions.push({ name: "role:" + a, kind: "role", position: "旧座位", holding: "背包", action: "等人",
    actionOngoing: true, appearanceDelta: "", mood: "" });
  state.seats[0]!.mood = "放心";
  store.save({ ...state, ledger });
  const toggle = (present: boolean, channel: "scene" | "phone" = "scene") => rooms.presence(id, randomUUID(), a, present, channel);
  const own = () => store.read().ledger?.positions.find(p => p.name === "role:" + a);
  return { ...f, rooms, a, b, id, store, own, toggle };
}

test("退手机不离席，短暂回场只延续持物，隔日换幕不自动恢复", t => {
  const { toggle, own, store, a } = carrying(t);
  const original = own();
  toggle(false, "phone");
  assert.deepEqual(own(), original);
  assert.equal(store.read().reentry, undefined);
  toggle(false);
  assert.equal(own(), undefined);
  assert.equal(store.read().ledger?.spatialRelations, "");
  assert.doesNotMatch(JSON.stringify(store.read().reentry), /等人|背靠|旧座位|positions|privateScene/);
  toggle(true);
  assert.equal(own()?.holding, "背包");
  assert.equal(own()?.position, "");
  assert.equal(own()?.action, "");
  assert.equal(store.read().seats[0]?.mood, "放心");
  toggle(false);
  const state = store.read();
  state.ledger!.timeAndScene.storyTime = "四天后";
  store.save(state);
  toggle(true);
  assert.equal(own(), undefined);
  assert.deepEqual(store.read().reentry?.[a]?.lastCarryRefs, ["背包"]);
  assert.equal(store.read().reentry?.[a]?.departureEpoch, 2);
});

test("放下后离席，别人取走的经过不传给回场者，历史只保留最后共同所见", async t => {
  const prompts: string[] = [];
  const f = createRoomFixture({ async *stream(request) {
    prompts.push(JSON.stringify(request));
    const text = ['*阿澄把背包放在桌上。*“等我。”', '*晓枫拿走了背包，藏进橙色储物箱。*“走吧。”', '“我回来了。”'][prompts.length - 1]!;
    yield { type: "text_delta", text };
    yield { type: "completed", stopReason: "stop" };
  } });
  const { store, rooms, id, toggle, own, a, b } = carrying(t, f);
  async function say(text: string, actor: string) {
    const seq = store.latest()?.seq ?? 0;
    rooms.submit(id, randomUUID(), text);
    await until(() => store.latest()?.seq === seq + 2 && store.latest()?.status === "completed");
    assert.equal(store.latest()?.speakerRoleId, actor);
  }
  await say("阿澄，你先说。", a);
  assert.ok(!own()?.holding);
  toggle(false);
  await say("晓枫，你来说。", b);
  toggle(true);
  assert.ok(!own()?.holding);
  await say("阿澄，回来了吗？", a);
  assert.doesNotMatch(prompts.at(-1)!, /橙色储物箱|晓枫拿走/u);
  assert.match(prompts.at(-1)!, /放在桌上/u);
  assert.ok(!own()?.holding);
});

test("甲带背包离席后乙获密封袋，甲回场由玩家先发言不提前耗尽持物凭据且持续隔离乙动作", async t => {
  const prompts: string[] = [];
  const f = createRoomFixture({ async *stream(request) {
    prompts.push(JSON.stringify(request));
    const text = [
      '*阿澄拎起背包。*“我先出去一趟。”[[nd:scene]]{"upsertPresent":[{"name":"阿澄","holding":"背包"}]}[[/nd:scene]]',
      '*晓枫拿起密封袋藏好。*“收好了。”[[nd:scene]]{"upsertPresent":[{"name":"晓枫","holding":"密封袋","action":"藏起密封袋"}]}[[/nd:scene]]',
      '*阿澄点点头。*“嗯，刚回来。”',
    ][prompts.length - 1]!;
    yield { type: "text_delta", text };
    yield { type: "completed", stopReason: "stop" };
  } });
  const { store, rooms, id, toggle, own, a, b } = carrying(t, f);
  async function say(text: string, actor: string) {
    const seq = store.latest()?.seq ?? 0;
    rooms.submit(id, randomUUID(), text);
    await until(() => store.latest()?.seq === seq + 2 && store.latest()?.status === "completed");
    assert.equal(store.latest()?.speakerRoleId, actor);
  }
  await say("阿澄，先把包拎好。", a);
  assert.equal(own()?.holding, "背包");
  toggle(false);
  await say("晓枫，把东西收起来。", b);
  toggle(true);
  assert.equal(own()?.holding, "背包");
  assert.equal(store.read().reentry?.[a]?.returnEpoch, 1);
  // 玩家先对回场者说话，再由甲接话：甲保留合法背包，乙缺席期间的密封袋与动作保持隔离，凭据在首次演员投影后消耗。
  await say("阿澄，你回来啦？", a);
  const replyPrompt = prompts.at(-1)!;
  assert.match(replyPrompt, /背包/u);
  assert.doesNotMatch(replyPrompt, /密封袋|藏起密封袋/u);
  assert.equal(own()?.holding, "背包");
  assert.equal(store.read().reentry?.[a]?.returnEpoch, undefined);
  assert.equal(store.read().reentry?.[a]?.confidence, "last_known");
});

test("回场后玩家先发换幕或换地，未消费持物凭据立即失效且新幕场记不残留旧背包", async t => {
  for (const sceneJump of ["【场景：四天后】", "【场景：周三晚上，码头】"]) {
    let step = 0;
    const f = createRoomFixture({ async *stream(request) {
      if (request.system.includes("你是群聊导演")) {
        yield { type: "text_delta", text: JSON.stringify({ yieldToPlayer: true }) };
      } else {
        const text = [
          '*阿澄拎起背包。*“我先出去一趟。”[[nd:scene]]{"upsertPresent":[{"name":"阿澄","holding":"背包"}]}[[/nd:scene]]',
          '*晓枫拿起密封袋藏好。*“收好了。”[[nd:scene]]{"upsertPresent":[{"name":"晓枫","holding":"密封袋","action":"藏起密封袋"}]}[[/nd:scene]]',
        ][step++] ?? "“嗯。”";
        yield { type: "text_delta", text };
      }
      yield { type: "completed", stopReason: "stop" };
    } });
    const { store, rooms, id, toggle, own, a, b } = carrying(t, f);
    async function say(text: string, actor: string) {
      const seq = store.latest()?.seq ?? 0;
      rooms.submit(id, randomUUID(), text);
      await until(() => store.latest()?.seq === seq + 2 && store.latest()?.status === "completed");
      assert.equal(store.latest()?.speakerRoleId, actor);
    }
    await say("阿澄，先把包拎好。", a);
    toggle(false);
    await say("晓枫，把东西收起来。", b);
    toggle(true);
    assert.equal(store.read().reentry?.[a]?.returnEpoch, 1, sceneJump);
    assert.equal(store.read().reentry?.[a]?.confidence, "confirmed", sceneJump);
    const beforeSeq = store.latest()?.seq ?? 0;
    rooms.submit(id, randomUUID(), sceneJump);
    const playerTurn = store.find(store.recent(undefined, 4).find(item => item.seq === beforeSeq + 1)!.turnId)!;
    assert.equal(store.read().reentry?.[a]?.returnEpoch, undefined, sceneJump);
    assert.equal(store.read().reentry?.[a]?.confidence, "last_known", sceneJump);
    assert.ok(!playerTurn.afterLedger?.positions.find(p => p.name === "role:" + a)?.holding, sceneJump);
    assert.ok(!own()?.holding, sceneJump);
    await until(() => !rooms.view(id).ready && store.latest()?.status !== "generating");
    assert.equal(store.read().reentry?.[a]?.returnEpoch, undefined, sceneJump);
    assert.ok(!own()?.holding, sceneJump);
  }
});

test("退场再回场使旧演员迟到的结算失效，重演也不复活旧站位", async t => {
  const gate = deferred<void>(), started = deferred<void>();
  let first = true;
  const f = createRoomFixture({ async *stream() {
    const old = first;
    first = false;
    if (old) { started.resolve(); await gate.promise; }
    yield { type: "text_delta", text: old ?
      '“旧棒。”[[nd:scene]]{"upsertPresent":[{"name":"阿澄","position":"旧棒站位","holding":"旧物"}]}[[/nd:scene]]' : '“现在重新来。”' };
    yield { type: "completed", stopReason: "stop" };
  } });
  const { rooms, id, toggle, store, own, a } = carrying(t, f);
  rooms.submit(id, randomUUID(), "阿澄，你先说。");
  await started.promise;
  try { toggle(false); toggle(true); } finally { gate.resolve(); }
  await until(() => store.latest()?.status !== "generating");
  const old = store.latest()!;
  assert.notEqual(old.status, "completed");
  assert.equal(own()?.holding, "背包");
  assert.equal(own()?.position, "");
  rooms.revise(id, randomUUID(), old.turnId, old.revision, "regenerate");
  await until(() => store.latest()?.status === "completed");
  assert.equal(store.latest()?.departureEpochs?.[a], 1);
  assert.doesNotMatch(JSON.stringify(store.read().ledger), /旧棒站位|旧座位|旧物|等人/u);
});

const expected = (view: AudienceView) => ({ expectedAudienceEpoch: view.audienceEpoch,
  expectedAudienceKey: view.audienceKey, zoneId: view.zoneId });

test("HTTP 在写事务内拒绝已变化的名单、分区与旧代数，不写消息或回执，旧客户端可继续发送", async t => {
  const f = createRoomFixture();
  t.after(f.close);
  const base = await start(f);
  const { rooms } = f.app.services;
  const first = rooms.create("街角", [f.roleId]), id = first.roomId, store = rooms.mobileStore(id);
  const path = "/v1/rooms/" + id + "/messages";
  const key = randomUUID();
  async function send(guard: object) {
    const response = await api(base, "POST", path, { submissionId: key, channel: "scene", text: "还在吗？", ...guard });
    assert.equal(response.status, 409);
    assert.equal(errorCode(response), "ROOM_AUDIENCE_CHANGED");
    assert.equal(store.latest(), undefined);
    assert.equal(store.operation(key), undefined);
  }
  const joined = rooms.presence(id, randomUUID(), f.secondId, true, "scene");
  await send(expected(first.audiences.scene));
  assert.equal(joined.audiences.phone.audienceKey, first.audiences.phone.audienceKey);
  const split = rooms.move(id, randomUUID(), joined.version, { members: [f.secondId], destination: { name: "花店" } });
  assert.deepEqual(split.audiences.scene.listenerIds, [f.roleId]);
  await send({ expectedAudienceEpoch: joined.audiences.scene.audienceEpoch });
  await send({ expectedAudienceKey: first.audiences.scene.audienceKey });
  await send({ zoneId: "other" });
  const stable = rooms.setPublicPosition(id, randomUUID(), f.roleId, split.version, { publicRole: "店主" });
  assert.equal(split.audiences.scene.audienceKey, stable.audiences.scene.audienceKey);
  const legacy = await api(base, "POST", path, { submissionId: key, text: "（心声：保密）我们走吧。" });
  assert.equal(legacy.status, 200);
  assert.doesNotMatch(store.find(store.recent()[0]!.turnId)!.content, /保密/u);
  assert.deepEqual(rooms.history(id).turns[0]?.audience.listenerIds, [f.roleId]);
});

test("桌面手机、现场和受限移动端分别投影，历史不随现有名单漂移且不扩散设备和凭据", async t => {
  const f = createRoomFixture();
  t.after(f.close);
  const { rooms } = f.app.services;
  const first = rooms.create("纸鸢", [f.roleId, f.secondId]), id = first.roomId, store = rooms.mobileStore(id);
  const changed = rooms.presence(id, randomUUID(), f.secondId, false, "phone");
  assert.deepEqual(changed.audiences.scene.listenerIds, [f.roleId, f.secondId]);
  assert.equal(changed.audiences.scene.audienceKey, first.audiences.scene.audienceKey);
  assert.throws(() => rooms.submit(id, randomUUID(), "群消息", "phone", expected(first.audiences.phone)), { code: "ROOM_AUDIENCE_CHANGED" });
  assert.deepEqual(new MobileRoomGrants(rooms).list()[0]?.memberNames, [first.seats[0]!.name]);
  const sent = rooms.submit(id, randomUUID(), "（心声：手机原文）", "phone", expected(changed.audiences.phone)).turns[0]!;
  assert.equal(sent.audience.originKind, "desktop");
  assert.equal(sent.content, "（心声：手机原文）");
  await until(() => store.latest()?.kind === "role" && store.latest()?.status === "completed");
  const last = store.latest()!;
  const pending = rooms.nominate(id, randomUUID(), f.secondId, last.turnId, last.revision, "scene");
  assert.equal(pending.pendingAudience?.channel, "scene");
  assert.deepEqual(pending.pendingAudience?.addressedIds, [f.secondId]);
  rooms.end(id, randomUUID());
  rooms.presence(id, randomUUID(), f.secondId, true, "phone");
  const scope: MobileRoomScope = { roomId: id, deviceId: randomUUID(), chatId: randomUUID(), hostId: randomUUID(),
    action: "send", scopeVersion: 1, fromSequence: 1, audienceVersion: randomUUID() };
  rooms.setMobileAuthority(s => s.deviceId === scope.deviceId);
  rooms.mobileCommand(scope, { kind: "send", text: "从设备发送", expectedVersion: store.read().version }, {
    replay: () => undefined, record: (_room, turn) => turn!.turnId,
  });
  const history = rooms.history(id);
  assert.deepEqual(history.turns[0]!.audience.listenerIds, [f.roleId]);
  const mobile = history.turns.find(turn => turn.content === "从设备发送")!;
  assert.equal(mobile.audience.originKind, "restricted_mobile");
  assert.equal(mobile.audience.channel, "phone");
  assert.deepEqual(mobile.audience.listenerIds, [f.roleId, f.secondId]);
  assert.equal(mobile.audience.isHistorical, true);
  const raw = JSON.stringify(history);
  for (const value of [scope.deviceId, scope.chatId, scope.hostId, scope.audienceVersion!]) assert.ok(!raw.includes(value));
  assert.doesNotMatch(raw, /scopeVersion|scopeKey|disclosureProof|sourceHash|audienceVersion|mobileWitnesses|departureEpochs|environmentUsage/u);
});
