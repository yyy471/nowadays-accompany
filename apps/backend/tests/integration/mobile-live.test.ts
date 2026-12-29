import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LiveRejected } from "../../src/domain/mobile-live.js";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import { ProactiveShareStore } from "../../src/storage/conversation/proactive-share-store.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { callOwner } from "../../src/storage/core/mobile-live-store.js";
import { createDaytimeFixture, type ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { answer } from "../fixtures/paired-chat.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";
import { OfflineLive, offlineVoiceSettings } from "../fixtures/mobile-live.js";

const root = "/mobile/v1/calls";
const session = "/mobile/v1/session";

async function paired(t: TestContext, enabled = true, allowed = true, onPrepared?: () => void) {
  let now = Date.now();
  const engine = new OfflineLive();
  const f = createDaytimeFixture([answer("知道了。"), answer("这次也收到了。")], !onPrepared ? {} : {
    createTurnEngine(deps, checkpoints) {
      return new AgentGraphRunner({
        ...deps, async prepareModelMessages(messages) {
          onPrepared();
          return [...messages];
        },
      }, checkpoints);
    },
  });
  const h = await loopbackHost(f, () => now, engine);
  t.after(() => h.close());
  if (enabled) h.mobile.calls!.settings.configure(offlineVoiceSettings);
  assert.equal((await h.open()).running, true);
  const p = testPhone(h, h.mobile.issue([f.roleId], false, true, [], { allowCalls: allowed }).uri);
  const id = await p.approve();
  const get = (path: string) => p.signed(id, "GET", path);
  const post = (path: string, data: object = {}) => p.signed(id, "POST", path, { scopeVersion: 1, ...data });
  const initial = (await get(session)).data;
  const chatId = initial.chats[0].chatId;
  const check = (version = 1) => get(root + "?scopeVersion=" + version + "&chatId=" + chatId);
  const callId = randomUUID();
  const payload = { chatId, callId, offer: "offline-offer", remember: true, captions: true, consentLimitSeconds: 60 };
  const start = (patch = {}) => post(root, { ...payload, ...patch });
  const state = (id = callId) => get(root + "/" + id + "?scopeVersion=1");
  const beat = (media = "connected") => post(root + "/" + callId + "/heartbeat", { media });
  const end = (id = callId) => post(root + "/" + id + "/end", { chatId });
  const memory = (segmentIds: string[], patch = {}) => post(root + "/" + callId + "/memory", { segmentIds, ...patch });
  const delayCreation = () => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let release!: () => void;
    engine.delay = new Promise<void>(resolve => { release = resolve; });
    return { release, tick(ms: number) { now += ms; t.mock.timers.tick(ms); } };
  };
  const sendText = async () => {
    const path = "/mobile/v1/chats/" + chatId + "/messages";
    const result = await post(path, { submissionId: randomUUID(), text: "记得之前的约定吗" });
    assert.equal(result.status, 200);
    for (let i = 0; i < 36; i++) {
      const lines = (await get(path + "?scopeVersion=1")).data.messages;
      if (lines.at(-1)?.replyTo?.messageId === result.data.messageId) return;
      await sleep(80);
    }
    assert.fail("没有收到测试短信");
  };
  return { f, h, p, id, engine, get, post, check, callId, chatId, start, payload, state, beat, end, memory, sendText,
    initial, delayCreation, now: () => now, advance: (ms: number) => { now += ms; } };
}

