import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createFixture, createFixtureWithModel, deferred } from "../fixtures/conversation-fixture.js";
import { api, errorCode, start, type ApiResult } from "../fixtures/fixture-http.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";

test("启动事件写入失败会撤销领取，重放相同提交只执行一次", async () => {
  let calls = 0;
  const fixture = createFixtureWithModel({
    async *stream(): AsyncIterable<ModelEvent> {
      calls++;
      yield { type: "text_delta", text: "已收到。" };
      yield { type: "completed", stopReason: "stop" };
    },
  });
  const { app, roleId, windowId } = fixture;
  const input = { submissionId: randomUUID(), content: "收到了吗？", sourcePlatform: "nowadays" };
  try {
    app.roleAccess.withStore(roleId, ({ business }) => business.db.exec(`
      CREATE TRIGGER reject_start BEFORE INSERT ON execution_stream_events
      WHEN NEW.event_type = 'execution_started' BEGIN SELECT RAISE(ABORT, 'REJECT_START'); END
    `));
    const first = app.conversation.submitMessage(roleId, windowId, input);
    assert.equal(first.decisionScheduled, false);
    assert.equal(calls, 0);
    app.roleAccess.withStore(roleId, ({ business }) => {
      business.db.exec("DROP TRIGGER reject_start");
      assert.equal(business.db.prepare("SELECT 1 FROM executions WHERE status='running'").get(), undefined);
      assert.deepEqual(business.db.prepare("SELECT claimed_by_execution_id FROM messages WHERE message_id=?").get(first.message.messageId),
        { claimed_by_execution_id: null });
    });
    const retry = app.conversation.submitMessage(roleId, windowId, input);
    assert.equal(retry.duplicate, true);
    assert.equal(retry.decisionScheduled, true);
    await app.conversation.waitForIdle(roleId);
    assert.equal(calls, 1);
  } finally { await fixture.close(); }
});

test("重投队首批次中的任一提交可重试，重投后续渠道的提交不能解除阻塞", async t => {
  const reply = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
  const f = createFixture([() => { throw Error("offline failure"); }, reply("现场收到。"), reply("短信收到。")],
    { typingMs: 60_000 });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const input = { roleId, windowId, clientId: "queue" };
  const messages = (["scene", "scene", "phone"] as const).map((channel, index) => ({
    content: "问题" + index, channel, sourcePlatform: "nowadays", submissionId: randomUUID(),
  }));
  app.conversation.updateInputState({ ...input, typing: true });
  const saved = messages.map(message => app.conversation.submitMessage(roleId, windowId, message));
  app.conversation.updateInputState({ ...input, typing: false });
  await app.conversation.waitForIdle(roleId);
  const page = () => app.services.messages.list(roleId, windowId, null, 20);
  assert.equal(page().failedReply?.messageId, saved[1]!.message.messageId);
  assert.equal(app.conversation.submitMessage(roleId, windowId, messages[2]!).waitReason, "WINDOW_BLOCKED");
  assert.equal(app.conversation.submitMessage(roleId, windowId, messages[0]!).decisionScheduled, true);
  await app.conversation.waitForIdle(roleId);
  assert.deepEqual(page().items.filter(m => m.sender === "assistant").map(m => m.channel), ["scene", "phone"]);
});

