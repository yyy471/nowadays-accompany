import assert from "node:assert/strict";
import test from "node:test";
import { publicEnvironment, roomEnvironmentAnchor, type EnvironmentInput } from "../../src/domain/room-environment-anchor.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";
import { publicRoomLedger, reentryLedger } from "../../src/application/conversation/room-ledger.js";
import { visibleCarry, leaveScene, returnToScene, departedAfter, departureEpochs, reconcileCarry } from "../../src/application/conversation/room-reentry.js";
import { historicalAudience } from "../../src/domain/room-audience.js";
import type { RoomState, RoomTurn } from "../../src/domain/room-turn.js";
import type { WorldbookRuntime } from "../../src/domain/worldbook.js";

const site: WorldbookRuntime["entries"][number] = {
  id: "site", title: "南河书店", keywords: ["书店", "TRIGGER_ONLY"], enabled: true, visibility: "known",
  channels: ["scene"], content: "红瓦白墙，门边有石狮。暗号是 920。天气：薄雾。光照：暖黄灯。店主曾经在门前等人。", place: { aliases: ["书店"], category: "indoor" },
};
function setup(entries = [site]) {
  const ledger = publicRoomLedger(createEmptyWindowSceneState("story"));
  ledger.timeAndScene.location = "书店";
  const ref = { roleId: "owner", bookId: "one", revision: 2 };
  const book = { id: ref.bookId, name: "BOOK_TITLE", enabled: true, entries };
  const input: EnvironmentInput = { sceneGeneration: 2, zoneId: "south", zoneLabel: "南区",
    ledger, audienceEpoch: 1, speech: "开门了", shared: { ref, book },
    background: { location: "书店", subLocation: "", category: "cafe" } };
  return { input, ledger, ref, book, read: () => roomEnvironmentAnchor(input).anchor };
}

test("公共环境逐字段服从锁定、当前场记、公开变化、共享地点及背景的优先级", () => {
  const { input, ledger, read, ref } = setup();
  const known = read();
  assert.equal(known.backgroundCategory, "indoor");
  assert.match(known.fixedAppearance, /红瓦白墙.*石狮/u);
  assert.equal(known.weather, "薄雾");
  assert.equal(known.lightingAndEnv, "暖黄灯");
  assert.doesNotMatch(known.fixedAppearance, /店主/u);
  assert.doesNotMatch(JSON.stringify(publicEnvironment(known)), /920|TRIGGER_ONLY|BOOK_TITLE|owner|entryId|sourceRefs|anchorHash|revision/iu);
  ref.revision++;
  assert.notEqual(read().anchorHash, known.anchorHash);
  input.change = { fixedAppearance: "新书架", weather: "晴", lightingAndEnv: "暖光" };
  ledger.timeAndScene.weather = "小雨";
  assert.equal(read().weather, "小雨");
  assert.equal(read().fixedAppearance, "新书架");
  assert.doesNotMatch(JSON.stringify(read()), /石狮/u);
  ledger.userLocked.windowRules = ["锁定天气：大雪", "角色秘密：不能外传"];
  assert.equal(read().weather, "大雪");
  assert.equal(read().lightingAndEnv, "暖光");
  assert.doesNotMatch(JSON.stringify(read()), /不能外传/u);
  ledger.timeAndScene.location = "旧街";
  assert.equal(read().backgroundCategory, "neutral");
});

test("仅当前渠道已激活且唯一的地点进入公共环境，标题、别名冲突及缺少条件均不猜测", () => {
  for (const change of [{ enabled: false }, { visibility: "author_only" as const }, { channels: ["phone" as const] },
    { activation: { requireAll: ["门票"] } }, { activation: { excludeAny: ["开门"] } },
    { keywords: ["未触发"] }, { place: undefined }]) {
    const { read } = setup([{ ...site, ...change }]);
    assert.equal(read().fixedAppearance, "");
    assert.equal(read().backgroundCategory, "neutral");
  }
  for (const title of ["书店", "北河书店"]) {
    const { input, read } = setup([site, { ...site, title, id: "another" }]);
    input.background = null;
    assert.equal(read().fixedAppearance, "");
    assert.equal(read().backgroundCategory, "neutral");
  }
  const { read, book, input } = setup();
  book.enabled = false;
  assert.equal(read().sharedBookRevision, null);
  delete input.shared;
  delete input.ledger;
  assert.equal(read().location, "书店");
  delete input.background;
  assert.equal(read().location, "");
  assert.equal(read().backgroundCategory, "neutral");
});

test("公共环境延迟和冷却只按本幕本区已提交的轮次推进，改听众不沿用", () => {
  const { input } = setup([{ ...site, activation: { delayTurns: 1, cooldownTurns: 2 } }]);
  const first = roomEnvironmentAnchor(input);
  assert.equal(first.anchor.fixedAppearance, "");
  assert.deepEqual(roomEnvironmentAnchor(input), first);
  input.prior = first.usage;
  const second = roomEnvironmentAnchor(input);
  assert.match(second.anchor.fixedAppearance, /红瓦/u);
  input.prior = second.usage;
  assert.equal(roomEnvironmentAnchor(input).anchor.fixedAppearance, "");
  input.prior = first.usage;
  input.audienceEpoch++;
  assert.equal(roomEnvironmentAnchor(input).anchor.fixedAppearance, "");
});

