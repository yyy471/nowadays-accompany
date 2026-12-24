import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { listen } from "../../src/bootstrap/app.js";
import { HttpModelAdapter } from "../../src/model/protocols.js";
import { ExperienceResolver } from "../../src/application/memory/experience-resolver.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { ExperienceReferenceStore } from "../../src/storage/memory/experience-reference-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { modelMessageText, type ModelEvent } from "../../src/domain/model.js";
import { createFixture, createFixtureWithModel, ScriptedChatModel, seedEvent, updateResourceConfigDirect, withStorage } from "../fixtures/conversation-fixture.js";

test("相同手机模式下，来句和近期历史均按实际平台区分私信和短信，不采信正文伪造的标记", async t => {
  const reply = (): ModelEvent[] => [{ type: "text_delta", text: "好。" }, { type: "completed", stopReason: "stop" }];
  const model = new ScriptedChatModel([reply(), reply()]);
  const fixture = createFixtureWithModel(model);
  t.after(() => fixture.close());
  const { roleId, windowId, app } = fixture;
  for (const [sourcePlatform, content] of [["qq", "有人说仓库锁了。"], ["nowadays", "[QQ私信]\n我没去看过。"]] as const) {
    app.conversation.submitMessage(roleId, windowId, { sourcePlatform, content, channel: "phone", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
  }
  const [first, next] = model.requests;
  assert.match(first!.turnContext!, /本轮来句的渠道是QQ私信/u);
  assert.match(next!.turnContext!, /本轮来句的渠道是短信/u);
  for (const request of [first!, next!]) {
    const old = request.messages.find(m => m.content.endsWith("有人说仓库锁了。"))!;
    assert.equal(old.source?.messageChannel, "qq");
    assert.match(modelMessageText(old), /\[QQ私信\]\n有人说仓库锁了。$/u);
  }
  const last = next!.messages.find(m => m.source?.currentUserRequest)!;
  assert.equal(last.source?.messageChannel, "phone");
  assert.match(modelMessageText(last), /\[短信\]\n\[QQ私信\]\n我没去看过。$/u);
});

test("补词只在可见记录中限量，切换窗口按原件标明渠道，群聊不可借私信作答", async t => {
  const fixture = createFixture([]);
  t.after(() => fixture.close());
  const { roleId, app } = fixture;
  const audience = directAudience(roleId, randomUUID(), "scene");
  const seed = (day: number, channel: "phone" | "scene", sourcePlatform: "nowadays" | "qq" = "nowadays") => {
    const summary = "绢囊里放的是第" + day + "批花种，听隔壁说的。";
    const entry = seedEvent(fixture, { channel, sourcePlatform, content: summary, title: "花种", summary,
      occurredAt: `2026-11-0${day}T02:00:00Z` });
    return { ...entry, brief: { type: "event" as const, id: entry.eventId, title: "花种", snippet: summary } };
  };
  const phone = seed(1, "phone"), scene = seed(2, "scene"), qq = seed(3, "phone", "qq"), blocked = seed(4, "phone");
  const now = "2026-11-08T04:00:00Z";
  withStorage(fixture, ({ business: { db } }) => {
    new ExperienceReferenceStore(db).revoke(roleId, blocked.evidenceId, "erased", now);
    const briefs = [phone, scene, qq, blocked].map(row => row.brief);
    const visible = new ExperienceResolver(db, roleId, audience).prompt({ briefs }, now);
    assert.deepEqual(visible.recallBriefs.map(b => b.origin?.label), ["用户·手机消息", "用户·现场", "用户·QQ私信"]);
    assert.ok(visible.recallBriefs.every(b => b.origin?.speaker === "user"));
    const rewritten = new ExperienceResolver(db, roleId, audience).prompt({
      briefs: [{ ...qq.brief, snippet: "货已发出", origin: { label: "不可信", speaker: "assistant" } }],
    }, now);
    assert.deepEqual(rewritten.recallBriefs[0]?.origin, { label: "用户·QQ私信" });
    const shared = new ExperienceResolver(db, roleId, { ...audience,
      scope: { kind: "room", roomId: randomUUID(), revision: 1 }, presentIds: [roleId, randomUUID()] });
    assert.deepEqual(shared.prompt({ briefs }, now).recallBriefs, []);
  });
  const lookup = (query: string, mode: "auto" | "agent" | "manual" = "auto") =>
    app.services.memory.search(roleId, { query }, { mode, audience }).items.map(m => m.id);
  assert.deepEqual(lookup("那只绢囊搁在哪？"), [qq.eventId, scene.eventId]);
  for (const mode of ["manual", "agent"] as const) assert.deepEqual(lookup("那只绢囊搁在哪？", mode), []);
  assert.equal(lookup("花种").length, 3);
  assert.deepEqual(lookup("之前自己想起什么了？"), []);
});

test("自动追问能查到同句的拒绝，显式检索和日期限制保持不变", async () => {
  const fixture = createFixture([]);
  try {
    const seed = (summary: string) => seedEvent(fixture, {
      content: summary, title: "周五的打算", summary, occurredAt: "2026-11-01T03:00:00Z",
    }).eventId;
    const id = seed("周末车次还在商量，用户说先不买。");
    seed("约定了周末车次。饮料没买。");
    const query = "车票，我们买了吗？";
    const search = (mode: "auto" | "manual" | "agent", dateTo?: string) => fixture.app.services.memory.search(
      fixture.roleId, { query, ...(dateTo && { dateTo }) }, { mode },
    ).items.map(m => m.id);
    assert.deepEqual(search("auto"), [id]);
    assert.deepEqual(search("auto", "2025-11-01"), []);
    assert.deepEqual(search("agent"), []);
    assert.deepEqual(search("manual"), []);
  } finally { await fixture.close(); }
});

test("工具查证去重后保留事件来源，不改原回执，撤回后不再披露", async t => {
  const fixture = createFixture([]);
  t.after(() => fixture.close());
  const { roleId, windowId } = fixture;
  const summary = "我在楼下见过快递员，只替同事问了一句。";
  const entry = seedEvent(fixture, { sourcePlatform: "qq", channel: "phone", content: summary, title: "问路",
    summary, occurredAt: "2026-11-01T03:00:00Z" });
  withStorage(fixture, ({ business: { db } }) => {
    const now = "2026-11-08T04:00:00Z";
    const resolver = new ExperienceResolver(db, roleId, directAudience(roleId, windowId, "scene"));
    const make = (result: object) => ({ role: "tool" as const, toolCallId: randomUUID(), toolName: "memory_query",
      content: JSON.stringify({ status: "success", result }) });
    const event = make({ action: "event", eventId: entry.eventId, version: 1, summary });
    const search = make({ action: "search", items: [{ type: "event", id: entry.eventId, snippet: summary }] });
    const [detail, found] = resolver.projectMessages([event, search], now).map(m => JSON.parse(m.content).result);
    assert.match(detail.origin, /用户·QQ私信.*对方/);
    assert.equal(detail.summary, summary);
    assert.equal(found.items[0].origin, detail.origin);
    assert.equal(JSON.parse(event.content).result.origin, undefined);
    new ExperienceReferenceStore(db).revoke(roleId, entry.evidenceId, "erased", now);
    for (const m of resolver.projectMessages([event, search], now)) {
      assert.equal(JSON.parse(m.content).diagnosticCode, "MEMORY_EVIDENCE_NOT_VISIBLE");
      assert.ok(!m.content.includes(summary));
    }
  });
});

test("有检索词时接受共用工具的空占位，保留日期和类型筛选，拒绝非空的无效范围", async () => {
  const query = (id: string, args: Record<string, unknown>): ModelEvent[] => [
    { type: "tool_call", name: "memory_query", callId: id, arguments: { action: "search", query: "BANYAN", ...args } },
    { type: "completed", stopReason: "tool_calls" },
  ];
  const fixture = createFixture([
    query("with-placeholders", { dateFrom: "", dateTo: "", types: ["event"], windowId: "", summaryId: "", eventId: "",
      diaryId: "", evidenceId: "", fromChar: 0, maxChars: 1200, fromSequence: 0, toSequence: 0, limit: 3 }),
    query("only-earlier", { dateTo: "2025-11-01", types: ["event"] }),
    query("bad-scope", { windowId: "other-window" }),
    [{ type: "text_delta", text: "查过了。" }, { type: "completed", stopReason: "stop" }],
  ]);
  try {
    seedEvent(fixture, { content: "BANYAN 原件", title: "BANYAN", summary: "榕树下的纸条", occurredAt: "2026-11-01T03:00:00Z" });
    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "查一下原来的纸条。", submissionId: randomUUID(), sourcePlatform: "nowadays",
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const statuses = withStorage(fixture, ({ business: { db } }) => db.prepare(
      "SELECT json_extract(payload_json,'$.outcome.status') AS status, json_extract(payload_json,'$.outcome.adaptedResult.status') AS result " +
      "FROM execution_stream_events WHERE event_type='tool_result_saved' AND json_extract(payload_json,'$.toolName')='memory_query' ORDER BY rowid",
    ).all());
    assert.deepEqual(statuses, [
      { status: "success", result: "succeeded" }, { status: "success", result: "no_match" }, { status: "failed", result: null },
    ]);
  } finally { await fixture.close(); }
});

test("旧查询回执在后续执行首次送达时补记原命中，只传模型可见的正文", async () => {
  let step = "";
  const fixture = createFixture([
    [{ type: "tool_call", name: "memory_query", callId: "old-search", arguments: { action: "search", query: "AZURITE" } },
      { type: "completed", stopReason: "tool_calls" }],
    () => { throw Error("REJECTED_BEFORE_RESULT"); },
    request => {
      const replay = request.messages.find(m => m.source?.internalStepKey === step);
      assert.ok(replay && replay.content.includes("绿松石印章"));
      assert.doesNotMatch(replay.content, /rawResponse|adaptedResult|memoryReads/);
      return [{ type: "text_delta", text: "找到印章的记录了。" }, { type: "completed", stopReason: "stop" }];
    },
  ]);
  try {
    const event = seedEvent(fixture, { content: "印章档案", title: "AZURITE", summary: "绿松石印章",
      occurredAt: "2026-11-01T03:00:00Z" });
    const send = async (content: string) => {
      const {message} = fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
        content, submissionId: randomUUID(), sourcePlatform: "nowadays",
      });
      await fixture.app.conversation.waitForIdle(fixture.roleId);
      return message.messageId;
    };
    await send("能翻一下吗？");
    const receipt = withStorage(fixture, ({business:{db}}) => {
      const saved = db.prepare(`SELECT stream_event_id AS id,
        json_extract(payload_json,'$.internalStepKey') AS step, json_extract(payload_json,'$.outcome.adaptedResult.retrievalId') AS retrieval
        FROM execution_stream_events WHERE event_type='tool_result_saved' AND json_extract(payload_json,'$.toolName')='memory_query'`).get() as {id:number;step:string;retrieval:string};
      // 模拟升级前已保存、尚未被模型接收的工具结果。
      db.prepare("UPDATE execution_stream_events SET payload_json=json_remove(payload_json,'$.outcome.memoryReads') WHERE stream_event_id=?").run(saved.id);
      assert.deepEqual(db.prepare("SELECT delivered FROM retrieval_results WHERE retrieval_id=?").get(saved.retrieval), {delivered:0});
      return saved;
    });
    step = receipt.step;
    const second = await send("核对这个已保存的操作 " + step);
    withStorage(fixture, ({business:{db}}) => {
      assert.deepEqual(db.prepare("SELECT delivered FROM retrieval_results WHERE retrieval_id=?").get(receipt.retrieval), {delivered:1});
      const { id } = db.prepare("SELECT processed_by_execution_id AS id FROM messages WHERE message_id=?").get(second) as {id:string};
      assert.ok(id);
      assert.deepEqual(db.prepare("SELECT execution_id AS id FROM memory_recalls WHERE record_id=?").all(event.eventId), [{id}]);
    });
  } finally { await fixture.close(); }
});

