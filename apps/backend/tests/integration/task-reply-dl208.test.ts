import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import {
  addBinding,
  createFixtureWithModel,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  condition: () => boolean,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(25);
  }
  throw new Error("DL208_WAIT_TIMEOUT");
}

interface Clock {
  value: Date;
}

function createFixtureAt(
  model: ModelPort,
  clock: Clock,
): Fixture {
  return createFixtureWithModel(model, {
    now: () => clock.value,
    timeZone: "Asia/Shanghai",
  });
}

function submit(
  fixture: Fixture,
  content: string,
  replyToMessageId?: string,
): string {
  return fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
    content,
    submissionId: randomUUID(),
    sourcePlatform: "nowadays",
    ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
  }).message.messageId;
}

function scheduleDueWake(fixture: Fixture, clock: Clock, intent: string): void {
  fixture.app.services.autonomy.scheduleWake(fixture.roleId, {
    wakeAt: "2026-11-04T03:00:00.000Z",
    intent,
  });
  clock.value = new Date("2026-11-04T03:00:00.000Z");
  assert.equal(
    fixture.app.conversation.runDueAutonomy(fixture.roleId),
    true,
    "应由真实自主唤醒启动执行",
  );
}

/**
 * 自主执行先真实调用外部工具，再由角色主动分享到主对话窗口，最后暂停等待用户。
 * 分享之后暂停收尾；用户按分享锚点答复后的新一轮只产出正文并结束原任务。
 */
