import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { findAgentEvidence } from "../../src/application/conversation/conversation-history.js";
import { getWindowContextState } from "../../src/application/conversation/window-context-cycle.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { listen } from "../../src/bootstrap/app.js";
import { ModelRequestFailedError, ModelRequestTimeoutError } from "../../src/domain/errors.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { phoneSpeech } from "../../src/domain/phone-speech.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { createFixtureWithModel, createDaytimeFixtureWithModel, deferred, GatedChatModel, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";

const serialize = (request: ModelRequest) => serializeModelRequest("openai-chat", "https://offline.invalid/v1", request);

const reply = (text: string): ModelEvent[] => [
  { type: "text_delta", text },
  { type: "completed", stopReason: "stop" },
];

test("跨渠道核对用同一次模型请求，丢弃临时场记，入库与后续历史只含正式答复", async () => {
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel({
    async *stream(request) {
      requests.push(request);
      if (requests.length === 1) yield* reply("“我可以去。你能帮忙递申请吗？”");
      else if (requests.length < 4) {
        yield { type: "text_delta", text: "<nd-cont" };
        yield { type: "text_delta", text: 'inuity>待定=测试私有占位[[nd:scene]]{"goals":[]}[[/nd:scene]]</nd-' };
        yield { type: "text_delta", text: "continuity>\n" + (requests.length === 2 ? "我先去问。" : "“我自己来。”") };
        yield { type: "completed", stopReason: "stop", rawResponse: { markup: "测试私有占位" } };
      } else yield* reply("好。");
    },
  });
  try {
    for (const [channel, content] of [
      ["scene","明天你要参加么？"], ["phone","我只能问一下。"], ["scene","第二天，事情有进展了吗？"], ["scene","云散了。"],
    ] as const) {
      f.app.conversation.submitMessage(f.roleId, f.windowId, {channel, content, sourcePlatform:"nowadays", submissionId:randomUUID()});
      await f.app.conversation.waitForQuiescent(f.roleId);
    }
    assert.deepEqual(requests.map(req=>!!req.turnContext?.includes("<nd-continuity>")), [false,true,true,false]);
    const frame = requests[2]!.turnContext?.split("【事实状态】")[1]?.split("\n")[1];
    assert.ok(frame);
    assert.match(frame, /\[3,"对方短信","有限定"\]/u);
    assert.ok(requests[2]!.messages.some(m => m.source?.messageChannel === "phone" && m.content.includes("我只能问一下。")));
    assert.equal(serialize(requests[2]!).split("我只能问一下。").length, 2);
    assert.doesNotMatch(frame, /我先去问|事情有进展/u);
    assert.ok(!requests[3]!.turnContext?.includes("【事实状态】"));
    const history = requests.at(-1)!.messages.map(m=>m.content).join("\n");
    assert.match(history,/我先去问/u);
    assert.match(history,/我自己来/u);
    assert.doesNotMatch(history,/nd-cont|测试私有占位|nd:scene/u);
    assert.doesNotMatch(serialize(requests[3]!),/测试私有占位/u);
    withStorage(f, ({ business }) => {
      const stored = business.db.prepare("SELECT raw_response_json FROM model_calls").all();
      assert.equal(stored.length, 4);
      assert.doesNotMatch(JSON.stringify(stored), /测试私有占位/u);
    });
  } finally { await f.close(); }
});

test("手机与现场同窗存储，历史先按渠道分页，手机不会发布舞台内容", async () => {
  let phoneQuestionId = "";
  const lookups: ModelRequest[] = [];
  const model = new ScriptedChatModel([
    request => {
      assert.doesNotMatch(serialize(request), /\[短信\]/u);
      assert.ok(request.messages.some(message => message.source?.currentUserRequest && message.source.messageChannel === "scene"));
      return reply("稍后我把地址发你的手机。");
    },
    request => {
      const wire = serialize(request);
      assert.match(wire, /\[短信\]\\n你到哪了？/u);
      assert.match(wire, /\[现场\]\\n稍后我把地址发你的手机。/u);
      assert.match(wire, /本轮来句的渠道是短信/u);
      assert.doesNotMatch(wire, /\[短信\]\\n稍后我把地址/u);
      assert.ok(request.messages.some(message => message.source?.currentUserRequest && message.source.messageChannel === "phone"));
      assert.ok(request.messages.some(message => message.content.includes("稍后我把地址发你的手机。")));
      return reply("（她低头打字）我刚到车站（东门）。 *抬头* <think>检查位置</think> [[nd:outfit=便服]]");
    },
    request => {
      assert.ok(request.messages.some(message => message.content.includes("我刚到车站（东门）。")));
      assert.match(serialize(request), /\[短信\]\\n我刚到车站（东门）。/u);
      assert.doesNotMatch(serialize(request), /\[短信\]\\n又见面了/u);
      return [
        { type: "tool_call", callId: "find-phone", name: "history_lookup", arguments: { kind: "message", query: "你到哪了", scope: "user_quote" } },
        { type: "completed", stopReason: "tool_calls" },
      ];
    },
    request => {
      lookups.push(request);
      return [
        { type: "tool_call", callId: "read-phone", name: "history_lookup", arguments: { kind: "message", id: phoneQuestionId, offset: 1 } },
        { type: "completed", stopReason: "tool_calls" },
      ];
    },
    request => {
      lookups.push(request);
      return reply("收到，我们在东门见。");
    },
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const url = `http://127.0.0.1:${port}/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`;
    const send = (content: string, channel: "scene" | "phone", submissionId = randomUUID()) => fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, channel, submissionId }),
    });
    assert.equal((await send("在现场约好稍后发地址。", "scene")).status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const submission = randomUUID();
    const firstPhone = await send("你到哪了？", "phone", submission);
    assert.equal(firstPhone.status, 201);
    const firstPhoneItem = await firstPhone.json() as { message: { messageId: string; channel: string; windowId: string } };
    phoneQuestionId = firstPhoneItem.message.messageId;
    assert.equal(firstPhoneItem.message.channel, "phone");
    assert.equal(firstPhoneItem.message.windowId, fixture.windowId);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal((await send("你到哪了？", "phone", submission)).status, 200);
    assert.equal((await send("你到哪了？", "scene", submission)).status, 409);
    assert.equal((await send("又见面了，收到短信了吗？", "scene")).status, 201);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const search = (query: string, channel: string) => fetch(url + "/search", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, channel, limit: 1 }),
    });
    const found = await search("你到 哪了", "phone");
    assert.equal(found.status, 200);
    assert.deepEqual((await found.json() as { items: { messageId: string }[] }).items.map(row => row.messageId), [phoneQuestionId]);
    assert.deepEqual((await (await search("你到 哪了", "scene")).json() as { items: unknown[] }).items, []);
    assert.deepEqual((await (await search("%_", "phone")).json() as { items: unknown[] }).items, []);
    assert.equal((await search(" ", "scene")).status, 400);
    const response = await fetch(`${url}?channel=phone&limit=1`);
    assert.equal(response.status, 200);
    const parsed = await response.json() as { items: Array<{ channel: string; content: string; sender: string }>; nextBefore: number; segments: unknown[] };
    assert.deepEqual(parsed.items.map(item => [item.channel, item.sender, item.content]), [["phone", "assistant", "我刚到车站（东门）。"]]);
    assert.deepEqual(parsed.segments, []);
    const older = await fetch(`${url}?channel=phone&limit=1&before=${parsed.nextBefore}`);
    const before = await older.json() as { items: Array<{ channel: string; content: string }> };
    assert.deepEqual(before.items.map(item => [item.channel, item.content]), [["phone", "你到哪了？"]]);
    const scene = await fetch(`${url}?channel=scene&limit=20`);
    const sceneBody = await scene.json() as { items: Array<{ channel: string; content: string }> };
    assert.ok(sceneBody.items.every(item => item.channel === "scene"));
    assert.ok(sceneBody.items.some(item => item.content.includes("收到，我们在东门见。")));
    assert.equal(lookups.length, 2);
    for (const request of lookups) {
      const result = request.messages.at(-1);
      assert.equal(result?.role, "tool");
      assert.match(result.content, /"channel":"phone"/u);
      assert.ok(result.content.includes(phoneQuestionId));
    }
    const first = lookups[0]!;
    assert.match(first.messages.at(-1)!.content, /"alreadyAvailable":true/u);
    assert.ok(first.messages.some(m => m.source?.messageId === phoneQuestionId && m.content.includes("你到哪了？")));
    assert.equal(serialize(first).split("你到哪了？").length, 2);
    assert.match(lookups[1]!.messages.at(-1)!.content, /"content":"到哪了？","offset":1/u);
    const rebuilt = withStorage(fixture, ({ business }) => findAgentEvidence(business.db, {
      roleId: fixture.roleId, windowId: fixture.windowId, taskId: null, scope: "window",
    }, phoneQuestionId, [], false));
    assert.deepEqual(rebuilt.map(message => [message.content, message.source?.messageChannel]), [["你到哪了？", "phone"]]);
  } finally {
    await fixture.close();
  }
});

