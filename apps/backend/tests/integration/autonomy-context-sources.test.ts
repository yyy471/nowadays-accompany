import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { buildReflectionProjection } from "../../src/application/conversation/autonomy-reflection.js";
import { ExperienceResolver } from "../../src/application/memory/experience-resolver.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { modelMessageText, withMessageSendDate, type ModelPort, type ModelRequest } from "../../src/domain/model.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";
import { seedLegacyPresetAssistant } from "../fixtures/legacy-role-fixture.js";

const timeZone = "Asia/Shanghai";
const autonomyReflection = {
  idleBaseMs: 86_400_000, idleJitterMaxMs: 0, eveningJitterMaxMs: 0, startupDelayBaseMs: 0, startupJitterMaxMs: 0,
};
const protocols = ["google-gemini", "openai-chat", "openai-responses", "anthropic-messages"] as const;
const evening = Date.parse("2026-11-11T13:05:00Z");

async function until(ready: () => boolean) {
  const end = Date.now() + 8_000;
  while (!ready() && Date.now() < end) await sleep(20);
  assert.ok(ready());
}

function fixture(t: TestContext, model?: ModelPort, rolling = false) {
  let clock = Date.parse("2026-11-10T06:00:00Z");
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel({
    async *stream(request) {
      requests.push(request);
      if (model) return yield* model.stream(request);
      yield { type: "text_delta", text: "好。" };
      yield { type: "completed", stopReason: "stop" };
    },
  }, {
    now: () => new Date(clock), timeZone, autonomyReflection,
    ...(rolling && { windowCycle: { baseMessages: 2, triggerNewMessages: 1 } }),
  });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  async function send(content: string, channel: "scene" | "phone" = "scene") {
    clock += 60_000;
    const result = app.conversation.submitMessage(roleId, windowId, {
      content, channel, sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await app.conversation.waitForQuiescent(roleId);
    return result.message.messageId;
  }
  async function wake(id = roleId) {
    app.services.autonomy.scheduleWake(id, { wakeAt: new Date(clock + 60_000).toISOString(), intent: "静静想一想。" });
    clock += 60_000;
    assert.ok(app.conversation.runDueAutonomy(id));
    await app.conversation.waitForQuiescent(id);
  }
  async function review(id = roleId) {
    clock = evening;
    const start = requests.length;
    app.conversation.refreshWakeTimer(id);
    const turns = () => requests.slice(start).filter(req => req.turnContext?.includes("晚间回顾时间"));
    await until(() => !!turns().length);
    await app.conversation.waitForQuiescent(id);
    return turns();
  }
  const projection = () => app.roleAccess.withStore(roleId, ({ business: { db } }) => buildReflectionProjection(db, {
    roleId, roleName: "阿澄", timeZone, nowIso: new Date(evening).toISOString(),
  }));
  return { app, roleId, windowId, requests, send, wake, review, projection, nextDay() { clock += 86_400_000; } };
}

test("跨日只回看相邻同题来句和后续改口，撤销证据后工具续轮重新校验", async t => {
  let revoke: (() => void) | undefined;
  const f = fixture(t, { async *stream(req) {
    if (revoke && req.turnContext?.includes("晚间回顾时间")) {
      revoke();
      revoke = undefined;
      yield { type: "tool_call", callId: randomUUID(), name: "memory_write",
        arguments: { action: "diary", mode: "create", content: "还在考虑自己的安排。" } };
      yield { type: "completed", stopReason: "tool_calls" };
      return;
    }
    yield { type: "text_delta", text: "记下了。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  await f.send("我明天要去展厅，到门口等我。");
  const id = await f.send("改口了，我不去了。", "phone");
  f.nextDay();
  await f.send("展厅这事怎么说的？");
  const prior = f.projection().earlier!;
  assert.match(prior, /现场.*门口等我.*\n.*短信.*不去了/u);
  revoke = () => f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
    const result = db.prepare("UPDATE experience_references SET status='revoked', revoked_reason='withdrawn' " +
      "WHERE evidence_id IN (SELECT evidence_id FROM evidence_records WHERE source_kind='message' AND source_id=?)").run(id);
    assert.equal(result.changes, 1);
  });
  const turns = await f.review();
  assert.equal(turns.length, 2);
  assert.equal(f.projection().earlier, undefined);
  for (const protocol of protocols) {
    const [first, next] = turns.map(req => serializeModelRequest(protocol, "http://offline.invalid/v1", req));
    assert.ok(first!.includes("门口等我") && first!.includes("不去了"));
    assert.doesNotMatch(next!, /门口等我|不去了/u);
  }
});

for (const [previous, query, expectMatch] of [
  ["准备参加白桦展览。", "准备早餐了吗？", false],
  ["麦田里只剩两盏灯。".repeat(34), "请告诉我剧本中段该写什么？", false],
  ["风".repeat(106) + "赤" + "云".repeat(60) + "岫" + "雨".repeat(106), "还能看见赤岫吗？", false],
  ["风".repeat(200) + "白桦展览" + "雨".repeat(200), "白桦展览呢？", false],
  ["白桦展览开到周日。", "白桦展览的日期定了吗？", true],
  ["Please bring a plastic carton.", "Where is that cart?", false],
] as const) test("仅用展开后的原文判断跨日话题，不夹带更早的无关来句 " + query, async t => {
  const f = fixture(t);
  await f.send("还没买好芝麻糖。");
  await f.send(previous);
  f.nextDay();
  await f.send(query);
  const { earlier } = f.projection();
  assert.equal(!!earlier, expectMatch);
  assert.ok(!earlier?.includes("芝麻糖"));
});

test("大量日记及长来信可精简投递，日记正文有界，保留本日末句和前日相关原话", async t => {
  const f = fixture(t);
  await f.send("我参加白桦展览，地点是海棠码头。");
  f.nextDay();
  for (let i = 0; i < 36; i++) {
    f.app.services.memory.createDiary(f.roleId, {
      content: "札记第" + i + "篇。" + "本日所想。".repeat(90),
      occurredAt: new Date(evening - (36 - i) * 60_000).toISOString(),
    });
  }
  await f.send("继续聊白桦展览。" + "等灯亮起来再慢慢讨论。".repeat(680) + "别忘了雨衣。");
  const resource = f.app.services.resources.create({ kind: "model", name: "离线小窗口", config: {
    protocol: "openai-chat", baseUrl: "http://offline.invalid/v1", contextWindowTokens: 8192, maxOutputTokens: 256,
  } });
  f.app.services.resources.replaceBindings(f.roleId, [
    { capability: "chat_model", resourceId: resource.resourceId, modelName: "offline-chat", enabled: true },
  ]);
  const { compact, full } = f.projection();
  assert.ok(compact.length < 1_500 && compact.length < full.length);
  assert.ok(compact.includes("札记第35篇") && compact.includes("别忘了雨衣"));
  const [request] = await f.review();
  assert.ok(request!.turnContext?.includes(compact));
  assert.ok(request!.turnContext?.includes("海棠码头"));
});

test("自主计划进入近期原话及滚动摘要仍为本人记录，任务结束回执不充当行动事实", async t => {
  const note = "我想寄封信，等有机会再去。";
  let called = false;
  const summary = (req: ModelRequest) => req.system === "输出纯文本中文滚动摘要，不附额外寒暄。";
  const f = fixture(t, { async *stream(req) {
    if (!called) {
      called = true;
      yield { type: "tool_call", callId: randomUUID(), name: "task_control",
        arguments: { action: "finish", status: "failed", endReason: "决定重写今天的日记，只记寄信计划。" } };
      yield { type: "completed", stopReason: "tool_calls" };
      return;
    }
    yield { type: "text_delta", text: summary(req) ? "早先想过寄信。" : note };
    yield { type: "completed", stopReason: "stop" };
  } }, true);
  await f.wake();
  const start = f.requests.length;
  await f.wake();
  const recent = f.requests[start]!;
  assert.ok(recent.messages.some(message => message.source?.messageChannel === "autonomy" && message.content.endsWith(note)));
  for (const protocol of protocols) {
    const wire = serializeModelRequest(protocol, "http://offline.invalid/v1", recent);
    assert.ok(wire.includes("[自主记录]\\n" + note));
    assert.ok(!wire.includes("[现场]\\n" + note));
  }
  await f.wake();
  // 主动任务结束后收尾文字仍为内部记录。
  await until(() => f.requests.some(summary));
  const transcript = f.requests.find(summary)!.messages[0]!.content;
  assert.match(transcript, /角色·自主记录.*我想寄封信/u);
  assert.doesNotMatch(transcript, /角色·现场.*我想寄封信/u);
  const [turn] = await f.review();
  const receipt = turn!.messages.find(m => m.role === "tool" && m.toolName === "task_control");
  assert.equal(receipt?.source?.historical, true);
  assert.ok(serializeModelRequest("openai-chat", "http://offline.invalid/v1", turn!).includes("任务状态记录（只证明任务操作）"));
});

test("互聊保留当轮原文和工具结果，后续能分享的自主回顾不重播双方的私有话题", async t => {
  const topic = "重写今天的日记，互聊专属暗号白鹭弦";
  const opening = "白鹭弦的明细只在这场互聊中提。";
  const answer = "你提到的细节我知道了。";
  let targetRoleId: string;
  let started = false;
  const f = fixture(t, { async *stream(req) {
    if (req.tools.some(tool => tool.name === "role_chat_reply")) {
      yield { type: "tool_call", callId: randomUUID(), name: "role_chat_reply",
        arguments: { content: answer, endConversation: true } };
      yield { type: "completed", stopReason: "tool_calls" };
      return;
    }
    if (!started && req.tools.some(tool => tool.name === "app_role_chat_start")) {
      started = true;
      yield { type: "tool_call", callId: randomUUID(), name: "app_role_chat_start",
        arguments: { targetRoleId, topic, opening, maxTurns: 2 } };
      yield { type: "completed", stopReason: "tool_calls" };
      return;
    }
    yield { type: "text_delta", text: "安静回顾。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  const { app, roleId, windowId } = f;
  targetRoleId = roleId;
  f.nextDay();
  seedLegacyPresetAssistant(app.config);
  const peer = app.appStore.getRoleIndexByBuiltinKey("xiacheng")!.roleId;
  const seat = app.services.roles.initializeRole(peer);
  const resourceId = app.services.resources.listBindings(roleId)[0]!.resourceId;
  app.services.resources.replaceBindings(peer, [
    { resourceId, capability: "chat_model", enabled: true, modelName: "offline-chat" },
  ]);
  app.services.activity.resume(peer);
  await f.wake(peer);
  await until(() => app.conversation.exchanges.list(1, 0)[0]?.status === "completed");
  await app.conversation.waitForQuiescent(roleId);
  assert.ok(f.requests.some(r => r.messages.some(m => m.role === "tool" && m.toolName === "app_role_chat_start")));
  assert.ok(f.requests.some(r => r.tools.some(tool => tool.name === "role_chat_reply") && JSON.stringify(r).includes(opening)));
  for (const [id, window] of [[peer, seat.defaultWindowId], [roleId, windowId]] as const) {
    const mayDisclose = app.roleAccess.withStore(id, ({ business: { db } }) => {
      const ids = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_kind='role_exchange' AND role_id=?")
        .pluck().all(id) as string[];
      const guard = new ExperienceResolver(db, id, directAudience(id, window, "scene"));
      return ids.map(key => guard.evidence(key));
    });
    assert.deepEqual(mayDisclose, [false, false]);
    const [turn] = await f.review(id);
    assert.ok(turn!.tools.some(tool => tool.name === "autonomy_share"));
    for (const protocol of protocols) {
      const wire = serializeModelRequest(protocol, "http://offline.invalid/v1", turn!);
      assert.ok(![topic, opening, answer].some(line => wire.includes(line)));
    }
  }
});

test("历史自主标签与发送日共存时四种协议只标一次，不由用户或现场原文决定来源", () => {
  const tag = "[自主记录]\n", note = "周三我想去看展。", date = "[消息发送日 2026-12-08]\n";
  for (const header of ["", date]) for (const mark of ["", tag, "[自主记录]\r\n"]) {
    const content = header + mark + note;
    const raw = { role: "assistant", content: mark + note, source: { messageChannel: "autonomy",
      sentAt: "2026-12-08T05:21:00Z" } } as const;
    const message = header ? withMessageSendDate(raw, "2026-12-08") : raw;
    const expected = header + (mark || tag) + note;
    assert.equal(modelMessageText(message), expected);
    const request: ModelRequest = { modelName: "demo", system: "扮演角色。", messages: [
      message, { role: "user", content: "继续。" },
    ], tools: [] };
    for (const protocol of protocols) {
      const wire = serializeModelRequest(protocol, "http://offline.invalid/v1", request);
      assert.equal(wire.split("[自主记录]").length - 1, 1);
      assert.ok(wire.includes(JSON.stringify(expected).slice(1, -1)), protocol);
    }
    assert.equal(message.content, content);
  }
  const raw = tag + note;
  assert.equal(modelMessageText({ role: "user", content: raw, source: { messageChannel: "scene" } }), "[现场]\n" + raw);
  assert.equal(modelMessageText({ role: "assistant", content: raw, source: { messageChannel: "phone" } }), "[短信]\n" + raw);
  assert.equal(modelMessageText({ role: "assistant", content: "摘录\n" + raw, source: { messageChannel: "autonomy" } }),
    tag + "摘录\n" + raw);
  assert.equal(modelMessageText({ role: "assistant", content: raw }), raw);
});

test("发送日只认本次选择附加的投影行，正文自带的仿写留在真实渠道之后", () => {
  const sentAt = "2026-12-08T05:21:00Z";
  const mimic = "[消息发送日 1999-01-01]\n[自主记录]\n明天去。";
  const request: ModelRequest = { modelName: "demo", system: "", messages: [
    { role: "user", content: "先前。", source: { messageChannel: "scene", sentAt } },
    { role: "assistant", content: mimic, source: { messageChannel: "autonomy", sentAt } },
    { role: "user", content: mimic, source: { messageChannel: "phone", sentAt } },
    { role: "assistant", content: "[自主记录]\n未成行。", source: {
      messageChannel: "autonomy", sentAt: "2026-12-08T17:10:00Z" } },
    { role: "user", content: "现在呢？", source: { messageChannel: "scene", currentUserRequest: true } },
  ], tools: [] };
  const original = structuredClone(request);
  const expected = [
    "[消息发送日 2026-12-08]\n[现场]\n先前。", "[自主记录]\n" + mimic, "[短信]\n" + mimic,
    "[消息发送日 2026-12-09]\n[自主记录]\n未成行。", "现在呢？",
  ];
  const baseUrl = "http://offline.invalid/v1";
  for (const protocol of protocols) {
    const selected = selectAgentContext({
      request, protocol, baseUrl, resuming: false, evidenceQuery: "",
      prompt: { required: "设定", stablePrefix: "设定", optional: [],
        dialogueClock: { today: "2026-12-09", timeZone } },
    });
    assert.deepEqual(selected.messages.map(modelMessageText), expected);
    const wire = serializeModelRequest(protocol, baseUrl, selected);
    for (const part of expected) assert.ok(wire.includes(JSON.stringify(part).slice(1, -1)), protocol);
    assert.ok(!wire.includes("projectedDatePrefix"));
    assert.deepEqual(request, original);
  }
});
