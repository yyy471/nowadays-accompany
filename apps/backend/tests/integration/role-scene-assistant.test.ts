import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createBackendApp } from "../../src/bootstrap/app.js";
import type { ModelEvent, ModelPort } from "../../src/domain/model.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { createFixture, deferred, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { api, start } from "../fixtures/fixture-http.js";

const respond = (text: string): ModelEvent[] => [{ type:"text_delta",text }, {type:"completed",stopReason:"stop"}];
const quote = "今后收件先问我。", reply = "好。";
const response = JSON.stringify({ agreement: { source:"U1",quote,reply } });

test("按角色在本机启用实验场记，重开沿用，普通绑定、短信与关闭后的单模型互不干扰", async t => {
  const f = createFixture([]);
  const { roleId, windowId } = f;
  const { resources, roles } = f.app.services;
  const second = roles.createRole({ displayName:"另一位", definition:{text:"另一位",payload:{}} });
  const auxiliary = resources.create({name:"备用文字",kind:"model",config:{protocol:"openai-chat",baseUrl:"http://second.invalid/v1"}});
  const path = "/v1/roles/" + roleId + "/scene-assistant";
  const enable = {enabled:true,resourceId:auxiliary.resourceId,modelName:"extract",expectedRevision:0};
  const base = await start(f);
  let reopened: ReturnType<typeof createBackendApp> | undefined;
  t.after(async () => { await reopened?.close(); await f.close(); });
  assert.equal((await api(base,"GET",path)).body.status,"off");
  assert.equal((await api(base,"PUT",path,{...enable,modelName:" "})).status,400);
  assert.equal((await api(base,"PUT",path,{...enable,mode:"deferred"})).status,400);
  const result = await api(base,"PUT",path,enable);
  assert.equal(result.status,200,result.raw);
  assert.equal(result.body.status,"enabled");
  assert.doesNotMatch(result.raw,/targetKey|credential|baseUrl|second\.invalid/);
  assert.equal((await api(base,"PUT",path,enable)).status,409);
  assert.equal(resources.sceneAssistant(second.roleId).enabled,false);
  assert.equal(resources.references(auxiliary.resourceId).canDelete,false);
  assert.deepEqual(resources.impact(auxiliary.resourceId).roles[0]?.usages,["scene_extraction"]);
  assert.equal(resources.listBindings(roleId).some(b=>b.resourceId===auxiliary.resourceId),false);
  f.app.roleAccess.withStore(roleId,({business})=>new RoleDialoguePresetStore(business.db,roleId)
    .saveConfig({legacySceneLedgerEnabled:true},null));
  await f.app.close();
  const primary=new ScriptedChatModel([respond("“好。”"),respond("我记得。"),respond("“好。”[[nd:scene]]"+JSON.stringify({timeAndScene:{location:"车站"}})+"[[/nd:scene]]")]);
  const helper=new ScriptedChatModel([respond(response)]);
  const app=reopened=createBackendApp(f.app.config,{disableMemoryRuntime:true,disablePresetAssistant:true,
    modelPortFactory:b=>b.capability==="scene_extraction"?helper:primary});
  const send=async(content:string,channel:"phone"|"scene")=>{
    app.conversation.submitMessage(roleId,windowId,{content,channel,submissionId:randomUUID(),sourcePlatform:"nowadays"});
    await app.conversation.waitForIdle(roleId,5000);
  };
  const service=app.services.resources;
  assert.equal(service.sceneAssistant(roleId).status,"enabled");
  const state=()=>app.conversation.getWindowSceneState(roleId,windowId).state;
  await send("（我递过纸条。）“"+quote+"”","scene");
  assert.equal(helper.requests.length,1);
  assert.ok(state().relationshipAndTone.relationshipDynamics.includes(quote));
  await send("上次说的收件规矩呢？","phone");
  assert.equal(helper.requests.length,1);
  assert.ok(JSON.stringify(primary.requests[1]).includes(quote));
  const disabled=service.saveSceneAssistant(roleId,{enabled:false,expectedRevision:1});
  assert.equal(disabled.status,"off");
  assert.equal(disabled.modelName,"extract");
  await send("我到了车站。","scene");
  assert.equal(primary.requests.length,3);
  assert.equal(helper.requests.length,1);
  assert.equal(state().timeAndScene.location,"车站");
  assert.equal(service.references(auxiliary.resourceId).canDelete,true);
  service.saveSceneAssistant(roleId,{...enable,expectedRevision:2});
  app.appStore.updateResource({resourceId:auxiliary.resourceId,enabled:false});
  assert.equal(service.sceneAssistant(roleId).status,"unavailable");
  assert.throws(()=>service.saveSceneAssistant(roleId,{...enable,expectedRevision:3}));
});

test("关闭再开启同一目标时，旧回合的辅助响应无权写入新状态", async t=>{
  const started=deferred<void>(),finish=deferred<void>();
  const helper:ModelPort={async *stream(){started.resolve();await finish.promise;yield* respond(response);}};
  const primary=new ScriptedChatModel([respond("“好。”")]);
  const f=createFixture([],{modelPortFactory:b=>b.capability==="scene_extraction"?helper:primary});
  t.after(async()=>{finish.resolve();await f.close()});
  const {app,roleId,windowId}=f;
  const resources=app.services.resources;
  const resourceId=resources.listBindings(roleId)[0]!.resourceId;
  const settings={enabled:true as const,resourceId,modelName:"extra",expectedRevision:0};
  resources.saveSceneAssistant(roleId,settings);
  app.roleAccess.withStore(roleId,({business})=>new RoleDialoguePresetStore(business.db,roleId)
    .saveConfig({legacySceneLedgerEnabled:true},null));
  app.conversation.submitMessage(roleId,windowId,{content:quote,submissionId:randomUUID(),sourcePlatform:"nowadays"});
  await started.promise;
  resources.saveSceneAssistant(roleId,{enabled:false,expectedRevision:1});
  resources.saveSceneAssistant(roleId,{...settings,expectedRevision:2});
  finish.resolve();
  await app.conversation.waitForIdle(roleId,5000);
  const final=app.conversation.getWindowSceneState(roleId,windowId);
  assert.equal(final.state.relationshipAndTone.relationshipDynamics,"");
  // 过期候选只在所属消息的快照标记，不能推进当前账本版本。
  const msg=app.services.messages.list(roleId,windowId,0,10).items.find(m=>m.sender==="assistant")!;
  assert.equal(msg.status,"completed");
  assert.ok(app.roleAccess.withStore(roleId,({business})=>
    new SceneLedgerStore(business.db,roleId).hasInvalidPatch(windowId,msg.messageId)));
  assert.equal(primary.requests.length,1);
});