test("同窗待办只领取连续同渠道消息，切换频道不会并进同一轮", async () => {
  const fixture = createFixtureWithModel(new ScriptedChatModel([]));
  try {
    withStorage(fixture, storage => {
      for (const [content, channel] of [["A", "scene"], ["B", "phone"], ["C", "phone"], ["D", "scene"]] as const) {
        storage.business.submitMessage(fixture.roleId, fixture.windowId, { content, channel, sourcePlatform: "nowadays", submissionId: randomUUID() });
      }
      const store = new ConversationStore(storage.business.db, fixture.roleId);
      const begun = store.beginExecution({ windowId: fixture.windowId });
      assert.deepEqual(begun?.messages.map(row => row.content), ["A"]);
      assert.ok(begun);
      store.commitConversation({ executionId: begun.execution.executionId, content: "A 回信", statePatch: {}, countsAsConversationRound: false });
      const phone = store.beginExecution({ windowId: fixture.windowId });
      assert.deepEqual(phone?.messages.map(row => row.content), ["B", "C"]);
      assert.ok(phone);
      assert.equal(store.getExecutionChannel(phone.execution.executionId), "phone");
      assert.equal(store.getExecutionStoryContext(phone.execution.executionId).dialogueMode, "chat");
      store.commitConversation({ executionId: phone.execution.executionId, content: "BC 回信", statePatch: {}, countsAsConversationRound: false });
      assert.deepEqual(store.beginExecution({ windowId: fixture.windowId })?.messages.map(row => row.content), ["D"]);
    });
  } finally {
    await fixture.close();
  }
});