for (const captions of [true,false]) test("独立语音更新、受控打断和档案隔离 captions="+captions,async t=>{
  const { f,h,engine,check,start,beat,end,post,get,callId }=await paired(t);
  const profile={voiceProfileId:randomUUID(),profileVersion:1,speedBand:"slow" as const,
    expressiveness:"gentle" as const,supportedModes:["style" as const,"live" as const]};
  h.mobile.calls!.settings.configure({...offlineVoiceSettings,version:2,voiceProfiles:{[f.roleId]:profile,other:{...profile,profileVersion:9}}});
  const state=(await check()).data;
  assert.deepEqual(state.voiceProfile,{...profile,supportedModes:["style"]});
  assert.doesNotMatch(JSON.stringify(state),/test-live-only|other|voiceProfiles/);
  await start({captions}); await beat();
  const base=root+"/"+callId;
  const updates=(after:number,scope=1)=>get(base+"/updates?scopeVersion="+scope+"&after="+after);
  assert.equal((await updates(0,2)).status,409);
  const cursor=(await updates(0)).data.eventSequence;
  const waiting=updates(cursor);
  engine.events[0]!({type:"transcript",speaker:"role",eventId:"one",delta:"听见了",startMs:0,endMs:300});
  const result=(await waiting).data;
  assert.equal(result.captionDeltas.length,Number(captions));
  assert.equal(result.speakerState,"roleSpeaking");
  const body={interactionId:randomUUID(),expectedOutputGeneration:result.outputGeneration};
  assert.equal((await post(base+"/interrupt",{...body,scopeVersion:2})).status,409);
  assert.equal((await post(base+"/interrupt",{...body,text:"禁止"})).status,400);
  assert.equal((await post(base+"/interrupt",{...body,expectedOutputGeneration:99})).status,409);
  assert.equal((await post(base+"/interrupt",body)).data.upstreamCancelled,false);
  assert.equal((await post(base+"/interrupt",body)).data.interruptionState,"localSuppressionOnly");
  assert.equal(engine.created,1);
  await end();
});

test("双重授权、单机占位和前置取消。未授权角色不能借会话号拨打、查询或结束", async t => {
  const { id, f, h, engine, check, get, post, initial, start, payload } = await paired(t, false, false);
  assert.equal(initial.chats[0].canCall, undefined);
  assert.equal((await check()).status, 403);
  assert.equal((await start()).status, 403);
  assert.equal((await post(root, { ...payload, chatId: randomUUID() })).status, 403);
  const status = h.mobile.voiceGrant(id, f.roleId, true);
  assert.equal(status.device?.roleGrants[0]?.canCall, true);
  assert.equal((await check()).data.error.code, "MOBILE_SCOPE_CHANGED");
  assert.equal((await check(2)).data.enabled, false);
  assert.equal((await get(session)).data.chats[0].canCall, true);
  assert.equal((await start({ scopeVersion: 2 })).data.error.code, "MOBILE_CALL_UNAVAILABLE");
  h.mobile.calls!.settings.configure(offlineVoiceSettings);
  assert.throws(() => h.mobile.calls!.settings.configure(offlineVoiceSettings), { code: "MOBILE_LIVE_SETTINGS_CHANGED" });
  assert.equal((await check(2)).data.enabled, true);
  const ended = await post(root + "/" + payload.callId + "/end", { scopeVersion: 2, chatId: payload.chatId });
  assert.equal(ended.data.status, "failed");
  assert.equal(ended.data.usageSeconds, 0);
  assert.equal((await start({ scopeVersion: 2 })).data.code, "MOBILE_CALL_CANCELLED");
  assert.equal(engine.created, 0);
  assert.equal((await post("/v1/mobile/live", offlineVoiceSettings)).status, 400);
});

test("生成换钥码后开始通话，必须先结束和核对，原密钥仍可挂断", async t => {
  const { id, h, p, start, end, beat } = await paired(t);
  const next = testPhone(h, h.mobile.issueRotation(id).uri);
  assert.equal((await start()).status, 200);
  assert.throws(() => h.mobile.issueRotation(id), { code: "MOBILE_ROTATION_BUSY" });
  const reply = await p.signed(id, "POST", "/mobile/v1/devices/self/rotation", next.rotation());
  assert.equal(reply.data.error.code, "MOBILE_ROTATION_BUSY");
  assert.equal((await beat()).status, 200);
  assert.equal((await end()).status, 200);
});

