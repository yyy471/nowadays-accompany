import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createFixtureWithModel, ScriptedChatModel, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import { getTaskPlan, pendingTaskRequirement } from "../../src/storage/conversation/task-plans.js";

function tool(args: Record<string,unknown>, name = "task_control"): ModelEvent[] {
  return [{type:"tool_call",callId:randomUUID(),name,arguments:args},{type:"completed",stopReason:"stop"}];
}
function say(text:string): ModelEvent[] {
  return [{type:"text_delta",text},{type:"completed",stopReason:"stop"}];
}
async function submit(f:Fixture) {
  f.app.conversation.submitMessage(f.roleId,f.windowId,{
    content:"请按约定帮我处理，私聊识别码 violet-113。", submissionId:randomUUID(), sourcePlatform:"nowadays",
  });
  await f.app.conversation.waitForIdle(f.roleId);
}
const plan = { action:"plan",mode:"reviewed",steps:[{key:"draft",goal:"必须出现日期",check:"review"}] };
const review = { action:"review",step:"draft",candidateText:"下周见" };

test("计划精修共用一个任务，退修意见可复用，试用与判定上下文独立且无工具", async t => {
  const model = new ScriptedChatModel([
    tool(plan), tool(review), say('{"decision":"revise","feedback":"没有具体日期"}'),
    tool(review), tool({action:"inspect"}),
    tool({...review,candidateText:"本月18日见",testInput:"收到这条消息会怎么答？"}), say("好的，18日见"),
    say('{"decision":"pass","feedback":"有18日"}'), tool({action:"inspect"}), say("本月18日见"),
  ]);
  let segments = 0;
  const f = createFixtureWithModel(model, {createTurnEngine(deps,checkpoints) {
    segments++;
    assert.ok(!("store" in deps) && !("roleStore" in deps));
    assert.deepEqual(Object.keys(checkpoints).sort(), ["loadLatestCheckpoint", "saveCheckpoint"]);
    for (const port of [deps.modelCalls, deps.taskSteps, deps.toolCalls, checkpoints]) {
      assert.ok(!("db" in port) && !("close" in port));
    }
    return new AgentGraphRunner(deps,checkpoints);
  }});
  t.after(() => f.close());
  await submit(f);
  assert.equal(segments,1);
  assert.equal(model.requests.length,10);
  for(const i of [2,6,7]) {
    const request = model.requests[i]!;
    assert.equal(request.tools.length,0);
    assert.equal(request.messages.length,1);
    assert.doesNotMatch(JSON.stringify(request),/violet-113/);
  }
  assert.doesNotMatch(JSON.stringify(model.requests[6]),/必须出现日期/);
  assert.match(JSON.stringify(model.requests[7]),/好的，18日见/);
  const [task] = f.app.conversation.listTasks(f.roleId);
  assert.equal(task?.status,"completed");
  withStorage(f,({business})=>{
    assert.equal(pendingTaskRequirement(business.db,task!.taskId),null);
    const summary = getTaskPlan(business.db,task!.taskId)!;
    assert.ok(summary.verified);
    assert.doesNotMatch(JSON.stringify(summary),/下周见/);
    assert.equal(business.db.prepare("SELECT count(*) n FROM task_step_attempts").pluck().get(),2);
    assert.equal(business.db.prepare("SELECT count(*) n FROM model_calls WHERE task_id=? AND call_kind='other' AND status='succeeded'").pluck().get(task!.taskId),3);
  });
});

test("公开工具格式登记精修，签审后以该稿原文交付，不发布模型临时换稿的流式片段", async t => {
  const signed = "本月18日见。";
  const model = new ScriptedChatModel([
    tool({ action: "inspect" }),
    tool({ action: "plan", note: JSON.stringify({ mode: "reviewed", steps: plan.steps, delivery: "text" }) }),
    tool({ action: "review", note: JSON.stringify({ step: "draft", candidateText: signed }) }),
    say('{"decision":"pass","feedback":"有日期"}'),
    say("改到本月19日见。"),
  ]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  await submit(f);
  assert.equal(model.requests.length, 5);
  assert.equal(f.app.conversation.listTasks(f.roleId)[0]?.status, "completed");
  const messages = f.app.services.messages.list(f.roleId, f.windowId, null, 100).items;
  assert.equal(messages.at(-1)?.content, signed);
  withStorage(f, ({business}) => {
    const deltas = business.db.prepare(`SELECT json_extract(payload_json,'$.delta')
      FROM execution_stream_events WHERE event_type='message_delta' ORDER BY stream_event_id`).pluck().all();
    assert.doesNotMatch(deltas.join(""), /19日/);
  });
});

test("计划的目标和预期字段不能绕过管理凭据入口进入检查点或下一轮", async t => {
  const step = { key: "write", goal: "修改公开配置", tool: "app_settings", check: "result" };
  const note = JSON.stringify({ mode: "planned", steps: [{ ...step, target: { apiKey: "private-example-17" } }] });
  const model = new ScriptedChatModel([tool({ action: "plan", note }), say("请先在设置页填写凭据。")]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  await submit(f);
  assert.equal(f.app.conversation.listTasks(f.roleId).length, 0);
  const subsequent = JSON.stringify(model.requests[1]);
  assert.doesNotMatch(subsequent, /private-example-17/);
  assert.match(subsequent, /CREDENTIALS_VIA_SETTINGS_ONLY/);
});

test("无计划的 inspect 不启动任务或辅助模型",async t=>{
  const model = new ScriptedChatModel([tool({action:"inspect"}),say("目前没有委托。")]);
  const f = createFixtureWithModel(model);
  t.after(()=>f.close());
  await submit(f);
  assert.equal(model.requests.length,2);
  assert.equal(f.app.conversation.listTasks(f.roleId).length,0);
});

test("计划只接受目标匹配的真实调用，模型伪报、跨步骤改写和重复派发均无效",async t=>{
  const name="ext_sample__ping";
  const steps = [{ key:"check",goal:"核查服务",check:"result",tool:name,target:{id:"A"} }];
  const model = new ScriptedChatModel([
    tool({action:"plan",mode:"planned",steps}),
    tool({action:"plan",mode:"planned",steps:[{...steps[0],key:"remove"}]}),
    tool({action:"inspect",passed:true}),tool({id:"B"},name),tool({id:"A"},name),tool({id:"A"},name),
    tool({action:"inspect"}),say("已核查。"),
  ]);
  const f = createFixtureWithModel(model);
  t.after(()=>f.close());
  await f.app.services.extensions.upsert({ extId:"sample",manifest:{entry:"entry.mjs",version:"v1"},
    files:{"entry.mjs":'export default (_ctx, api) => api.tools.register({name:"ping",description:"ping",scope:"all_roles",inputSchema:{type:"object"}}, args => args.id);'} });
  await submit(f);
  const tasks = f.app.conversation.listTasks(f.roleId);
  assert.equal(tasks.length,1);
  assert.equal(tasks[0]!.status,"completed");
  withStorage(f,({business})=>{
    const saved = getTaskPlan(business.db,tasks[0]!.taskId)!;
    assert.equal(saved.steps[0]?.key,"check");
    assert.equal(saved.steps[0]?.status,"passed");
    assert.equal(business.db.prepare("SELECT count(*) FROM task_step_attempts").pluck().get(),1);
    const calls = business.db.prepare("SELECT args_json FROM tool_calls WHERE tool_name=?").pluck().all(name) as string[];
    assert.deepEqual(calls.map(s=>JSON.parse(s).id),["A"]);
  });
});