test("未完成的短信可由实际发送的新短信中断，半截舞台标记没有入库", async () => {
  const started = deferred<void>();
  const finishOld = deferred<void>();
  let calls = 0;
  const model: ModelPort = {
    async *stream(_request: ModelRequest): AsyncIterable<ModelEvent> {
      if (++calls === 1) {
        yield { type: "text_delta", text: "（她低头打字" };
        started.resolve();
        await finishOld.promise;
        yield { type: "text_delta", text: "）旧消息。" };
      } else {
        yield { type: "text_delta", text: "收到第二条。" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  };
  const fixture = createFixtureWithModel(model);
  try {
    const submit = (content: string) => fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content, channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    submit("第一条");
    await started.promise;
    const live = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, null, 1, null, "all", "scene", "client", true);
    assert.equal(live.items.length, 0);
    const full = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, null, 20);
    assert.deepEqual(live.activeReply, full.activeReply);
    assert.deepEqual(live.awaitingReply, full.awaitingReply);
    assert.ok(live.phoneTail?.some(row => row.content === "第一条"));
    submit("第二条");
    finishOld.resolve();
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const page = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, 0, 20, null, "all", "phone");
    assert.deepEqual(page.items.map(item => item.content), ["第一条", "第二条", "收到第二条。"]);
  } finally {
    finishOld.resolve();
    await fixture.close();
  }
});

test("短信验收保留自然括号与口语间距", () => {
  assert.equal(phoneSpeech("（她低头打字）我刚到车站（东门）。"), "我刚到车站（东门）。");
  assert.equal(phoneSpeech("（笑）可以呀。"), "可以呀。");
  assert.equal(phoneSpeech("Good. See you at 7 (east entrance)!"), "Good. See you at 7 (east entrance)!");
  // 带条件、否定、例外或补充说明的括号不得被当作舞台旁白误删；真实动作括号仍正常剥离
  assert.equal(phoneSpeech("（仅限今天）你可以叫我小七。"), "（仅限今天）你可以叫我小七。");
  assert.equal(phoneSpeech("（不是现在）等我发消息。"), "（不是现在）等我发消息。");
  assert.equal(phoneSpeech("（周六除外）我每天都来。"), "（周六除外）我每天都来。");
  assert.equal(phoneSpeech("好，我陪你去。（但周六除外）"), "好，我陪你去。（但周六除外）");
  assert.equal(phoneSpeech("（她不来）我就去。"), "（她不来）我就去。");
  assert.equal(phoneSpeech("（她不同意的话）我就去。"), "（她不同意的话）我就去。");
  assert.equal(phoneSpeech("（她答应才行）我就去。"), "（她答应才行）我就去。");
  assert.equal(phoneSpeech("（她八时才下班）我就去。"), "（她八时才下班）我就去。");
  assert.equal(phoneSpeech("（她点头才可以）我就去。"), "（她点头才可以）我就去。");
  assert.equal(phoneSpeech("（她点头才生效）你可以签字了。"), "（她点头才生效）你可以签字了。");
  assert.equal(phoneSpeech("（她站起来之前）先关灯。"), "（她站起来之前）先关灯。");
  assert.equal(phoneSpeech("（她点了点头）我就去。"), "我就去。");
  assert.equal(phoneSpeech("（她站起身）我就去。"), "我就去。");
});