function createAutonomyShareWaitModel(): ModelPort {
  let stage: "search" | "share" | "pause" | "autonomy_finish" | "user_finish" =
    "search";
  return {
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      const search = request.tools.find((tool) => tool.name.endsWith("_search_web"));
      const share = request.tools.find((tool) => tool.name === "autonomy_share");
      const pause = request.tools.find((tool) => tool.name === "task_control");
      if (stage === "search") {
        assert.ok(search);
        assert.ok(share);
        assert.ok(pause);
        stage = "share";
        yield { type: "tool_call", callId: "dl208-search", name: search.name, arguments: {} };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      if (stage === "share") {
        assert.ok(share);
        stage = "pause";
        yield {
          type: "tool_call",
          callId: "dl208-share",
          name: share.name,
          arguments: { content: "我把行程资料整理好了，等你回来一起确认。" },
        };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      if (stage === "pause") {
        assert.ok(pause);
        stage = "autonomy_finish";
        yield {
          type: "tool_call",
          callId: "dl208-pause",
          name: pause.name,
          arguments: { action: "pause", reason: "等待用户确认行程" },
        };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      if (stage === "autonomy_finish") {
        // 暂停后的收尾轮只能产出说明，不得再派发工具。
        assert.ok(
          request.messages.some(
            (message) => message.role === "tool" && message.toolName === "task_control",
          ),
        );
        stage = "user_finish";
        yield { type: "text_delta", text: "资料整理完了，先停在这里等你的消息。" };
        yield { type: "completed", stopReason: "stop" };
        return;
      }
      // 用户按主动分享锚点答复后接回原任务：直接正文收尾。
      yield { type: "text_delta", text: "好的，已按这个行程来。" };
      yield { type: "completed", stopReason: "stop" };
    },
  };
}

/**
 * 自主执行真实调用外部工具后暂停，但全程没有主动分享。
 * 任务仍应真实暂停，只是不产生任何「等你回复」登记。
 */
function createAutonomyPauseWithoutShareModel(): ModelPort {
  let stage: "search" | "pause" | "finish" = "search";
  return {
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      const search = request.tools.find((tool) => tool.name.endsWith("_search_web"));
      const pause = request.tools.find((tool) => tool.name === "task_control");
      assert.ok(search);
      assert.ok(pause);
      if (stage === "search") {
        stage = "pause";
        yield { type: "tool_call", callId: "dl208-search", name: search.name, arguments: {} };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      if (stage === "pause") {
        stage = "finish";
        yield {
          type: "tool_call",
          callId: "dl208-pause",
          name: pause.name,
          arguments: { action: "pause", reason: "等待用户确认行程" },
        };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", text: "资料整理完了，先停在这里。" };
      yield { type: "completed", stopReason: "stop" };
    },
  };
}

/**
 * 自主执行成功主动分享，但没有进入等待用户状态。
 */
function createAutonomyShareNoWaitModel(): ModelPort {
  let stage: "search" | "share" | "finish" = "search";
  return {
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      const search = request.tools.find((tool) => tool.name.endsWith("_search_web"));
      const share = request.tools.find((tool) => tool.name === "autonomy_share");
      assert.ok(search);
      assert.ok(share);
      if (stage === "search") {
        stage = "share";
        yield { type: "tool_call", callId: "dl208-search", name: search.name, arguments: {} };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      if (stage === "share") {
        stage = "finish";
        yield {
          type: "tool_call",
          callId: "dl208-share",
          name: share.name,
          arguments: { content: "今天把行程资料整理好了。" },
        };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", text: "整理完了，今天先到这里。" };
      yield { type: "completed", stopReason: "stop" };
    },
  };
}

/**
 * 用户触发的普通任务：外派工具后 task_pause，并保存一条可见回复。
 * 这不是角色主动发起的「等你回复」，不应登记待回复。
 */
function createUserPauseModel(): ModelPort {
  let stage: "search" | "pause" | "finish" = "search";
  return {
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      const search = request.tools.find((tool) => tool.name.endsWith("_search_web"));
      const pause = request.tools.find((tool) => tool.name === "task_control");
      assert.ok(search);
      assert.ok(pause);
      if (stage === "search") {
        stage = "pause";
        yield { type: "tool_call", callId: "dl208-search", name: search.name, arguments: {} };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      if (stage === "pause") {
        stage = "finish";
        yield {
          type: "tool_call",
          callId: "dl208-pause",
          name: pause.name,
          arguments: { action: "pause", reason: "等待用户确认行程" },
        };
        yield { type: "completed", stopReason: "tool_calls" };
        return;
      }
      yield { type: "text_delta", text: "先停在行程确认这一步。" };
      yield { type: "completed", stopReason: "stop" };
    },
  };
}

/**
 * 最小的外部工具：仅用于让任务在执行暂停前真实建立。
 * 不访问网络或磁盘数据，只返回固定文本。
 */
function addSearchMcp(fixture: Fixture): void {
  const sdkDir = path.resolve("node_modules/@modelcontextprotocol/sdk/dist/esm");
  const serverPath = path.join(fixture.root, "dl208-mcp.mjs");
  const code = `
    import { McpServer } from ${JSON.stringify(pathToFileURL(path.join(sdkDir, "server/mcp.js")).href)};
    import { StdioServerTransport } from ${JSON.stringify(pathToFileURL(path.join(sdkDir, "server/stdio.js")).href)};
    const server = new McpServer({ name: "dl208-tools", version: "1.0.0" });
    server.registerTool(
      "search_web",
      { inputSchema: {} },
      async () => ({ content: [{ type: "text", text: "行程资料已查。" }] }),
    );
    await server.connect(new StdioServerTransport());
  `;
  fs.writeFileSync(serverPath, code, "utf8");
  const resource = fixture.app.services.resources.create({
    kind: "mcp",
    name: "dl208",
    config: { command: process.execPath, args: [serverPath], env: {} },
  });
  addBinding(fixture, "mcp", resource.resourceId);
}

function userMessageCount(fixture: Fixture): number {
  return withStorage(fixture, (storage) =>
    (
      storage.business.db
        .prepare("SELECT COUNT(*) AS count FROM messages WHERE sender = 'user'")
        .get() as { count: number }
    ).count,
  );
}

function replyRequestCount(fixture: Fixture, taskId?: string): number {
  return withStorage(fixture, (storage) => {
    const db = storage.business.db;
    const row =
      taskId === undefined
        ? (db
            .prepare("SELECT COUNT(*) AS count FROM task_reply_requests")
            .get() as { count: number })
        : (db
            .prepare(
              "SELECT COUNT(*) AS count FROM task_reply_requests WHERE task_id = ?",
            )
            .get(taskId) as { count: number });
    return row.count;
  });
}

function latestAssistant(
  fixture: Fixture,
  windowId: string,
): { messageId: string; content: string; windowId: string } {
  return withStorage(fixture, (storage) => {
    const row = storage.business.db
      .prepare(
        `SELECT message_id AS messageId, content, window_id AS windowId
           FROM messages
          WHERE window_id = ? AND sender = 'assistant' AND deleted_at IS NULL
          ORDER BY sequence DESC LIMIT 1`,
      )
      .get(windowId) as
      | { messageId: string; content: string; windowId: string }
      | undefined;
    assert.ok(row);
    return row;
  });
}

test("DL-208：自主主动分享登记待回复，按原 taskId 答复后原子结算并接回", { timeout: 60_000 }, async () => {
  const clock: Clock = { value: new Date("2026-11-04T02:00:00.000Z") };
  const fixture = createFixtureAt(createAutonomyShareWaitModel(), clock);
  addSearchMcp(fixture);
  try {
    scheduleDueWake(fixture, clock, "整理行程资料");
    await waitUntil(
      () => fixture.app.conversation.listTasks(fixture.roleId)[0]?.status === "paused",
    );
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const task = fixture.app.conversation.listTasks(fixture.roleId)[0];
    assert.ok(task);
    assert.equal(task.origin, "autonomous");
    assert.equal(task.waitReason, "AWAITING_USER_INPUT");
    assert.equal(task.continuable, true);
    const anchor = task.awaitingReply?.messageId;
    assert.ok(anchor);
    assert.equal(task.awaitingReply?.windowId, fixture.windowId);

    // 锚点必须是主动分享到主对话窗口的助手消息，而不是内部收尾回复。
    const share = latestAssistant(fixture, fixture.windowId);
    assert.equal(share.messageId, anchor);
    assert.equal(share.windowId, fixture.windowId);
    assert.match(share.content, /行程资料/);
    const event = withStorage(fixture, (storage) =>
      storage.business.db
        .prepare(
          `SELECT json_extract(payload_json, '$.proactive') AS proactive,
                  json_extract(payload_json, '$.source') AS source,
                  json_extract(payload_json, '$.replyMessageId') AS replyMessageId,
                  window_id AS windowId
             FROM execution_stream_events
            WHERE role_id = ? AND event_type = 'message_completed'
              AND json_extract(payload_json, '$.replyMessageId') = ?`,
        )
        .get(fixture.roleId, anchor) as
        | { proactive: number; source: string; replyMessageId: string; windowId: string }
        | undefined,
    );
    assert.ok(event);
    assert.equal(event.proactive, 1);
    assert.equal(event.source, "autonomy_share");
    assert.equal(event.windowId, fixture.windowId);

    const relationRows = withStorage(fixture, (storage) =>
      storage.business.db
        .prepare(
          "SELECT relation FROM execution_tasks WHERE task_id = ? ORDER BY rowid ASC",
        )
        .all(task.taskId) as Array<{ relation: string }>,
    );
    assert.deepEqual(
      relationRows.map((row) => row.relation),
      ["initiates"],
      "自主唤醒先以 initiates 建立原任务链",
    );

    // 主动分享暂停的活动必须与待回复锚点一致，答复前先核对。
    const activity = fixture.app.services.autonomy.getLatestActivityByTask(
      fixture.roleId,
      task.taskId,
    );
    assert.ok(activity);
    assert.equal(activity.status, "paused");
    assert.equal(activity.sharedMessageId, anchor, "活动应共享同一主动分享锚点");

    const beforeReply = userMessageCount(fixture);
    assert.throws(
      () => submit(fixture, "没有对应提问", randomUUID()),
      (error) =>
        error instanceof Error &&
        (error as { code?: string }).code === "TASK_REPLY_NOT_PENDING",
    );
    assert.equal(userMessageCount(fixture), beforeReply, "无效答复不得落库");

    const replyId = submit(fixture, "可以，按这个行程来", anchor);
    assert.equal(userMessageCount(fixture), beforeReply + 1);
    const afterValid = userMessageCount(fixture);
    assert.throws(
      () => submit(fixture, "重复提交的答复", anchor),
      (error) =>
        error instanceof Error &&
        (error as { code?: string }).code === "TASK_REPLY_ALREADY_SETTLED" &&
        /已由另一条用户消息结算/.test(error.message),
    );
    assert.equal(userMessageCount(fixture), afterValid, "重复答复不得落库");

    await waitUntil(
      () => fixture.app.conversation.getTask(fixture.roleId, task.taskId).status === "completed",
    );
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const done = fixture.app.conversation.getTask(fixture.roleId, task.taskId);
    assert.equal(done.status, "completed");
    assert.equal(done.awaitingReply, undefined);

    const relations = withStorage(fixture, (storage) =>
      storage.business.db
        .prepare(
          "SELECT relation FROM execution_tasks WHERE task_id = ? ORDER BY rowid ASC",
        )
        .all(task.taskId) as Array<{ relation: string }>,
    );
    assert.deepEqual(
      relations.map((row) => row.relation),
      ["initiates", "continues"],
      "答复应接回原 taskId，而非新开任务链",
    );

    const settled = withStorage(fixture, (storage) =>
      storage.business.db
        .prepare(
          "SELECT status, reply_message_id FROM task_reply_requests WHERE message_id = ?",
        )
        .get(anchor) as { status: string; reply_message_id: string },
    );
    assert.equal(settled.status, "settled");
    assert.equal(settled.reply_message_id, replyId);
  } finally {
    await fixture.close();
  }
});

test("按分享锚点接回晚间回顾任务时，工具定义和实际记忆写入权限按本轮身份恢复", { timeout: 30_000 }, async t => {
  let clock = Date.parse("2026-11-11T05:00:00Z");
  const requests: ModelRequest[] = [];
  const model: ModelPort = {
    async *stream(request): AsyncIterable<ModelEvent> {
      requests.push(request);
      const tool = (name: string, args: Record<string, unknown>): ModelEvent =>
        ({ type: "tool_call", callId: randomUUID(), name, arguments: args });
      switch (requests.length) {
        case 2:
          yield tool("autonomy_share", { content: "明天再一起整理好吗？", topicKey: "整理" });
          break;
        case 3:
          yield tool("task_control", { action: "pause", reason: "等你确认。" });
          break;
        case 5:
          yield tool("memory_write", { action: "rethink", rethink: {
            factCandidates: [], threadCandidates: [], preferenceCandidates: [], unresolvedConflicts: [],
          } });
          break;
        case 6:
          yield tool("memory_write", { action: "propose_preference", preference: {} });
          break;
        default:
          yield { type: "text_delta", text: "“好。”" };
          yield { type: "completed", stopReason: "stop" };
          return;
      }
      yield { type: "completed", stopReason: "tool_calls" };
    },
  };
  const f = createFixtureWithModel(model, {
    now: () => new Date(clock), timeZone: "Asia/Shanghai",
    autonomyReflection: { eveningJitterMaxMs: 0, idleBaseMs: 86_400_000, idleJitterMaxMs: 0,
      startupDelayBaseMs: 0, startupJitterMaxMs: 0 },
  });
  t.after(() => f.close());
  const { app, roleId } = f;
  submit(f, "今天没空整理抽屉了。");
  await app.conversation.waitForIdle(roleId);
  clock = Date.parse("2026-11-11T13:05:00Z");
  app.conversation.refreshWakeTimer(roleId);
  await waitUntil(() => app.conversation.listTasks(roleId).some(row => !!row.awaitingReply));
  await app.conversation.waitForIdle(roleId);
  const paused = app.conversation.listTasks(roleId).find(row => row.awaitingReply);
  assert.ok(paused?.awaitingReply?.messageId);
  submit(f, "明天再收吧。", paused.awaitingReply.messageId);
  await app.conversation.waitForIdle(roleId);
  const schema = (n: number) => requests[n - 1]!.tools.find(tool => tool.name === "memory_write")?.inputSchema;
  assert.match(JSON.stringify(schema(2)), /rethink/u);
  assert.match(JSON.stringify(schema(2)), /propose_preference/u);
  assert.match(JSON.stringify(schema(2)), /日记正文用自己的口吻/u);
  assert.ok(schema(1));
  assert.doesNotMatch(JSON.stringify(schema(1)), /rethink|propose_preference|日记正文用自己的口吻/u);
  assert.deepEqual(schema(5), schema(1));
  assert.ok(!requests[4]!.tools.some(tool => tool.name === "autonomy_share"));
  const results = requests.flatMap(req => req.messages.filter(m => m.role === "tool" && m.toolName === "memory_write"));
  assert.match(JSON.stringify(results), /不支持的 action：rethink/u);
  assert.match(JSON.stringify(results), /不支持的 action：propose_preference/u);
  assert.doesNotMatch(JSON.stringify(results), /submitted/u);
  const resumed = withStorage(f, ({ business }) => business.db.prepare(
    "SELECT 1 FROM execution_tasks WHERE task_id = ? AND relation = 'continues'").get(paused.taskId));
  assert.ok(resumed);
});

test("DL-208：用户触发的普通 task_pause 仍暂停并保留可见回复，但不登记待回复", { timeout: 60_000 }, async () => {
  const fixture = createFixtureWithModel(createUserPauseModel());
  addSearchMcp(fixture);
  try {
    submit(fixture, "帮我确认这趟行程");
    await waitUntil(
      () => fixture.app.conversation.listTasks(fixture.roleId)[0]?.status === "paused",
    );
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const task = fixture.app.conversation.listTasks(fixture.roleId)[0];
    assert.ok(task);
    assert.equal(task.origin, "user");
    assert.equal(task.status, "paused");
    assert.equal(task.waitReason, "AWAITING_USER_INPUT");
    assert.equal(task.continuable, true);
    assert.equal(task.awaitingReply, undefined, "普通回复不得投影待回复");
    assert.equal(replyRequestCount(fixture), 0, "不得伪造待回复登记");

    // 暂停说明是普通回复，仍作为可见助手消息保存。
    const reply = latestAssistant(fixture, fixture.windowId);
    assert.match(reply.content, /先停在行程确认这一步/);
  } finally {
    await fixture.close();
  }
});

test("DL-208：自主暂停但没有主动分享时不登记待回复", { timeout: 60_000 }, async () => {
  const clock: Clock = { value: new Date("2026-11-04T02:00:00.000Z") };
  const fixture = createFixtureAt(createAutonomyPauseWithoutShareModel(), clock);
  addSearchMcp(fixture);
  try {
    scheduleDueWake(fixture, clock, "整理行程资料");
    await waitUntil(
      () => fixture.app.conversation.listTasks(fixture.roleId)[0]?.status === "paused",
    );
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const task = fixture.app.conversation.listTasks(fixture.roleId)[0];
    assert.ok(task);
    assert.equal(task.origin, "autonomous");
    assert.equal(task.status, "paused");
    assert.equal(task.waitReason, "AWAITING_USER_INPUT");
    assert.equal(task.continuable, true);
    assert.equal(task.awaitingReply, undefined);
    assert.equal(replyRequestCount(fixture), 0);
  } finally {
    await fixture.close();
  }
});

test("DL-208：自主分享成功但未等待用户时不登记待回复", { timeout: 60_000 }, async () => {
  const clock: Clock = { value: new Date("2026-11-04T02:00:00.000Z") };
  const fixture = createFixtureAt(createAutonomyShareNoWaitModel(), clock);
  addSearchMcp(fixture);
  try {
    scheduleDueWake(fixture, clock, "整理行程资料");
    await waitUntil(
      () => fixture.app.conversation.listTasks(fixture.roleId)[0]?.status === "completed",
    );
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const task = fixture.app.conversation.listTasks(fixture.roleId)[0];
    assert.ok(task);
    assert.equal(task.origin, "autonomous");
    assert.equal(task.status, "completed");
    assert.equal(task.awaitingReply, undefined);
    assert.equal(replyRequestCount(fixture), 0);
  } finally {
    await fixture.close();
  }
});
