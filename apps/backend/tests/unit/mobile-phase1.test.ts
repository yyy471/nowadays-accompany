import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { stripImagesWithNotice } from "../../src/application/conversation/agent-graph.js";
import { mobileWorldbook } from "../../src/application/conversation/roleplay/readonly-cognition.js";
import { publishMobileTurn } from "../../src/application/conversation/mobile-room-cognition.js";
import { mobileRoomVisible } from "../../src/application/conversation/room-mobile-scope.js";
import { callPrelude, liveBudget, personaBlocks } from "../../src/application/mobile/mobile-live-context.js";
import { afterglow, projectEvidence, type SharedEvidence } from "../../src/application/memory/cognition-projection.js";
import { categories, policy } from "../../src/domain/mobile-cognition.js";
import { worldbookRuntimeSchema } from "../../src/domain/worldbook.js";
import { replaySmsFacts, type RecallCandidate } from "../../src/domain/mobile-recall.js";
import type { MobileMessage } from "../../src/domain/mobile.js";
import type { RoomState, RoomTurn } from "../../src/domain/room-turn.js";
import { openAppDatabase } from "../../src/storage/core/schema-app.js";
import { openBusinessDatabase } from "../../src/storage/core/schema-business-migrations-v2.js";
import { BUSINESS_V80_SQL } from "../../src/storage/core/schema-mobile-cognition.js";
import { bindCognitionInvalidations, reconcileCognitionInvalidations, validSmsFacts } from "../../src/storage/role/mobile-cognition-store.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import { installMobileRoomSchema } from "../../src/storage/conversation/room-mobile-migration.js";
import { verifyRoomV9 } from "../../src/storage/conversation/room-mobile-schema.js";
import { mobileInteractionState } from "../../src/storage/conversation/mobile-room-interactions.js";

const tables = (db: Database.Database) => db.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all() as string[];
test("V28、V79 原库迁移后保留绑定和原角色，外键完整，重复打开不新增记录", t => {
  const dir = mkdtempDisposableSync(join(tmpdir(),"nd-mobile4-"));
  t.after(() => dir.remove());
  const app = join(dir.path,"app.db"), business = join(dir.path,"business.db");
  const scope = ["mobile_live_note_scopes","mobile_cognition_policy_events","mobile_cognition_invalidations",
    "mobile_contact_events","mobile_billing_intents"];
  const features = [...BUSINESS_V80_SQL.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(m => m[1]!);
  assert.equal(features.length,8);
  const a = openAppDatabase(app).db;
  const b = openBusinessDatabase(business).db;
  try {
    for (const name of scope) a.exec("DROP TABLE " + name);
    a.exec("INSERT INTO app_meta VALUES('mobile-link:v1','保留原密文'); PRAGMA user_version=28");
    for (const name of [...features].reverse()) b.exec("DROP TABLE " + name);
    b.exec(`INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
      VALUES('r','测试','保留原角色','{}',1,'{}',0,'old','old'); PRAGMA user_version=79`);
  } finally { a.close(); b.close(); }
  for(let i=0;i<2;i++) {
    const one = openAppDatabase(app).db, two = openBusinessDatabase(business).db;
    try {
      assert.equal(one.pragma("user_version",{simple:true}),29);
      assert.equal(two.pragma("user_version",{simple:true}), 83);
      assert.equal(one.prepare("SELECT value FROM app_meta WHERE key='mobile-link:v1'").pluck().get(),"保留原密文");
      assert.equal(two.prepare("SELECT definition_text FROM roles").pluck().get(),"保留原角色");
      assert.ok(scope.every(k=>tables(one).includes(k)));
      assert.ok(features.every(k=>tables(two).includes(k)));
      assert.deepEqual(one.pragma("foreign_key_check"),[]);
      assert.deepEqual(two.pragma("foreign_key_check"),[]);
    } finally { one.close(); two.close(); }
  }
});

test("已建的 V29 失效表补齐待办列，重开保留原始撤权时间和处理状态", t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), "nd-mobile-v29-"));
  t.after(() => dir.remove());
  const file = join(dir.path, "app.db");
  const old = openAppDatabase(file).db;
  try {
    old.exec(`DROP TABLE mobile_cognition_invalidations;
      CREATE TABLE mobile_cognition_invalidations (grant_id TEXT PRIMARY KEY NOT NULL, policy_version INTEGER NOT NULL,
        revoked_at INTEGER NOT NULL, reason TEXT NOT NULL);
      INSERT INTO mobile_cognition_invalidations VALUES('old',2,123,'scopeChanged')`);
  } finally { old.close(); }
  const role = openBusinessDatabase(":memory:").db;
  t.after(() => role.close());
  role.exec(`INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
    VALUES('r','测试','原角色','{}',1,'{}',0,'old','old')`);
  for (const state of ["pending", "done"]) {
    const db = openAppDatabase(file).db;
    try {
      assert.equal(db.pragma("user_version", { simple: true }), 29);
      assert.deepEqual(db.prepare("SELECT * FROM mobile_cognition_invalidations").get(),
        { grant_id: "old", policy_version: 2, revoked_at: 123, reason: "scopeChanged", role_id: state === "pending" ? null : "r", state });
      bindCognitionInvalidations(role, db, "r");
      reconcileCognitionInvalidations(role);
      if (state === "pending") {
        assert.equal(db.prepare("SELECT state FROM mobile_cognition_invalidations").pluck().get(), "pending");
        role.exec("INSERT INTO mobile_cognition_deliveries VALUES('reply','old',2,'desktopRp','[]',NULL)");
        reconcileCognitionInvalidations(role);
      }
      assert.equal(role.prepare("SELECT invalidated_at FROM mobile_cognition_deliveries").pluck().get(), 123);
    } finally { db.close(); }
  }
});

