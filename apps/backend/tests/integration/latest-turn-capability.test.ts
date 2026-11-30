import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { listen } from "../../src/bootstrap/app.js";
import type { ModelEvent } from "../../src/domain/model.js";
import {
  ScriptedChatModel,
  createFixtureWithModel,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

/**
 * DL-204：消息页 GET 的 latestTurn 强类型能力。
 *
 * 逐条资格必须与末轮写保护一致：可见用户消息可编辑/删除，可见回复可重生成；
 * 回复被删光后由保留的用户消息触发重生成；墓碑只出现在 deletedMessageIds，
 * 删空末轮后能力仍停留在该轮，不回退授权上一轮。
 */

function replyScript(text: string): ModelEvent[] {
  return [
    { type: "text_delta", text },
    { type: "completed", stopReason: "stop" },
  ];
}

interface LatestTurnMessage {
  messageId: string;
  sender: "user" | "assistant";
  canEdit: boolean;
  canDelete: boolean;
  canRegenerate: boolean;
}

interface LatestTurn {
  windowId: string;
  executionId: string | null;
  latestMessageId: string;
  state: string;
  messageIds: string[];
  deletedMessageIds: string[];
  messages: LatestTurnMessage[];
}

interface MessagePage {
  items: Array<{
    messageId: string;
    sender: "user" | "assistant";
    content: string;
    sequence: number;
  }>;
  nextAfter: number | null;
  nextBefore: number | null;
  latestTurn: LatestTurn | null;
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

function messagesRoute(fixture: Fixture): string {
  return `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`;
}

async function submit(
  base: string,
  fixture: Fixture,
  content: string,
): Promise<string> {
  const result = await api(base, "POST", messagesRoute(fixture), {
    content,
    submissionId: randomUUID(),
  });
  assert.equal(result.status, 201);
  return (result.body.message as { messageId: string }).messageId;
}

async function page(
  base: string,
  fixture: Fixture,
  query = "",
): Promise<MessagePage> {
  const result = await api(
    base,
    "GET",
    `${messagesRoute(fixture)}${query}`,
  );
  assert.equal(result.status, 200);
  return result.body as unknown as MessagePage;
}

async function softDelete(
  base: string,
  fixture: Fixture,
  messageId: string,
): Promise<void> {
  const result = await api(
    base,
    "DELETE",
    `${messagesRoute(fixture)}/${messageId}`,
  );
  assert.equal(result.status, 200);
}

test("GET 消息页返回最新轮逐条能力、墓碑与删空后不回退", { timeout: 30_000 }, async () => {
  const model = new ScriptedChatModel([
    replyScript("第一轮回复"),
    replyScript("第二轮回复"),
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);

    const firstUser = await submit(base, fixture, "第一轮用户消息");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const first = await page(base, fixture);
    const firstAssistant = first.items.find(
      (item) => item.sender === "assistant",
    );
    assert.ok(firstAssistant);
    const firstTurn = first.latestTurn;
    assert.ok(firstTurn);
    assert.equal(firstTurn.windowId, fixture.windowId);
    assert.ok(firstTurn.executionId);
    assert.equal(firstTurn.latestMessageId, firstAssistant.messageId);
    assert.equal(firstTurn.state, "writable");
    assert.deepEqual(firstTurn.messageIds, [
      firstUser,
      firstAssistant.messageId,
    ]);
    assert.deepEqual(firstTurn.deletedMessageIds, []);
    assert.deepEqual(firstTurn.messages, [
      {
        messageId: firstUser,
        sender: "user",
        canEdit: true,
        canDelete: true,
        canRegenerate: false,
      },
      {
        messageId: firstAssistant.messageId,
        sender: "assistant",
        canEdit: false,
        canDelete: true,
        canRegenerate: true,
      },
    ]);
    const firstExecutionId = firstTurn.executionId;

    const secondUser = await submit(base, fixture, "第二轮用户消息");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const second = await page(base, fixture);
    const secondAssistant = second.items.find(
      (item) => item.sender === "assistant" && item.messageId !== firstAssistant.messageId,
    );
    assert.ok(secondAssistant);
    const secondTurn = second.latestTurn;
    assert.ok(secondTurn);
    assert.ok(secondTurn.executionId);
    assert.notEqual(secondTurn.executionId, firstExecutionId);
    const secondExecutionId = secondTurn.executionId;
    assert.deepEqual(secondTurn.messageIds, [
      secondUser,
      secondAssistant.messageId,
    ]);
    // 早轮消息不进入能力轮，逐条资格也不暴露。
    assert.equal(secondTurn.messageIds.includes(firstUser), false);
    assert.equal(
      secondTurn.messages.some((item) => item.messageId === firstUser),
      false,
    );

    // 删掉最新回复：消息行排除 tombstone，但能力轮停在原执行，改由用户消息重生成。
    await softDelete(base, fixture, secondAssistant.messageId);
    const replyDeleted = await page(base, fixture);
    assert.deepEqual(
      replyDeleted.items.map((item) => item.sequence),
      [1, 2, 3],
    );
    assert.equal(
      replyDeleted.items.some(
        (item) => item.messageId === secondAssistant.messageId,
      ),
      false,
    );
    const replyDeletedTurn = replyDeleted.latestTurn;
    assert.ok(replyDeletedTurn);
    assert.equal(replyDeletedTurn.executionId, secondExecutionId);
    assert.equal(
      replyDeletedTurn.latestMessageId,
      secondAssistant.messageId,
    );
    assert.equal(replyDeletedTurn.state, "writable");
    assert.deepEqual(replyDeletedTurn.messageIds, [secondUser]);
    assert.deepEqual(replyDeletedTurn.deletedMessageIds, [
      secondAssistant.messageId,
    ]);
    assert.deepEqual(replyDeletedTurn.messages, [
      {
        messageId: secondUser,
        sender: "user",
        canEdit: true,
        canDelete: true,
        canRegenerate: true,
      },
    ]);

    // 删空末轮：消息行继续排除 tombstone，能力轮仍停在第二轮，不回退到第一轮。
    await softDelete(base, fixture, secondUser);
    const emptied = await page(base, fixture);
    assert.deepEqual(
      emptied.items.map((item) => item.messageId),
      [firstUser, firstAssistant.messageId],
    );
    const emptiedTurn = emptied.latestTurn;
    assert.ok(emptiedTurn);
    assert.equal(emptiedTurn.executionId, secondExecutionId);
    assert.equal(emptiedTurn.latestMessageId, secondAssistant.messageId);
    assert.equal(emptiedTurn.messageIds.length, 0);
    assert.deepEqual(emptiedTurn.deletedMessageIds, [
      secondUser,
      secondAssistant.messageId,
    ]);
    assert.equal(emptiedTurn.messages.length, 0);
    assert.equal(emptiedTurn.messageIds.includes(firstUser), false);
    assert.equal(
      emptiedTurn.messages.some((item) => item.messageId === firstUser),
      false,
    );
  } finally {
    await fixture.close();
  }
});

test("消息页游标在排除墓碑后保持单调", { timeout: 30_000 }, async () => {
  const model = new ScriptedChatModel([
    replyScript("第一轮回复"),
    replyScript("第二轮回复"),
  ]);
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);

    await submit(base, fixture, "第一轮用户消息");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await submit(base, fixture, "第二轮用户消息");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const full = await page(base, fixture);
    assert.deepEqual(
      full.items.map((item) => item.sequence),
      [1, 2, 3, 4],
    );
    const latestAssistant = full.items.find(
      (item) => item.sequence === 4,
    );
    assert.ok(latestAssistant);
    await softDelete(base, fixture, latestAssistant.messageId);

    const head = await page(base, fixture, "?limit=1");
    assert.deepEqual(head.items.map((item) => item.sequence), [3]);
    assert.equal(head.nextBefore, 3);
    assert.equal(head.nextAfter, null);

    const older = await page(base, fixture, "?before=3&limit=1");
    assert.deepEqual(older.items.map((item) => item.sequence), [2]);
    assert.equal(older.nextBefore, 2);

    const oldest = await page(base, fixture, "?before=2&limit=1");
    assert.deepEqual(oldest.items.map((item) => item.sequence), [1]);
    assert.equal(oldest.nextBefore, null);

    const forward = await page(base, fixture, "?after=0&limit=1");
    assert.deepEqual(forward.items.map((item) => item.sequence), [1]);
    assert.equal(forward.nextAfter, 1);

    const middle = await page(base, fixture, "?after=1&limit=1");
    assert.deepEqual(middle.items.map((item) => item.sequence), [2]);
    assert.equal(middle.nextAfter, 2);

    // 末尾 tombstone 被排除，因此可见游标停在 3 且不再向前推进。
    const last = await page(base, fixture, "?after=2&limit=1");
    assert.deepEqual(last.items.map((item) => item.sequence), [3]);
    assert.equal(last.nextAfter, null);

    const exhausted = await page(base, fixture, "?after=3&limit=1");
    assert.deepEqual(exhausted.items, []);
    assert.equal(exhausted.nextAfter, null);
  } finally {
    await fixture.close();
  }
});