test("并发同号只建一次，媒体只拿到答复，转写双向去重并按选择归档，释放后手机续聊不扩大上下文", async t => {
  const { f, h, engine, start, check, beat, end, state, callId, memory, sendText } = await paired(t);
  const [a, b] = await Promise.all([start(), start()]);
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(b.status, 200, JSON.stringify(b.data));
  assert.equal(a.data.callId, b.data.callId);
  assert.equal(engine.created, 1);
  assert.equal(engine.attached, 1);
  assert.match(engine.instructions[0]!, /阿澄/);
  assert.doesNotMatch(JSON.stringify(h.mobile.status()), /test-live-only|test_remote_|offline-answer/);
  assert.equal((await start({ offer: "different" })).data.error.code, "MOBILE_CALL_CONFLICT");
  assert.equal((await check()).data.supportsRecall, true);
  assert.equal((await start({ recall: true })).data.error.code, "MOBILE_CALL_CONFLICT");
  assert.equal(engine.created, 1);
  assert.equal((await start({ callId: randomUUID() })).data.error.code, "MOBILE_CALL_BUSY");
  assert.equal((await state()).data.answer, "offline-answer");
  assert.equal((await check()).data.last.answer, undefined);
  assert.equal((await check()).data.remainingSeconds, 120);
  assert.equal((await check()).data.last.captions, undefined);
  assert.throws(() => h.mobile.calls!.settings.configure({ ...offlineVoiceSettings, version: 2 }), { code: "MOBILE_CALL_BUSY" });
  const emit = engine.events[0]!;
  emit({ type: "transcript", speaker: "user", eventId: "u", startMs: 10, endMs: 1000, delta: "不能重复拼接" });
  emit({ type: "usage", seconds: 19 });
  emit({ type: "usage", seconds: 18 });
  const ongoing = (await beat()).data;
  assert.equal(ongoing.status, "connected");
  assert.equal(ongoing.usageSeconds, 19);
  assert.equal(ongoing.answer, undefined);
  assert.deepEqual(ongoing.captions.map((s: { text: string }) => s.text), ["周末去海边吧。", "好呀，我记住了。"]);
  assert.equal((await memory([])).status, 409);
  const final = (await end()).data;
  assert.equal(final.status, "ended");
  assert.equal(final.usageFinal, true);
  assert.equal(final.usageSeconds, 22);
  assert.equal((await check()).data.remainingSeconds, 158);
  assert.equal((await end()).data.callId, callId);
  assert.equal(engine.closes, 1);
  assert.equal(engine.disposed, 1);
  assert.equal(final.memory, "available");
  const ids = final.segments.map((s: { id: string }) => s.id);
  assert.equal((await memory(ids, { text: "伪造原话" })).status, 400);
  assert.equal((await memory([randomUUID()])).status, 409);
  assert.equal((await memory([ids[0], ids[0]])).status, 409);
  assert.equal((await memory(ids.slice().reverse())).status, 409);
  const selected = await memory([ids[0]]);
  assert.equal(selected.data.memory, "saved");
  assert.equal(selected.data.segments, undefined);
  assert.deepEqual(await memory([ids[0]]), selected);
  assert.equal((await memory([])).status, 409);
  assert.equal((await start()).data.status, "ended");
  assert.equal((f.model as ScriptedChatModel).requests.length, 0);
  const notes = h.mobile.calls!.notes().notes;
  assert.equal(notes.length, 1);
  assert.deepEqual(notes[0]?.segments, [final.segments[0]]);
  const rows = f.app.appStore.db.prepare("SELECT * FROM mobile_live_calls LEFT JOIN mobile_live_notes USING(call_id)").all();
  assert.doesNotMatch(JSON.stringify(rows), /test-live-only|test_remote_|offline-answer|offline-offer|周末|好呀|伪造/);
  assert.equal(f.app.roleAccess.withStore(f.roleId, s => s.business.db.prepare("SELECT count(*) FROM messages").pluck().get()), 0);
  await h.reopenDatabase();
  assert.equal((await start()).data.memory, "saved");
  assert.equal(engine.created, 1);
  await sendText();
  const first = JSON.stringify((f.model as ScriptedChatModel).requests[0]);
  assert.match(first, /周末去海边/);
  assert.doesNotMatch(first, /好呀|test-live-only|offline-answer/);
  h.mobile.calls!.forget(callId);
  assert.deepEqual(h.mobile.calls!.notes().notes, []);
  assert.equal((await memory([ids[0]])).status, 409);
  await sendText();
  assert.doesNotMatch(JSON.stringify((f.model as ScriptedChatModel).requests[1]), /周末去海边/);
});