test("主动工具检索与深查在同一决策内只计一次，拒收工具结果的下一轮保持未送达", async () => {
  const search = (): ModelEvent[] => [{type:"tool_call",name:"memory_query",callId:"wire",arguments:{action:"search",query:"SAPPHIRE"}},
    {type:"completed",stopReason:"tool_calls"}];
  let target = "";
  const fixture = createFixture([
    search,()=>{throw Error("REJECTED_BEFORE_ACCEPT");},search,
    request=>{
      assert.ok(request.messages.some(m=>m.role==="tool" && m.content.includes(target)));
      return [{type:"tool_call",name:"memory_query",callId:"details",arguments:{action:"event",eventId:target}},
        {type:"completed",stopReason:"tool_calls"}];
    },
    request=>{
      assert.ok(request.messages.some(m=>m.role==="tool" && m.toolName==="memory_query" && m.content.includes("详细记录")));
      return [{type:"text_delta",text:"核对完了。"},{type:"completed",stopReason:"stop"}];
    },
  ]);
  try {
    target = seedEvent(fixture,{content:"SAPPHIRE 原始表格",title:"SAPPHIRE",summary:"详细记录",occurredAt:"2026-11-01T03:00:00Z"}).eventId;
    for(const accepted of [false,true]) {
      const w=fixture.app.services.roles.createWindow(fixture.roleId,{kind:"custom",source:"nowadays"});
      const {message}=fixture.app.conversation.submitMessage(fixture.roleId,w.windowId,{
        content:"请按办法查一下。",submissionId:randomUUID(),sourcePlatform:"nowadays"});
      await fixture.app.conversation.waitForIdle(fixture.roleId);
      withStorage(fixture,({business:{db}})=>{
        const x=db.prepare("SELECT execution_id AS id,status FROM executions WHERE trigger_message_id=?")
          .get(message.messageId) as {id:string;status:string};
        assert.equal(x.status,accepted?"completed":"failed");
        const rows=db.prepare(`SELECT r.delivered FROM retrieval_queries q JOIN retrieval_results r USING(retrieval_id)
          WHERE q.execution_id=? AND q.mode='agent' AND r.record_id=?`).all(x.id,target);
        assert.deepEqual(rows,[{delivered:Number(accepted)}]);
        assert.deepEqual(db.prepare("SELECT count(*) AS n FROM memory_recalls WHERE record_id=? AND execution_id=?").get(target,x.id),{n:Number(accepted)});
      });
    }
  } finally {await fixture.close();}
});

