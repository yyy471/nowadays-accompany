import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import { cognitionActions } from "../../src/application/mobile/mobile-cognition-review.js";
import { StoryChoiceStore } from "../../src/storage/conversation/story-choice-store.js";
import { desktopReplyHistory } from "../../src/storage/role/mobile-history.js";
import { createFixture, ScriptedChatModel, type Fixture } from "../fixtures/conversation-fixture.js";
import { answer, pairedChat } from "../fixtures/paired-chat.js";

async function pair(t: TestContext, f: Fixture, admin = true) {
  const {app,roleId,windowId} = f;
  if (admin) app.roleAccess.withStore(roleId,({business}) =>
    business.db.prepare("UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId));
  const {host,id,chat,phone,route} = await pairedChat(t,f);
  app.conversation.setMobileCognition(host.mobile.cognition);
  const allow = () => host.mobile.manageCognition("update-cognition", cognitionActions["update-cognition"].parse({
    deviceId:id, chatId:chat.chatId, expectedScopeVersion:1, expectedPolicyVersion:0,
    enabled:true, sources:["mobileSms"], destinations:["desktopRp"], categories:["preference"],
  }));
  if (admin) allow();
  return {
    allow, calls:(f.model as ScriptedChatModel).requests,
    revoke: () => host.mobile.manageCognition("revoke-cognition", {
      deviceId: id, chatId: chat.chatId, expectedScopeVersion: 2, expectedPolicyVersion: 1,
    }),
    async desktop(content:string) {
      const {message} = app.conversation.submitMessage(roleId,windowId,{
        submissionId:randomUUID(),sourcePlatform:"nowadays",channel:"scene",content,
      });
      await app.conversation.waitForIdle(roleId);
      return message.messageId;
    },
    async sms(text:string) {
      const result = await phone.signed(id,"POST",route,{submissionId:randomUUID(),scopeVersion:admin ? 2 : 1,text});
      assert.equal(result.status,200);
      await app.conversation.waitForIdle(roleId);
    },
  };
}

test("故事续写带工具时只取普通桌面现场，授权中和撤权后均不复用跨端只读摘录与待选问句", async t => {
  const local = "你愿意替魔术师拉开幕布吗？";
  const shared = "你愿意拿麦芽糖换我的彩带吗？";
  const channels: (string | undefined)[] = [];
  const f = createFixture([local, "我还在路上。", "铜铃藏在袖筒里。" + shared, "帷幔轻轻晃动。", "灯光暗了。"].map(answer), {
    createTurnEngine(deps, checkpoints) {
      channels.push(deps.executionChannel);
      return new AgentGraphRunner(deps, checkpoints);
    },
  });
  const { app, roleId, windowId } = f;
  app.services.roles.updateWindowSettings(roleId, windowId, { dialogueMode: "story", storyAutoContinue: true });
  const { desktop, sms, calls, revoke } = await pair(t, f);
  const first = await desktop("戏班子要开场了。");
  await sms("我喜欢麦芽糖。河堤上有狐狸。");
  await desktop("后台的箱子好沉。");
  assert.match(calls[2]!.system, /麦芽糖/);
  assert.deepEqual(calls[2]!.tools, []);
  assert.ok(app.services.messages.list(roleId, windowId, null, 20).items.some(m => m.content.includes(shared)));

  const advance = async () => {
    app.conversation.submitStoryContinue(roleId, windowId, { submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
    const request = calls.at(-1)!;
    assert.ok(request.tools.length > 0);
    assert.ok(request.turnContext?.includes(local));
    assert.match(JSON.stringify(request.messages), /后台的箱子好沉/);
    assert.doesNotMatch(JSON.stringify(request), /麦芽糖|狐狸|铜铃|袖筒|彩带/);
  };
  await advance();
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const choices = new StoryChoiceStore(db, roleId);
    const now = new Date().toISOString();
    assert.deepEqual(choices.project(windowId, now, []).pendingPlayerChoices, [local]);
    // 模拟旧版已收录的待选项。复用旧索引、按剧情时钟回放时都要核对权限。
    const inserted = db.prepare(`INSERT INTO story_player_choices
      (choice_id, role_id, window_id, source_message_id, source_sequence, question, status, updated_at)
      SELECT m.message_id || ':0', ?, m.window_id, m.message_id, m.sequence, ?, 'open', ?
      FROM messages m JOIN mobile_cognition_deliveries d USING(execution_id)
      WHERE m.window_id=? AND m.sender='assistant' AND d.channel='desktopRp' AND d.invalidated_at IS NULL`)
      .run(roleId, shared, now, windowId);
    assert.equal(inserted.changes, 1);
    assert.deepEqual(choices.project(windowId, now, []).pendingPlayerChoices, [local]);
    assert.deepEqual(choices.project(windowId, now, [], new Set([first])).pendingPlayerChoices, [local]);
  });
  revoke();
  await advance();
  assert.deepEqual(channels, ["desktop_privileged", "mobile", "desktop_rp_readonly", "desktop_privileged", "desktop_privileged"]);
});

test("桌面只读续聊保留本窗现场原话，手机原文和共享派生回答不会混入后续历史", async t => {
  const channels:(string|undefined)[] = [];
  const f = createFixture([answer("靠栏杆会稳些。"),answer("我先去排队。"),answer("我猜是北岸。"),
    answer("你说的是侧轮。"),answer("我没听见汽笛。"),answer("知道了。")], {
    createTurnEngine(deps,checkpoints) {
      channels.push(deps.executionChannel);
      return new AgentGraphRunner(deps,checkpoints);
    },
  });
  const {desktop,sms,calls} = await pair(t,f);
  await desktop("渡船的甲板好滑。");
  await sms("我喜欢纸做的船。刚才经过一片红树林。");
  await desktop("我刚才指给你看的那台侧轮还在转。");
  await desktop("你猜它叫什么？");
  await sms("开船前那一声响你听见了吗？");
  await desktop("之前的任务还在吗？");
  assert.deepEqual(channels,["desktop_privileged","mobile","desktop_rp_readonly","desktop_rp_readonly","mobile","desktop_privileged"]);
  const next = calls[3]!;
  assert.deepEqual(next.tools,[]);
  assert.match(next.system,/纸做的船/);
  assert.doesNotMatch(JSON.stringify(next),/红树林|先去排队|我猜是北岸/);
  assert.deepEqual(next.messages.map(m => m.role),["user","assistant","user","user"]);
  assert.match(next.messages[0]!.content,/甲板好滑/);
  assert.match(next.messages[1]!.content,/栏杆会稳/);
  assert.match(next.messages[2]!.content,/侧轮还在转/);
  assert.match(next.messages[3]!.content,/猜它叫什么/);
  assert.doesNotMatch(JSON.stringify(calls[4]),/甲板好滑|侧轮|北岸/);
  assert.doesNotMatch(JSON.stringify(calls[5]),/纸做的船|红树林|我猜是北岸|你说的是侧轮/);
});

test("只读生成期间撤下本地上句，不发布依赖旧原话的回答", async t => {
  let withdraw: () => void;
  const f = createFixture([answer("我去拿笔。"), answer("留在桌子上。"), () => {
    withdraw();
    return answer("印章刻成石榴吧。");
  }]);
  const {desktop,sms,calls} = await pair(t,f);
  await sms("我喜欢桃木。");
  const original = await desktop("布袋里放了两枚印章。");
  withdraw = () => f.app.roleAccess.withStore(f.roleId,({business}) =>
    business.db.prepare("UPDATE messages SET deleted_at=? WHERE message_id=?").run(new Date().toISOString(),original));
  await desktop("你想在上面刻个什么？");
  assert.match(JSON.stringify(calls[2]!.messages),/两枚印章/);
  const visible = f.app.services.messages.list(f.roleId,f.windowId,null,20).items;
  assert.ok(!visible.some(m => m.content.includes("刻成石榴")));
});

test("普通角色不能取得桌面共享通道，双向请求各自只见本端", async t => {
  const f = createFixture([answer("先把梯子放稳。"),answer("想尝尝吗？"),answer("好。")]);
  const {allow,desktop,sms,calls} = await pair(t,f,false);
  const denied = {status:403,code:"MOBILE_COGNITION_ADMIN_ONLY"};
  assert.throws(allow,denied);
  await desktop("西墙的挂钟停了。");
  await sms("我喜欢玫瑰酥。");
  await desktop("还差一节电池。");
  assert.doesNotMatch(JSON.stringify(calls[1]),/挂钟|梯子/);
  assert.doesNotMatch(JSON.stringify(calls[2]),/玫瑰酥|想尝尝/);
  f.app.roleAccess.withStore(f.roleId,({business}) =>
    assert.throws(() => desktopReplyHistory(business.db,f.roleId,f.windowId,7),denied));
});

test("只读现场按来句回拨，用户原话锚定在所写时刻且不改账本", async t => {
  const f = createFixture(["在北窗。", "熏好的茶叶运走了。", "收到。", "你稍等。"].map(answer));
  const { desktop, sms, calls } = await pair(t, f);
  function move(storyTime: string) {
    const { state, version } = f.app.conversation.getWindowSceneState(f.roleId, f.windowId);
    f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, {
      state: { ...state, timeAndScene: { ...state.timeAndScene, clockMode: "story", storyTime } }, expectedVersion: version,
    });
  }
  move("第1天上午");
  await desktop("滤网搁哪儿了？");
  move("第9天晚上");
  await desktop("骡队出山了。");
  await sms("我喜欢紫苏梅子。");
  const id = await desktop("【场景：第5天午后，茶棚】还有空杯子吗？");
  assert.deepEqual(calls[3]!.tools, []);
  assert.match(calls[3]!.system, /紫苏梅子/u);
  assert.match(JSON.stringify(calls[3]!.messages), /滤网/u);
  assert.doesNotMatch(JSON.stringify(calls[3]), /骡队|运走/u);
  assert.equal(f.app.conversation.getWindowSceneState(f.roleId, f.windowId).state.timeAndScene.storyTime, "第9天晚上");
  f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    assert.equal(business.db.prepare("SELECT story_time FROM experience_references WHERE source_id=?")
      .pluck().get(id), "第5天午后");
  });
});

