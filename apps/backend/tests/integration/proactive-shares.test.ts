import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { loadAgentTools } from "../../src/application/conversation/agent-tools.js";
import type { ShareContactState } from "../../src/domain/proactive-share.js";
import { ProactiveShareStore } from "../../src/storage/conversation/proactive-share-store.js";
import { createFixture, createDaytimeFixture, setFaceToFace, type Fixture } from "../fixtures/conversation-fixture.js";

function activity(f:Fixture) {
  return f.app.roleAccess.withStore(f.roleId,({business,paths}) => {
    const {executionId} = business.createExecution({roleId:f.roleId,windowId:f.windowId,triggerType:"autonomous"});
    business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    return {executionId,workspaceDir:paths.workspaceDir};
  });
}

function typing({app,roleId,windowId}:Fixture,value:boolean) {
  app.conversation.updateInputState({roleId,windowId,clientId:"composer",typing:value});
}

function candidate({app,roleId}:Fixture,id:string) {
  return app.roleAccess.withStore(roleId,({business}) => new ProactiveShareStore(business.db,roleId).get(id)!);
}

test("主动分享只参考获准主窗和真实输入，手机前后台、电脑离开与失联不改变普通回复", async t => {
  const start = Date.parse("2026-12-01T04:00:00Z");
  let now = start;
  const f = createFixture(Array.from({ length: 3 }, () => [
    { type: "text_delta", text: "好。" }, { type: "completed", stopReason: "stop" },
  ]), { now: () => new Date(now) });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const { autonomy, messages } = app.services;
  const { executionId } = activity(f);
  const probes: string[][] = [];
  let device: ShareContactState | undefined = { online: true, foreground: true, desktopAway: true };
  autonomy.setMobileContactProbe((role, window) => {
    probes.push([role, window]);
    return device;
  });
  async function send(channel: "scene" | "phone") {
    app.conversation.submitMessage(roleId, windowId, {
      channel, content: "今天一起看云吧。", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await app.conversation.waitForIdle(roleId);
    const reply = messages.list(roleId, windowId, 0, 50).items.at(-1)!;
    assert.equal(reply.sender, "assistant");
    assert.equal(reply.channel, channel);
  }
  function share() {
    const receipt = autonomy.shareMessage(roleId, { executionId, candidateId: randomUUID(), content: "云散了。" });
    assert.equal(receipt.status, "delivered");
    return messages.get(roleId, windowId, receipt.messageId).message.channel;
  }

  await send("scene");
  assert.deepEqual(probes, []);
  assert.equal(share(), "phone");
  assert.deepEqual(probes, [[roleId, windowId]]);
  device = { online: true, foreground: true, desktopAway: false };
  assert.equal(share(), "scene");
  now += 6 * 60_000;
  assert.equal(share(), "phone");
  device = { online: true, foreground: false, lastForegroundAt: now - 1000 };
  assert.equal(share(), "phone");
  device = { online: true, foreground: false, lastForegroundAt: start };
  assert.equal(share(), "scene");
  device = { online: false, foreground: false, lastForegroundAt: now };
  assert.equal(share(), "phone");
  device = undefined;
  assert.equal(share(), "phone");
  device = { online: true, foreground: false };
  now = start + 15 * 60_000;
  assert.equal(share(), "phone");
  await send("scene");
  assert.equal(share(), "scene");
  const { state, version } = app.conversation.getWindowSceneState(roleId, windowId);
  app.conversation.updateWindowSceneState(roleId, windowId, {
    state: { ...state, contactPresence: "apart" }, expectedVersion: version,
  });
  assert.equal(share(), "phone");
  app.conversation.resetWindowSceneState(roleId, windowId);
  await send("phone");
  assert.equal(share(), "phone");
  setFaceToFace(f);
  device = { online: true, foreground: true, desktopAway: true };
  assert.equal(share(), "scene");
});

test("待投递现场分享不会因设备切换转成短信，状态读取失败与通话不破坏候选复核", async t => {
  const f = createDaytimeFixture([], { typingMs: 30_000 });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const { autonomy, messages } = app.services;
  const { executionId } = activity(f);
  setFaceToFace(f);
  typing(f, true);
  const scene = autonomy.shareMessage(roleId, { executionId, content: "（她把纸条放上桌）给你。" });
  assert.equal(scene.status, "scheduled");
  const { state, version } = app.conversation.getWindowSceneState(roleId, windowId);
  app.conversation.updateWindowSceneState(roleId, windowId, {
    state: { ...state, contactPresence: "unknown" }, expectedVersion: version,
  });
  autonomy.setMobileContactProbe(() => ({ online: true, foreground: true, desktopAway: true }));
  typing(f, false);
  await app.conversation.waitForIdle(roleId);
  const delivered = candidate(f, scene.candidateId);
  assert.equal(messages.get(roleId, windowId, delivered.deliveredMessageId!).message.channel, "scene");

  autonomy.setMobileCallCheck(() => true);
  const pending = autonomy.shareMessage(roleId, { executionId, content: "晚些再聊。" });
  assert.equal(pending.status, "scheduled");
  assert.equal(pending.reason, "MOBILE_CALL_ACTIVE");
  autonomy.setMobileCallCheck(() => false);
  autonomy.setMobileContactProbe(() => { throw Error("PRESENCE_UNAVAILABLE"); });
  autonomy.flushShares(roleId);
  autonomy.flushShares(roleId);
  assert.deepEqual(messages.list(roleId, windowId, 0, 50).items.map(m => m.channel), ["scene", "phone"]);
});

test("工具在输入中只回 scheduled，输入结束复查渠道后 delivered，重放只保留一份消息与通知",async t => {
  const f = createDaytimeFixture([],{typingMs:30_000});
  t.after(() => f.close());
  const {app,roleId,windowId} = f;
  const {executionId,workspaceDir} = activity(f);
  const autonomy = app.services.autonomy;
  const catalog = await loadAgentTools({roleId,roleAccess:app.roleAccess,appRoot:f.root,workspaceDir,appStore:app.appStore,
    memory:app.services.memory,allowAutonomyShare:true,autonomy});
  t.after(() => catalog.close());
  const tool = catalog.tools.find(x => x.name==="autonomy_share")!;
  const id = randomUUID();
  const notices:string[] = [];
  autonomy.subscribeShares(n => notices.push(n.messageId));
  const execute = () => tool.execute({content:"今天的云像一只猫。",topicKey:"云朵"},
    {roleId,windowId,executionId,internalStepKey:id,taskId:null,autonomous:true,signal:new AbortController().signal});
  typing(f,true);
  const scheduled = await execute();
  assert.equal(scheduled.status,"success");
  assert.deepEqual(scheduled.adaptedResult,{candidateId:id,windowId,status:"scheduled",reason:"USER_TYPING",messageId:null});
  assert.equal(candidate(f,id).preferredChannel,"phone");
  assert.deepEqual(notices,[]);
  setFaceToFace(f);
  typing(f,false);
  await app.conversation.waitForIdle(roleId);
  const receipt = candidate(f,id);
  assert.equal(receipt.status,"delivered");
  assert.ok(receipt.deliveredMessageId);
  assert.equal(app.services.messages.get(roleId,windowId,receipt.deliveredMessageId).message.channel,"scene");
  assert.deepEqual((await execute()).adaptedResult,{candidateId:id,windowId,status:"delivered",messageId:receipt.deliveredMessageId});
  assert.deepEqual(notices,[receipt.deliveredMessageId]);
  assert.throws(() => autonomy.shareMessage(roleId,{candidateId:id,executionId,content:"另一条"}),/分享编号/);
});

test("用户真实消息让路，话题已解决、停止提醒、旧修订和已过期来信各自结算",async t => {
  const f = createDaytimeFixture(Array.from({length:2},()=>[{type:"text_delta",text:"好。"}, {type:"completed",stopReason:"stop"}]),
    {typingMs:30_000});
  t.after(() => f.close());
  const {app,roleId,windowId} = f;
  const {executionId} = activity(f);
  const autonomy = app.services.autonomy;
  const share = (topicKey:string) => autonomy.shareMessage(roleId,{candidateId:randomUUID(),executionId,topicKey,content:"记得"+topicKey});
  const send = (content:string) => app.conversation.submitMessage(roleId,windowId,{submissionId:randomUUID(),sourcePlatform:"nowadays",content});
  typing(f,true);
  const waiting = share("带伞");
  assert.equal(waiting.status,"scheduled");
  send("我已经取过快递了。");
  assert.equal(candidate(f,waiting.candidateId).status,"superseded");
  assert.equal(share("取快递").status,"superseded");
  typing(f,false);
  await app.conversation.waitForIdle(roleId);
  const old = autonomy.shareRevision(roleId);
  send("以后别再提醒我喝水。");
  await app.conversation.waitForIdle(roleId);
  assert.equal(share("喝水").status,"cancelled");
  assert.equal(autonomy.shareMessage(roleId,{executionId,content:"关于明天",conversationRevision:old}).status,"superseded");
  assert.equal(autonomy.shareMessage(roleId,{executionId,content:"刚出炉",expiresAt:"2000-01-01T00:00:00Z"}).status,"expired");
  assert.equal(autonomy.shareMessage(roleId,{executionId,content:"无效来源",sourceEvidenceIds:[randomUUID()]}).status,"cancelled");
  const silent = autonomy.shareMessage(roleId,{executionId,content:"<action>点头</action>"});
  assert.equal(silent.status,"cancelled");
  assert.equal(silent.reason,"PROACTIVE_EMPTY_SPEECH");
  assert.equal(autonomy.hasPendingShares(roleId),false);
  assert.equal(app.services.messages.list(roleId,windowId,0,50).items.length,4);
});

test("输入中重启恢复候选，连续两次真实重开仅一条来信，发送前失效的候选不复活",async t => {
  let now = Date.parse("2026-12-01T04:00:00Z");
  const options = {now:()=>new Date(now),disableMemoryRuntime:true,disablePresetAssistant:true,typingMs:30_000};
  const f = createFixture([],options);
  const {roleId,windowId} = f;
  const {executionId} = activity(f);
  const input = {executionId,content:"带了一本新书。",candidateId:randomUUID()};
  typing(f,true);
  const service = f.app.services.autonomy;
  assert.equal(service.shareMessage(roleId,input).status,"scheduled");
  const expires = service.shareMessage(roleId,{executionId,content:"车到了",expiresAt:new Date(now+5000).toISOString()});
  assert.equal(expires.status,"scheduled");
  const config = f.app.config;
  t.after(() => f.close());
  await f.app.close();
  now+=60_000;
  let messageId:string | undefined;
  for (let i=0;i<2;i++) {
    const app = createBackendApp(config,options);
    try {
      await app.conversation.waitForIdle(roleId);
      const messages = app.services.messages.list(roleId,windowId,0,50).items;
      assert.deepEqual(messages.map(m => m.content),[input.content]);
      assert.equal(candidate({...f,app},expires.candidateId).status,"expired");
      const receipt = app.services.autonomy.shareMessage(roleId,input);
      assert.equal(receipt.status,"delivered");
      messageId ??= receipt.messageId;
      assert.equal(receipt.messageId,messageId);
      assert.equal(messages[0]!.messageId,messageId);
    } finally { await app.close(); }
  }
});