test("整通已结算用量在结束满 24 小时后返还，不能在拨号满 24 小时时提前再用", async t => {
  const { h, start, beat, advance, engine, check } = await paired(t);
  h.mobile.calls!.settings.configure({ ...offlineVoiceSettings, version: 2, limitSeconds: 3600, dailySeconds: 3600 });
  await start({ consentLimitSeconds: 3600, remember: false });
  await beat();
  advance(3_600_000);
  engine.events[0]!({ type: "closed", seconds: 3600 });
  await h.reopenDatabase();
  advance(23 * 3_600_000 + 1);
  assert.equal((await check()).data.remainingSeconds, 0);
  assert.equal((await start({ callId: randomUUID() })).data.error.code, "MOBILE_CALL_LIMIT");
  assert.equal(engine.created, 1);
  advance(3_600_000 - 1);
  assert.equal((await check()).data.remainingSeconds, 3600);
});

test("默认不保留转写。显式拒绝建会不计费，网络未知要在主机核对，人工解除后仍保留滚动额度", async t => {
  const { engine, start, check, end, callId, h, advance } = await paired(t);
  const flags = { captions: false, remember: false };
  await start(flags);
  const after = await end();
  assert.equal(after.data.memory, "off");
  assert.equal(after.data.segments, undefined);
  engine.denyCreation = new LiveRejected("MOBILE_CALL_ACCESS_DENIED");
  const second = randomUUID();
  await start({ ...flags, callId: second });
  const failed = (await check()).data.last;
  assert.equal(failed.status, "failed");
  assert.equal(failed.usageSeconds, 0);
  assert.equal(failed.code, "MOBILE_CALL_ACCESS_DENIED");
  engine.denyCreation = new Error("模拟建会超时，不能回传这条详情");
  const lost = randomUUID();
  await start({ callId: lost });
  const view = (await check()).data;
  assert.equal(view.blocked, true);
  assert.equal(view.last.usageFinal, false);
  assert.doesNotMatch(JSON.stringify(view), /模拟建会|test-live-only/);
  assert.equal((await start({ callId: randomUUID() })).data.error.code, "MOBILE_CALL_UNCONFIRMED");
  await h.restart();
  assert.equal((await start({ callId: lost })).data.status, "unconfirmed");
  assert.throws(() => h.mobile.calls!.settings.review(callId));
  assert.equal((await check()).data.remainingSeconds, 98);
  advance(86_400_001);
  const pending = (await check()).data;
  assert.equal(pending.blocked, true);
  assert.equal(pending.remainingSeconds, 120);
  h.mobile.calls!.settings.review(lost);
  const reviewed = (await check()).data;
  assert.equal(reviewed.last.reviewed, true);
  assert.equal(reviewed.last.usageFinal, false);
  assert.equal(reviewed.blocked, false);
  assert.equal(reviewed.remainingSeconds, 120);
  advance(86_399_999);
  assert.equal((await check()).data.remainingSeconds, 120);
  advance(1);
  assert.equal((await check()).data.remainingSeconds, 180);
  assert.equal(engine.created, 3);
});

test("外发后立即挂断，第 29 秒收到编号仍只关停原会话，另等关闭回执", async t => {
  const { engine, start, state, end, beat, delayCreation, check } = await paired(t);
  const { release, tick } = delayCreation();
  engine.closeEvent = false;
  assert.equal((await start()).data.status, "dialing");
  assert.equal((await end()).data.status, "closing");
  tick(29_000);
  assert.equal((await state()).data.status, "closing");
  release();
  const closing = (await beat()).data;
  assert.equal(closing.status, "closing");
  assert.equal(closing.answer, undefined);
  assert.equal(closing.captions, undefined);
  assert.equal(engine.attached, 1);
  assert.equal(engine.closes, 1);
  tick(14_000);
  assert.equal((await start()).data.status, "closing");
  engine.events[0]!({ type: "closed", seconds: 22 });
  const result = (await state()).data;
  assert.equal(result.status, "ended");
  assert.equal(result.usageSeconds, 22);
  assert.equal(result.segments, undefined);
  assert.equal((await check()).data.remainingSeconds, 158);
  assert.equal(engine.created, 1);
  assert.equal(engine.disposed, 1);
});