test("失败可按原消息恢复，保留已展示的半句，过期及跨窗口点击不会重复调度", { timeout: 30_000 }, async () => {
  const release = deferred<void>();
  let calls = 0;
  const fixture = createFixtureWithModel({
    async *stream(): AsyncIterable<ModelEvent> {
      if (++calls === 1) {
        yield { type: "text_delta", text: "我已经看到书签了。" };
        throw Error("offline interruption");
      }
      await release.promise;
      yield { type: "text_delta", text: "在扉页，我找到了。" };
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    const { roleId, windowId } = fixture;
    const base = await start(fixture);
    const windows = `/v1/roles/${roleId}/windows`;
    const route = `${windows}/${windowId}/messages`;
    const submissionId = randomUUID();
    const received = await submit(base, roleId, windowId, { content: "书签还在吗？", submissionId });
    const messageId = (received.body.message as { messageId: string }).messageId;
    await fixture.app.conversation.waitForIdle(roleId);
    const page = (await api(base, "GET", route)).body;
    const failed = page.failedReply as { executionId: string; messageId: string; errorCode: string };
    assert.equal(failed.messageId, messageId);
    assert.ok(failed.errorCode);
    assert.ok((page.items as {content: string; status: string}[]).some(m => m.status === "interrupted" && m.content === "我已经看到书签了。"));
    const retry = route + "/" + messageId + "/retry";
    const other = fixture.app.services.roles.createWindow(roleId, { kind: "custom", source: "nowadays" });
    assert.equal(errorCode(await api(base, "POST", `${windows}/${other.windowId}/messages/${messageId}/retry`, { executionId: failed.executionId })), "MESSAGE_NOT_FOUND");
    assert.equal(errorCode(await api(base, "POST", retry, { executionId: randomUUID() })), "REPLY_RETRY_STALE");
    const result = await api(base, "POST", retry, { executionId: failed.executionId });
    assert.equal(result.status, 200);
    assert.equal((result.body.message as { submissionId: string }).submissionId, submissionId);
    const running = (await api(base, "GET", route)).body;
    assert.equal(running.failedReply, null);
    assert.equal((running.awaitingReply as {messageId: string}).messageId, messageId);
    assert.equal(errorCode(await api(base, "POST", retry, { executionId: failed.executionId })), "REPLY_RETRY_STALE");
    release.resolve();
    await fixture.app.conversation.waitForIdle(roleId);
    const done = (await api(base, "GET", route)).body;
    assert.equal(done.failedReply, null);
    assert.equal(done.awaitingReply, null);
    const messages = done.items as { sender: string; status: string }[];
    assert.equal(messages.filter(m => m.sender === "user").length, 1);
    assert.deepEqual(messages.filter(m => m.sender === "assistant").map(m => m.status), ["interrupted", "completed"]);
    assert.equal(errorCode(await api(base, "POST", retry, { executionId: failed.executionId })), "REPLY_RETRY_STALE");
    assert.equal(calls, 2);
  } finally { release.resolve(); await fixture.close(); }
});

test("编辑失败消息后按消息编号直接重试，绕开原提交正文哈希", { timeout: 30_000 }, async () => {
  let calls = 0;
  const requests: ModelRequest[] = [];
  const model: ModelPort = {
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      requests.push(request);
      calls += 1;
      if (calls === 1) {
        yield { type: "text_delta", text: "半句失败" };
        throw Error("offline interruption");
      }
      yield { type: "text_delta", text: "重试后完成" };
      yield { type: "completed", stopReason: "stop" };
    },
  };
  const fixture = createFixtureWithModel(model);
  try {
    const { roleId, windowId } = fixture;
    const base = await start(fixture);
    const route = `/v1/roles/${roleId}/windows/${windowId}/messages`;
    const submissionId = randomUUID();
    const received = await submit(base, roleId, windowId, {
      content: "原始提问",
      submissionId,
    });
    const messageId = (received.body.message as { messageId: string })
      .messageId;
    await fixture.app.conversation.waitForIdle(roleId);

    const failed = (await api(base, "GET", route)).body.failedReply as {
      executionId: string;
      messageId: string;
    };
    assert.equal(failed.messageId, messageId);

    // 编辑后正文与原 submissionHash 不同，直接重试不能再走提交去重。
    const edited = await api(
      base,
      "PATCH",
      `${route}/${messageId}`,
      { content: "改过的提问" },
    );
    assert.equal(edited.status, 200);
    assert.equal(edited.body.previousContent, "原始提问");
    assert.equal(
      (edited.body.message as { content: string }).content,
      "改过的提问",
    );
    assert.equal(
      (edited.body.message as { submissionId: string }).submissionId,
      submissionId,
    );

    // 新客户端只带消息编号；旧客户端可继续携带 executionId。
    const retried = await api(base, "POST", `${route}/${messageId}/retry`);
    assert.equal(retried.status, 200);
    assert.equal(
      (retried.body.message as { content: string; submissionId: string })
        .content,
      "改过的提问",
    );
    assert.equal(
      (retried.body.message as { submissionId: string }).submissionId,
      submissionId,
    );
    assert.equal(
      errorCode(
        await api(base, "POST", `${route}/${messageId}/retry`, {
          executionId: failed.executionId,
        }),
      ),
      "REPLY_RETRY_STALE",
    );

    await fixture.app.conversation.waitForIdle(roleId);
    assert.equal(calls, 2);
    const lastUser = requests[1]?.messages.find(
      (message) => message.role === "user",
    );
    assert.equal(
      lastUser !== undefined && lastUser.role === "user"
        ? lastUser.content
        : null,
      "改过的提问",
    );
    const done = (await api(base, "GET", route)).body;
    assert.equal(done.failedReply, null);
    assert.equal(
      (done.items as { sender: string }[]).filter(
        (message) => message.sender === "user",
      ).length,
      1,
    );
  } finally {
    await fixture.close();
  }
});

async function submit(
  base: string,
  roleId: string,
  windowId: string,
  input: { content: string; submissionId: string },
): Promise<ApiResult> {
  return api(
    base,
    "POST",
    `/v1/roles/${roleId}/windows/${windowId}/messages`,
    { content: input.content, submissionId: input.submissionId },
  );
}

test("缺少对话模型时消息已接收并返回 MODEL_MISSING", { timeout: 20_000 }, async () => {
  const fixture = createFixture([]);
  try {
    const base = await start(fixture);
    const role = `/v1/roles/${fixture.roleId}`;
    assert.equal((await api(base, "POST", `${role}/activity/stop`)).status, 200);
    assert.equal(
      (
        await api(base, "PUT", `${role}/bindings`, {
          bindings: [],
        })
      ).status,
      200,
    );
    assert.equal((await api(base, "POST", `${role}/activity/resume`)).status, 200);

    const result = await submit(base, fixture.roleId, fixture.windowId, {
      content: "在吗？",
      submissionId: randomUUID(),
    });
    assert.equal(result.status, 201);
    assert.equal(result.body.decisionScheduled, false);
    assert.equal(result.body.waitReason, "MODEL_MISSING");
    assert.equal(
      (result.body.message as { content: string }).content,
      "在吗？",
    );
  } finally {
    await fixture.close();
  }
});

test("角色停止后可用原提交标识找回已接收消息，新消息仍被拒绝", { timeout: 20_000 }, async () => {
  const fixture = createFixture([]);
  try {
    const base = await start(fixture);
    const role = `/v1/roles/${fixture.roleId}`;
    const submissionId = randomUUID();
    const submitted = await submit(base, fixture.roleId, fixture.windowId, {
      content: "先记下这句",
      submissionId,
    });
    assert.equal(submitted.status, 201);
    const messageId = (submitted.body.message as { messageId: string })
      .messageId;

    assert.equal((await api(base, "POST", `${role}/activity/stop`)).status, 200);

    // 同标识同内容：返回原消息，同时给出角色已停止的等待原因。
    const replay = await submit(base, fixture.roleId, fixture.windowId, {
      content: "先记下这句",
      submissionId,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.duplicate, true);
    assert.equal(replay.body.waitReason, "ROLE_STOPPED");
    assert.equal(
      (replay.body.message as { messageId: string }).messageId,
      messageId,
    );

    // 同标识改内容：冲突；新标识：角色未活动，直接拒绝。
    const conflict = await submit(base, fixture.roleId, fixture.windowId, {
      content: "换了内容",
      submissionId,
    });
    assert.equal(conflict.status, 409);
    const blocked = await submit(base, fixture.roleId, fixture.windowId, {
      content: "新消息",
      submissionId: randomUUID(),
    });
    assert.equal(blocked.status, 409);
    assert.equal(errorCode(blocked), "ROLE_ACTIVITY_STOPPED");
  } finally {
    await fixture.close();
  }
});

test("正常排队与调度成功分别返回可读状态", { timeout: 20_000 }, async () => {
  const fixture = createFixture([]);
  try {
    const base = await start(fixture);
    const result = await submit(base, fixture.roleId, fixture.windowId, {
      content: "你好",
      submissionId: randomUUID(),
    });
    assert.equal(result.status, 201);
    assert.equal(result.body.decisionScheduled, true);
    assert.equal(result.body.waitReason, null);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
  } finally {
    await fixture.close();
  }
});
