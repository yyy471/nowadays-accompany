import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { pairedChat, answer } from "../fixtures/paired-chat.js";
import { createFixture, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { segmented } from "../../src/domain/mobile-segments.js";
import { openBusinessDatabase } from "../../src/storage/core/schema-business-migrations-v2.js";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("V82 升 V84 不改变旧批次，部分安装重跑和二次打开均幂等", t => {
  const dir = mkdtempDisposableSync(join(tmpdir(),"nd-m4-"));
  t.after(() => dir.remove());
  const path = join(dir.path,"test.db");
  const db = openBusinessDatabase(path).db;
  db.exec(`DROP TABLE mobile_bursts;
    INSERT INTO mobile_reply_batches(batch_id,chat_id,state,state_version,updated_at) VALUES('b','c','queued',3,1);
    PRAGMA user_version=82`);
  db.close();
  for (let i=0;i<3;i++) {
    const next = openBusinessDatabase(path).db;
    try {
      assert.equal(next.pragma("user_version",{simple:true}),84);
      assert.equal(next.prepare("SELECT state_version FROM mobile_reply_batches").pluck().get(),3);
      assert.equal(next.prepare("SELECT count(*) FROM mobile_bursts").pluck().get(),0);
      assert.deepEqual(next.pragma("foreign_key_check"),[]);
      if (!i) next.exec("PRAGMA user_version=82");
    } finally { next.close(); }
  }
});

test("连续三句原话一次派发、三份快照和同一正式回复，迟到编号拒绝", async t => {
  const f = createFixture([answer("我在。想哭就哭吧。")]);
  const {phone,id,route,waitFor,state} = await pairedChat(t,f);
  assert.equal(state.features.burst.quietMs,800);
  const burstId = randomUUID(), submissionIds = [randomUUID(),randomUUID(),randomUUID()];
  const send = (text:string, i:number) => phone.signed(id,"POST",route,{ scopeVersion:1,text,
    submissionId:submissionIds[i] ?? randomUUID(),burstId,burstVersion:1,burstOrdinal:i+1,replyMode:"burst" });
  for (const [i,text] of ["我没事","真的","就是有点想哭"].entries()) {
    const response = await send(text,i);
    assert.equal(response.status,200,JSON.stringify(response.data));
  }
  const messages = await waitFor(4);
  assert.deepEqual(messages.map(m=>m.text),["我没事","真的","就是有点想哭","我在。想哭就哭吧。"]);
  const calls = (f.model as ScriptedChatModel).requests;
  assert.equal(calls.length,1);
  assert.match(JSON.stringify(calls[0]),/我没事.*真的.*就是有点想哭/);
  assert.equal(messages[3]!.segments?.length,2);
  const status = await phone.signed(id,"POST",route.replace(/messages$/,"reply-status"),{scopeVersion:1,submissionIds});
  for(const row of status.data.replyUpdates) assert.equal(row.replyRefs[0].messageId,messages[3]!.messageId);
  assert.equal(status.data.replyUpdates.length,3);
  assert.equal(new Set(status.data.replyUpdates.map((r:{batchId:string})=>r.batchId)).size,1);
  assert.equal((await send("迟到了",3)).data.error.code,"MOBILE_BURST_CLOSED");
  assert.equal((await send("我没事",0)).status,200);
  f.app.roleAccess.withStore(f.roleId,({business:{db}})=>{
    assert.equal(db.prepare("SELECT count(*) FROM mobile_execution_inputs").pluck().get(),3);
    assert.equal(db.prepare("SELECT phase FROM mobile_bursts").pluck().get(),"committed");
  });
});

test("合批只接受同一引用与连续窗口，越界或混入桌面消息不能另起收费轮次", async t=>{
  const f=createFixture([answer("原文。"),answer("我在听。")]);
  const {phone,id,route,send,waitFor}=await pairedChat(t,f);
  await send("先前的话");
  const lines=await waitFor(2);
  const ref={messageId:lines[1]!.messageId,revision:lines[1]!.revision};
  const burstId=randomUUID();
  const push=(ordinal:number,replyTo?:typeof ref,text="后来呢")=>phone.signed(id,"POST",route,{
    scopeVersion:1,submissionId:randomUUID(),text,burstId,burstOrdinal:ordinal,burstVersion:1,replyTo});
  assert.equal((await push(1,ref)).status,200);
  assert.equal((await push(2)).data.error.code,"MOBILE_BURST_CLOSED");
  assert.equal((await push(3,ref)).data.error.code,"MOBILE_BURST_CLOSED");
  assert.equal((await push(2,ref)).status,200);
  f.app.roleAccess.withStore(f.roleId,({business})=>{
    const now=new Date().toISOString();
    const e=business.createExecution({roleId:f.roleId,windowId:f.windowId,triggerType:"user_message"});
    business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(e.executionId);
    business.db.prepare(`INSERT INTO messages (message_id,window_id,sender,content,channel,source_platform,
      status,sequence,submission_id,created_at,updated_at,processed_by_execution_id)
      VALUES (?,?,'user','桌面插入','scene','nowadays','received',(SELECT max(sequence)+1 FROM messages),?,?,?,?)`)
      .run(randomUUID(),f.windowId,randomUUID(),now,now,e.executionId);
  });
  assert.equal((await push(3,ref)).data.error.code,"MOBILE_BURST_CLOSED");
  assert.equal((await waitFor(5)).at(-1)!.text,"我在听。");
  const calls=(f.model as ScriptedChatModel).requests;
  assert.equal(calls.length,2);
  assert.doesNotMatch(JSON.stringify(calls[1]),/桌面插入/);
});

test("分段不截断字素，标记、坏代理对降级，总等待有界", () => {
  const split = (text:string) => segmented({chatId:"c",messageId:"m",revision:1,text,sender:"role",
    senderName:"甲",memberId:"a",createdAt:"now"}).segments;
  const text = "👨‍👩‍👧‍👧。好！e\u0301。明天？再见。";
  const slices = split(text)!;
  assert.equal(slices.length,4);
  assert.deepEqual(slices.map(s=>text.slice(s.startOffset,s.endOffset)),["👨‍👩‍👧‍👧。","好！","e\u0301。","明天？再见。"]);
  assert.ok(slices.reduce((sum,s)=>sum+s.pauseAfterMs,0)<=2400);
  assert.equal(split("好。<tool>"),undefined);
  assert.equal(split("好。\ud800"),undefined);
});

test("同步重算旧前缀、未读索引不依赖末条，引用修订变化拒绝", async t => {
  const f=createFixture([answer("第一封。"),answer("第二封。")]);
  const {phone,id,chat,send,waitFor,route}=await pairedChat(t,f);
  const view=async(baseCursor?:string)=> (await phone.signed(id,"POST","/mobile/v1/view-sync",
    {scopeVersion:1,activeChatId:chat.chatId,baseCursor})).data.activePatch;
  await send("一"); const lines=await waitFor(2);
  const initial=await view();
  assert.equal(initial.mode,"replace");
  assert.equal((await view(initial.cursor)).mode,"same");
  await send("二"); await waitFor(4);
  const appended=await view(initial.cursor);
  assert.equal(appended.mode,"append"); assert.equal(appended.prefixVerified,true);
  assert.equal(appended.messages.length,2);
  const inbox=async()=> (await phone.signed(id,"GET","/mobile/v1/notice-inbox?scopeVersion=1")).data.notices;
  assert.equal((await inbox()).length,2);
  const ref={messageId:lines[1]!.messageId,revision:lines[1]!.revision};
  assert.equal((await phone.signed(id,"POST",route.replace(/messages$/,"locate"),{scopeVersion:1,...ref})).status,200);
  f.app.roleAccess.withStore(f.roleId,({business:{db}})=>db.prepare("UPDATE messages SET content='修改' WHERE message_id=?").run(ref.messageId));
  assert.equal((await view(appended.cursor)).mode,"replace");
  assert.equal((await phone.signed(id,"POST",route,{scopeVersion:1,submissionId:randomUUID(),text:"引用",replyTo:ref})).data.error.code,"MOBILE_REFERENCE_CHANGED");
});

for (const allowImages of [true,false]) test("非主角色不能借图片选留或摘要入口扩大认知 allowImages="+allowImages,async t=>{
  const {phone,id,route}=await pairedChat(t,undefined,{allowImages});
  for(const [op,body] of [["images",{submissionId:randomUUID(),dataBase64:"x",retention:"rememberTopic"}],
    ["image-topic",{messageId:"m",revision:1,summary:"只留这一条"}]] as const) {
    const res=await phone.signed(id,"POST",route.replace(/messages$/,op),{scopeVersion:1,...body});
    assert.equal(res.status,403);
    assert.equal(res.data.error.code,"MOBILE_COGNITION_ADMIN_ONLY");
  }
});

test("合批中间一条取消约定也在回复事务中留存失效依据",async t=>{
  const f=createFixture([answer("知道了。"),answer("收到。")]);
  const {phone,id,route,send,waitFor}=await pairedChat(t,f);
  await send("约好了明天一起去书店。");
  await waitFor(2);
  const burstId=randomUUID();
  for (const [i,text] of ["等一下。","取消了。","改天再说。"].entries()) {
    const res=await phone.signed(id,"POST",route,{scopeVersion:1,text,submissionId:randomUUID(),
      burstId,burstVersion:1,burstOrdinal:i+1,replyMode:"burst"});
    assert.equal(res.status,200);
  }
  const messages=await waitFor(6);
  f.app.roleAccess.withStore(f.roleId,({business:{db}})=>{
    assert.deepEqual(db.prepare("SELECT i.state,l.target_id FROM mobile_cognition_items i JOIN mobile_cognition_sources s ON s.source_id=i.item_id JOIN mobile_cognition_links l ON l.item_id=i.item_id WHERE s.ref_id=? AND s.revoked_at IS NOT NULL").get(messages[0]!.messageId),
      {state:"cancelled",target_id:messages[3]!.messageId});
  });
});

test("合批中间一条超过160字取消约定也在回复事务中留存失效依据",async t=>{
  const f=createFixture([answer("好，记下了。"),answer("那改天再去。")]);
  const {phone,id,route,send,waitFor}=await pairedChat(t,f);
  await send("约好了明天一起去书店。");
  await waitFor(2);
  const longCancel = "取消了，明天去不了书店，".padEnd(165, "因为临时加班要改材料，");
  const burstId=randomUUID();
  for (const [i,text] of ["等一下。",longCancel,"改天再说。"].entries()) {
    const res=await phone.signed(id,"POST",route,{scopeVersion:1,text,submissionId:randomUUID(),
      burstId,burstVersion:1,burstOrdinal:i+1,replyMode:"burst"});
    assert.equal(res.status,200);
  }
  const messages=await waitFor(6);
  f.app.roleAccess.withStore(f.roleId,({business:{db}})=>{
    assert.deepEqual(db.prepare("SELECT i.state,l.target_id FROM mobile_cognition_items i JOIN mobile_cognition_sources s ON s.source_id=i.item_id JOIN mobile_cognition_links l ON l.item_id=i.item_id WHERE s.ref_id=? AND s.revoked_at IS NOT NULL").get(messages[0]!.messageId),
      {state:"cancelled",target_id:messages[3]!.messageId});
  });
});

test("正式短信、历史投影和分段均不泄漏控制帧",async t=>{
  const raw="好的。[[control:secret]][[control]]隐藏[[/control]]明天见！[[nd:scene]]{\"subtext\":\"隐藏\"}[[/nd:scene]]<tool>隐藏</tool>下次聊！";
  const f=createFixture([answer(raw)]);
  const {send,waitFor}=await pairedChat(t,f);
  await send("明天见");
  const expected="好的。明天见！下次聊！";
  const messages=await waitFor(2);
  assert.equal(messages[1]?.text,expected);
  assert.equal(segmented({...messages[1]!,text:raw}).text,expected);
  f.app.roleAccess.withStore(f.roleId,({business:{db}})=>assert.equal(
    db.prepare("SELECT content FROM messages WHERE message_id=?").pluck().get(messages[1]!.messageId),expected));
});