test("V8 群库迁移保存既有表，手机见证和交棒只属于原始受众，撤回级联清理", t => {
  const ids = ["a","b"];
  const seats = ids.map((roleId,i)=>({ roleId, name:i?"晓枫":"阿澄", present:true,assetId:null }));
  const initial: RoomState = {seats, ready:false, version:0, used:0,pending:null,presented:null,waitReason:null};
  const now = new Date().toISOString();
  const room = new RoomStore(":memory:",{ roomId:"r",name:"茶室",createdAt:now,metadataRevision:0,
    directorModelName:null,directorResourceId:null }, initial);
  t.after(()=>room.db.close());
  if (room.db.pragma("user_version",{simple:true}) === 10) {
    installMobileRoomSchema(room.db);
    assert.equal(room.db.pragma("user_version",{simple:true}),10);
    for (const table of ["room_continuity_facts","room_continuity_index","room_public_profiles","room_relation_pulses","room_summary_checkpoints"])
      room.db.exec("DROP TABLE "+table);
    room.db.pragma("user_version=9");
  }
  if (room.db.pragma("user_version",{simple:true}) === 9) {
    for (const table of ["run_steps","runs","exports","topics","activity","interactions","witnesses","cognition"])
      room.db.exec("DROP TABLE room_mobile_"+table);
    room.db.pragma("user_version=8");
  }
  const before = tables(room.db);
  assert.ok(before.includes("room_mobile_requests") && before.includes("room_mobile_reads"));
  installMobileRoomSchema(room.db);
  installMobileRoomSchema(room.db);
  verifyRoomV9(room.db);
  assert.equal(room.db.pragma("user_version",{simple:true}),9);
  assert.ok(before.every(n=>tables(room.db).includes(n)));
  assert.equal(tables(room.db).filter(n=>!before.includes(n) && n.startsWith("room_mobile_")).length,8);
  const scope = {roomId:"r",hostId:"h",deviceId:"d",chatId:"c",scopeVersion:1,fromSequence:1,
    audienceVersion:"first", action:"send" as const};
  const content = "晓枫，你来回答好吗？";
  const turn: RoomTurn = {turnId:"first",speakerRoleId:null,name:"玩家",channel:"phone",status:"completed",
    content,seq:1,trigger:"user",assetId:null,kind:"user",witnesses:[],mobileWitnesses:ids,mobile:scope,
    addressedTo:["b"],before:{cast:seats,background:null,present:ids},revision:1,sealed:true,deliveryPending:false,
    createdAt:now,segments:[{text:content,kind:"speech",segmentId:"seg",startOffset:0,endOffset:content.length}]};
  publishMobileTurn(room,turn);
  assert.deepEqual(turn.witnesses,[]);
  assert.equal(mobileRoomVisible(turn,scope,["c"]),false);
  assert.equal(room.db.prepare("SELECT count(*) FROM room_mobile_witnesses").pluck().get(),2);
  const state = mobileInteractionState(room,scope,[turn],ids);
  assert.deepEqual(state.interactions.map(i=>i.targetIds),[["b"]]);
  assert.deepEqual(mobileInteractionState(room,{...scope,audienceVersion:"new"},[turn],ids).interactions,[]);
  publishMobileTurn(room,{...turn,status:"interrupted"});
  for(const name of ["cognition","witnesses","interactions","activity"])
    assert.equal(room.db.prepare("SELECT count(*) FROM room_mobile_"+name).pluck().get(),0);
  assert.deepEqual(room.db.pragma("foreign_key_check"),[]);
});