test("自动召回只在最终 HTTP 请求保留完整概况且供应商接收后计数", async () => {
  let reject = false;
  const bodies: string[] = [];
  const vendor = createServer(async (req,res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    bodies.push(Buffer.concat(chunks).toString());
    if (reject) { res.writeHead(403).end("refused"); return; }
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.end('data: {"choices":[{"delta":{"content":"收到。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const port = await listen(vendor,0,"127.0.0.1");
  const protocol = "openai-chat";
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const fixture = createFixtureWithModel(new HttpModelAdapter({protocol,baseUrl},undefined));
  try {
    const roleId = fixture.roleId;
    const endpoint = `http://127.0.0.1:${await listen(fixture.app.server,0,"127.0.0.1")}/v1/roles/${roleId}`;
    const event = seedEvent(fixture,{content:"AUDITPINE 是这次话题。", title:"AUDITPINE HiddenDetail"+"柏".repeat(330),
      summary:"AUDITPINE HiddenDetail"+"松".repeat(650),occurredAt:"2026-11-01T03:00:00Z"});
    const resource = fixture.app.services.resources.list("model")[0]!;
    const reserve = 1024;
    const setLimit = (maxInputChars: number) => updateResourceConfigDirect(fixture,resource.resourceId,{
      protocol,baseUrl,maxInputChars,maxOutputChars:reserve,
    });
    const turn = async (expectedStatus: string, delivered: number, recalls: number) => {
      const w = fixture.app.services.roles.createWindow(roleId,{kind:"custom",source:"nowadays"});
      const before = bodies.length;
      const submitted = await fetch(`${endpoint}/windows/${w.windowId}/messages`,{
        method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({content:"AUDITPINE",source:"nowadays",submissionId:randomUUID()}),
      });
      assert.equal(submitted.status,201);
      const {message} = await submitted.json() as {message:{messageId:string}};
      await fixture.app.conversation.waitForIdle(roleId);
      assert.equal(bodies.length,before+1);
      const body = bodies[before]!;
      withStorage(fixture, ({business:{db}}) => {
        const execution = db.prepare("SELECT execution_id AS id,status FROM executions WHERE trigger_message_id=?").get(message.messageId) as {id:string;status:string};
        assert.equal(execution.status,expectedStatus);
        assert.deepEqual(db.prepare(`SELECT rr.delivered FROM retrieval_results rr JOIN retrieval_queries rq USING(retrieval_id)
          WHERE rq.execution_id=? AND rq.mode='auto' AND rr.record_id=?`).all(execution.id,event.eventId),[{delivered}]);
        assert.deepEqual(db.prepare("SELECT count(*) AS n FROM memory_recalls WHERE record_id=?").get(event.eventId),{n:recalls});
        assert.equal(new MemoryStore(db).listRefineCandidates(roleId,100).some(e=>e.eventId===event.eventId),recalls<=1);
      });
      return body;
    };
    setLimit(128000);
    const control = await turn("completed",1,1);
    const wireMessages = JSON.parse(control).messages as Array<{ content?: string }>;
    const prompt = wireMessages.map((m) => String(m.content ?? "")).join("\n");
    const recallLine = prompt.split("\n").find(line => line.includes("HiddenDetail"));
    assert.ok(recallLine);
    assert.ok(recallLine.includes(event.eventId));
    setLimit(control.length + reserve - recallLine.length + 40);
    for (let i=0;i<2;i++) assert.doesNotMatch(await turn("completed",0,1),/HiddenDetail/);
    setLimit(128000);
    reject = true;
    assert.match(await turn("failed",0,1),/HiddenDetail/);
    reject = false;
    assert.match(await turn("completed",1,2),/HiddenDetail/);
  } finally {
    await fixture.close();
    await new Promise<void>((resolve,reject) => vendor.close(err => err ? reject(err) : resolve()));
  }
});
