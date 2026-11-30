import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { listen } from "../../src/bootstrap/app.js";
import type { ModelEvent } from "../../src/domain/model.js";
import {
  GatedChatModel,
  ScriptedChatModel,
  createFixtureWithModel,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

function replyScript(text: string): ModelEvent[] {
  return [
    { type: "text_delta", text },
    { type: "completed", stopReason: "stop" },
  ];
}

interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

async function start(fixture: Fixture): Promise<string> {
  const port = await listen(fixture.app.server, 0, "127.0.0.1");
  return `http://127.0.0.1:${port}`;
}

async function api(
  base: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<ApiResult> {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  return {
    status: response.status,
    body: raw.length === 0 ? {} : (JSON.parse(raw) as Record<string, unknown>),
  };
}

function errorCode(result: ApiResult): string {
  return (result.body.error as { code?: string } | undefined)?.code ?? "";
}

async function submit(
  base: string,
  fixture: Fixture,
  content: string,
): Promise<string> {
  const result = await api(
    base,
    "POST",
    `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`,
    { content, submissionId: randomUUID() },
  );
  assert.equal(result.status, 201);
  return (result.body.message as { messageId: string }).messageId;
}

async function listMessages(
  base: string,
  fixture: Fixture,
): Promise<{
  items: Array<{
    messageId: string;
    sender: string;
    content: string;
    status: string;
  }>;
  failedReply: unknown;
}> {
  const result = await api(
    base,
    "GET",
    `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`,
  );
  assert.equal(result.status, 200);
  return result.body as {
    items: Array<{
      messageId: string;
      sender: string;
      content: string;
      status: string;
    }>;
    failedReply: unknown;
  };
}

test("PATCH 只改末轮用户消息正文并保持提交身份", { timeout: 30_000 }, async () => {
  const model = new ScriptedChatModel([
    replyScript("角色的回复"),
    replyScript("新一轮回复"),
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);
    const firstId = await submit(base, fixture, "第一句");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const before = await listMessages(base, fixture);
    const first = before.items.find((item) => item.messageId === firstId);
    assert.ok(first);
    const assistant = before.items.find(
      (item) => item.sender === "assistant",
    );
    assert.ok(assistant);
    const route = `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages/${firstId}`;

    const edited = await api(base, "PATCH", route, { content: "改过的一句" });
    assert.equal(edited.status, 200);
    const message = edited.body.message as {
      content: string;
      submissionId: string;
      sequence: number;
      status: string;
    };
    assert.equal(edited.body.previousContent, "第一句");
    assert.equal(message.content, "改过的一句");
    assert.equal(message.status, "received");
    assert.ok(message.submissionId);
    const round = edited.body.round as {
      state: string;
      messageIds: string[];
      deletedMessageIds: string[];
    };
    assert.equal(round.state, "writable");
    assert.deepEqual(round.messageIds, [firstId, assistant!.messageId]);
    assert.deepEqual(round.deletedMessageIds, []);

    const after = await listMessages(base, fixture);
    assert.equal(after.items.filter((item) => item.sender === "user").length, 1);
    assert.equal(
      after.items.find((item) => item.messageId === firstId)?.content,
      "改过的一句",
    );
    assert.equal(
      after.items.find((item) => item.messageId === assistant!.messageId)
        ?.content,
      "角色的回复",
    );
    assert.equal(model.requests.length, 1);

    assert.equal(
      errorCode(
        await api(base, "PATCH", route, { content: "   " }),
      ),
      "LATEST_MESSAGE_CONTENT_REQUIRED",
    );
    assert.equal(
      errorCode(
        await api(base, "PATCH", route, {
          content: "带提交标识",
          submissionId: randomUUID(),
        }),
      ),
      "INVALID_REQUEST",
    );
    assert.equal(
      errorCode(
        await api(
          base,
          "PATCH",
          `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages/${assistant!.messageId}`,
          { content: "不能编辑助手" },
        ),
      ),
      "LATEST_MESSAGE_NOT_USER",
    );

    await submit(base, fixture, "第二轮");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(
      errorCode(await api(base, "PATCH", route, { content: "旧轮只读" })),
      "LATEST_MESSAGE_EARLIER_ROUND",
    );
  } finally {
    await fixture.close();
  }
});

test("DELETE 按消息软删除且互不连带，重复删除幂等", { timeout: 30_000 }, async () => {
  const model = new ScriptedChatModel([replyScript("角色的回复")]);
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);
    const userId = await submit(base, fixture, "要删除的一句");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const page = await listMessages(base, fixture);
    const assistant = page.items.find((item) => item.sender === "assistant");
    assert.ok(assistant);
    const userRoute = `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages/${userId}`;
    const assistantRoute = `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages/${assistant!.messageId}`;

    const deletedUser = await api(base, "DELETE", userRoute);
    assert.equal(deletedUser.status, 200);
    assert.equal(deletedUser.body.alreadyDeleted, false);
    const userDeletedAt = (deletedUser.body.message as { deletedAt: string })
      .deletedAt;
    assert.ok(userDeletedAt);
    const userRound = deletedUser.body.round as {
      messageIds: string[];
      deletedMessageIds: string[];
      state: string;
    };
    assert.deepEqual(userRound.messageIds, [userId, assistant!.messageId]);
    assert.deepEqual(userRound.deletedMessageIds, [userId]);
    assert.equal(userRound.state, "writable");

    const again = await api(base, "DELETE", userRoute);
    assert.equal(again.status, 200);
    assert.equal(again.body.alreadyDeleted, true);
    assert.equal(
      (again.body.message as { deletedAt: string }).deletedAt,
      userDeletedAt,
    );

    // 用户消息删除后不连带助手回复，回复仍可单独删除。
    const deletedAssistant = await api(base, "DELETE", assistantRoute);
    assert.equal(deletedAssistant.status, 200);
    assert.equal(deletedAssistant.body.alreadyDeleted, false);
    assert.ok((deletedAssistant.body.message as { deletedAt: string }).deletedAt);
    const finalRound = deletedAssistant.body.round as {
      messageIds: string[];
      deletedMessageIds: string[];
    };
    assert.deepEqual(finalRound.messageIds, [userId, assistant!.messageId]);
    assert.deepEqual(finalRound.deletedMessageIds, [
      userId,
      assistant!.messageId,
    ]);

    assert.equal(model.requests.length, 1);
    // 删空的末轮 tombstone 不再作为消息行返回，能力轮仍由 latestTurn 保留。
    const after = await listMessages(base, fixture);
    assert.equal(after.items.length, 0);
  } finally {
    await fixture.close();
  }
});

