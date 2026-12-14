import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { ModelRequestFailedError } from "../../src/domain/errors.js";
import { attachToolImages } from "../../src/application/conversation/tool-image-projection.js";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { addBinding, createFixtureWithModel, ScriptedChatModel, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";

async function bindImages(f: Fixture) {
  const data = (await sharp({ create: { width: 3200, height: 800, channels: 3, background: "red" } })
    .png().toBuffer()).toString("base64");
  const mcp = f.app.services.resources.create({
    kind: "mcp", name: "离线图样",
    config: { command: process.execPath, args: [path.join(import.meta.dirname, "../fixtures/tool-images.mjs")],
      env: { SAMPLE_IMAGE: data, API_KEY: "fixture-sensitive" } },
  });
  addBinding(f, "mcp", mcp.resourceId);
  return data;
}

function picture(request: ModelRequest): ModelEvent[] {
  const tool = request.tools.find(tool => tool.name.includes("picture_sample"));
  assert.ok(tool);
  return [
    { type: "tool_call", callId: randomUUID(), name: tool.name, arguments: {} },
    { type: "completed", stopReason: "tool_calls" },
  ];
}
const done: ModelEvent[] = [{ type: "text_delta", text: "收到。" }, { type: "completed", stopReason: "stop" }];

function submit(f: Fixture) {
  f.app.conversation.submitMessage(f.roleId, f.windowId, { content: "查一下图样", sourcePlatform: "desktop", submissionId: randomUUID() });
  return f.app.conversation.waitForIdle(f.roleId, 15_000);
}

test("stdio MCP 直聊只在续轮发送缩图，四种协议保留工具回执，双库没有图片载荷", async t => {
  const model = new ScriptedChatModel([picture, done, done]);
  const f = createFixtureWithModel(model, { toolForegroundWaitMs: 10_000 });
  t.after(() => f.close());
  const data = await bindImages(f);
  await submit(f);
  const request = model.requests[1]!;
  assert.ok(request);
  const tail = request.messages.at(-1);
  assert.ok(tail?.role === "user" && tail.source?.currentAppRequest && tail.images?.length === 1);
  const scaled = tail.images[0]!.dataBase64;
  assert.equal((await sharp(Buffer.from(scaled, "base64")).metadata()).width, 1568);
  for (const protocol of ["openai-chat", "openai-responses", "anthropic-messages", "google-gemini"] as const) {
    const wire = serializeModelRequest(protocol, "https://offline.invalid", request);
    assert.ok(wire.includes(scaled), protocol);
    assert.ok(wire.includes("离线图样"), protocol);
    assert.ok(!wire.includes(data.slice(0, 128)), protocol);
  }
  await submit(f);
  assert.equal(model.requests.length, 3);
  assert.ok(!model.requests[2]!.messages.some(m => m.role === "user" && m.images));
  withStorage(f, ({ business, checkpoint }) => {
    for (const rows of [
      business.db.prepare("SELECT * FROM tool_results").all(),
      checkpoint.db.prepare("SELECT state_json FROM execution_checkpoints").all(),
    ]) {
      const stored = JSON.stringify(rows);
      assert.match(stored, /离线图样/);
      assert.doesNotMatch(stored, /fixture-sensitive|dataBase64/);
      assert.ok(!stored.includes(data.slice(0, 128)) && !stored.includes(scaled.slice(0, 128)));
    }
  });
  const lease = f.app.roleAccess.borrow(f.roleId);
  try {
    const { storage } = lease;
    const files = fs.readdirSync(storage.paths.toolImagesDir);
    assert.equal(files.length, 1);
    fs.unlinkSync(path.join(storage.paths.toolImagesDir, files[0]!));
    const expired = await attachToolImages(storage, randomUUID(), request.messages.slice(0, -1), true);
    assert.match(expired.at(-1)!.content, /已失效/);
    assert.ok(!expired.some(m => m.role === "user" && m.images));
  } finally {
    lease.release();
  }
});

test("受管工具交回标准内容块，在同次执行的下一组工具回执中不重放旧图", async t => {
  const data = (await sharp({ create: { width: 3, height: 4, channels: 3, background: "blue" } })
    .webp().toBuffer()).toString("base64");
  const model = new ScriptedChatModel([picture, picture, done]);
  let calls = 0;
  const f = createFixtureWithModel(model, {
    createTurnEngine: (deps, checkpoints) => new AgentGraphRunner({ ...deps, tools: [{
      name: "picture_sample", source: "extension", recorded: true, description: "读取离线图样",
      inputSchema: { type: "object" },
      async execute(_args, ctx) {
        ctx.onDispatch?.();
        if (++calls > 1) return { status: "success", adaptedResult: "第二组" };
        return { status: "success", rawResponse: { content: [{ type: "image", mimeType: "image/webp", data }] },
          adaptedResult: { mirror: data } };
      },
    }] }, checkpoints),
  });
  t.after(() => f.close());
  await submit(f);
  assert.equal(calls, 2);
  assert.ok(model.requests[1]!.messages.some(m => m.role === "user" && m.images?.[0]?.dataBase64 === data));
  assert.ok(!JSON.stringify(model.requests[2]!.messages).includes(data));
  withStorage(f, ({ business, checkpoint }) => {
    assert.ok(!JSON.stringify(business.db.prepare("SELECT * FROM tool_results").all()).includes(data));
    assert.ok(!JSON.stringify(checkpoint.db.prepare("SELECT state_json FROM execution_checkpoints").all()).includes(data));
  });
});

test("慢工具的图片只在原任务后台续行首轮带回，模型拒图后沿用原回执降级", async t => {
  const model = new ScriptedChatModel([picture, () => {
    throw new ModelRequestFailedError("拒图", { status: 400, body: "does not support image_url" });
  }, done]);
  const f = createFixtureWithModel(model, { toolForegroundWaitMs: 1 });
  t.after(() => f.close());
  await bindImages(f);
  await submit(f);
  for (let i = 0; i < 200 && model.requests.length < 3; i++) await delay(25);
  assert.equal(model.requests.length, 3);
  assert.ok(model.requests[1]!.messages.some(m => m.role === "user" && m.images?.length));
  assert.ok(!model.requests[2]!.messages.some(m => m.role === "user" && m.images?.length));
  assert.match(model.requests[2]!.messages.at(-1)!.content, /纯文本/);
  withStorage(f, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT * FROM tool_call_mode_events WHERE mode='background'").all().length, 1);
    assert.equal(db.prepare("SELECT * FROM tool_results").all().length, 1);
  });
});

