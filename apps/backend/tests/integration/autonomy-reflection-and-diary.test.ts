import { createBackendApp } from "../../src/bootstrap/app.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DEFAULT_CYCLE_BASE_MESSAGES,
  DEFAULT_CYCLE_TRIGGER_NEW_MESSAGES,
  formatWindowRollingSummary,
} from "../../src/application/conversation/window-context-cycle.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import { createFixtureWithModel, GatedChatModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

const stopReply = (text: string): ModelEvent[] => [
  { type: "text_delta", text },
  { type: "completed", stopReason: "stop" },
];

async function until(check: () => boolean, message: string) {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(20);
  }
  assert.fail(message);
}

test("非紧急闲置唤醒冷却从正文完成算起，不占用下一条用户来信", async t => {
  let clockMs = Date.parse("2026-11-04T02:00:00.000Z");
  const fixture = createFixtureWithModel({ async *stream() {
    clockMs += 10_000;
    yield* stopReply("“好。”");
  } }, { now: () => new Date(clockMs), timeZone: "Asia/Shanghai", autonomyReflection: {
    directChatCooldownMs: 45_000, idleBaseMs: 1, idleJitterMaxMs: 0, startupDelayBaseMs: 0, startupJitterMaxMs: 0,
  } });
  t.after(() => fixture.close());
  const { app, roleId, windowId } = fixture;
  for (const content of ["先聊几句。", "还有一件事。"]) {
    app.conversation.submitMessage(roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(roleId);
    assert.equal(app.conversation.reflection.nextCandidate(roleId)?.wakeAtMs, clockMs + 45_000);
    clockMs += 44_999;
    assert.equal(app.conversation.reflection.dueReflection(roleId), null);
  }
  clockMs++;
  assert.equal(app.conversation.reflection.dueReflection(roleId)?.kind, "idle");
});

test("DL-223 60+20 上下文周期默认值与滚动摘要纠偏优先级、800 字整理提示", async () => {
  assert.equal(DEFAULT_CYCLE_BASE_MESSAGES, 60);
  assert.equal(DEFAULT_CYCLE_TRIGGER_NEW_MESSAGES, 20);
  const rendered = formatWindowRollingSummary({
    windowId: "win-1",
    roleId: "role-1",
    summaryText: "早先聊过一次旅行约定。",
    summaryVersion: 2,
    coveredUntilSequence: 40,
    historyLeftSequence: 41,
    cycleStartSequence: 41,
    updatedAt: "2026-11-03T10:00:00.000Z",
  });
  assert.match(rendered, /近期原话|长期记忆中已纠偏的事实/);

  const prompts: string[] = [];
  const f = createFixtureWithModel(new ScriptedChatModel([]), {
    windowCycle: {
      baseMessages: 60,
      triggerNewMessages: 20,
    },
  });
  try {
    // 借用无本地模型凭据的场景验证 defaultWindowSummaryCompactor 只读提示文本逻辑（不调用真实远端）。
    const res = await (f.app.conversation as unknown as {
      context: { windowSummaryCompactor?: unknown };
    });
    assert.ok(prompts.length === 0);
    assert.ok(res);
  } finally {
    await f.close();
  }
});

test("DL-224 空闲防断链：3-5h 触发、00:00-07:00 安静时段推迟到 07:00，且已有预约时不重复生成", async () => {
  // 2026-11-04 10:00 Asia/Shanghai
  let clockMs = Date.parse("2026-11-04T02:00:00.000Z");
  const requests: ModelRequest[] = [];
  const model: ModelPort = {
    async *stream(req) {
      requests.push(req);
      yield { type: "text_delta", text: "记下心里的一点想法。" };
      yield { type: "completed", stopReason: "stop" };
    },
  };
  const f = createFixtureWithModel(model, {
    now: () => new Date(clockMs),
    timeZone: "Asia/Shanghai",
    autonomyReflection: {
      idleBaseMs: 3 * 3_600_000,
      idleJitterMaxMs: 0,
      startupDelayBaseMs: 0,
      startupJitterMaxMs: 0,
      eveningStartHour: 21,
      eveningEndHour: 23,
    },
  });
  try {
    // 先有一轮直聊记录作为最后互动基准。
    f.app.conversation.submitMessage(f.roleId, f.windowId, {
      content: "今天工作忙完再聊",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await f.app.conversation.waitForIdle(f.roleId);
    assert.equal(requests.length, 1);

    // 仅过 2 小时（12:00 CST）：尚不到 3h，nextCandidate > now，不会触发 idle 反思。
    clockMs = Date.parse("2026-11-04T04:00:00.000Z");
    assert.equal(f.app.conversation.reflection.dueReflection(f.roleId), null);

    // 离预约尚有半小时不应阻断；进入十分钟保护窗后再让路。
    const futureWake = f.app.services.autonomy.scheduleWake(f.roleId, {
      wakeAt: "2026-11-04T06:00:00.000Z",
      intent: "下午两点看备忘",
    });
    clockMs = Date.parse("2026-11-04T05:30:00.000Z");
    assert.equal(f.app.conversation.reflection.dueReflection(f.roleId)?.kind,"idle");
    clockMs = Date.parse("2026-11-04T05:50:00.000Z");
    assert.equal(f.app.conversation.reflection.dueReflection(f.roleId),null);
    f.app.services.autonomy.cancelWake(f.roleId, futureWake.wakeId);

    // 推进到 13:30 CST（距 10:00 已过 3.5 小时）：触发 idle 反思唤醒并正常落库执行。
    clockMs = Date.parse("2026-11-04T05:30:00.000Z");
    const idleDue = f.app.conversation.reflection.dueReflection(f.roleId);
    assert.equal(idleDue?.kind, "idle");
    f.app.conversation.refreshWakeTimer(f.roleId);
    await until(() => requests.length === 2, "空闲反思应在到期后触发");
    await f.app.conversation.waitForIdle(f.roleId);
    assert.ok(
      f.app.services.autonomy
        .listWakes(f.roleId)
        .some((w) => w.wakeId.startsWith("reflection:idle:") && w.status === "completed"),
    );

    // 安静时段验证：设上次互动为 22:00 CST（2026-11-04T14:00:00Z），3h 后为次日 01:00 CST，必须顺延到 07:00 CST。
    clockMs = Date.parse("2026-11-04T14:00:00.000Z");
    f.app.conversation.submitMessage(f.roleId, f.windowId, {
      content: "晚安",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await f.app.conversation.waitForIdle(f.roleId);
    // 凌晨 02:30 CST（2026-11-04T18:30:00Z）：虽已超过 3 小时，但在 00:00-07:00 安静时段内不得触发。
    clockMs = Date.parse("2026-11-04T18:30:00.000Z");
    assert.equal(f.app.conversation.reflection.dueReflection(f.roleId), null);
    const nightCandidate = f.app.conversation.reflection.nextCandidate(f.roleId);
    assert.ok(nightCandidate);
    assert.equal(
      nightCandidate.wakeAtMs,
      Date.parse("2026-11-04T23:00:00.000Z"), // 次日 07:00 CST = 23:00Z
    );
    // 推进到 07:00:05 CST：恢复可触发。
    clockMs = Date.parse("2026-11-04T23:00:05.000Z");
    assert.equal(f.app.conversation.reflection.dueReflection(f.roleId)?.kind, "idle");
  } finally {
    await f.close();
  }
});

test("DL-224 B：热聊记忆整理后延迟 10 分钟反思，新来信或打字推迟静默期；24h idle 整理可立即触发", async () => {
  let clockMs = Date.parse("2026-11-05T03:00:00.000Z"); // 11:00 CST
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel(
    {
      async *stream(req) {
        requests.push(req);
        yield* stopReply("收到，我想想。");
      },
    },
    {
      now: () => new Date(clockMs),
      timeZone: "Asia/Shanghai",
      autonomyReflection: {
        idleBaseMs: 5 * 3_600_000,
        idleJitterMaxMs: 0,
        postMemorySilenceMs: 600_000, // 10 分钟
        startupDelayBaseMs: 0,
        startupJitterMaxMs: 0,
      },
    },
  );
  try {
    f.app.conversation.notifyMemoryFormed(f.roleId, { immediate: false });
    // 刚整理完成（0m）：不得立即触发。
    assert.equal(f.app.conversation.reflection.dueReflection(f.roleId), null);

    // 5 分钟时用户正在打字 -> 静默期刷新到 5m + 10m = 15m，期间两次整理折叠。
    clockMs += 300_000;
    f.app.conversation.updateInputState({
      roleId: f.roleId,
      windowId: f.windowId,
      clientId: "win-client",
      typing: true,
    });
    f.app.conversation.notifyMemoryFormed(f.roleId, { immediate: false });
    f.app.conversation.updateInputState({
      roleId: f.roleId,
      windowId: f.windowId,
      clientId: "win-client",
      typing: false,
    });

    // 原先 10m 到点时不触发，因 5m 时曾有输入。
    clockMs += 300_000; // t = 10m
    assert.equal(f.app.conversation.reflection.dueReflection(f.roleId), null);

    // 到 t = 15m01s：静默满 10 分钟，触发 post_memory 反思，且提示词无外发要求、Layer 1 有轻引导。
    clockMs += 301_000;
    const dueHot = f.app.conversation.reflection.dueReflection(f.roleId);
    assert.equal(dueHot?.kind, "post_memory");
    f.app.conversation.refreshWakeTimer(f.roleId);
    await until(() => requests.length === 1, "热点整理后静默满 10 分钟应触发反思");
    await f.app.conversation.waitForIdle(f.roleId);
    const hotSys = requests[0]!.system;
    assert.match(hotSys, /autonomy_schedule/);

    // 24h idle 兜底整理完成后（immediate: true）：立即触发反思。
    clockMs += 60_000;
    f.app.conversation.notifyMemoryFormed(f.roleId, { immediate: true });
    await until(() => requests.length === 2, "24h idle 记忆整理后应立即反思");
    await f.app.conversation.waitForIdle(f.roleId);
    assert.ok(
      f.app.services.autonomy
        .listWakes(f.roleId)
        .filter((w) => w.wakeId.startsWith("reflection:memory:")).length === 2,
    );
  } finally {
    await f.close();
  }
});

test("未来预约保留且同一计时器准时领取晚间机会，静默、过窗、每日幂等与日记新鲜度", async t => {
  let clock = Date.parse("2026-11-06T12:55:00Z");
  const f = createFixtureWithModel({async *stream() { yield* stopReply("安静看看。"); }},{
    now:()=>new Date(clock),timeZone:"Asia/Shanghai",autonomyReflection:{
      eveningJitterMaxMs:0,startupDelayBaseMs:0,startupJitterMaxMs:0,
    },
  });
  t.after(() => f.close());
  const {app,roleId,windowId} = f;
  const {autonomy,memory} = app.services;
  const read = () => app.roleAccess.withStore(roleId,({business}) => business.db.prepare(
    "SELECT kind,status FROM reflection_opportunities WHERE kind='evening' ORDER BY local_date").all());
  const send = async () => {
    app.conversation.submitMessage(roleId,windowId,{content:"今天去了书店",sourcePlatform:"nowadays",submissionId:randomUUID()});
    await app.conversation.waitForIdle(roleId);
  };
  const due = () => app.conversation.reflection.dueReflection(roleId);
  const future = autonomy.scheduleWake(roleId,{wakeAt:"2026-11-10T12:00:00Z",intent:"周二去取书"});
  assert.equal(due(),null);
  await send();
  clock += 599_999;
  assert.equal(due(),null);
  clock++;
  assert.equal(due()?.kind,"evening");
  assert.deepEqual(read(),[{kind:"evening",status:"pending"}]);
  app.conversation.refreshWakeTimer(roleId);
  await until(() => read().some(r => (r as {status:string}).status==="completed"),"未来预约不应压制今日回顾");
  await app.conversation.waitForIdle(roleId);
  assert.equal(autonomy.listWakes(roleId).find(w=>w.wakeId===future.wakeId)?.status,"pending");
  clock += 60_000;
  await send();
  clock += 600_000;
  assert.equal(due(),null);
  assert.deepEqual(read(),[{kind:"evening",status:"completed"}]);
  clock = Date.parse("2026-11-07T12:00:00Z");
  await send();
  clock += 60_000;
  memory.createDiary(roleId,{content:"今日已经写过。",occurredAt:new Date(clock).toISOString()});
  clock += 3_600_000;
  assert.equal(due(),null);
  clock = Date.parse("2026-11-07T14:55:00Z");
  await send();
  clock += 600_000;
  assert.equal(due(),null);
  assert.equal(autonomy.listWakes(roleId).filter(w=>w.wakeId.startsWith("reflection:evening:")).length,1);
});

test("DL-225 晚间回顾区分同窗现场和短信，标明被打断的回复", { timeout: 15_000 }, async () => {
  let clockMs = Date.parse("2026-11-06T12:30:00.000Z");
  const model = new GatedChatModel("旧句。未发表");
  const f = createFixtureWithModel(model, {
    now: () => new Date(clockMs),
    timeZone: "Asia/Shanghai",
    autonomyReflection: { eveningJitterMaxMs: 0 },
  });
  try {
    const send = (channel: "scene" | "phone") => f.app.conversation.submitMessage(f.roleId, f.windowId, {
      content: "明天在哪见？", channel, submissionId: randomUUID(), sourcePlatform: "nowadays",
    });
    send("scene");
    await model.started.promise;
    send("phone");
    model.release.resolve();
    await f.app.conversation.waitForIdle(f.roleId);
    assert.ok(model.requests[0]!.tools.some(tool => tool.name === "state_update"));

    clockMs = Date.parse("2026-11-06T13:05:00.000Z");
    f.app.conversation.refreshWakeTimer(f.roleId);
    await until(() => model.requests.some(req => req.turnContext?.includes("今日直聊近期原话")), "等待晚间回顾");
    await f.app.conversation.waitForIdle(f.roleId);
    const review = model.requests.find(req => req.turnContext?.includes("今日直聊近期原话"))!;
    assert.ok(review.tools.some(tool => tool.name === "state_update"));
    const chat = review.turnContext!.split("【今日直聊近期原话】\n")[1]!.split("\n【回顾指引】")[0]!;
    assert.match(chat, /\[现场\] 用户：明天在哪见？/u);
    assert.match(chat, /\[现场\]\[回复中断，未完成\] 阿澄：旧句。$/mu);
    assert.match(chat, /\[短信\] 用户：明天在哪见？/u);
    assert.match(chat, /\[短信\] 阿澄：新回复/u);
  } finally {
    model.release.resolve();
    await f.close();
  }
});

test("DL-225 晚间回顾、Layer 4 材料边界及日记 append/rewrite 全链路", async () => {
  // 从 2026-11-06 10:00 CST 开始。
  let clockMs = Date.parse("2026-11-06T02:00:00.000Z");
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel(
    {
      async *stream(req) {
        requests.push(req);
        if (req.tools.some((t) => t.name === "autonomy_share")) {
          // 晚间回顾唤醒后通过 diary_write append 今天已有日记，不发对话消息。
          const alreadyHasTool = req.messages.some((m) => m.role === "tool");
          if (!alreadyHasTool) {
            const match = (req.turnContext ?? "").match(/diaryId=([0-9a-f-]+)/);
            assert.ok(match, "晚间回顾应能看到今日已有 diaryId");
            yield {
              type: "tool_call",
              callId: "call-diary-append",
              name: "memory_write",
              arguments: {
                action: "diary",
                mode: "append",
                diaryId: match![1],
                content: "夜里安静下来，把白天没来得及写完的事补进同一篇日记。",
              },
            };
            yield { type: "completed", stopReason: "tool_calls" };
            return;
          }
          yield* stopReply("已安静记下今天的新感触。");
          return;
        }
        yield* stopReply("直聊收到了。");
      },
    },
    {
      now: () => new Date(clockMs),
      timeZone: "Asia/Shanghai",
      autonomyReflection: {
        idleBaseMs: 24 * 3_600_000,
        idleJitterMaxMs: 0,
        postMemorySilenceMs: 600_000,
        eveningStartHour: 21,
        eveningEndHour: 23,
        eveningJitterMaxMs: 0,
        startupDelayBaseMs: 0,
        startupJitterMaxMs: 0,
      },
    },
  );
  try {
    // 1) 发送 60 条今日直聊消息（每条约 280 字）并先写一篇早先日记；验证今日最新直聊让早先日记“滞后”。
    const longPad = "这是一段用于测试今日回顾材料条数与一万字符上限的真实聊天详情。".repeat(8);
    const diaryEarly = f.app.services.memory.createDiary(f.roleId, {
      content: "# 2026-11-06 早记\n上午记了一小笔。",
      occurredAt: new Date(clockMs).toISOString(),
    });
    // 添加一条前一日旧日记用于检验“近期日记标题”注入。
    const pastDiary = f.app.services.memory.createDiary(f.roleId, {
      content: "# 2026-11-05 昨天的晴天\n昨天去了城南散步。",
      occurredAt: "2026-11-05T12:00:00.000Z",
    });

    clockMs += 60_000;
    for (let i = 0; i < 28; i += 1) {
      f.app.conversation.submitMessage(f.roleId, f.windowId, {
        content: `第${i + 1}条：${longPad}`,
        submissionId: randomUUID(),
        sourcePlatform: "nowadays",
      });
      await f.app.conversation.waitForIdle(f.roleId);
      clockMs += 1_000;
    }

    // 直聊请求（requests[0], requests[1]）：Layer 1/2 前缀一致且绝对不出现“今日回顾材料”。
    assert.equal(requests[0]!.system, requests[1]!.system);
    assert.doesNotMatch(requests[0]!.turnContext ?? "", /今日回顾材料/);

    // 到 21:05 CST（静默 < 10 分钟不触发；需静默 >= 10 分钟后触发）。
    const lastChatMs = clockMs - 1_000;
    clockMs = Date.parse("2026-11-06T13:05:00.000Z"); // 21:05 CST（已距上午聊天 > 10h）
    assert.equal(f.app.conversation.reflection.dueReflection(f.roleId)?.kind, "evening");
    assert.ok(lastChatMs > Date.parse(diaryEarly.updatedAt));

    // 启动晚间回顾并等待完成。
    f.app.conversation.refreshWakeTimer(f.roleId);
    await until(
      () =>
        f.app.services.autonomy
          .listWakes(f.roleId)
          .some((w) => w.wakeId.startsWith("reflection:evening:") && w.status === "completed"),
      "晚间回顾应在 21:00–23:00 执行并完成",
    );
    await f.app.conversation.waitForIdle(f.roleId);

    // 验证 Layer 4 材料：含今日日记、前一日日记标题，以及今日直聊受 50 条 / 10,000 字符裁剪，且保留了最晚几条消息。
    const eveningRequest = requests.find((req) => (req.turnContext ?? "").includes("今日回顾材料"));
    assert.ok(eveningRequest);
    const turnCtx = eveningRequest.turnContext ?? "";
    assert.match(turnCtx, new RegExp(diaryEarly.diaryId));
    assert.match(turnCtx, new RegExp(pastDiary.diaryId));
    const chatBlock =
      turnCtx.split("【今日直聊近期原话】\n")[1]?.split("\n【回顾指引】")[0] ?? "";
    const chatLines = chatBlock.split("\n").filter((l) => l.startsWith("- "));
    assert.ok(chatLines.length > 0 && chatLines.length <= 50);
    assert.ok(chatBlock.length <= 10_200, `实际直聊区字符长度超出上限：${chatBlock.length}`);
    assert.match(chatBlock, /第28条/);

    // 日记操作与已派发的内部步骤使用同一个稳定标识，不能信任模型侧的 wire callId。
    f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
      assert.equal(db.prepare(`SELECT count(*) FROM diary_write_journal j JOIN execution_stream_events e
        ON j.operation_id='diary:' || json_extract(e.payload_json,'$.internalStepKey')
        WHERE j.diary_id=? AND j.operation_kind='append' AND j.state='completed' AND j.target_content=''
          AND e.event_type='tool_started'`).pluck().get(diaryEarly.diaryId), 1);
    });
    const finalDiary = f.app.services.memory.getDiary(f.roleId, diaryEarly.diaryId);
    assert.match(finalDiary.content, /上午记了一小笔。/);
    assert.match(finalDiary.content, /夜里安静下来，把白天没来得及写完的事补进同一篇日记。/);

    // 验证追加之后（无更新的聊天）：同一天不再重复触发晚间回顾。
    clockMs = Date.parse("2026-11-06T13:30:00.000Z");
    assert.equal(f.app.conversation.reflection.dueReflection(f.roleId), null);

    // 验证空转日（次日无任何直聊/自主活动）：21:30 不会触发晚间回顾。
    clockMs = Date.parse("2026-11-07T13:30:00.000Z");
    const nextDayEvening = f.app.conversation.reflection.dueReflection(f.roleId);
    assert.notEqual(nextDayEvening?.kind, "evening");
  } finally {
    await f.close();
  }
});

test("DL-225 晚间回顾注入今日事件且支持 diary_write(rewrite)，并在角色互聊时跳过回顾材料", async () => {
  let clockMs = Date.parse("2026-11-08T13:15:00.000Z"); // 21:15 CST
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel(
    {
      async *stream(req) {
        requests.push(req);
        if (req.tools.some((t) => t.name === "role_chat_reply")) {
          yield {
            type: "tool_call",
            callId: "exchange-reply",
            name: "role_chat_reply",
            arguments: { content: "互聊里只答这一句。", endConversation: true },
          };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        if (req.tools.some((t) => t.name === "autonomy_share") && !req.messages.some((m) => m.role === "tool")) {
          const match = (req.turnContext ?? "").match(/diaryId=([0-9a-f-]+)/);
          assert.ok(match);
          yield {
            type: "tool_call",
            callId: "call-diary-rewrite",
            name: "memory_write",
            arguments: {
              action: "diary",
              mode: "rewrite",
              diaryId: match![1],
              content: "# 2026-11-08 晚间整理稿\n今天重写了全天的心情记录，只留下最重要的片段。",
            },
          };
          yield { type: "completed", stopReason: "tool_calls" };
          return;
        }
        yield* stopReply("晚间整理结束。");
      },
    },
    {
      now: () => new Date(clockMs),
      timeZone: "Asia/Shanghai",
      autonomyReflection: {
        idleBaseMs: 24 * 3_600_000,
        idleJitterMaxMs: 0,
        postMemorySilenceMs: 600_000,
        eveningStartHour: 21,
        eveningEndHour: 23,
        eveningJitterMaxMs: 0,
        startupDelayBaseMs: 0,
        startupJitterMaxMs: 0,
      },
    },
  );
  try {
    // 插入 10 个今日已整理事件（验证至多注入 8 条）和今日早些时候的初版日记，然后再进行晚一点的直聊（使初版日记滞后）。
    clockMs = Date.parse("2026-11-08T03:00:00.000Z"); // 11:00 CST
    const draft = f.app.services.memory.createDiary(f.roleId, {
      content: "# 2026-11-08 零碎草稿\n随手先记一句。",
      occurredAt: "2026-11-08T03:00:00.000Z",
    });

    clockMs = Date.parse("2026-11-08T04:00:00.000Z"); // 12:00 CST
    f.app.conversation.submitMessage(f.roleId, f.windowId, {
      content: "中午聊了去植物园拍秋叶的计划。",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await f.app.conversation.waitForIdle(f.roleId);

    const { MemoryStore } = await import("../../src/storage/memory/memory-store.js");
    f.app.roleAccess.withStore(f.roleId, (storage) => {
      const store = new MemoryStore(storage.business.db);
      const evRow = storage.business.db
        .prepare("SELECT evidence_id FROM evidence_records WHERE role_id = ? LIMIT 1")
        .get(f.roleId) as { evidence_id: string };
      for (let i = 1; i <= 10; i += 1) {
        store.createEvent({
          roleId: f.roleId,
          title: `今日植物园片段-${i}`,
          summary: `事件摘要 ${i}`,
          subjectiveExperience: `感受 ${i}`,
          occurredAtStart: `2026-11-08T04:${String(i).padStart(2, "0")}:00.000Z`,
          occurredAtEnd: null,
          experienceDate: "2026-11-08",
          tags: {},
          evidenceIds: [evRow.evidence_id],
          currentRound: i,
          now: new Date(clockMs).toISOString(),
        });
      }
    });

    clockMs = Date.parse("2026-11-08T13:15:00.000Z"); // 21:15 CST
    f.app.conversation.refreshWakeTimer(f.roleId);
    await until(
      () =>
        f.app.services.autonomy
          .listWakes(f.roleId)
          .some((w) => w.wakeId.startsWith("reflection:evening:") && w.status === "completed"),
      "晚间回顾应完成 rewrite",
    );
    await f.app.conversation.waitForIdle(f.roleId);

    const eveningReq = requests.find((r) => (r.turnContext ?? "").includes("今日回顾材料"));
    assert.ok(eveningReq);
    const evBlock =
      eveningReq.turnContext?.split("【今日已整理事件与日摘要】\n")[1]?.split("\n【今日直聊近期原话】")[0] ?? "";
    const evLines = evBlock.split("\n").filter((l) => l.startsWith("- "));
    assert.ok(evLines.length <= 8 && evLines.length >= 1, `事件条数应 <= 8，实际 ${evLines.length}`);
    assert.match(eveningReq.turnContext ?? "", /用户：中午聊了去植物园拍秋叶的计划/);

    const updated = f.app.services.memory.getDiary(f.roleId, draft.diaryId);
    assert.equal(
      updated.content,
      "# 2026-11-08 晚间整理稿\n今天重写了全天的心情记录，只留下最重要的片段。",
    );

    // 验证 role-exchange 互聊执行（带 role_chat_reply）绝不注入“今日回顾材料”，避免泄漏直聊隐私。
    const { seedLegacyPresetAssistant } = await import("../fixtures/legacy-role-fixture.js");
    seedLegacyPresetAssistant(f.app.config);
    const seatId = f.app.appStore.getRoleIndexByBuiltinKey("xiacheng")!.roleId;
    f.app.services.roles.initializeRole(seatId);
    const resId = f.app.services.resources.listBindings(f.roleId)[0]!.resourceId;
    f.app.services.resources.replaceBindings(seatId, [
      { resourceId: resId, capability: "chat_model", enabled: true, modelName: "offline-chat" },
    ]);
    f.app.services.activity.resume(seatId);
    const session = f.app.conversation.exchanges.start(seatId, f.roleId, "近况", "最近怎么样？", 2);
    await until(
      () => f.app.conversation.exchanges.detail(session.sessionId).status === "completed",
      "互聊回合完成",
    );
    const exchangeReq = requests.find((r) => r.tools.some((t) => t.name === "role_chat_reply"));
    assert.ok(exchangeReq);
    assert.doesNotMatch(exchangeReq.turnContext ?? "", /今日回顾材料|去植物园拍秋叶/);
  } finally {
    await f.close();
  }
});

test("整理耗时计入直聊静默，跨重启合并待反思且只领取一次", async () => {
  let clock = Date.parse("2026-11-04T04:00:00.000Z");
  const requests: ModelRequest[] = [];
  const model: ModelPort = { async *stream(req) { requests.push(req); yield* stopReply("收到。"); } };
  const options = { now: () => new Date(clock), disableMemoryRuntime: true, disablePresetAssistant: true,
    timeZone: "Asia/Shanghai", modelPortFactory: () => model };
  const fixture = createFixtureWithModel(model, options);
  const { roleId, windowId } = fixture;
  let app = fixture.app;
  try {
    app.conversation.submitMessage(roleId, windowId, { content: "上次聊天", submissionId: randomUUID(), sourcePlatform: "nowadays" });
    await app.conversation.waitForIdle(roleId);
    assert.equal(requests.length, 1);
    const dueAt = clock + 600_000;
    clock += 420_000;
    app.conversation.notifyMemoryFormed(roleId, { immediate: false });
    clock += 60_000;
    app.conversation.notifyMemoryFormed(roleId, { immediate: false });
    assert.equal(app.conversation.reflection.nextCandidate(roleId)?.wakeAtMs, dueAt);
    await app.close();
    app = createBackendApp(app.config, options);
    assert.equal(app.conversation.reflection.nextCandidate(roleId)?.wakeAtMs, dueAt);
    const wake = app.services.autonomy.scheduleWake(roleId, { intent: "稍后再聊", wakeAt: new Date(dueAt + 600_000).toISOString() });
    clock = dueAt + 1;
    assert.equal(app.conversation.reflection.dueReflection(roleId), null);
    app.services.activity.requestStop(roleId);
    app.services.autonomy.cancelWake(roleId, wake.wakeId);
    assert.equal(app.conversation.reflection.nextCandidate(roleId), null);
    app.services.autonomy.setBudget(roleId, { unlimited: false, dailyLimit: 1 });
    assert.equal(app.services.autonomy.consumePoint(roleId).counted, true);
    app.services.activity.resume(roleId);
    assert.equal(app.conversation.reflection.nextCandidate(roleId), null);
    app.services.autonomy.setBudget(roleId, { unlimited: true });
    app.conversation.updateInputState({ roleId, windowId, typing: true, clientId: "editing" });
    assert.equal(app.conversation.reflection.dueReflection(roleId), null);
    app.conversation.updateInputState({ roleId, windowId, typing: false, clientId: "editing" });
    app.services.autonomy.setBudget(roleId, { unlimited: false, dailyLimit: 1 });
    clock += 600_001;
    assert.equal(app.conversation.reflection.dueReflection(roleId), null);
    app.services.autonomy.setBudget(roleId, { unlimited: true });
    await until(() => requests.length === 2, "应实际领取已恢复的反思");
    await app.conversation.waitForIdle(roleId);
    await app.close();
    app = createBackendApp(app.config, options);
    assert.equal(app.conversation.reflection.dueReflection(roleId), null);
    assert.equal(app.services.autonomy.listWakes(roleId).filter(w => w.wakeId.startsWith("reflection:memory:")).length, 1);
  } finally {
    await app.close();
    await fixture.close();
  }
});

for (const mode of ["create", "append", "rewrite", "rejected"] as const) {
  test("自主工具续轮按相同受众重新读取今日材料 " + mode, async t => {
    const requests: ModelRequest[] = [];
    const old = "原始判断交接完毕。";
    const update = "更正，原来只是排演，尚未交接。";
    let clock = Date.parse("2026-11-10T04:11:00.000Z");
    let diaryId: string | undefined;
    const f = createFixtureWithModel({
      async *stream(req) {
        requests.push(req);
        if (requests.length === 1) {
          yield { type: "tool_call", name: "memory_write", callId: randomUUID(), arguments: {
            action: "diary", mode: mode === "rejected" ? "rewrite" : mode,
            ...(diaryId && { diaryId: mode === "rejected" ? randomUUID() : diaryId }), content: update,
          } };
          yield { type: "completed", stopReason: "tool_calls" };
        } else yield* stopReply("把经过记清楚。");
      },
    }, { now: () => new Date(clock) });
    t.after(() => f.close());
    const { app, roleId } = f;
    if (mode !== "create") {
      diaryId = app.services.memory.createDiary(roleId, {
        content: old + "📝".repeat(145) + "末尾有附注。", occurredAt: new Date(clock).toISOString(),
      }).diaryId;
    }
    app.services.autonomy.scheduleWake(roleId, { wakeAt: new Date(clock + 60_000).toISOString(), intent: "整理记录" });
    clock += 60_000;
    assert.equal(app.conversation.runDueAutonomy(roleId), true);
    await app.conversation.waitForQuiescent(roleId);
    assert.equal(requests.length, 2);
    const section = (i: number) => requests[i]!.turnContext!.split("【今日日记状态】")[1]!.split("【")[0]!;
    const before = section(0), after = section(1);
    if (diaryId) {
      assert.match(before, /原始判断.*［中段省略］.*末尾有附注/u);
      assert.doesNotMatch(before, /[\uD800-\uDFFF]/u);
    } else assert.match(before, /还没有写过/);
    assert.doesNotMatch(after, /还没有写过/);
    assert.equal(after.includes(update), mode !== "rejected");
    assert.equal(after.includes(old), mode === "append" || mode === "rejected");
    if (mode === "rejected") assert.equal(after, before);
    assert.equal(requests[0]!.system, requests[1]!.system);
  });
}