test("POST regenerate reuses the route model and restores the old reply when replacement fails", { timeout: 30_000 }, async () => {
  const model = new ScriptedChatModel([
    replyScript("旧回复"),
    () => {
      throw new Error("MODEL_DOWN");
    },
    replyScript("新回复"),
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);
    await submit(base, fixture, "请回答");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const first = await listMessages(base, fixture);
    const oldReply = first.items.find((item) => item.sender === "assistant");
    assert.ok(oldReply);
    const route = `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages/${oldReply!.messageId}/regenerate`;

    // 第一次重新生成复用同一模型绑定；模型失败时保留并恢复原回复。
    const failed = await api(base, "POST", route);
    assert.equal(failed.status, 200);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(model.requests.length, 2);
    const retained = await listMessages(base, fixture);
    assert.deepEqual(
      retained.items.map((item) => [item.sender, item.content]),
      [
        ["user", "请回答"],
        ["assistant", "旧回复"],
      ],
    );

    // 再次显式重新生成成功：旧回复被新回复替换，不产生重复气泡。
    const retried = await api(base, "POST", route);
    assert.equal(retried.status, 200);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(model.requests.length, 3);
    const replaced = await listMessages(base, fixture);
    assert.deepEqual(
      replaced.items.map((item) => [item.sender, item.content]),
      [
        ["user", "请回答"],
        ["assistant", "新回复"],
      ],
    );
  } finally {
    await fixture.close();
  }
});

test("跨窗口与生成中的末轮操作被拒绝", { timeout: 30_000 }, async () => {
  const model = new GatedChatModel();
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);
    const userId = await submit(base, fixture, "正在生成时不能删");
    await model.started.promise;
    const route = `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages/${userId}`;
    assert.equal(
      errorCode(await api(base, "DELETE", route)),
      "LATEST_MESSAGE_ROUND_IN_PROGRESS",
    );
    assert.equal(
      errorCode(
        await api(base, "PATCH", route, { content: "生成中不能改" }),
      ),
      "LATEST_MESSAGE_ROUND_IN_PROGRESS",
    );
    model.release.resolve();
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const other = fixture.app.services.roles.createWindow(fixture.roleId, {
      kind: "custom",
      source: "nowadays",
    });
    const crossWindow = `/v1/roles/${fixture.roleId}/windows/${other.windowId}/messages/${userId}`;
    assert.equal(
      errorCode(await api(base, "DELETE", crossWindow)),
      "LATEST_MESSAGE_WINDOW_MISMATCH",
    );
    assert.equal(
      errorCode(await api(base, "PATCH", crossWindow, { content: "错窗" })),
      "LATEST_MESSAGE_WINDOW_MISMATCH",
    );
  } finally {
    model.release.resolve();
    await fixture.close();
  }
});
