import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ModelEvent } from "../../src/domain/model.js";
import { playerBoundary } from "../../src/domain/scene-agreement.js";
import { publicRoomSceneText } from "../../src/domain/player-input.js";
import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

for (const [name, quote, message, revoked] of [
  ["多段台词夹着动作", "以后可以公开我们的合照。", "“等一下。”*我摇头*“我撤回同意。”", "我撤回同意。"],
  ["公开表态前夹着心声", "以后可以转发我的手稿。", "*心声：手指有点发麻*“我现在撤回同意。”", "我现在撤回同意。"],
  ["动作和心声紧贴且同段先问后撤", "以后可以分享我的音轨。", "*我关上窗**心声：他还在录吗*“麦克风关了吗？我撤回同意。”", "我撤回同意。"],
  ["无标记的话里先问后撤", "以后可以发布我的肖像。", "展览哪天开？我现在撤回同意。", "我现在撤回同意。"],
] as const) {
  test(name + "时，撤回立即替换已核实的许可，下一轮只投影现行条件", async t => {
    const agreement = { source: "U1", quote, reply: "好。" };
    const model = new ScriptedChatModel([
      "“好。”[[nd:scene]]" + JSON.stringify({ agreement }) + "[[/nd:scene]]",
      "“先搁这儿吧。”[[nd:scene]]{}[[/nd:scene]]",
      "“在抽屉里。”[[nd:scene]]{}[[/nd:scene]]",
    ].map((text): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }]));
    const f = createFixtureWithModel(model);
    t.after(() => f.close());
    const { app, roleId, windowId } = f;
    app.roleAccess.withStore(roleId, ({ business }) =>
      new RoleDialoguePresetStore(business.db, roleId).saveConfig({ legacySceneLedgerEnabled: true }, null));
    const send = async (content: string) => {
      app.conversation.submitMessage(roleId, windowId, { content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID() });
      await app.conversation.waitForQuiescent(roleId);
      return app.conversation.getWindowSceneState(roleId, windowId).state.relationshipAndTone.relationshipDynamics;
    };
    const before = await send(quote);
    assert.equal(before, "双方说定（用户提议「" + quote + "」，角色应允「好。」）");
    const marker = "用户撤回同意「" + revoked + "」";
    assert.equal(await send(message), marker);
    assert.equal(await send("钥匙放哪儿了？"), marker);
    const next = model.requests[2]!.turnContext!;
    assert.ok(next.includes(marker) && !next.includes(before));
    assert.doesNotMatch(JSON.stringify(model.requests), /手指有点发麻|他还在录吗/u);
    if (message.startsWith("*我关上窗")) assert.match(JSON.stringify(model.requests[1]), /我关上窗/u);
  });
}

test("心声与动作在两侧相邻都保留公开表演，内嵌强调不能提前结束心声", () => {
  for (const [msg,shown] of [
    ["*心声：柜台少了一张票**我把包抱紧*“稍等。”", "*我把包抱紧*“稍等。”"],
    ["*我推开门**我暗想别叫人瞧见**我拉上门帘*", "*我推开门**我拉上门帘*"],
    ["“过来吧。”*心声：**不能**再弄丢了*“慢点。”", "“过来吧。”“慢点。”"],
    ["*心声：还没拿齐**我弯下腰*", "*我弯下腰*"],
  ] as const) assert.equal(publicRoomSceneText(msg),shown);
});

test("星号强调的心声不产生空标记，心声内未写完的强调也不能泄漏", () => {
  assert.equal(publicRoomSceneText("**心声：船已过桥**“灯还亮着。”"),"“灯还亮着。”");
  assert.equal(publicRoomSceneText("“别往前走。”*我暗想桥上有**陌生人"),"“别往前走。”");
  assert.equal(publicRoomSceneText("*心声：记错日期了**我叠好日历*“下个月吧。”"),"*我叠好日历*“下个月吧。”");
});

test("带问号的转引不会切出独立撤回，只有本人正式表态有效", () => {
  const previous = "双方约好可以转发练习视频。";
  const apply = (line: string) => playerBoundary({userLines:[line],previous,roleName:"何晏",reply:"我知道了。"});
  for (const s of ["搭档写道：“看到了吗？我撤回同意。再联系。”", "朋友说：今天有空？我撤回同意。",
    "我翻到一页「听清楚了吧！我撤回同意。」", "“她念的是‘我撤回同意。’吗？”"]) assert.equal(apply(s),undefined,s);
  assert.equal(apply("“你还带着相机？我撤回同意。”"),"用户撤回同意「我撤回同意。」");
});

test("多段话中的代读、条件和疑问不撤约，明确撤回保留无关限制", () => {
  const limit = "双方约好不得外传借阅记录。";
  const permission = "双方约好可以公开展柜编号。";
  const previous = limit + "\n" + permission;
  const apply = (line: string) => playerBoundary({ userLines: [line], previous, roleName: "常安", reply: "“嗯？”" });
  for (const line of [
    "“请听。”*我翻开剧本照着念*“我撤回同意。”", "“稍等。”*我姐姐说*“我撤回同意。”",
    "“如果灯灭了，”*我指向开关*“我撤回同意。”", "“我撤回同意”*我停顿*“的话呢？”",
    "“信上写着：”*我把纸展开*“我撤回同意。”", "“我撤回同意”*我停顿*“了吗？”",
  ]) assert.equal(apply(line), undefined, line);
  assert.equal(apply("“我撤回同意。”（我合上册子）“别再拍照了。”"),
    limit + "\n用户撤回同意「我撤回同意。」\n用户单方边界「别再拍照了。」");
});
