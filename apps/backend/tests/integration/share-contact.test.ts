import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { contactStopped } from "../../src/domain/share-contact.js";
import { createFixture, seedEvent, type Fixture } from "../fixtures/conversation-fixture.js";

function activity({ app, roleId, windowId }: Fixture) {
  return app.roleAccess.withStore(roleId, ({business}) => {
    const {executionId} = business.createExecution({roleId, windowId, triggerType: "autonomous"});
    business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    return executionId;
  });
}

test("换标签和长聊后重启，仍按原件区分催促、自述与玩家重新允许的事项", async t => {
  let ms = Date.parse("2027-08-07T07:09:43Z");
  const options = {now: () => new Date(ms), timeZone: "Asia/Taipei", disableMemoryRuntime:true, disablePresetAssistant:true};
  const f = createFixture([], options);
  t.after(() => f.close());
  const executionId = activity(f);
  const add = (content: string) => seedEvent(f, {content, occurredAt:new Date(ms += 35_000).toISOString(),
    title:"木工坊", summary:"工作安排"});
  add("以后别催我刷清漆了。也别再提醒我收工具。");
  for (let i = 0; i < 25; i++) add("第" + (i+1) + "块板子上有木纹。");
  await f.app.close();
  const app = createBackendApp(f.app.config, options);
  try {
    const send = (content: string, topicKey: string) => {
      ms += 60_000;
      return app.services.autonomy.shareMessage(f.roleId, {executionId, content, topicKey, candidateId:randomUUID()});
    };
    assert.equal(send("记得刷清漆。", "下午茶").status, "cancelled");
    assert.equal(send("我刚刷清漆，才发现窗边的颜色更深。", "刷清漆").status, "delivered");
    add("还是请再提醒我刷清漆吧。");
    assert.equal(send("清漆记得刷一下。", "门框").status, "delivered");
    assert.equal(send("现在该收工具啦。", "收工").status, "cancelled");
    assert.equal(send("楼下多了辆自行车。", "收工具").status, "delivered");
  } finally { await app.close(); }
});

test("编辑产生新原件，改口只在原件有效时解除静默", async t => {
  let ms = Date.parse("2027-09-27T17:17:00Z");
  const f = createFixture([[{type:"text_delta",text:"行，我先收摊。"}, {type:"completed",stopReason:"stop"}]],
    {now:()=>new Date(ms),timeZone:"Europe/Paris"});
  t.after(() => f.close());
  const {app, roleId, windowId} = f;
  const executionId = activity(f);
  const send = (content: string) => app.services.autonomy.shareMessage(roleId, {content,executionId});
  const {message} = app.conversation.submitMessage(roleId,windowId,{submissionId:randomUUID(),
    sourcePlatform:"nowadays",channel:"phone",content:"我去摆摊。"});
  await app.conversation.waitForIdle(roleId);
  ms += 120_000;
  app.conversation.editLatestUserMessage(roleId,windowId,message.messageId,"今夜要清点库存，别给我发了。");
  assert.equal(send("那串流苏好像多了两颗珠子。").status, "cancelled");
  ms += 35_000;
  const ok = seedEvent(f, {content:"现在可以给我发短信了。",occurredAt:new Date(ms).toISOString(),
    title:"库存核对",summary:"休息"});
  assert.equal(send("石头的颜色像葡萄。").status, "delivered");
  app.roleAccess.withStore(roleId,({business:{db}}) =>
    db.prepare("UPDATE experience_references SET status='revoked' WHERE evidence_id=?").run(ok.evidenceId));
  assert.equal(send("灯泡灭了一个。").status, "cancelled");
  ms = Date.parse("2027-09-28T05:01:00Z");
  assert.equal(send("棚子支起来了。").status, "delivered");
});

test("剧情、第三方输入和失效原件都不能替玩家禁言", async t => {
  let ms = Date.parse("2027-10-11T02:00:00Z");
  const f = createFixture([], {now:()=>new Date(ms)});
  t.after(() => f.close());
  const {app, roleId} = f;
  const executionId = activity(f);
  const add = (content: string, sourcePlatform:"nowadays"|"qq"="nowadays") =>
    seedEvent(f,{content,sourcePlatform,occurredAt:new Date(ms+=42_000).toISOString(),title:"水族馆",summary:"维修排班"});
  const story = add("今天别再打扰我了。");
  const edited = add("以后别再提醒我冲滤网。");
  add("请不要给我发消息。","qq");
  add("店长说：“今晚不要联系我。”");
  app.roleAccess.withStore(roleId,({business:{db}}) => {
    db.prepare("UPDATE experience_references SET story_time='' WHERE evidence_id=?").run(story.evidenceId);
    db.prepare("UPDATE experience_references SET content_hash='stale' WHERE evidence_id=?").run(edited.evidenceId);
  });
  assert.equal(app.services.autonomy.shareMessage(roleId,{executionId,content:"该冲滤网了。"}).status,"delivered");
});

test("本地静默跨午夜，限时指令到点结束，后置转述和反事实没有约束力", () => {
  const zone = "America/New_York";
  const createdAt = "2027-03-14T03:15:00.000Z";
  const restricted = (content:string, now:string, body:string) =>
    contactStopped([{content,createdAt}],body,now,zone);
  assert.ok(restricted("今晚不要再发消息来打扰我。","2027-03-14T07:25:00Z","热气球升起来了。"));
  assert.ok(!restricted("今夜别联系我。","2027-03-14T11:00:00Z","已经落地了。"));
  assert.ok(restricted("接下来两个小时请别发信息。","2027-03-14T05:14:00Z","集合点换到了北门。"));
  assert.ok(!restricted("半小时内请不要找我。","2027-03-14T03:45:00Z","迎风面亮了。"));
  assert.ok(restricted("你又提尾款了，别再提这个了。","2027-03-14T03:48:00Z","尾款有着落吗？"));
  for (const text of ["“别给我发消息”是同事说的。","如果我说今晚别联系我，你会怎么办？",
    "我没让你别提醒我拿帽子。","*扮演店员说*“不要再提醒我拿帽子。”","不用取消拿帽子的提醒。"])
    assert.ok(!restricted(text,"2027-03-14T04:00:00Z","记得拿帽子。"),text);
});

test("晚间十二点是当晚结束的当地午夜，普通钟点和白天十二点仍按原时限", () => {
  const stopped = (content: string, at: string) => contactStopped([
    { content, createdAt: "2033-12-31T20:00:00+08:00" },
  ], "寄存牌找到了。", at + "+08:00", "Asia/Shanghai");
  const rule = "我在校对，今晚十二点前别联系我。";
  assert.equal(stopped(rule, "2033-12-31T20:01:00"), true);
  assert.equal(stopped(rule, "2033-12-31T23:59:59"), true);
  assert.equal(stopped(rule, "2034-01-01T00:00:00"), false);
  assert.equal(stopped("今天晚上十二点半前不要发消息。", "2034-01-01T00:29:59"), true);
  assert.equal(stopped("今天晚上十二点半前不要发消息。", "2034-01-01T00:30:00"), false);
  assert.equal(stopped("今晚十点前请别找我。", "2033-12-31T22:00:00"), false);
  assert.equal(stopped("今天十二点前别联系我。", "2033-12-31T20:01:00"), false);
});