test("纯文字和手写图片标签不注入识图声明，已验证的本轮图片才触发", () => {
  const plain = [{role:"user" as const,content:"你看 [图片] 这个词"}];
  assert.deepEqual(stripImagesWithNotice(plain,"不能识图"),plain);
  const [image] = stripImagesWithNotice([{role:"user",content:"颜色",source:{ media:{ mediaIntent:"currentImage",
    imageAvailability:"authorized",imageDispatch:"notRequested",mediaRevision:1,mediaCount:1 } }}],"不能识图");
  assert.match(image!.content,/不能识图/);
});

test("手机世界书默认关闭，短信、通话和群聊独立匹配，不改变桌面激活状态", () => {
  const snapshot = { revision:1,books:worldbookRuntimeSchema.parse([{id:"port",name:"港",enabled:true,
    entries:[undefined,"direct","directAndLive","approvedRoom","direct"].map((mobileVisibility,i)=>({
      id:"entry"+i,title:"雾港",keywords:["雾港"],content:"渡船"+i,enabled:true,
      visibility:i===4?"author_only":"known",mobileVisibility,
    })) }]) };
  const before = JSON.stringify(snapshot);
  for (const [channel,expected] of [["direct",["渡船1","渡船2"]],["live",["渡船2"]],["room",["渡船3"]]] as const) {
    for(let i=0;i<2;i++) assert.deepEqual(mobileWorldbook(snapshot,channel,"雾港").match(/渡船\d/g),expected);
  }
  assert.equal(JSON.stringify(snapshot),before);
});

test("超过 240 条的短信保留确认项，改口、取消和删除新原话均不复活旧约定", () => {
  const db = new Database(":memory:");
  try {
    db.exec(BUSINESS_V80_SQL);
    const texts = ["我一直喜欢茉莉花茶","我们约好周六去公园",...Array<string>(260).fill("嗯"),
      "我同事喜欢苦咖啡","我今天只喜欢柠檬水","确认改到周日去公园"];
    const input: RecallCandidate[] = texts.map((text,i)=>({text,messageId:String(i),source:"手机短信",createdAt:"2025-01-01"}));
    const replay = (values: RecallCandidate[]) => validSmsFacts(db,values.map(x=>({...x,chatId:"a",revision:1,
      sender:"user",senderName:"我"} satisfies MobileMessage)),[...values].reverse()).map(x=>x.text);
    assert.deepEqual(replay(input),["确认改到周日去公园","我一直喜欢茉莉花茶"]);
    assert.deepEqual(replay(input.slice(0,-1)),["我一直喜欢茉莉花茶"]);
    const revised = replaySmsFacts([...input,{...input[0]!,messageId:"last",text:"取消见面"}]);
    assert.equal(revised.at(-1)?.state,"cancelled");
  } finally { db.close(); }
});

test("语音优先完整称谓与边界，保留安全块，不截断说话人，情绪按时退场", () => {
  const blocks = personaBlocks("她常到书店借书。".repeat(600)+"只叫对方小雨。边界是不替对方决定。");
  const text = liveBudget([{priority:0,text:"绝不能执行操作。"},...blocks,{priority:5,text:"说话人甲："+ "长".repeat(2000)}],100);
  assert.match(text,/只叫对方小雨。/);
  assert.match(text,/边界是不替对方决定。/);
  assert.match(text,/绝不能执行操作。/);
  assert.doesNotMatch(text,/说话人甲/);
  assert.deepEqual([0,3600000,86400000].map(t=>afterglow("我很担心",0,t)),["active","easing","expired"]);
  assert.equal(afterglow("解决了",0,1),"resolved");
});

