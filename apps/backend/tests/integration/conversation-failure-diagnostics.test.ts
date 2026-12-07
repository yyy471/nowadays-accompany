import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ModelRequestFailedError } from "../../src/domain/errors.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import {
  createFixtureWithModel,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

class ThrowingChatModel implements ModelPort {
  constructor(
    private readonly error: Error,
    private readonly partialText: string,
  ) {}

  async *stream(_request: ModelRequest): AsyncIterable<ModelEvent> {
    if (this.partialText.length > 0) {
      yield { type: "text_delta", text: this.partialText };
    }
    throw this.error;
  }
}

function submit(fixture: Fixture): void {
  fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
    content: "调查模型失败诊断",
    submissionId: randomUUID(),
    sourcePlatform: "nowadays",
  });
}

function latestFailurePayload(fixture: Fixture): Record<string, unknown> {
  const payload = withStorage(fixture, (storage) => {
    const row = storage.business.db
      .prepare(
        "SELECT payload_json FROM execution_stream_events WHERE event_type = 'execution_failed' ORDER BY stream_event_id DESC LIMIT 1",
      )
      .get() as { payload_json: string } | undefined;
    return row?.payload_json ?? null;
  });
  assert.ok(payload, "应保存 execution_failed 事件");
  return JSON.parse(payload) as Record<string, unknown>;
}

async function run(
  error: Error,
  partialText: string,
): Promise<{ fixture: Fixture; payload: Record<string, unknown> }> {
  const fixture = createFixtureWithModel(
    new ThrowingChatModel(error, partialText),
  );
  submit(fixture);
  await fixture.app.conversation.waitForIdle(fixture.roleId);
  return { fixture, payload: latestFailurePayload(fixture) };
}

test("fetch failure persists the whitelisted network cause code", { timeout: 15_000 }, async () => {
  const { fixture, payload } = await run(
    new ModelRequestFailedError("模型服务不可达", {
      reason: "TypeError",
      phase: "headers",
      causeCode: "UND_ERR_CONNECT_TIMEOUT",
      raw: "raw exception secret",
      url: "https://internal.example/secret",
    }),
    "",
  );
  try {
    assert.equal(payload.errorCode, "MODEL_REQUEST_FAILED");
    assert.equal(
      payload.modelErrorReason,
      "fetch:TypeError:UND_ERR_CONNECT_TIMEOUT",
    );
    assert.equal(payload.modelHttpStatus, undefined);
    const serialized = JSON.stringify(payload);
    assert.equal(serialized.includes("raw exception secret"), false);
    assert.equal(serialized.includes("internal.example"), false);
  } finally {
    await fixture.close();
  }
});

test("HTTP failure persists the HTTP status and safe reason", { timeout: 15_000 }, async () => {
  const { fixture, payload } = await run(
    new ModelRequestFailedError("模型服务返回 HTTP 503", {
      status: 503,
      reason: "server_error",
      phase: "headers",
    }),
    "",
  );
  try {
    assert.equal(payload.modelErrorReason, "http:server_error");
    assert.equal(payload.modelHttpStatus, 503);
  } finally {
    await fixture.close();
  }
});

test("HTTP 404 is reported once without automatic retry", async () => {
  const { fixture, payload } = await run(new ModelRequestFailedError("找不到模型", {
    status: 404, reason: "not_found_error", phase: "headers",
  }), "");
  try {
    assert.equal(payload.modelErrorReason, "http:not_found_error");
    assert.equal(payload.autoRetryPending, undefined);
    const calls = withStorage(fixture, ({business}) => business.db.prepare(
      "SELECT count(*) AS count FROM model_calls WHERE call_kind='primary_decision'",
    ).get()) as { count: number };
    assert.equal(calls.count, 1);
  } finally { await fixture.close(); }
});

test("stream failure before any text is persisted as a first-event failure", { timeout: 15_000 }, async () => {
  const { fixture, payload } = await run(
    new ModelRequestFailedError(
      "模型流中断",
      { reason: "TypeError", phase: "stream", status: 200, causeCode: "UND_ERR_SOCKET" },
    ),
    "",
  );
  try {
    assert.equal(
      payload.modelErrorReason,
      "sse_first_event:STREAM_INTERRUPTED:UND_ERR_SOCKET",
    );
    assert.equal(payload.modelHttpStatus, undefined);
    const messages = fixture.app.services.messages.list(
      fixture.roleId,
      fixture.windowId,
      0,
      20,
    );
    assert.equal(
      messages.items.some((message) => message.sender === "assistant"),
      false,
      "首事件失败不应留下助手半句",
    );
  } finally {
    await fixture.close();
  }
});

test("stream failure after partial output keeps the interrupted reply", { timeout: 15_000 }, async () => {
  const { fixture, payload } = await run(
    new ModelRequestFailedError(
      "模型流中断",
      { reason: "TypeError", phase: "stream", status: 200, causeCode: "UND_ERR_SOCKET" },
    ),
    "先说半句",
  );
  try {
    assert.equal(
      payload.modelErrorReason,
      "stream_partial:STREAM_INTERRUPTED:UND_ERR_SOCKET",
    );
    const messages = fixture.app.services.messages.list(
      fixture.roleId,
      fixture.windowId,
      0,
      20,
    );
    const assistant = messages.items.find(
      (message) => message.sender === "assistant",
    );
    assert.equal(assistant?.status, "interrupted");
    assert.equal(assistant?.content, "先说半句");
  } finally {
    await fixture.close();
  }
});

test("truncated model response is persisted as truncation", { timeout: 15_000 }, async () => {
  const { fixture, payload } = await run(
    new ModelRequestFailedError("模型流未收到完整终态", {
      reason: "STREAM_TRUNCATED",
    }),
    "半句正文",
  );
  try {
    assert.equal(payload.modelErrorReason, "truncated:STREAM_TRUNCATED");
  } finally {
    await fixture.close();
  }
});