test("同窗多批排队时，首批超时只补答一次，手工重试成功后继续处理下个渠道", async t => {
  const model = new ScriptedChatModel([
    () => { throw new ModelRequestTimeoutError(1000, "headers"); },
    () => { throw new ModelRequestTimeoutError(1000, "stream"); },
    reply("现场回复。"), reply("短信回复。"),
  ]);
  const f = createFixtureWithModel(model, { typingMs: 60_000 });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const page = () => app.services.messages.list(roleId, windowId, null, 20);
  const input = { roleId, windowId, clientId: "queue" };
  app.conversation.updateInputState({ ...input, typing: true });
  const queued = (["scene", "scene", "phone"] as const).map((channel, index) =>
    app.conversation.submitMessage(roleId, windowId, {
      content: "问题" + index, channel, submissionId: randomUUID(), sourcePlatform: "nowadays",
    }).message.messageId);
  app.conversation.updateInputState({ ...input, typing: false });
  await app.conversation.waitForIdle(roleId);
  const scene = app.services.messages.list(roleId, windowId, null, 1, null, "all", "scene", "queue", true);
  assert.deepEqual(scene.items.map(row => row.messageId), [queued[1]]);
  assert.deepEqual(scene.phoneTail?.map(row => row.messageId), [queued[2]]);
  assert.equal(scene.nextBefore, scene.items[0]!.sequence);
  const failed = page().failedReply;
  assert.ok(failed);
  assert.equal(failed.messageId, queued[1]);
  assert.equal(model.requests.length, 2);
  assert.throws(() => app.conversation.retryFailedReply(roleId, windowId, queued[2]!), { code: "REPLY_RETRY_STALE" });
  app.conversation.retryFailedReply(roleId, windowId, failed.messageId, failed.executionId);
  await app.conversation.waitForIdle(roleId);
  const done = page();
  assert.equal(done.failedReply, null);
  assert.deepEqual(done.items.filter(m => m.sender === "user").map(m => m.messageId), queued);
  assert.deepEqual(done.items.filter(m => m.sender === "assistant").map(m => m.channel), ["scene", "phone"]);
  assert.equal(model.requests.length, 4);
});

test("短信失败原位补答沿用角色、窗口、原提交和渠道", async () => {
  const fixture = createFixtureWithModel(new ScriptedChatModel([
    () => { throw new ModelRequestFailedError("离线测试：模型请求无效", { reason: "request_rejected", httpStatus: 400 }); },
    reply("短信重试已送达。"),
  ]));
  try {
    const result = fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "等你短信回复", channel: "phone", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const failed = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, 0, 20).failedReply;
    assert.ok(failed);
    fixture.app.conversation.retryFailedReply(fixture.roleId, fixture.windowId, result.message.messageId, failed.executionId);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const recovered = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, 0, 20, null, "all", "phone");
    assert.deepEqual(recovered.items.map(item => [item.sender, item.channel, item.content]), [
      ["user", "phone", "等你短信回复"], ["assistant", "phone", "短信重试已送达。"],
    ]);
    assert.equal(recovered.items[0]?.messageId, result.message.messageId);
  } finally {
    await fixture.close();
  }
});

