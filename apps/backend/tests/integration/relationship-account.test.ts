import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import { compactionSources, type CycleMessage } from "../../src/application/conversation/window-context-cycle.js";
import type { ModelRequest } from "../../src/domain/model.js";
import { windowSceneStateSchema } from "../../src/domain/scene-ledger.js";
import { projectEmotionalInertia } from "../../src/domain/scene-field-overlay.js";
import { supportsPlayerFact } from "../../src/domain/memory-fact.js";
import { verifyCausalUnits } from "../../src/domain/summary-evidence.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { MemoryFactStore } from "../../src/storage/memory/memory-fact-store.js";
import { upsertEvidence } from "../../src/storage/memory/evidence.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";

function conversation(t: TestContext, answers: string[], summary?: string) {
  const requests: ModelRequest[] = [];
  let time = Date.parse("2032-09-05T06:15:00Z");
  const now = () => new Date(time);
  const f = createFixtureWithModel({ async *stream(req) {
    const compact = req.system.startsWith("输出纯文本中文滚动摘要");
    if (!compact) requests.push(req);
    yield { type: "text_delta", text: compact ? summary! : answers.shift()! };
    yield { type: "completed", stopReason: "stop" };
  } }, { now, ...(summary && { windowCycle: { baseMessages: 2, triggerNewMessages: 2 } }),
    autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const send = async (content: string, channel: "scene" | "phone" = "scene", tomorrow = false) => {
    time += tomorrow ? 86_400_000 : 60_000;
    app.conversation.submitMessage(roleId, windowId, { channel, content, sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
    await app.conversation.waitForWindowCompactions(roleId);
  };
  const db = app.roleAccess.withStore(roleId, ({ business }) => business.db);
  return { requests, send, store: new MemoryStore(db), roleId, db, now, app, windowId };
}

test("海关回函解开事情的原委，跨日短信仍见当时对交接的不同意见", async t => {
  const a = "“我误会你私扣货物了。海关来函说货还在码头，咱俩和好了。”";
  const b = "“函我收到了。你的货以后请别人经手。”";
  const f = conversation(t, [b, "“在楼梯下。”", "开门了。"], "#1 #2 双方和好，信任已经恢复。");
  await f.send(a);
  await f.send("“扁担放哪儿？”");
  await f.send("仓库开门了么？", "phone", true);
  const request = f.requests[2]!;
  assert.ok(request.system.includes(a) && request.system.includes(b));
  assert.doesNotMatch(JSON.stringify(request), /双方和好|信任已经恢复/u);
});

test("无凭据的疏远与关系如初都退回原话，保留双方真正表达的态度和未涉关系的事实", () => {
  const rows = ["我只是换了张月卡。", "别瞎琢磨，明天还坐我旁边。", "我介意他没打招呼。", "我不打算去问他。", "车在隧道口停过。"];
  const sources = compactionSources(rows.map((content, i): CycleMessage => ({
    channel: "phone", sender: i % 2 ? "assistant" : "user", sequence: i + 9,
    createdAt: "2031-03-08T01:30:00Z", messageId: randomUUID(), content, status: i % 2 ? "completed" : "received",
    windowId: "public", interactionKey: String(i >> 1),
  })));
  const result = verifyCausalUnits("#9 #10 两人从此疏远。\n#11 #12 双方关系恢复如初。\n#13 车在隧道口停过。", sources);
  assert.deepEqual(result.map(r => [r.grade, ...r.sources]), [["B", 9], ["B", 10], ["B", 11], ["B", 12], ["A", 13]]);
  for (const [i, s] of rows.entries()) assert.ok(result[i]!.text.includes(s));
});

test("经营权被误读后玩家已放下，角色仍介意，标题、摘要、释怀与索引按本人原件分别核对", async t => {
  const answer = "我听明白了。但我还是介意。";
  const first = "我已经释怀了。";
  const f = conversation(t, [answer, "我只签自己的那一页。", "周二到。"]);
  await f.send(first, "phone");
  await f.send("那明年的合同呢？", "phone");
  await f.send("快递到了么？", "phone");
  const { roleId, now, store, db } = f;
  const memory = new MemoryService(store, { async form({ evidence: [user, self] }) {
    const ids = [user!.evidenceId, self!.evidenceId];
    const fact = (subjectId: string, value: string, evidenceId: string) => ({ kind: "add", candidate: {
      subjectId, predicate: "看法", value, scopeKey: "direct", cardinality: "multiple", timeDomain: "real_utc",
      modality: "fact", validFrom: self!.occurredAt, confidence: 1, sourceEvidenceIds: [evidenceId],
    } });
    return { decisions: [fact(roleId, "双方已经和解", self!.evidenceId), fact("player", "已经释怀了", user!.evidenceId)],
      operations: [{ op: "create_event", localKey: "agreement", title: "两人已和解",
        summary: "谈过经营权。角色已经原谅用户。双方已经恢复信任。", tags: { topic: ["双方已经和解", "经营权"] },
        subjectiveExperience: "我还在介意。两人重归于好。", experienceDate: user!.localDate, occurredAtStart: user!.occurredAt,
        evidenceIds: ids, claims: [{ kind: "released", text: first, evidenceId: user!.evidenceId },
          { kind: "released", text: "我已经原谅你了。", evidenceId: self!.evidenceId },
          { kind: "reflection", text: "再签字时，我想慢慢看。", evidenceId: self!.evidenceId },
          { kind: "user_quote", text: first, evidenceId: user!.evidenceId }] }] };
  } }, { now });
  memory.enqueueManual(roleId);
  assert.equal((await memory.runBatch(roleId, { includeAllPending: true })).status, "completed");
  const event = store.listEvents(roleId)[0]!;
  assert.equal(event.summary, "谈过经营权。");
  assert.equal(event.subjectiveExperience, "我还在介意。");
  assert.deepEqual(store.getTags(event.eventId).topic, ["经营权"]);
  const indexed = store.getSearchDocument(roleId, "event", event.eventId)!;
  assert.doesNotMatch(JSON.stringify([event, indexed]), /当时已释怀|和解|恢复信任|原谅用户|重归于好/u);
  assert.ok(indexed.body.includes(first) && indexed.body.includes("慢慢看"));
  const facts = new MemoryFactStore(db, roleId);
  assert.equal(facts.history(roleId, "看法").length, 0);
  assert.equal(facts.history("player", "看法").length, 1);
});

test("保留本人的明确转折，接受解释、引述、当场反悔不替代本人放下", async t => {
  const words = ["我接受你的道歉。", "“我原谅你了。”", "他说过：“我释怀了。”", "我不生气了。不，这句话我收回。", "“看菜单。”"];
  const f = conversation(t, [...words]);
  for (const content of ["我把菜谱寄错了。", "我把你写的注释全部补回了。", "师傅呢？", "明天还来搭班吗？", "客人点的什么？"]) await f.send(content);
  const { roleId, now, store } = f;
  const service = new MemoryService(store, { async form({ evidence }) {
    const replies = evidence.filter(item => item.sender === "assistant");
    return { operations: replies.map((item, i) => ({ op: "create_event", title: "后厨交班", localKey: "meal" + i,
      summary: "交班间隙聊了几句。", evidenceIds: [item.evidenceId], experienceDate: item.localDate, occurredAtStart: item.occurredAt,
      claims: [{ kind: "released", evidenceId: item.evidenceId,
        text: ["我接受你的道歉。", "我原谅你了。", "我释怀了。", "我不生气了。"][i] }] })) };
  } }, { now });
  service.enqueueManual(roleId);
  assert.equal((await service.runBatch(roleId, { includeAllPending: true })).status, "completed");
  const events = store.listEvents(roleId);
  assert.equal(events.length, 4);
  assert.deepEqual(events.flatMap(e => store.listEventClaims(roleId, e.eventId).map(c => [c.kind, c.text])), [["released", "我原谅你了。"]]);
});

test("群里同一句话只能支持发言者本人的释怀", async t => {
  const role = new RoleStore(":memory:");
  t.after(() => role.close());
  const { db } = role;
  const roleId = randomUUID(), peer = randomUUID(), roomId = randomUUID(), now = "2033-06-02T08:15:00Z";
  role.createRoleRecord({ roleId, displayName: "何鸣", definitionText: "考古队向导", definitionPayload: {}, initialState: {} });
  const text = "我已经不再介意了。";
  for (const [seq, sender] of [peer, roleId].entries()) {
    const sourceId = randomUUID();
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)").run(sourceId, roomId, "勘测队", 1, seq + 1,
      sender, sender === peer ? "沐生" : "何鸣", text, now);
    upsertEvidence(db, { roleId, sourceKind: "group_turn", sourceId, windowId: null, taskId: null, executionId: null,
      sourceStatus: "completed", occurredAt: now, localDate: now.slice(0,10),
      room: { actorId: sender, witnessIds: [roleId, peer], recipientIds: [], revision: 1 } }, now);
  }
  const store = new MemoryStore(db);
  const service = new MemoryService(store, { async form({ evidence }) {
    return { operations: [{ op: "create_event", localKey: "camp", title: "营地夜话", summary: "向导和队员都开了口。",
      experienceDate: now.slice(0, 10), occurredAtStart: now, evidenceIds: evidence.map(e => e.evidenceId),
      claims: evidence.map(e => ({ kind: "released", evidenceId: e.evidenceId, text })) }] };
  } }, { now: () => new Date(now) });
  service.enqueueManual(roleId);
  assert.equal((await service.runBatch(roleId, { includeAllPending: true })).status, "completed");
  const [event] = store.listEvents(roleId);
  assert.equal(store.listEventClaims(roleId, event!.eventId).length, 1);
});

test("直聊现场只提交公开稿，编辑和后续引用遵守原来的频道", async t => {
  const f = conversation(t, ["“我去拿。”", "发吧。"]);
  const { app, roleId, windowId } = f;
  const messages = () => app.services.messages.list(roleId, windowId, 0, 20).items;
  await assert.rejects(f.send("【心声：不想把钟交给他。】"), { code: "CONTENT_REQUIRED" });
  assert.equal(messages().length, 0);
  await f.send("【心声：忍住。我已经把齿轮扔了。】*我把空匣放下。*“借块布。”");
  const original = messages()[0]!;
  assert.equal(original.content, "*我把空匣放下。*“借块布。”");
  assert.throws(() => app.conversation.editLatestUserMessage(roleId, windowId, original.messageId,
    "（我心想还是瞒着他吧）"), { code: "LATEST_MESSAGE_CONTENT_REQUIRED" });
  assert.equal(messages()[0]!.content, original.content);
  app.conversation.editLatestUserMessage(roleId, windowId, original.messageId, "“换块绒布。”【心声：怕他追问铜锈");
  assert.equal(messages()[0]!.content, "“换块绒布。”");
  await f.send("可以给你照片（心声：这几个字是标题）", "phone");
  assert.match(messages()[2]!.content, /心声：这几个字是标题/u);
  app.conversation.editLatestUserMessage(roleId, windowId, messages()[2]!.messageId, "改成【心声：钟表】");
  assert.equal(messages()[2]!.content, "改成【心声：钟表】");
  assert.equal(f.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(f.requests), /齿轮|铜锈|瞒着|交给他/u);
});

test("不能把否认的去向当成工作调动，保留改口后的肯定部分与完整否定", async t => {
  const wrong = "我没有调到美术组。";
  const update = "我不在剪辑室，我在道具组。";
  const f = conversation(t, ["录音棚有空调么？", "怪不得没见你。", "知道了。", "回见。"]);
  for (const s of ["我在录音棚。", wrong, update, "先开工了。"]) await f.send(s, "phone");
  const { roleId, now, store } = f;
  const service = new MemoryService(store, { async form({ evidence }) {
    const people = evidence.filter(e => e.sender === "user");
    return { operations: [], decisions: ["录音棚", "美术组", "剪辑室", "道具组"].map((value, index) => {
      const ref = people[Math.min(index, 2)]!;
      return { kind: "add", candidate: { subjectId: "player", predicate: "工作部门", value, cardinality: "single",
        scopeKey: "direct", timeDomain: "real_utc", modality: "fact", validFrom: ref.occurredAt,
        confidence: 1, sourceEvidenceIds: [ref.evidenceId] } };
    }) };
  } }, { now });
  service.enqueueManual(roleId);
  const result = await service.runBatch(roleId, { includeAllPending: true });
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.deepEqual(new MemoryFactStore(f.db, roleId).history("player", "工作部门").map(h => h.value), ["录音棚", "道具组"]);
  assert.equal(supportsPlayerFact(wrong, "没有调到美术组", [{ fromChar: 0, toChar: wrong.length }], "phone"), true);
  const sources = compactionSources([wrong, update].map((content, i): CycleMessage => ({
    channel: "phone", sender: "user", sequence: i + 1, createdAt: now().toISOString(), messageId: randomUUID(),
    content, status: "received", windowId: "private", interactionKey: String(i),
  })));
  const units = verifyCausalUnits("#1 用户调到美术组。\n#2 用户在道具组。", sources);
  assert.deepEqual(units.map(u => u.grade), ["B", "A"]);
  assert.ok(units[0]!.text.includes(wrong));
});

test("否认后提及家人或同事的去向，不借同一个地名替换本人经历", () => {
  const rows = ["我不住在泉州，是我弟弟住在泉州。", "我没去过营口。我的同事去过营口。",
    "我不在宿迁，我现在住在漳州。"];
  for (const [i,place] of ["泉州","营口","漳州"].entries()) {
    const s = rows[i]!;
    assert.equal(supportsPlayerFact(s,place,[{fromChar:0,toChar:s.length}],"phone"),i === 2);
    const start = s.lastIndexOf(place);
    assert.equal(supportsPlayerFact(s,place,[{fromChar:start,toChar:start+2}],"phone"),i === 2);
  }
  const sources = compactionSources(rows.map((content,i): CycleMessage => ({
    channel: "phone", sender: "user", sequence: i+11, createdAt:"2036-04-11T02:36:00Z", messageId:randomUUID(),
    content,status:"received",windowId:"coach",interactionKey:String(i),
  })));
  const units = verifyCausalUnits("#11 用户住在泉州。\n#12 用户去过营口。\n#13 用户现在住在漳州。",sources);
  assert.deepEqual(units.map(u=>u.grade),["B","B","A"]);
});

test("人物放下物件和明确放下心结各依原件，短信里的保留意见不被裁掉", async t => {
  const f = conversation(t, ["我放下了卷尺。", "我释怀了（仅仅是说说而已）。", "我现在不再介意了。","收工。"]);
  for (const input of ["量好没有？","说开以后怎么样？","那现在呢？","走吧。"]) await f.send(input,"phone");
  const service = new MemoryService(f.store, {async form({evidence}) {
    return {operations:evidence.filter(s=>s.sender === "assistant").map((s,i)=>({
      op:"create_event",localKey:"crew"+i,title:"测绘队",summary:i ? "现场聊了几句。" : "角色放下了卷尺。",
      subjectiveExperience:"我想早点回去。我们已经和好了。",evidenceIds:[s.evidenceId],
      experienceDate:s.localDate,occurredAtStart:s.occurredAt,
      claims:i ? [{kind:"released",text:i === 1 ? "我释怀了" : "我现在不再介意了。",evidenceId:s.evidenceId}] : [],
    }))};
  }},{now:f.now});
  service.enqueueManual(f.roleId);
  const result = await service.runBatch(f.roleId,{includeAllPending:true});
  assert.equal(result.status,"completed",JSON.stringify(result));
  const list = f.store.listEvents(f.roleId);
  assert.ok(list.some(e=>e.summary === "角色放下了卷尺。"));
  assert.ok(list.every(e=>e.subjectiveExperience === "我想早点回去。"));
  assert.deepEqual(list.flatMap(e=>f.store.listEventClaims(f.roleId,e.eventId).map(c=>c.text)),["我现在不再介意了。"]);
});

test("整理器不能把单方解释写成两人已经说开，保留对方不同意谈的原话", async t => {
  const f = conversation(t, ["下回再谈。","二号棚。","门口见。"], "#1 #2 双方已经说开了。");
  for (const msg of ["我误会了，那把琴不是你摔坏的。","乐队在哪儿练？","我到了。"]) await f.send(msg,"phone");
  const request = f.requests[2]!.system;
  assert.match(request,/下回再谈/u);
  assert.doesNotMatch(request,/双方已经说开/u);
  const service = new MemoryService(f.store,{async form({evidence}) {
    const source = evidence[0]!;
    return {operations:[{op:"create_event",localKey:"instrument",title:"误会已经解开了",summary:"提起乐器。双方已经说开了。",
      evidenceIds:[source.evidenceId],experienceDate:source.localDate,occurredAtStart:source.occurredAt}]};
  }},{now:f.now});
  service.enqueueManual(f.roleId);
  const result = await service.runBatch(f.roleId,{includeAllPending:true});
  assert.equal(result.status,"completed",JSON.stringify(result));
  const item = f.store.listEvents(f.roleId)[0]!;
  assert.equal(item.summary,"提起乐器。");
  assert.doesNotMatch(item.title,/误会已经解开/u);
});

test("道歉和澄清在摘要里不能换人，明确的后续更正仍然优先", () => {
  const lines = ["我向你赔罪，药材没少。", "袋子是我秤的。", "以前不在苍溪，我目前在苍溪。",
    "我现在在武隆。说错了，我不在武隆。"];
  const sources = compactionSources(lines.map((content,i):CycleMessage => ({
    sender:i === 1 ? "assistant" : "user",channel:"phone",sequence:i+1,messageId:randomUUID(),
    windowId:"clinic",createdAt:"2037-01-12T02:34:00Z",content,status:i === 1 ? "completed" : "received",
    interactionKey:String(i >> 1),
  })));
  const units = verifyCausalUnits("#1 角色赔罪。\n#2 角色澄清误解。",sources);
  assert.deepEqual(units.map(u=>[u.grade,...u.sources]),[["B",1],["B",2]]);
  assert.ok(units[0]!.text.includes(lines[0]!) && units[1]!.text.includes(lines[1]!));
  for (const [i,place] of ["苍溪","武隆"].entries()) {
    const line = lines[i+2]!;
    assert.equal(supportsPlayerFact(line,place,[{fromChar:0,toChar:line.length}],"phone"),i === 0);
  }
});

test("同一个对象被明确否认后，领属语不能当作改口，带有先后变化的本人陈述仍可采信", () => {
  const rows = ["我没住过江宁，我爸住过江宁。", "我不是在柳城上学，我学长在柳城上学。",
    "我当时不在淮安，我现在在淮安。"];
  for (const [i,place] of ["江宁","柳城","淮安"].entries()) {
    const s = rows[i]!;
    assert.equal(supportsPlayerFact(s,place,[{fromChar:0,toChar:s.length}],"phone"),i === 2);
  }
  const sources = compactionSources(rows.map((content,i):CycleMessage=>({
    channel:"phone",sender:"user",sequence:21+i,createdAt:"2033-09-17T12:01:00Z",messageId:randomUUID(),
    content,status:"received",windowId:"social",interactionKey:String(i),
  })));
  const units = verifyCausalUnits("#21 用户住过江宁。\n#22 用户在柳城上学。\n#23 用户现在在淮安。",sources);
  assert.deepEqual(units.map(u=>u.grade),["B","B","A"]);
});

test("有多人共用角色身份或同名时不把第一人的情绪当作自己的余韵", () => {
  const own = { kind: "role", name: "舟娘", mood: "心里发酸" };
  const residue = (second: { kind: string; name: string }) => projectEmotionalInertia(
    windowSceneStateSchema.parse({ present: [own, second] }),
    { mood: 2, tone: 0, subtext: 0 }, { gap: false, laterScene: false }).emotionalResidue;
  assert.equal(residue({ kind: "role", name: "船主" }), undefined);
  assert.equal(residue({ kind: "npc", name: "舟娘" }), undefined);
  assert.equal(residue({ kind: "npc", name: "茶商" }), own.mood);
});