test("授权后的只读现场按剧情坐标选取原话，回拨前后保留玩家的时序与手机授权", async t => {
  const f = createFixture(["放在书架后面。", "册子里少了一页。", "我记住了。", "我去叫人。", "先听你的。", "我自己看吧。"].map(answer));
  const { desktop, sms, calls } = await pair(t, f);
  function move(storyTime: string) {
    const { state, version } = f.app.conversation.getWindowSceneState(f.roleId, f.windowId);
    f.app.conversation.updateWindowSceneState(f.roleId, f.windowId, {
      state: { ...state, timeAndScene: { ...state.timeAndScene, clockMode: "story", storyTime } }, expectedVersion: version,
    });
  }
  move("第2天 11:00");
  await desktop("棉线还在吗？");
  move("第12天 18:20");
  await desktop("旧名册藏在夹层。");
  await sms("我喜欢青柠。");
  assert.doesNotMatch(JSON.stringify(calls[2]), /棉线|旧名册|夹层/);
  move("第7天 13:10");
  const first = await desktop("楼下有匹白马。");
  assert.ok(calls[3]!.system.includes("青柠"));
  assert.deepEqual(calls[3]!.tools, []);
  assert.match(JSON.stringify(calls[3]), /棉线/);
  assert.doesNotMatch(JSON.stringify(calls[3]), /夹层|少了一页/);
  f.app.roleAccess.withStore(f.roleId, ({ business }) => {
    assert.equal(business.db.prepare("SELECT story_time FROM experience_references WHERE source_id=?")
      .pluck().get(first), "第7天 13:10");
  });
  move("第3天 06:20");
  await desktop("还有多久才出发？");
  assert.doesNotMatch(JSON.stringify(calls[4]), /白马|夹层|叫人/);
  move("第12天 18:20");
  await desktop("那边的事你想好了吗？");
  assert.match(JSON.stringify(calls[5]), /旧名册藏在夹层/);
  assert.match(JSON.stringify(calls[5]), /楼下有匹白马/);
  assert.doesNotMatch(JSON.stringify(calls[5]), /我去叫人|先听你的/);
});