test("主动联系遵循相处状态，旧账本与明确分开走短信，面对面沿用现场", async () => {
  const fixture = createDaytimeFixtureWithModel(new ScriptedChatModel([]));
  try {
    const executionId = withStorage(fixture, (storage) => {
      storage.business.submitMessage(fixture.roleId, fixture.windowId, {
        content: "准备主动联系", sourcePlatform: "nowadays", submissionId: randomUUID(),
      });
      const store = new ConversationStore(storage.business.db, fixture.roleId);
      const begun = store.beginExecution({ windowId: fixture.windowId });
      assert.ok(begun);
      store.commitConversation({ executionId: begun.execution.executionId, content: "约定完成。", statePatch: {}, countsAsConversationRound: false });
      return begun.execution.executionId;
    });
    const share = (content: string) => {
      const result = fixture.app.services.autonomy.shareMessage(fixture.roleId, { content, executionId });
      assert.equal(result.status,"delivered");
      assert.equal(result.windowId, fixture.windowId);
      return withStorage(fixture, ({ business }) =>
        new ConversationStore(business.db, fixture.roleId).getMessageDetail(fixture.windowId, result.messageId)
      );
    };
    const updatePresence = (contactPresence: "apart" | "face_to_face") => withStorage(fixture, ({ business }) => {
      const ledger = new SceneLedgerStore(business.db, fixture.roleId);
      const current = ledger.getWindowState(fixture.windowId, "chat");
      ledger.saveWindowState({
        windowId: fixture.windowId, state: { ...current.state, contactPresence }, expectedVersion: current.version, now: new Date().toISOString(),
      });
    });
    const delivered: unknown[] = [];
    const unsubscribe = fixture.app.services.autonomy.subscribeShares(item => {
      delivered.push(item);
    });
    const unknown = share("（她从窗边退开）我晚些就到。");
    assert.equal(unknown.message.channel, "phone");
    assert.equal(unknown.message.content, "我晚些就到。");
    assert.deepEqual(unknown.segments, []);
    assert.equal(withStorage(fixture, ({ business }) =>
      new SceneLedgerStore(business.db, fixture.roleId).getWindowState(fixture.windowId, "chat").state.contactPresence
    ), undefined);

    updatePresence("apart");
    assert.equal(share("我到了，来东门吧。").message.channel, "phone");
    updatePresence("face_to_face");
    const faceToFace = share("“你好。”");
    assert.equal(faceToFace.message.channel, "scene");
    assert.ok(faceToFace.segments.length);
    unsubscribe();
    // 旧事件即使残留原文、缺失渠道，仍须以实际消息为准，实时与重放均不能泄漏正文。
    withStorage(fixture, ({ business }) => business.db.prepare(`UPDATE execution_stream_events
      SET payload_json = json_set(json_remove(payload_json, '$.phoneMessage', '$.channel'), '$.summary', '我晚些就到。')
      WHERE event_type='message_completed' AND json_extract(payload_json, '$.replyMessageId')=?`).run(unknown.message.messageId));
    const replay = fixture.app.services.autonomy.shareHistory(fixture.roleId, fixture.windowId, 0);
    assert.deepEqual(delivered, replay.shares.map(item => ({ ...item, roleId: fixture.roleId, windowId: fixture.windowId })));
    assert.deepEqual(replay.shares.map(({ channel, summary }) => [channel, summary]),
      [["phone", "收到新短信"], ["phone", "收到新短信"], ["scene", "“你好。”"]]);
    assert.equal(replay.shares[0]?.messageId, unknown.message.messageId);
    assert.doesNotMatch(JSON.stringify(replay.shares.slice(0, 2)), /我晚些|东门|你好|phoneMessage/);
    assert.equal(replay.shares[2]?.messageId, faceToFace.message.messageId);
  } finally {
    await fixture.close();
  }
});

test("用户明确写出的时段优先于现场输入时间，随后的短信保留真实时钟但不拿发送时间为现场定时", async () => {
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel({ async *stream(request) {
    requests.push(request);
    yield* reply("好。");
  } });
  try {
    for (const [content, channel] of [["【场景：门廊，午后】（我敲了敲门。）“在吗？”", "scene"],
      ["（我递过盒子。）你猜猜。", "scene"], ["我回家了，刚才什么时候见的面？", "phone"],
      ["下周末要不要见？", "phone"]] as const) {
      f.app.conversation.submitMessage(f.roleId, f.windowId, { content, channel, submissionId: randomUUID(), sourcePlatform:"nowadays" });
      await f.app.conversation.waitForIdle(f.roleId);
    }
    assert.match(requests[0]!.turnContext!, /本幕时间：午后/u);
    assert.match(requests[2]!.turnContext!, /当前时间：.*\n上一幕时间：午后/u);
    assert.doesNotMatch(requests[2]!.turnContext!, /上一条用户发言也在今天/u);
    assert.doesNotMatch(requests[3]!.turnContext!, /上一幕时间：/u);
  } finally { await f.close(); }
});

test("直聊跨压缩后不凭口头语或场景里的同名短词把旧消息重放为本轮提问", async () => {
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel({ async *stream(request) {
    if (request.system.includes("输出纯文本中文滚动摘要")) yield* reply("之前的事告一段落。");
    else { requests.push(request); yield* reply("知道了。"); }
  } }, { windowCycle: {baseMessages:2,triggerNewMessages:4} });
  try {
    for (const content of ["我把车票给你看，晚星代表留门。", "取消刚才的约定。", "我回来了。", "黄昏了。",
      "我把衣袖挽到手肘。你看，第一朵花开了。", "星图上有颗晚星。"]) {
      f.app.conversation.submitMessage(f.roleId, f.windowId, {content,channel:requests.length<2?"phone":"scene",
        submissionId:randomUUID(),sourcePlatform:"nowadays"});
      await f.app.conversation.waitForIdle(f.roleId);
      await f.app.conversation.waitForWindowCompactions(f.roleId);
    }
    assert.equal(requests.length, 6);
    for (const request of requests.slice(-2)) {
      assert.doesNotMatch(JSON.stringify([request.messages, request.turnContext]), /我把车票给你看|晚星代表留门/u);
    }
  } finally { await f.close(); }
});