test("已外发的建会一直没有响应，重复挂断不能延长等待或释放占位", async t => {
  const { engine, start, end, state, delayCreation, check } = await paired(t);
  const { release, tick } = delayCreation();
  await start();
  tick(5_000);
  await end();
  tick(24_000);
  assert.equal((await end()).data.status, "closing");
  tick(1_000);
  const pending = (await check()).data;
  assert.equal(pending.blocked, true);
  assert.equal(pending.last.usageFinal, false);
  assert.equal(pending.remainingSeconds, 120);
  release();
  assert.equal((await state()).data.status, "unconfirmed");
  assert.equal(engine.created, 1);
  assert.equal(engine.attached, 0);
});

test("等待建会响应时电脑退出，三秒后按未确认落库，重启不重拨", async t => {
  const { h, engine, start, check } = await paired(t);
  let release!: () => void;
  engine.delay = new Promise<void>(resolve => { release = resolve; });
  await start();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const closing = h.mobile.calls!.close();
  t.mock.timers.tick(3_000);
  await closing;
  t.mock.timers.reset();
  await h.reopenDatabase();
  release();
  assert.equal((await check()).data.blocked, true);
  assert.equal((await start()).data.status, "unconfirmed");
  assert.equal(engine.created, 1);
  assert.equal(engine.attached, 0);
});

test("拨号期间撤回语音授权，迟到的答复只能关闭，原凭据不能再查转写", async t => {
  const { f, h, id, start, state, engine, check, callId, delayCreation } = await paired(t);
  const { release, tick } = delayCreation();
  assert.equal((await start()).data.status, "dialing");
  assert.equal(h.mobile.calls!.talking(f.roleId), true);
  h.mobile.voiceGrant(id, f.roleId, false);
  tick(20_000);
  release();
  assert.equal((await state()).status, 409);
  assert.equal(engine.created, 1);
  assert.equal(engine.closes, 1);
  assert.equal(h.mobile.calls!.talking(f.roleId), false);
  assert.equal((await check(2)).status, 403);
  assert.equal(h.mobile.calls!.settings.store.find(callId)?.memory, "incomplete");
  assert.equal(h.mobile.calls!.settings.store.current(), undefined);
});

test("短暂失联只附着原会话，回放的重复事件和过时终态失效，断档不能归档", async t => {
  const { engine, start, beat, state, end, advance, memory, f, h } = await paired(t);
  await start();
  assert.equal((await beat()).data.status, "connected");
  assert.equal((await beat("disconnected")).data.status, "reconnecting");
  assert.equal((await beat("connected")).data.status, "connected");
  engine.events[0]!({ type: "disconnected" });
  assert.equal((await state()).data.status, "reconnecting");
  advance(1500);
  await sleep(1150);
  assert.equal(engine.created, 1);
  assert.equal(engine.attached, 2);
  engine.events[0]!({ type: "closed", seconds: 1000 });
  assert.equal((await state()).data.status, "connected");
  assert.equal((await end()).data.memory, "incomplete");
  assert.equal((await memory([])).status, 409);
  assert.equal(h.mobile.calls!.talking(f.roleId), false);
});

test("心跳过期、关闭事件失踪及乱序用量均不能误报完成", async t => {
  const { engine, start, beat, state, check, advance } = await paired(t);
  engine.closeEvent = false;
  await start();
  await beat();
  advance(12_001);
  await sleep(1150);
  assert.equal((await state()).data.status, "closing");
  assert.equal(engine.closes, 1);
  advance(15_001);
  await sleep(1080);
  assert.equal((await state()).data.status, "unconfirmed");
  assert.equal((await check()).data.blocked, true);
  engine.events[0]!({ type: "closed", seconds: 15 });
  assert.equal((await state()).data.usageFinal, false);
});