test("离席代数独立于名单，时间、地点、服装或幕次不符时只保留最后所知", () => {
  for (const change of ["短暂", "多日", "换地", "换装", "跨幕", "故事次日"]) {
    const { ledger } = setup();
    const actor = { roleId: "a", name: "甲", assetId: null, present: true, outfitId: "coat", mood: "安心" };
    const state: RoomState = { seats: [actor], ledger, ready: false, version: 1, pending: null, used: 0,
      waitReason: null, presented: null };
    ledger.positions.push({ name: "role:a", kind: "role", position: "旧站位", action: "招手", holding: "背包",
      actionOngoing: true, appearanceDelta: "", mood: "" });
    ledger.spatialRelations = "靠着乙";
    const old = { departureEpochs: departureEpochs(state, ["a"]) } as RoomTurn;
    const now = new Date("2026-12-01T06:30:00Z");
    leaveScene(state, actor, undefined, now);
    assert.equal(state.ledger?.positions.length, 0);
    assert.doesNotMatch(JSON.stringify(state.reentry), /招手|旧站位|靠着乙/);
    if (change === "换地") state.ledger!.timeAndScene.location = "海边";
    if (change === "换装") actor.outfitId = "dress";
    if (change === "故事次日") state.ledger!.timeAndScene.storyTime = "次日";
    if (change === "跨幕") state.boundary = { generation: 1, sourceRevision: 1, sourceTurnId: "t", reason: "explicit_later_scene" };
    returnToScene(state, actor, new Date(+now + (change === "多日" ? 3 * 86400000 : 1000)));
    delete state.departedSinceTurn;
    assert.ok(departedAfter(state, old, "a"));
    assert.deepEqual(state.reentry?.a?.lastCarryRefs, ["背包"]);
    assert.equal(state.reentry?.a?.confidence, change === "短暂" ? "confirmed" : "last_known");
    assert.equal(state.ledger?.positions.at(0)?.holding, change === "短暂" ? "背包" : undefined);
    assert.equal(actor.mood, "安心");
  }
});

test("扩大听众只给空间词，旧回场证明不能转借或重复使用，修订与离席代数必须一致", () => {
  for (const variant of ["有效","改版","再离席","换幕","撤回","缺少原件","手机棒","无来源"]) {
    const {ledger} = setup();
    const a = {roleId:"a",name:"甲",present:true,assetId:null}, b = {...a,roleId:"b",name:"乙"};
    const state:RoomState = { seats:[a,b],ledger,ready:false,version:1,pending:null,used:0,presented:null,waitReason:null };
    const now = new Date("2026-11-08T02:00:00Z");
    const source = {turnId:"t",seq:2,revision:4,status:"completed"} as RoomTurn;
    for (const [id,holding] of [["a","背包"],["b","橙色密封袋"]] as const)
      ledger.positions.push({name:"role:"+id,kind:"role",position:"门口，刚把信撕碎",action:"撕碎",holding,mood:"",appearanceDelta:""});
    leaveScene(state,b,source,now);
    returnToScene(state,b,now,()=>source);
    const other = state.ledger!.positions.find(p=>p.name==="role:b")!;
    other.position = "门口，刚把信撕碎";
    leaveScene(state,a,variant === "无来源" ? undefined : source,now);
    returnToScene(state,a,now,()=>source);
    if (variant==="改版") source.revision++;
    if (variant==="撤回") source.deleted = true;
    if (variant==="手机棒") source.channel = "phone";
    if (variant==="再离席") state.reentry!.a!.departureEpoch++;
    if (variant==="换幕") state.boundary = {generation:1,sourceTurnId:"t",sourceRevision:4,reason:"explicit_later_scene"};
    const view = reentryLedger(state.ledger,["a","b"])!;
    visibleCarry(state,view,new Map([["a",1]]),now,()=>variant === "缺少原件" ? undefined : source);
    assert.equal(view.positions.find(p=>p.name==="role:b")?.position,"门口");
    assert.doesNotMatch(JSON.stringify(view),/撕碎|密封袋/u);
    assert.equal(view.positions.find(p=>p.name==="role:a")?.holding,variant==="有效" ? "背包" : "");
    other.position = "刚把信撕碎后站在门口";
    const again = reentryLedger(state.ledger,["a","b"])!;
    visibleCarry(state,again,new Map([["a",1]]),now,()=>source);
    assert.doesNotMatch(JSON.stringify(again),/背包|撕碎|密封袋/u);
  }
});

test("只有已完成的本人现场动作能补记持物，放下、否定、计划、临时配角和手机不误记", () => {
  const { ledger } = setup();
  function act(text: string, channel: "scene" | "phone" = "scene", otherSpeaker?: string) {
    reconcileCarry({ turnId: "stage", seq: 1, revision: 1, kind: "role", channel, speakerRoleId: "a",
      witnesses: ["a"], addressedTo: [], name: "甲", createdAt: "2026-12-01T01:00:00Z", content: text,
      status: "completed", afterLedger: ledger, trigger: "director", sealed: false, deliveryPending: false, assetId: null,
      segments: [{ segmentId: "s", kind: "narration", text, ...(otherSpeaker && { otherSpeaker }) }] });
    return ledger.positions.find(p => p.name === "role:a")?.holding || "";
  }
  assert.equal(act("甲准备拿起包。"), "");
  assert.equal(act("甲拿着包。", "phone"), "");
  assert.equal(act("拿起包。", "scene", "店员"), "");
  assert.equal(act("甲拎着包离开。"), "包");
  assert.equal(act("甲没有放下包。"), "包");
  assert.equal(act("甲放下包。"), "");
});

test("旧棒回看仅用当时见证人，不从当前名单补人或猜测发言资格", () => {
  const view = historicalAudience({ witnesses: ["a"], addressedTo: ["b", "a"] } as RoomTurn);
  assert.deepEqual(view.listenerIds, ["a"]);
  assert.deepEqual(view.addressedIds, ["a"]);
  assert.deepEqual(view.speakableIds, []);
  assert.equal(view.isHistorical, true);
  assert.equal(view.channel, "scene");
});