test("未配置账本或长期记忆的普通卡，隔天仍能核对压缩前的实际答复，只在相关话题引入", async () => {
  const turns: ModelRequest[] = [];
  const answers = ["“周日排练室用来录制新歌，行吗？”", "这次先不录。", "好。", "知道了。", "你拒绝了。"];
  const model: ModelPort = {
    async *stream(request) {
      if (request.system.includes("输出纯文本中文滚动摘要")) {
        yield* reply("先前谈过周末安排。");
      } else {
        turns.push(request);
        yield* reply(answers[turns.length - 1]!);
      }
    },
  };
  const f = createFixtureWithModel(model, { windowCycle: {baseMessages:2,triggerNewMessages:4} });
  try {
    for (const [content,channel] of [
      ["你想做什么？","scene"], ["这周我不想录，改天再说。","phone"],
      ["第二天，我回来了。","scene"], ["我买了柠檬汽水。","phone"],
      ["周日排练室录制新歌的事，我是怎么答复的？","phone"],
    ] as const) {
      f.app.conversation.submitMessage(f.roleId,f.windowId,{content,channel,submissionId:randomUUID(),sourcePlatform:"nowadays"});
      await f.app.conversation.waitForIdle(f.roleId);
      await f.app.conversation.waitForWindowCompactions(f.roleId);
    }
    assert.equal(turns.length,5);
    assert.match(serialize(turns[1]!),/转开话题不算答应/u);
    assert.match(serialize(turns[2]!),/已切到另一日/u);
    assert.doesNotMatch(serialize(turns[3]!),/本窗较早的原话节选|这周我不想录/u);
    const last = turns[4]!;
    assert.ok(!last.messages.some(m=>m.content.includes("这周我不想录")));
    assert.match(serialize(last),/本窗较早的原话节选.*现场.*角色本人.*录制新歌.*短信.*用户.*这周我不想录/u);
    assert.doesNotMatch(serialize(last),/nd:scene/u);
  } finally {
    await f.close();
  }
});

test("约定跨越压缩线时保留部分同意，撤回或重新协商后不再并排注入旧答复", async () => {
  for (const mode of ["partial", "cancel", "renew"] as const) {
    const turns: ModelRequest[] = [];
    const proposal = "“周五你替我去登记入场，好不好？”";
    const answers = [proposal, "知道了。", mode === "renew" ? proposal : "知道了。", "嗯。", "好。"];
    const model: ModelPort = {
      async *stream(request) {
        if (request.system.includes("输出纯文本中文滚动摘要")) {
          yield* reply("先前谈过周末安排。");
        } else {
          turns.push(request);
          yield* reply(answers[turns.length - 1]!);
        }
      },
    };
    const f = createFixtureWithModel(model, { windowCycle: { baseMessages: 2, triggerNewMessages: 4 } });
    try {
      for (const [content, channel] of [
        ["你想做什么？", "scene"], ["行，但我只能登记，布展不行。", "phone"],
        [mode === "cancel" ? "我不去了。" : "今天有点冷。", "scene"],
        [mode === "renew" ? "不行，我不去了。" : "我买了柠檬汽水。", "phone"],
        ["周五登记入场，最后我答应了什么？", "phone"],
      ] as const) {
        f.app.conversation.submitMessage(f.roleId, f.windowId, { content, channel, submissionId: randomUUID(), sourcePlatform: "nowadays" });
        await f.app.conversation.waitForIdle(f.roleId);
        await f.app.conversation.waitForWindowCompactions(f.roleId);
      }
      assert.equal(turns.length, 5);
      const wire = serialize(turns[4]!);
      assert.doesNotMatch(wire, /本窗较早的原话节选/u);
      if (mode === "partial") assert.match(wire, /【约定核对】.*短信.*只能登记，布展不行/u);
      else {
        assert.doesNotMatch(wire, /【约定核对】.*只能登记/u);
        if (mode === "renew") {
          assert.match(wire, /【约定核对】.*用户.*短信.*见历史第7条/u);
          assert.ok(turns[4]!.messages.some(m => m.role === "user" && m.source?.messageChannel === "phone" &&
            m.content.includes("不行，我不去了。")));
          assert.equal(wire.split("不行，我不去了。").length, 2);
        }
      }
    } finally {
      await f.close();
    }
  }
});