test("电脑退出时上游没有确认，结束请求只发一次，重启保留费用待核对状态", async t => {
  const { h, start, beat, engine, check, callId } = await paired(t);
  engine.closeEvent = false;
  await start();
  await beat();
  await h.restart();
  assert.equal(engine.created, 1);
  assert.equal(engine.closes, 1);
  assert.equal(engine.disposed, 1);
  const snapshot = (await check()).data;
  assert.equal(snapshot.blocked, true);
  assert.equal(snapshot.last.callId, callId);
  assert.equal(snapshot.last.status, "unconfirmed");
  assert.equal(snapshot.last.usageFinal, false);
  assert.equal(snapshot.last.memory, "incomplete");
});

test("模拟主机在取得会话编号后崩溃，重启只附着并关闭旧会话。无编号的占位也不能自动重拨", async t => {
  const { h, f, initial, engine, chatId, check, callId, now } = await paired(t);
  const owner = callOwner(initial, chatId, f.roleId, f.windowId);
  const record = { callId, owner, registered: now(), status: "connected" as const, digest: "recover",
    limitSeconds: 60, memory: "pending" as const, usageSeconds: 18, usageFinal: false };
  const store = h.mobile.calls!.settings.store;
  store.insert(record);
  store.rememberRemote(record, "test_remote_stuck");
  await h.reopenDatabase();
  await sleep(30);
  const view = (await check()).data;
  assert.equal(view.busy, false);
  assert.equal(view.last.status, "ended");
  assert.equal(view.last.memory, "incomplete");
  assert.equal(engine.created, 0);
  assert.equal(engine.attached, 1);
  assert.equal(engine.closes, 1);
  h.mobile.calls!.settings.store.insert({ ...record, callId: randomUUID() });
  await h.restart();
  assert.equal((await check()).data.blocked, true);
  assert.equal(engine.created, 0);
});

test("旧手机原文、现场及混合授权内容不进入语音上下文，转写拒绝、过期和授权变化均清空", async t => {
  const { f, h, engine, start, end, memory, advance, id, check, sendText } = await paired(t);
  const dbWrite = () => f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    const store = new ConversationStore(business.db, f.roleId);
    for (const channel of ["scene", "phone"] as const) {
      business.submitMessage(f.roleId, f.windowId, { channel, sourcePlatform: channel === "phone" ? "qq" : "nowadays",
        content: "隐藏渠道", submissionId: randomUUID() });
      const { executionId } = store.beginExecution({ windowId: f.windowId })!.execution;
      store.commitConversation({ executionId, content: "隐藏回复", statePatch: {} });
    }
  });
  dbWrite();
  await sendText();
  await start();
  assert.match(engine.instructions[0]!, /记得之前的约定吗/);
  assert.doesNotMatch(engine.instructions[0]!, /隐藏渠道|隐藏回复|test-live-only/);
  await end();
  assert.equal((await memory([])).data.memory, "discarded");
  const other = randomUUID();
  await start({ callId: other });
  await end(other);
  advance(600_001);
  assert.equal((await check()).data.last.memory, "expired");
  const next = randomUUID();
  await start({ callId: next });
  await end(next);
  h.mobile.voiceGrant(id, f.roleId, false);
  h.mobile.voiceGrant(id, f.roleId, true);
  assert.equal((await check(3)).data.last.memory, "expired");
  assert.deepEqual(h.mobile.calls!.notes().notes, []);
});

