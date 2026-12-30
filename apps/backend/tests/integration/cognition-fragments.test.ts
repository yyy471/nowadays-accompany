import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { projectEvidence } from "../../src/application/memory/cognition-projection.js";
import { cognitionActions } from "../../src/application/mobile/mobile-cognition-review.js";
import { policy, type MobileCognitionPolicy } from "../../src/domain/mobile-cognition.js";
import { createFixture, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { answer, pairedChat } from "../fixtures/paired-chat.js";

function projection(category:MobileCognitionPolicy["categories"][number], disclosure:"summary"|"excerpt") {
  const p = policy.parse({ enabled:true, grantId:randomUUID(), version:1, validFrom:1, fromSequence:1, fromOrdinal:1,
    sourceEpoch:randomUUID(), permittedWitnesses:["xiacheng"], audienceVersion:randomUUID(),
    categories:[category], sources:["selectedCalls"], disclosure, revokedAt:null });
  return (text:string, revision = "1") => projectEvidence(p,[{
    ref:"record", revision, text, at:1000, speaker:"role", source:"selectedCalls",
  }],1500);
}

test("选留片段沿用原件身份，摘要与摘录均先逐项核准，保留称谓和否定", () => {
  const excerpt = projection("preference","excerpt");
  const first = excerpt("我不喜欢软皮封面，我上周退了社团，我喜欢整张牛皮纸。")[0]!;
  assert.equal(first.summary,"我不喜欢软皮封面…我喜欢整张牛皮纸。");
  assert.equal(first.speaker,"role");
  const revised = excerpt("我不喜欢软皮封面，我周四整天不在，我喜欢整张牛皮纸。","2")[0]!;
  assert.equal(revised.summary,first.summary);
  assert.notEqual(revised.itemId,first.itemId);
  assert.equal(projection("commitment","summary")("我很紧张,我们说好周六去搭棚。")[0]?.summary,"我们说好周六去搭棚。");
  assert.equal(projection("emotion","excerpt")("我们约定赛前半小时碰面，我有点担心。")[0]?.summary,"我有点担心。");
  assert.equal(projection("experience","summary")("我整理完了行李，我最爱条纹布。")[0]?.summary,"我整理完了行李");
  assert.equal(projection("experience","excerpt")("穿过门洞，光落在那排旧画框上。")[0]?.summary,"穿过门洞，光落在那排旧画框上。");
});

test("转述、条件、反语、依赖前句的否定或并列不拆成新的越权事实", () => {
  const preferences = projection("preference","summary");
  for (const text of ["售票员说：“我喜欢后排，尤其是角落。”","假如临时停航，我喜欢坐夜车。",
    "我并非否认，我喜欢银色。","我喜欢刚刷过的墙才怪。","我答应帮你找最爱的贴纸。",
    "我喜欢软底鞋而且我换了住处。","我记下了那间铺子，我喜欢那里的摆设。"])
    assert.deepEqual(preferences(text),[],text);
  assert.deepEqual(projection("experience","excerpt")("我喜欢圆领，白袖口和细纽扣。"),[]);
});

test("主窗与手机只互送授权的偏好分句，撤下原件后已准备的投影失效", async t => {
  const f = createFixture([answer("我留一张空凳。"),answer("小心指尖。"),answer("我倒习惯用短的。")]);
  const {app,roleId,windowId} = f;
  app.roleAccess.withStore(roleId,({business}) =>
    business.db.prepare("UPDATE roles SET builtin_key='xiacheng' WHERE role_id=?").run(roleId));
  const {host,id,chat,phone,route} = await pairedChat(t,f);
  const authority = host.mobile.cognition;
  app.conversation.setMobileCognition(authority);
  host.mobile.manageCognition("update-cognition",cognitionActions["update-cognition"].parse({
    deviceId:id,chatId:chat.chatId,expectedScopeVersion:1,expectedPolicyVersion:0,enabled:true,
    categories:["preference"],disclosure:"excerpt",
  }));
  const say = async (content:string) => {
    app.conversation.submitMessage(roleId,windowId,{content,channel:"scene",sourcePlatform:"nowadays",submissionId:randomUUID()});
    await app.conversation.waitForIdle(roleId);
  };
  await say("我把铺面转租了，我喜欢竹编长凳。");
  const result = await phone.signed(id,"POST",route,{scopeVersion:2,submissionId:randomUUID(),
    text:"我喜欢长柄刻刀，我刚拿到了退学证明。"});
  assert.equal(result.status,200);
  await app.conversation.waitForIdle(roleId);
  await say("你惯用哪一种？");
  const calls = (f.model as ScriptedChatModel).requests;
  assert.match(calls[1]!.system,/我喜欢竹编长凳/);
  assert.doesNotMatch(JSON.stringify(calls[1]),/铺面转租/);
  assert.match(calls[2]!.system,/我喜欢长柄刻刀/);
  assert.doesNotMatch(JSON.stringify(calls[2]),/退学证明/);
  assert.deepEqual(calls[2]!.tools,[]);
  app.roleAccess.withStore(roleId,({business:{db}}) => {
    const prepared = authority.prepare(db,roleId,windowId,"desktopRp")!;
    db.prepare("UPDATE messages SET deleted_at=? WHERE message_id=?").run(new Date().toISOString(),result.data.messageId);
    assert.throws(prepared.check,{code:"MOBILE_COGNITION_CHANGED"});
    assert.deepEqual(authority.prepare(db,roleId,windowId,"desktopRp")?.items,[]);
  });
});