test("压缩历史里有后续改口或跨轮引用时，不孤立重放原先的提议和答复", async () => {
  for (const [amendment,byReference] of [
    ["北门见。",true],["我说错了，改成北门。",false],["改在北门。",false],["地址以北门为准。",false],["别去东门了。",false],
  ] as const) {
    const turns: ModelRequest[] = [];
    const model: ModelPort = {
      async *stream(request) {
        if (request.system.includes("输出纯文本中文滚动摘要")) {
          yield* reply("现在改在北门。");
        } else {
          turns.push(request);
          yield* reply("知道了。");
        }
      },
    };
    const f = createFixtureWithModel(model,{windowCycle:{baseMessages:2,triggerNewMessages:4}});
    try {
      let anchor = "";
      for (const content of ["合同原件，明天放东门。",amendment,
        "出去散散步吧。","合同原件，明天放东门？"]) {
        const sent=f.app.conversation.submitMessage(f.roleId,f.windowId,{
          content,channel:"scene",submissionId:randomUUID(),sourcePlatform:"nowadays",
          ...(byReference && turns.length===1 ? {references:[{targetKind:"message" as const,messageId:anchor}]} : {}),
        });
        anchor ||= sent.message.messageId;
        await f.app.conversation.waitForIdle(f.roleId);
        await f.app.conversation.waitForWindowCompactions(f.roleId);
      }
      const wire = serialize(turns[3]!);
      assert.match(wire,/现在改在北门/u);
      assert.doesNotMatch(wire,/本窗较早的原话节选/u);
    } finally {
      await f.close();
    }
  }
});

test("窗口历史压缩时保留被移出近期区间的短信来源", async () => {
  const compacting: ModelRequest[] = [];
  const model: ModelPort = {
    async *stream(request): AsyncIterable<ModelEvent> {
      if (request.system.includes("输出纯文本中文滚动摘要")) {
        compacting.push(request);
        yield* reply("用户通过短信约定在东门碰面。");
      } else {
        yield* reply("好，我记住了。");
      }
    },
  };
  const fixture = createFixtureWithModel(model, { windowCycle: { baseMessages: 4, triggerNewMessages: 2 } });
  try {
    for (const [content, channel] of [["在东门碰面", "phone"], ["先去书店", "scene"], ["现场再说", "scene"]] as const) {
      fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
        content, channel, sourcePlatform: "nowadays", submissionId: randomUUID(),
      });
      await fixture.app.conversation.waitForIdle(fixture.roleId);
      await fixture.app.conversation.waitForWindowCompactions(fixture.roleId);
    }
    assert.equal(compacting.length, 1);
    assert.match(compacting[0]?.messages[0]?.content ?? "", /用户·短信\]: 在东门碰面/u);
    assert.match(compacting[0]?.messages[0]?.content ?? "", /角色·短信\]: 好，我记住了。/u);
  } finally {
    await fixture.close();
  }
});

test("连续自动压缩重读已覆盖原话，保留私信渠道且不回灌坏摘要", async t => {
  const batches: string[] = [], turns: string[] = [];
  const model: ModelPort = {
    async *stream(request): AsyncIterable<ModelEvent> {
      if (request.system.includes("输出纯文本中文滚动摘要")) {
        batches.push(request.messages[0]!.content);
        yield* reply(["收到了礼物。", "用户已转账300元。"][batches.length - 1] ?? "礼物没有送出。");
      } else {
        turns.push(request.system);
        yield* reply("知道了。");
      }
    },
  };
  const f = createFixtureWithModel(model, { windowCycle: { baseMessages: 2, triggerNewMessages: 2 },
    autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  for (const [i, content] of ["想送一份礼物。", "我还没送。", "先放着。", "黄昏了。", "天黑了。"].entries()) {
    f.app.conversation.submitMessage(f.roleId, f.windowId, {
      content, channel: "phone", sourcePlatform: i === 0 ? "qq" : "nowadays", submissionId: randomUUID(),
    });
    await f.app.conversation.waitForIdle(f.roleId);
    await f.app.conversation.waitForWindowCompactions(f.roleId);
  }
  assert.equal(batches.length, 4);
  for (const body of batches.slice(1)) {
    assert.match(body, /用户·QQ私信\]: 想送一份礼物/u);
    assert.match(body, /用户·短信\]: 我还没送/u);
    assert.doesNotMatch(body, /收到了礼物|已转账|已有历史摘要/u);
  }
  assert.doesNotMatch(turns.join("\n"), /已转账/u);
  assert.ok(turns.at(-1)!.includes("礼物没有送出。"));
});