test("明确不支持视觉时保留工具摘要和降级理由，无图片请求", async t => {
  const model = new ScriptedChatModel([picture, done]);
  const f = createFixtureWithModel(model);
  t.after(() => f.close());
  await bindImages(f);
  const { resources } = f.app.services;
  const chat = resources.list("model")[0]!;
  await resources.update(chat.resourceId, { config: { ...chat.config, vision: "unsupported" } });
  await submit(f);
  const messages = model.requests[1]!.messages;
  assert.ok(!messages.some(m => m.role === "user" && m.images?.length));
  assert.match(messages.at(-1)!.content, /不支持视觉/);
  assert.ok(messages.some(m => m.role === "tool" && m.content.includes("离线图样")));
});

test("自主活动与群聊发言分别通过自己的工具续轮接收图片", async t => {
  let now = new Date("2026-11-04T02:00:00.000Z");
  const model = new ScriptedChatModel([picture, done]);
  const f = createFixtureWithModel(model, { now: () => now });
  t.after(() => f.close());
  await bindImages(f);
  f.app.services.autonomy.scheduleWake(f.roleId, { wakeAt: "2026-11-04T03:00:00.000Z", intent: "查看离线图样" });
  now = new Date("2026-11-04T03:00:00.000Z");
  assert.ok(f.app.conversation.runDueAutonomy(f.roleId));
  await f.app.conversation.waitForIdle(f.roleId, 15_000);
  assert.ok(model.requests[1]!.messages.some(m => m.role === "user" && m.images?.length));

  const actor = new ScriptedChatModel([picture, done]);
  const room = createRoomFixture({ async *stream(request) {
    if (request.system.includes("你是群聊导演")) {
      yield { type: "text_delta", text: "{}" };
      yield { type: "completed", stopReason: "stop" };
    } else yield* actor.stream(request);
  } });
  t.after(() => room.close());
  await bindImages(room);
  const { rooms } = room.app.services;
  const { roomId } = rooms.create("图样", [room.roleId]);
  rooms.submit(roomId, randomUUID(), "帮我看看");
  for (let i = 0; i < 200 && actor.requests.length < 2; i++) await delay(25);
  assert.equal(actor.requests.length, 2);
  assert.ok(actor.requests[1]!.messages.some(m => m.role === "user" && m.images?.length));
});