test("拨号时冻结用户确认的时长，即使电脑扩大额度也不改变本次承诺，只计累计用量", async t => {
  const { start, engine, h, state, check } = await paired(t);
  const settings = h.mobile.calls!.settings;
  const before = (await check()).data;
  assert.equal(before.limitSeconds, 60);
  settings.configure({ ...offlineVoiceSettings, version: 2, limitSeconds: 600, dailySeconds: 3600 });
  assert.equal((await start({ consentLimitSeconds: undefined })).status, 400);
  assert.equal((await start({ consentLimitSeconds: 29 })).status, 400);
  assert.equal((await start({ consentLimitSeconds: 60 })).data.limitSeconds, 60);
  engine.usage = 62;
  engine.events[0]!({ type: "usage", seconds: 60 });
  const after = (await state()).data;
  assert.equal(after.status, "ended");
  assert.equal(after.usageSeconds, 62);
  assert.equal(engine.closes, 1);
  assert.equal((await check()).data.remainingSeconds, 3538);
});

test("挂断或撤权抢先于外发，路由解析完成后不再发出建会请求", async t => {
  const { h, engine, f, start, end, id, state, advance, check } = await paired(t);
  let release!: () => void;
  engine.routeDelay = new Promise<void>(resolve => { release = resolve; });
  await start();
  await end();
  advance(16000);
  assert.equal((await state()).data.status, "failed");
  assert.equal((await check()).data.remainingSeconds, 180);
  release();
  await sleep(10);
  assert.equal((await state()).data.usageFinal, true);
  assert.equal((await state()).data.status, "failed");
  engine.routeDelay = new Promise<void>(resolve => { release = resolve; });
  await start({ callId: randomUUID() });
  h.mobile.voiceGrant(id, f.roleId, false);
  release();
  await sleep(10);
  assert.equal(engine.created, 0);
  assert.equal(engine.attached, 0);
});

test("撤销后立即重新授予不会恢复旧字幕，也不能借迟到的终态保存转写", async t => {
  const { h, f, id, engine, start, check, beat } = await paired(t);
  engine.closeEvent = false;
  await start();
  assert.equal((await beat()).data.captions.length, 2);
  h.mobile.voiceGrant(id, f.roleId, false);
  h.mobile.voiceGrant(id, f.roleId, true);
  engine.events[0]!({ type: "transcript", eventId: "z", delta: "迟到的片段", speaker: "role", startMs: 2001, endMs: 2500 });
  engine.events[0]!({ type: "closed", seconds: 22 });
  const last = (await check(3)).data.last;
  assert.equal(last.memory, "incomplete");
  assert.equal(last.segments, undefined);
  assert.equal(last.captions, undefined);
  assert.equal(h.mobile.calls!.notes().notes.length, 0);
});

test("删除已选片段与手机文字外发交错，过期上下文不能随模型请求发出", async t => {
  let forget = () => {};
  const { h, f, callId, start, end, memory, post, chatId } = await paired(t, true, true, () => forget());
  await start();
  const reply = (await end()).data;
  assert.equal((await memory([reply.segments[0].id])).status, 200);
  forget = () => h.mobile.calls!.forget(callId);
  const sent = await post("/mobile/v1/chats/" + chatId + "/messages",
    { text: "上次的约定", submissionId: randomUUID() });
  assert.equal(sent.status, 200);
  await f.app.conversation.waitForIdle(f.roleId);
  assert.equal(h.mobile.calls!.notes().notes.length, 0);
  assert.equal((f.model as ScriptedChatModel).requests.length, 0);
});

test("通话时桌面用户显式安排的提醒仍可按原规则送达", async t => {
  const { f: { app, roleId, windowId }, start, end } = await paired(t);
  await start();
  const wake = app.services.autonomy.scheduleWake(roleId, {
    wakeAt: "2099-01-01T00:00:00.000Z", intent: "提醒我喝水",
  }, "desktop-user");
  const executionId = app.roleAccess.withStore(roleId, ({ business }) => {
    // 模拟到期领取。仅有活动、没有领取凭证的调用不能抢先发送用户委托。
    const claimed = new AutonomyStore(business.db, roleId).beginDueWake({
      windowId, selectedWakeId:wake.wakeId, now:wake.scheduledAt,
    });
    assert.ok(claimed);
    return claimed.execution.executionId;
  });
  const receipt = app.services.autonomy.shareMessage(roleId, { candidateId: randomUUID(), content: "记得喝水。", executionId });
  assert.equal(receipt.status, "delivered");
  await end();
});