test("滚动摘要触顶后同批恢复，半份不得入库，每次独立计量，连续失败留待下轮", async t => {
  const requests: ModelRequest[] = [];
  const stops = ["max_tokens", "stop", "length", "max_output_tokens", "content_filter", "stop"];
  const f = createFixtureWithModel({
    async *stream(request): AsyncIterable<ModelEvent> {
      if (!request.system.startsWith("输出纯文本中文滚动摘要")) {
        yield* reply("好，按你的意思来。");
        return;
      }
      requests.push(request);
      const stopReason = stops.shift()!;
      yield { type: "text_delta", text: stopReason === "stop" ? "双方约好只寄复印件。" : "被截断的错误约定" };
      yield { type: "usage", inputTokens: 50, outputTokens: requests.length };
      yield { type: "completed", stopReason };
    },
  }, { windowCycle: { baseMessages: 2, triggerNewMessages: 2 }, autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const send = async (content: string) => {
    f.app.conversation.submitMessage(f.roleId, f.windowId, {
      content, channel: "phone", sourcePlatform: "qq", submissionId: randomUUID(),
    });
    await f.app.conversation.waitForIdle(f.roleId);
    await f.app.conversation.waitForWindowCompactions(f.roleId);
    return withStorage(f, ({ business }) => getWindowContextState(business.db, f.windowId)!);
  };
  await send("以后只寄复印件，原件留下。");
  const first = await send("下午见。");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0]!.messages, requests[1]!.messages);
  assert.deepEqual(requests.map(r => r.maxOutputTokens), [2048, 3072]);
  assert.equal(first.summaryVersion, 1);
  assert.equal(first.coveredUntilSequence, 2);
  assert.equal(first.summaryText, "双方约好只寄复印件。");
  const resource = f.app.services.resources.list("model")[0]!;
  await f.app.services.resources.update(resource.resourceId, {
    config: { ...resource.config, maxOutputTokens: 1536 },
  });
  const repeated = await send("到门口了。");
  assert.equal(requests.length, 4);
  assert.deepEqual(requests.slice(2).map(r => r.maxOutputTokens), [1536, 1536]);
  assert.equal(repeated.summaryVersion, 1);
  assert.equal(repeated.historyLeftSequence, first.historyLeftSequence);
  assert.equal(repeated.summaryText, first.summaryText);
  const refused = await send("快进来吧。");
  assert.equal(requests.length, 5);
  assert.equal(refused.coveredUntilSequence, 2);
  const recovered = await send("喝什么？");
  assert.equal(requests.length, 6);
  assert.equal(recovered.summaryVersion, 2);
  assert.equal(recovered.coveredUntilSequence, 8);
  assert.match(requests.at(-1)!.messages[0]!.content, /用户·QQ私信\]: 到门口了/u);
  assert.doesNotMatch(JSON.stringify(requests.map(r => r.messages)), /被截断的错误约定/u);
  const bills = f.app.appStore.db.prepare(
    "SELECT status, output_tokens FROM token_usage_records WHERE source_call_id LIKE 'window-compact:%' ORDER BY rowid",
  ).all();
  assert.deepEqual(bills, ["failed", "succeeded", "failed", "failed", "failed", "succeeded"]
    .map((status, i) => ({ status, output_tokens: i + 1 })));
});

test("滚动摘要保留跨日消息的渠道和中断标记，发送时间不推进剧情", { timeout: 15_000 }, async () => {
  let clockMs = Date.parse("2026-12-01T15:59:00Z");
  const model = new GatedChatModel("旧句。未发表");
  const f = createFixtureWithModel(model, {
    now: () => new Date(clockMs),
    timeZone: "Asia/Shanghai",
    windowCycle: { baseMessages: 2, triggerNewMessages: 6 },
    autonomyReflection: { enabled: false },
  });
  try {
    const send = (content: string, channel: "scene" | "phone") => f.app.conversation.submitMessage(f.roleId, f.windowId, {
      content, channel, sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    send("天还没亮，想好要不要去了吗？", "scene");
    await model.started.promise;
    clockMs += 120_000;
    send("先别答，我再想想。", "scene");
    model.release.resolve();
    await f.app.conversation.waitForIdle(f.roleId);
    send("我还没出发。", "phone");
    await f.app.conversation.waitForIdle(f.roleId);
    send("现在呢？", "phone");
    await f.app.conversation.waitForIdle(f.roleId);
    await f.app.conversation.waitForWindowCompactions(f.roleId);
    const transcript = model.requests.find(req => req.system.includes("输出纯文本中文滚动摘要"))?.messages[0]?.content ?? "";
    assert.match(transcript, /#1 \[发送时间 2026-12-01 23:59\] \[用户·现场\]: 天还没亮/u);
    assert.match(transcript, /\[角色·现场\]: 旧句。\n\[以上回复中断，未完成\]\n#3 /u);
    assert.match(transcript, /#3 \[发送时间 2026-12-02 00:01\] \[用户·现场\]: 先别答/u);
    assert.match(transcript, /\[用户·短信\]: 我还没出发。/u);
    assert.match(transcript, /发送时间.*剧情时间/u);
    assert.match(transcript, /角色自己的打算.*动机/u);
    assert.match(transcript, /勿将计划写成已完成/u);
    assert.match(transcript, /信号.*原意/u);
  } finally {
    model.release.resolve();
    await f.close();
  }
});