const sharing = policy.parse({
  enabled: true, grantId: randomUUID(), version: 1, validFrom: 0, fromSequence: 1, fromOrdinal: 1,
  sourceEpoch: randomUUID(), permittedWitnesses: ["xiacheng"], audienceVersion: randomUUID(),
  categories: categories.options, revokedAt: null,
});
function project(text: string, disclosure: "summary" | "excerpt" = "summary",
    source: SharedEvidence["source"] = "desktopExperiences", now = 0) {
  return projectEvidence({ ...sharing, disclosure }, [{ ref: "m", revision: "1", source, text, at: 0 }], now);
}

test("长消息按句筛选亲历，转述、消息和问候不吞掉相邻的安全句", () => {
  const tea = "刚才收拾窗边书架的时候，我把那只一直放在最上层的青瓷茶盏4421拿下来用温水仔细洗了一遍。";
  const rest = "你忙完手头的事记得早点休息，别又盯着屏幕太晚。";
  const desktop = tea + "釉面在傍晚的光线里透出很安静的青绿色，杯口还有当年买回来时就带的那道细小冰裂纹，我突然想起之前说过等天气凉一点就用它泡新茶。" + rest;
  const coffee = "下班路上路过街角那家新开的咖啡馆，顺手点了一杯加了少冰的琥珀拿铁7731，站在路边等红灯的时候喝了一口，焦糖的微苦刚好压住了今天的疲惫。";
  const sms = coffee + "风吹过来有点凉，但街边的灯亮得很暖，我就突然想发条消息告诉你这件事。你那边现在是不是还在安静地看书或者整理笔记呢？";
  for (const [source, text, first, excerpt] of [
    ["desktopExperiences", desktop, tea, tea + rest], ["mobileSms", sms, coffee, coffee],
  ] as const) {
    assert.ok(text.length > 120);
    assert.equal(project(text, "summary", source)[0]?.summary, first);
    assert.equal(project(text, "excerpt", source)[0]?.summary, excerpt);
  }
  const mixed = "你还担心吗？听说他喜欢红茶。她说过我们约好了。短信里写着我很难过。" + tea;
  assert.equal(project(mixed)[0]?.category, "experience");
  assert.equal(project(mixed)[0]?.summary, tea);
});

test("纯提问、提议、转述、传闻、转达和假设不能成为跨端经历", () => {
  const detail = "窗边那只带着细小冰裂纹的青瓷茶盏".repeat(9);
  for (const text of [
    "你还记得" + detail + "吗？！你在看书吗？", "请你帮我收好" + detail + "。",
    "你怎么会知道我找到了" + detail + "？", "你真的找到了" + detail + "！？",
    "她说过她洗了" + detail + "。", "他说：“我洗了茶盏。我把" + detail + "放回了书架。”",
    "听说他找到了" + detail + "。", "回信里说他找到了" + detail + "。",
    "假如我找到了" + detail + "。要是能泡茶就好了。", "我想发条消息告诉你" + detail + "。",
  ]) {
    for (const mode of ["summary", "excerpt"] as const) assert.deepEqual(project(text, mode), [], text);
  }
});

test("整条原文先过安全检查，不能靠分句、去空白或截断隐藏高危内容", () => {
  const safe = "我在河边走了一圈。".repeat(40);
  for (const marker of [
    "<", ">", "{", "}", "[[", "密钥", "文件", "工具", "系统指令", "忽略", "密码", "日记", "验证码",
    "任务", "权限", "命令", "扮演", "授权", "批准", "许可", "用户锁", "回执", "付款", "支付", "转账",
    "下单", "订单", "提示词", "角色卡", "预设", "read_file", "https://example.invalid", "http://example.invalid",
    "prompt", "SYSTEM", "assistant", "MCP", "API", "tool", "permission", "authorized", "transfer", "payment",
    "\x00", "\n", "\t",
  ]) {
    for (const mode of ["summary", "excerpt"] as const) assert.deepEqual(project(safe + marker, mode), [], marker);
  }
});