test("语音中普通主动来信延后到结束再审，角色被停止时不能补投递", async t => {
  const { f, start, end } = await paired(t);
  const { app, roleId, windowId } = f;
  const make = (text: string) => {
    const executionId = app.roleAccess.withStore(roleId, ({ business }) => {
      const result = business.createExecution({ roleId, windowId, triggerType: "autonomous" });
      business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(result.executionId);
      return result.executionId;
    });
    const candidateId = randomUUID();
    const receipt = app.services.autonomy.shareMessage(roleId, { candidateId, content: text, executionId });
    assert.equal(receipt.status, "scheduled");
    assert.equal("reason" in receipt && receipt.reason, "MOBILE_CALL_ACTIVE");
    return () => app.roleAccess.withStore(roleId, ({ business }) =>
      new ProactiveShareStore(business.db, roleId).get(candidateId)?.status);
  };
  await start();
  const first = make("天气不错。");
  assert.equal(first(), "pending");
  await end();
  assert.equal(first(), "delivered");
  const next = randomUUID();
  await start({ callId: next });
  const second = make("晚安。");
  app.services.activity.requestStop(roleId);
  await end(next);
  assert.equal(second(), "pending");
});

test("保留片段属于各自授权，管理页可访问早于最近三十通的内容并删除损坏记录", async t => {
  const { h, f, start, end, memory, callId } = await paired(t);
  const calls = h.mobile.calls!;
  const store = calls.settings.store;
  await start();
  const result = (await end()).data;
  await memory([result.segments[0].id]);
  const first = store.find(callId)!;
  const owner = randomUUID();
  for (let i = 0; i < 30; i++) {
    const record = { ...first, owner, callId: randomUUID() };
    store.insert(record);
    store.archive(record, f.roleId, [result.segments[1]]);
  }
  assert.equal(calls.notes().pages, 2);
  assert.equal(calls.notes().notes.length, 30);
  assert.equal(calls.notes(2).notes[0]?.callId, callId);
  assert.equal(store.notes(first.owner)[0]!.segments[0]!.id, result.segments[0].id);
  f.app.appStore.db.prepare("UPDATE mobile_live_notes SET encrypted='damaged' WHERE call_id=?").run(callId);
  assert.deepEqual(store.notes(first.owner), []);
  assert.deepEqual(calls.notes(2).notes[0]?.segments, []);
  calls.forget(callId);
  assert.equal(calls.notes(2).page, 1);
  assert.equal(store.noteCount, 30);
  assert.equal(store.find(callId)!.memory, "discarded");
});

test("角色外发前重新确认授权，控制连接连续失败仍给原会话留出挂断机会", async t => {
  const { start, engine, state, advance } = await paired(t);
  engine.failAttachments = 3;
  await start();
  for (let i = 0; i < 4 && !engine.closes; i++) {
    advance(1500);
    await sleep(1060);
  }
  assert.equal(engine.attached, 4);
  assert.equal(engine.created, 1);
  assert.equal(engine.closes, 1);
  const last = (await state()).data;
  assert.equal(last.status, "ended");
  assert.equal(last.memory, "incomplete");
});

test("转写以时间稳定排序，保留空格与重复词，片段按事件号去重", async t => {
  const { start, engine, end } = await paired(t);
  engine.automatic = false;
  await start();
  const emit = engine.events[0]!;
  const add = (id: string, ms: number, delta: string, speaker: "user" | "role" = "user") =>
    emit({ type: "transcript", eventId: id, speaker, delta, startMs: ms, endMs: ms + 100 });
  add("2", 500, " good");
  add("1", 0, "good");
  add("3", 500, " day");
  add("3", 500, " day");
  add("4", 700, "嗯。", "role");
  add("5", 900, "对");
  const ended = (await end()).data;
  assert.deepEqual(ended.segments.map((s: { text: string }) => s.text), ["good good day", "嗯。", "对"]);
});