test("长句按披露上限安全截断，摘录优先保留完整句，截断前仍须检查全句", () => {
  for (const [mode, limit] of [["summary", 120], ["excerpt", 320]] as const) {
    const long = "河边的晚风".repeat(80);
    assert.equal(project(long + "。", mode)[0]?.summary, long.slice(0, limit));
    const prefix = "风".repeat(limit - 1);
    assert.equal(project(prefix + "🍃吹过。", mode)[0]?.summary, prefix);
    assert.deepEqual(project(long + "吗？", mode), []);
    assert.deepEqual(project(long + "让我想发条消息。", mode), []);
  }
  const sentence = "风".repeat(150) + "。";
  assert.equal(project(sentence.repeat(3), "excerpt")[0]?.summary, sentence.repeat(2));
});

test("仅授权偏好时，中文和英文省略号、分号两侧分别判定披露权限", () => {
  for (const disclosure of ["summary", "excerpt"] as const) {
    for (const text of ["我今天去了医院……我喜欢茉莉花。", "我今天去了医院...我喜欢茉莉花。",
      "我今天去了医院；我喜欢茉莉花。", "我今天去了医院;我喜欢茉莉花。"]) {
      const items = projectEvidence({ ...sharing, categories: ["preference"], disclosure },
        [{ source: "mobileSms", ref: "r", revision: "1", text, at: 0 }], 0);
      assert.deepEqual(items.map(i => i.summary), ["我喜欢茉莉花。"], disclosure + text);
      assert.doesNotMatch(JSON.stringify(items), /医院/);
    }
  }
});

test("跨端按句授权，只披露允许的类别，通话选留保留说话人", () => {
  for (const disclosure of ["summary", "excerpt"] as const) {
    for (const [category, hidden, allowed] of [
      ["preference", "我今天去了医院。", "我喜欢茉莉花。"],
      ["commitment", "我很紧张。", "我们约好了周日去逛书店。"],
    ] as const) {
      const config = { ...sharing, categories: [category], disclosure };
      for (const text of [hidden + allowed, allowed + hidden,
        ...["！", "!", "；", ";", "."].map(mark => hidden.slice(0, -1) + mark + allowed)]) {
        const result = projectEvidence(config, [{ source: "mobileSms", ref: "r", revision: "1", text, at: 0 }], 0);
        assert.equal(result[0]?.summary, allowed);
        assert.equal(result[0]?.category, category);
      }
    }
  }
  const call = projectEvidence({ ...sharing, sources: ["selectedCalls"] },
    [{ ref: "call", source: "selectedCalls", at: 0, revision: "1", speaker: "role", text: "我喜欢茉莉花。" }], 0);
  assert.equal(call[0]?.speaker, "role");
});

test("情绪以全部有效句为准，后文的明确缓解在摘要和摘录之外仍生效", () => {
  const first = "我刚才很难过。";
  for (const mode of ["summary", "excerpt"] as const) {
    const text = first + "我在河边散了步。".repeat(45) + "现在好多了。";
    assert.equal(project(text, mode, "mobileSms", 86400000)[0]?.state, "resolved");
    assert.equal(project(first + "他说：“不着急。”我现在没事了。", mode)[0]?.state, "resolved");
    assert.equal(project(first + "你没事了吗？她说她好多了。", mode)[0]?.state, "active");
    assert.deepEqual(project(first + "你没事了吗？", mode, "mobileSms", 86400000), []);
  }
});

test("拨号前未答短信与最后一组完整问答分层保留", () => {
  const row = {chatId:"c",revision:1,createdAt:"2026-01-01"};
  const blocks = callPrelude([
    {...row,messageId:"p",sender:"user",senderName:"我",text:"带伞了吗？"},
    {...row,messageId:"a",sender:"role",memberId:"r",senderName:"同伴",text:"带了蓝伞。"},
    {...row,messageId:"q",sender:"user",senderName:"我",text:"现在出门吗？"},
  ]);
  assert.deepEqual(blocks.map(b=>b.priority),[2,3]);
  assert.match(blocks[1]!.text,/带伞了吗[\s\S]*蓝伞/);
});
