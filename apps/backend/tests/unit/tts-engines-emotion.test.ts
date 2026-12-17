import { replaceRevisedEvidence } from "../../src/storage/memory/evidence.js";
import { BUSINESS_SCHEMA_VERSION } from "../../src/storage/core/schema.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import type { ModelEvent, ModelPort, ModelRequest } from "../../src/domain/model.js";
import type { VoiceCapabilities, VoiceEngineStatus } from "../../src/domain/voice.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { configFetch } from "../fixtures/config-write.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";
import {
  createFixture,
  createFixtureWithModel,
  deferred,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

function createWav(payload: Buffer = Buffer.alloc(16, 0x22)): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + payload.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(48_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(payload.length, 40);
  return Buffer.concat([header, payload]);
}

const WAV_AUDIO = createWav();

const BASE_CAPABILITIES: VoiceCapabilities = {
  referenceModes: [
    { id: "clone", label: "参考音频", requiresReferenceText: false },
  ],
  presetVoices: true,
  languages: ["zh", "en"],
  speed: { min: 0.5, max: 2.0 },
};

interface RecordedTtsCall {
  mode: string | null;
  text: string | null;
  voiceId: string | null;
  engine: string | null;
  emotion: string | null;
  language: string | null;
  speed: string | null;
}

async function startDualEngineFakeTts() {
  const calls: RecordedTtsCall[] = [];
  let healthPayload: Record<string, unknown> = {
    protocol: "nowadays-tts-v1",
    service: "Fake Dual Bridge",
    model: "CosyVoice3-0.5B",
    ready: true,
    capabilities: {
      ...BASE_CAPABILITIES,
      engines: {
        cosyvoice: { ready: true, active: true, onDemand: true },
        indextts: { ready: false, active: false, onDemand: true },
      },
      defaultEngine: "cosyvoice",
    },
  };
  let voices = [
    { id: "cosy:v1", label: "秧秧" },
    { id: "index:v1", label: "秧秧" },
    { id: "cosy:reference", label: "当前默认音色" },
    { id: "index:reference", label: "当前默认音色" },
  ];

  const server = http.createServer(async (req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(healthPayload));
      return;
    }
    if (req.method === "GET" && pathname === "/voices") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ voices }));
      return;
    }
    if (req.method === "POST" && pathname === "/tts") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks);
      const contentType = req.headers["content-type"] ?? "application/octet-stream";
      const form = await new Response(raw, {
        headers: { "content-type": contentType },
      }).formData();
      const field = (name: string): string | null => {
        const value = form.get(name);
        return typeof value === "string" ? value : null;
      };
      calls.push({
        mode: field("mode"),
        text: field("text"),
        voiceId: field("voice_id"),
        engine: field("engine"),
        emotion: field("emotion"),
        language: field("language"),
        speed: field("speed"),
      });
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(WAV_AUDIO);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    setHealth(next: Record<string, unknown>) {
      healthPayload = next;
    },
    setVoices(next: Array<{ id: string; label: string }>) {
      voices = next;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

function roleBase(fixture: Fixture, port: number): string {
  return `http://127.0.0.1:${port}/v1/roles/${fixture.roleId}`;
}

test("probe exposes engines and defaultEngine while keeping capabilities pure and validates ttsEngine", async () => {
  const fake = await startDualEngineFakeTts();
  const fixture = createFixture([]);
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const base = roleBase(fixture, port);

    const probed = await configFetch(`${base}/voice/probe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: fake.baseUrl }),
    });
    assert.equal(probed.status, 200);
    const probedBody = (await probed.json()) as {
      probe: {
        capabilities: Record<string, unknown>;
        engines?: Record<string, VoiceEngineStatus>;
        defaultEngine?: string;
      };
    };
    assert.deepEqual(probedBody.probe.capabilities, BASE_CAPABILITIES);
    assert.equal("engines" in probedBody.probe.capabilities, false);
    assert.deepEqual(probedBody.probe.engines, {
      cosyvoice: { ready: true, active: true, onDemand: true },
      indextts: { ready: false, active: false, onDemand: true },
    });
    assert.equal(probedBody.probe.defaultEngine, "cosyvoice");

    const invalidEngine = await configFetch(`${base}/voice`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: fake.baseUrl,
        protocol: "nowadays-tts-v1",
        ttsEngine: "unknown-engine",
        engines: probedBody.probe.engines,
        defaultEngine: "cosyvoice",
        voiceSource: { kind: "preset", voiceId: "cosy:v1" },
        capabilities: BASE_CAPABILITIES,
        language: "zh",
        speed: 1,
      }),
    });
    assert.equal(invalidEngine.status, 400);
    const invalidErr = (await invalidEngine.json()) as { error: { code: string } };
    assert.equal(invalidErr.error.code, "VOICE_ENGINE_UNSUPPORTED");

    const saved = await configFetch(`${base}/voice`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: fake.baseUrl,
        protocol: "nowadays-tts-v1",
        ttsEngine: "indextts",
        engines: probedBody.probe.engines,
        defaultEngine: "cosyvoice",
        voiceSource: { kind: "preset", voiceId: "index:v1" },
        capabilities: BASE_CAPABILITIES,
        language: "zh",
        speed: 1.1,
      }),
    });
    assert.equal(saved.status, 200);
    const savedBody = (await saved.json()) as {
      voice: {
        ttsEngine?: string | null;
        defaultEngine?: string | null;
        engines?: Record<string, VoiceEngineStatus> | null;
        capabilities: Record<string, unknown>;
      };
    };
    assert.equal(savedBody.voice.ttsEngine, "indextts");
    assert.equal(savedBody.voice.defaultEngine, "cosyvoice");
    assert.deepEqual(savedBody.voice.engines, probedBody.probe.engines);
    assert.deepEqual(savedBody.voice.capabilities, BASE_CAPABILITIES);

    const preview = await configFetch(`${base}/voice/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "试听情绪指令。",
        emotion: "温柔轻声哄人",
      }),
    });
    assert.equal(preview.status, 200);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]!.engine, "indextts");
    assert.equal(fake.calls[0]!.voiceId, "index:v1");
    assert.equal(fake.calls[0]!.emotion, "温柔轻声哄人");

    // 切换到无多引擎声明的服务时，旧 ttsEngine / engines / defaultEngine 被清空。
    const secondary = await startDualEngineFakeTts();
    try {
      secondary.setHealth({
        protocol: "nowadays-tts-v1",
        ready: true,
        capabilities: BASE_CAPABILITIES,
      });
      secondary.setVoices([{ id: "single-voice", label: "单一音色" }]);
      const switched = await configFetch(`${base}/voice`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          baseUrl: secondary.baseUrl,
          protocol: "nowadays-tts-v1",
          voiceSource: { kind: "preset", voiceId: "single-voice" },
          capabilities: BASE_CAPABILITIES,
          language: "zh",
          speed: 1,
        }),
      });
      assert.equal(switched.status, 200);
      const switchedBody = (await switched.json()) as {
        voice: {
          ttsEngine?: string | null;
          defaultEngine?: string | null;
          engines?: Record<string, VoiceEngineStatus> | null;
        };
      };
      assert.equal(switchedBody.voice.ttsEngine ?? null, null);
      assert.equal(switchedBody.voice.defaultEngine ?? null, null);
      assert.equal(switchedBody.voice.engines ?? null, null);
    } finally {
      await secondary.close();
    }
  } finally {
    await fixture.close();
    await fake.close();
  }
});

test("V18 database migrates to V19 while preserving voice config, messages and SSE cursors", async () => {
  const fake = await startDualEngineFakeTts();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-v18-v19-"));
  const config = parseBackendConfig(["--app-root", root, "--port", "0"]);
  const model = {
    requests: [] as ModelRequest[],
    calls: 0,
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      this.requests.push(request);
      this.calls += 1;
      if (this.calls === 1) {
        yield { type: "text_delta", text: "你好呀。\n（她挥挥手）" };
        yield { type: "completed", stopReason: "stop" };
        return;
      }
      const userMsg = request.messages[0];
      const parsed = JSON.parse(
        userMsg && userMsg.role === "user" ? userMsg.content : "{}",
      ) as { segments?: Array<{ segmentId: string }> };
      yield {
        type: "text_delta",
        text: JSON.stringify({
          segments: (parsed.segments ?? []).map((s) => ({
            segmentId: s.segmentId,
            voiceEmotion: "明亮",
          })),
        }),
      };
      yield { type: "completed", stopReason: "stop" };
    },
  };
  let app = createBackendApp(config, {
    typingMs: 1000,
    timeZone: "Asia/Shanghai",
    modelPortFactory: () => model,
    disableMemoryRuntime: true,
  });
  let roleId = "";
  let windowId = "";
  let messageId = "";
  try {
    const role = createLegacyRole(app, {
      displayName: "秧秧",
      definition: { text: "温柔细致的陪伴者。" },
      state: { mood: "平静" },
    });
    roleId = role.roleId;
    windowId = role.defaultWindowId;
    const res = app.services.resources.create({
      kind: "model",
      name: "离线对话模型",
      config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" },
    });
    app.services.resources.replaceBindings(roleId, [
      {
        capability: "chat_model",
        resourceId: res.resourceId,
        modelName: "offline-chat",
        enabled: true,
      },
    ]);
    app.services.activity.resume(roleId);

    const port = await listen(app.server, 0, "127.0.0.1");
    const saved = await configFetch(
      `http://127.0.0.1:${port}/v1/roles/${roleId}/voice`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          baseUrl: fake.baseUrl,
          protocol: "nowadays-tts-v1",
          ttsEngine: "cosyvoice",
          voiceSource: { kind: "preset", voiceId: "cosy:v1" },
          capabilities: BASE_CAPABILITIES,
          language: "zh",
          speed: 1,
        }),
      },
    );
    assert.equal(saved.status, 200);

    app.conversation.submitMessage(roleId, windowId, {
      content: "打个招呼",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await app.conversation.waitForIdle(roleId);
    const assistant = app.services.messages
      .list(roleId, windowId, 0, 50)
      .items.find((m) => m.sender === "assistant");
    assert.ok(assistant);
    messageId = assistant.messageId;
    await app.close();

    // 回退到 V18 表结构：清空新增列并降级 user_version。
    const paths = rolePaths(config.dataRoot, roleId);
    const db = new Database(paths.businessDatabasePath);
    try {
      db.exec("ALTER TABLE role_voice_settings DROP COLUMN service_id");
      db.exec("ALTER TABLE role_voice_settings DROP COLUMN tts_engine");
      db.exec("ALTER TABLE role_voice_settings DROP COLUMN engines_json");
      db.exec("ALTER TABLE role_voice_settings DROP COLUMN default_engine");
      db.exec("ALTER TABLE message_segments DROP COLUMN voice_emotion");
      db.exec("DROP TABLE web_reading_deliveries");
      db.exec("ALTER TABLE roles DROP COLUMN first_activation_pending");
      db.pragma("user_version = 18");
    } finally {
      db.close();
    }

    app = createBackendApp(config, {
      typingMs: 1000,
      timeZone: "Asia/Shanghai",
      modelPortFactory: () => model,
      disableMemoryRuntime: true,
    });
    const voice = app.services.voice.getVoice(roleId);
    assert.equal(voice.voice?.baseUrl, fake.baseUrl);
    assert.ok(voice.voice?.serviceId, "启动自动迁移应为旧角色生成并绑定全局语音服务");
    assert.equal(app.services.voiceServices.list().length, 1);
    assert.equal(voice.voice?.ttsEngine ?? null, null);
    const detail = app.services.messages.get(roleId, windowId, messageId);
    assert.ok(detail.segments.length >= 1);
    assert.equal(detail.segments[0]!.voiceEmotion ?? null, null);

    const storage = RoleStorage.openExisting(paths);
    try {
      assert.equal(storage.business.schemaVersion, BUSINESS_SCHEMA_VERSION);
    } finally {
      storage.close();
    }
  } finally {
    await app.close();
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("dialogue-first inline voiceEmotion runs without outfits, injects persona and history, omits narration, and synthesizes immediately", { timeout: 30_000 }, async () => {
  const fake = await startDualEngineFakeTts();
  const recordedRequests: ModelRequest[] = [];
  let callIndex = 0;

  const inlineModel: ModelPort = {
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      recordedRequests.push(request);
      callIndex += 1;
      // Turn 1：普通回复，不携带演出标记。
      if (callIndex === 1) {
        yield { type: "text_delta", text: "好呀，我刚才也在想这个！" };
        yield { type: "completed", stopReason: "stop" };
        return;
      }
      // Turn 2：DL-206 直接流内联情绪；旁白处也故意写 voice，验证服务端丢弃旁白情绪。
      if (callIndex === 2) {
        yield {
          type: "text_delta",
          text: "[[nd:voice=温柔轻声哄人]]哎呀，怎么这么辛苦。\n[[nd:voice=错误旁白情绪]]（她轻轻抱住你）\n[[nd:voice=温柔轻声哄人]]快坐下休息吧。",
        };
        yield { type: "completed", stopReason: "stop" };
        return;
      }
      throw new Error(`unexpected model call ${callIndex}`);
    },
  };

  const fixture = createFixtureWithModel(inlineModel);
  const sseAbort = new AbortController();
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const base = roleBase(fixture, port);

    // No outfits configured at all; only nowadays-tts-v1 preset voice enabled.
    const saved = await configFetch(`${base}/voice`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: fake.baseUrl,
        protocol: "nowadays-tts-v1",
        ttsEngine: "cosyvoice",
        engines: {
          cosyvoice: { ready: true, active: true, onDemand: true },
          indextts: { ready: false, active: false, onDemand: true },
        },
        defaultEngine: "cosyvoice",
        voiceSource: { kind: "preset", voiceId: "cosy:v1" },
        capabilities: BASE_CAPABILITIES,
        language: "zh",
        speed: 1,
      }),
    });
    assert.equal(saved.status, 200);

    // Turn 1: establishes preceding context；直接对话只发一次主回复调用。
    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "今晚要不要一起吃火锅？",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.equal(recordedRequests.length, 1);

    // Subscribe to SSE before turn 2
    const sseRes = await fetch(
      `${base}/windows/${fixture.windowId}/events?after=0&clientId=emotion-test`,
      { signal: sseAbort.signal },
    );
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);
    const reader = sseRes.body.getReader();

    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "其实我今天加班好累...",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    // 内联演出不再派生独立标注调用：两轮共两次主回复调用。
    assert.equal(recordedRequests.length, 2);

    const assistantTurn2 = fixture.app.services.messages
      .list(fixture.roleId, fixture.windowId, 0, 50)
      .items.filter((m) => m.sender === "assistant")
      .at(-1);
    assert.ok(assistantTurn2);
    const detail = fixture.app.services.messages.get(
      fixture.roleId,
      fixture.windowId,
      assistantTurn2.messageId,
    );
    const speechSeg0 = detail.segments.find((s) => s.ordinal === 0);
    const narrationSeg = detail.segments.find((s) => s.kind === "narration");
    const lastSpeechSeg = detail.segments.filter((s) => s.kind === "speech").at(-1);
    assert.ok(speechSeg0);
    assert.ok(narrationSeg);
    assert.ok(lastSpeechSeg);

    // 内联情绪已落库到台词句段，旁白情绪被丢弃。
    assert.equal(speechSeg0.voiceEmotion, "温柔轻声哄人");
    assert.equal(narrationSeg.voiceEmotion ?? null, null);
    assert.equal(lastSpeechSeg.voiceEmotion, "温柔轻声哄人");

    // 主回复提示词携带内联语音指引、人设和上下文历史。
    const turn2Req = recordedRequests[1]!;
    const serializedPrompt = `${turn2Req.system ?? ""}\n${turn2Req.turnContext ?? ""}\n${turn2Req.messages.map((m) => ("content" in m ? m.content : JSON.stringify(m))).join("\n")}`;
    assert.ok(serializedPrompt.includes("阿澄"), `missing persona in: ${serializedPrompt}`);
    assert.ok(serializedPrompt.includes("其实我今天加班好累"), `missing current turn in: ${serializedPrompt}`);
    assert.ok(serializedPrompt.includes("今晚要不要一起吃火锅"), `missing history in: ${serializedPrompt}`);
    assert.ok(serializedPrompt.includes("[[nd:voice="), `missing inline voice guidance in: ${serializedPrompt}`);
    // 引擎跟随自然语言语音指令：隐藏商品名，保留 4～16 字语气与神态指示措辞。
    assert.ok(serializedPrompt.includes("4～16 字"), `missing natural voice wording in: ${serializedPrompt}`);
    assert.ok(!serializedPrompt.includes("CosyVoice3"), `unexpected engine brand in: ${serializedPrompt}`);

    // Segment-0 语音立即合成：情绪已内联落库，无独立标注等待。
    assert.equal(fake.calls.length, 0);
    const startedAt = Date.now();
    const speechRes = await configFetch(
      `${base}/windows/${fixture.windowId}/segments/${speechSeg0.segmentId}/speech`,
      { method: "POST" },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.equal(speechRes.status, 200);
    assert.ok(elapsedMs < 1600, `speech waited for annotation: elapsedMs=${elapsedMs}`);

    // Verify TTS received inline voiceEmotion + routed engine!
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]!.engine, "cosyvoice");
    assert.equal(fake.calls[0]!.emotion, "温柔轻声哄人");
    // 仍无独立标注调用。
    assert.equal(recordedRequests.length, 2);

    // Verify stored segments omit voiceEmotion on narration
    const detailAfter = fixture.app.services.messages.get(
      fixture.roleId,
      fixture.windowId,
      assistantTurn2.messageId,
    );
    const storedSpeech0 = detailAfter.segments.find((s) => s.segmentId === speechSeg0.segmentId);
    const storedNarration = detailAfter.segments.find((s) => s.segmentId === narrationSeg.segmentId);
    assert.equal(storedSpeech0?.voiceEmotion, "温柔轻声哄人");
    assert.equal(storedNarration?.voiceEmotion ?? null, null);

    // Verify SSE stream carried the inline segments with voiceEmotion only on speech
    const decoder = new TextDecoder();
    let sseText = "";
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !sseText.includes("温柔轻声哄人")) {
      const { done, value } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    sseAbort.abort();
    await reader.cancel().catch(() => {});
    assert.ok(sseText.includes("message_segments"));
    assert.ok(sseText.includes("温柔轻声哄人"));
    assert.equal(sseText.includes("错误旁白情绪"), false);

    // 升级前的文档判据会把含动作与重音的整条正文作为单一 speech 保存。
    const legacy = "*她叉腰笑道：*“这可是**头号机密**哦！”";
    withStorage(fixture, (storage) => {
      const db = storage.business.db;
      db.prepare("UPDATE messages SET content = ? WHERE message_id = ?").run(legacy, assistantTurn2.messageId);
      // 直接构造旧版原话后同步换锚，否则 V63 会把不匹配的句段视为已撤回。
      replaceRevisedEvidence(db, fixture.roleId, "message", assistantTurn2.messageId, new Date().toISOString());
      db.prepare("DELETE FROM message_segments WHERE message_id = ? AND segment_id <> ?").run(assistantTurn2.messageId, speechSeg0.segmentId);
      db.prepare("UPDATE message_segments SET text = ?, start_offset = 0, end_offset = ? WHERE segment_id = ?")
        .run(legacy, legacy.length, speechSeg0.segmentId);
    });
    const legacySpeech = await configFetch(
      `${base}/windows/${fixture.windowId}/segments/${speechSeg0.segmentId}/speech`,
      { method: "POST" },
    );
    assert.equal(legacySpeech.status, 200);
    assert.equal(fake.calls.at(-1)?.text, "这可是头号机密哦！");
    for (const [mode, content, expected] of [
      ["chat", "*她把**旧书**合上。*", null],
      ["story", "她把**旧书**合上。“晚安。”", "晚安。"],
    ] as const) {
      withStorage(fixture, (storage) => {
        const db = storage.business.db;
        db.prepare("UPDATE messages SET content = ? WHERE message_id = ?").run(content, assistantTurn2.messageId);
        replaceRevisedEvidence(db, fixture.roleId, "message", assistantTurn2.messageId, new Date().toISOString());
        db.prepare("UPDATE message_segments SET text = ?, end_offset = ? WHERE segment_id = ?")
          .run(content, content.length, speechSeg0.segmentId);
        db.prepare("UPDATE executions SET dialogue_mode = ? WHERE execution_id = (SELECT execution_id FROM messages WHERE message_id = ?)")
          .run(mode, assistantTurn2.messageId);
      });
      const detail = fixture.app.services.messages.get(fixture.roleId, fixture.windowId, assistantTurn2.messageId);
      assert.equal(detail.segments[0]?.dialogueMode, mode);
      const previousCalls: number = fake.calls.length;
      const response = await configFetch(
        `${base}/windows/${fixture.windowId}/segments/${speechSeg0.segmentId}/speech`,
        { method: "POST" },
      );
      if (expected === null) {
        assert.equal(response.status, 400);
        assert.match(await response.text(), /VOICE_SEGMENT_NOT_SPEAKABLE/);
        assert.equal(fake.calls.length, previousCalls);
      } else {
        assert.equal(response.status, 200);
        assert.equal(fake.calls.at(-1)?.text, expected);
      }
    }
  } finally {
    sseAbort.abort();
    await fixture.close();
    await fake.close();
  }
});

test("Segment-0 speech respects bounded annotation timeout and degrades gracefully when a pending annotation hangs", { timeout: 30_000 }, async () => {
  const fake = await startDualEngineFakeTts();
  let callIndex = 0;
  const hangGate = deferred<void>();
  const annotationStarted = deferred<void>();
  let annotationMaterial = "";

  const slowModel: ModelPort = {
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      callIndex += 1;
      if (callIndex === 1) {
        yield { type: "text_delta", text: "这是一句不等待太久的台词。" };
        yield { type: "completed", stopReason: "stop" };
        return;
      }
      // 第二次调用是测试显式排队的句段标注：一直挂起，直到语音等待有界超时后再释放。
      annotationMaterial = JSON.stringify(request.messages);
      annotationStarted.resolve();
      await hangGate.promise;
    },
  };

  const fixture = createFixtureWithModel(slowModel);
  try {
    fixture.app.services.roles.updateDefinition(fixture.roleId, {
      definition: {
        text: "旧人设摘要：未来身份是密信接收人。",
        payload: {
          userCallName: "石榴",
          stageCardSet: {
            spec: "nowadays.stage-card-bundle/v1", name: "阿澄", defaultStageId: "current",
            stages: [
              { stageId: "current", order: 1, title: "看店", profile: "在看店。", phoneVoiceHint: "对{{user}}压低音量。" },
              { stageId: "future", order: 2, title: "密信接收人", profile: "未来身份是密信接收人。" },
            ],
          },
        },
      },
    });
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const base = roleBase(fixture, port);
    const saved = await configFetch(`${base}/voice`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: fake.baseUrl,
        protocol: "nowadays-tts-v1",
        ttsEngine: "indextts",
        engines: {
          cosyvoice: { ready: false, active: false, onDemand: true },
          indextts: { ready: true, active: true, onDemand: true },
        },
        defaultEngine: "cosyvoice",
        voiceSource: { kind: "preset", voiceId: "index:v1" },
        capabilities: BASE_CAPABILITIES,
        language: "zh",
        speed: 1,
      }),
    });
    assert.equal(saved.status, 200);

    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "你好",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const assistant = fixture.app.services.messages
      .list(fixture.roleId, fixture.windowId, 0, 50)
      .items.find((m) => m.sender === "assistant");
    assert.ok(assistant);
    const detail = fixture.app.services.messages.get(
      fixture.roleId,
      fixture.windowId,
      assistant.messageId,
    );
    const seg0 = detail.segments[0]!;
    // 内联路径下回复没有情绪标签，句段保持待标注；显式排队一次真实后台标注，
    // 覆盖首句合成对在途标注的有界等待与降级（而非依赖已废弃的自动标注调用）。
    assert.equal(seg0.voiceEmotion ?? null, null);
    assert.equal(seg0.annotatedAt ?? null, null);
    const executionId = withStorage(
      fixture,
      (storage) =>
        (
          storage.business.db
            .prepare(
              "SELECT execution_id AS id FROM executions WHERE window_id = ? ORDER BY rowid DESC LIMIT 1",
            )
            .get(fixture.windowId) as { id: string | null }
        ).id,
    );
    assert.ok(executionId);
    fixture.app.conversation.setWindowStage(fixture.roleId, fixture.windowId, { stageId: "future" });
    fixture.app.conversation.queueSegmentAnnotation({
      roleId: fixture.roleId,
      windowId: fixture.windowId,
      messageId: assistant.messageId,
      executionId,
    });
    await annotationStarted.promise;
    assert.match(annotationMaterial, /对石榴压低音量。/u);
    assert.doesNotMatch(annotationMaterial, /密信接收人/u);

    const startedAt = Date.now();
    const res = await configFetch(
      `${base}/windows/${fixture.windowId}/segments/${seg0.segmentId}/speech`,
      { method: "POST" },
    );
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.status, 200);
    assert.ok(elapsedMs >= 1600 && elapsedMs < 4000, `elapsedMs=${elapsedMs}`);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]!.engine, "indextts");
    assert.equal(fake.calls[0]!.emotion, null);
  } finally {
    hangGate.resolve();
    await fixture.close();
    await fake.close();
  }
});

test("global voice services support CRUD, probe, global write guard, role binding, and runtime status", { timeout: 30_000 }, async () => {
  const fake = await startDualEngineFakeTts();
  const secondary = await startDualEngineFakeTts();
  const capturedSystemPrompts: Array<string | null> = [];

  const model: ModelPort = {
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      capturedSystemPrompts.push(
        `${request.system ?? ""}\n${request.turnContext ?? ""}`,
      );
      // DL-206 直接对话：情绪随正文内联返回，不再有独立标注调用。
      yield {
        type: "text_delta",
        text: "[[nd:voice=柔和开心]]你好，这里已经切换好全局语音服务啦。",
      };
      yield { type: "completed", stopReason: "stop" };
    },
  };

  const fixture = createFixtureWithModel(model);
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const rootUrl = `http://127.0.0.1:${port}/v1`;
    const base = roleBase(fixture, port);

    // 1. 探测未保存语音服务草稿
    const probeDraft = await fetch(`${rootUrl}/voice-services/probe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        config: { protocol: "nowadays-tts-v1", baseUrl: fake.baseUrl },
      }),
    });
    assert.equal(probeDraft.status, 200);
    const probeBody = (await probeDraft.json()) as {
      probe: { defaultEngine?: string; engines?: Record<string, VoiceEngineStatus> };
      elapsedMs: number;
    };
    assert.equal(probeBody.probe.defaultEngine, "cosyvoice");

    // 旧 IndexTTS 协议拒绝探测
    const probeLegacy = await fetch(`${rootUrl}/voice-services/probe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        config: { protocol: "indextts", baseUrl: fake.baseUrl },
      }),
    });
    assert.equal(probeLegacy.status, 400);
    assert.equal(((await probeLegacy.json()) as { error: { code: string } }).error.code, "VOICE_PROBE_UNSUPPORTED");

    // 2. 创建全局语音服务
    const created = await fetch(`${rootUrl}/voice-services`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "本机 WSL 语音",
        config: {
          protocol: "nowadays-tts-v1",
          baseUrl: `${fake.baseUrl}/`,
          defaultEngine: "indextts",
        },
      }),
    });
    assert.equal(created.status, 201);
    const svc = ((await created.json()) as { service: { serviceId: string; config: { baseUrl: string; defaultEngine?: string }; enabled: boolean } }).service;
    assert.equal(svc.config.baseUrl, fake.baseUrl);
    assert.equal(svc.config.defaultEngine, "indextts");
    assert.equal(svc.enabled, true);

    const listed = await (await fetch(`${rootUrl}/voice-services`)).json() as { items: Array<{ serviceId: string }> };
    assert.equal(listed.items.length, 1);

    const probeSaved = await fetch(`${rootUrl}/voice-services/${svc.serviceId}/probe`, { method: "POST" });
    assert.equal(probeSaved.status, 200);

    // 3. 角色绑定该全局服务（不传 ttsEngine -> 跟随服务默认 indextts）
    const roleSaved = await configFetch(`${base}/voice`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        serviceId: svc.serviceId,
        engines: probeBody.probe.engines,
        voiceSource: { kind: "preset", voiceId: "cosy:v1" },
        capabilities: BASE_CAPABILITIES,
        language: "zh",
        speed: 1,
      }),
    });
    assert.equal(roleSaved.status, 200);
    const roleSavedBody = (await roleSaved.json()) as {
      voice: {
        serviceId?: string | null;
        service?: { serviceId: string; name: string; enabled: boolean } | null;
        ttsEngine?: string | null;
        defaultEngine?: string | null;
      };
    };
    assert.equal(roleSavedBody.voice.serviceId, svc.serviceId);
    assert.equal(roleSavedBody.voice.service?.name, "本机 WSL 语音");
    assert.equal(roleSavedBody.voice.ttsEngine, null);
    assert.equal(roleSavedBody.voice.defaultEngine, "indextts");

    // 角色发送消息 + 合成时动态继承全局 defaultEngine = indextts
    fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "测试全局默认引擎",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const msg1 = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, 0, 50).items.find((m) => m.sender === "assistant")!;
    const seg1 = fixture.app.services.messages.get(fixture.roleId, fixture.windowId, msg1.messageId).segments[0]!;
    const sp1 = await configFetch(`${base}/windows/${fixture.windowId}/segments/${seg1.segmentId}/speech`, { method: "POST" });
    assert.equal(sp1.status, 200);
    assert.equal(fake.calls.at(-1)!.engine, "indextts");
    // 内联情绪直接进入 TTS，主回复提示词带有内联语音指引（引擎跟随全局默认 indextts）。
    assert.equal(fake.calls.at(-1)!.emotion, "柔和开心");
    assert.ok((capturedSystemPrompts[0] ?? "").includes("[[nd:voice="));
    // 引擎跟随全局服务默认 indextts：隐藏商品名，保留 2～6 字情绪短语措辞。
    assert.ok((capturedSystemPrompts[0] ?? "").includes("2～6 字"), `missing indextts wording in: ${capturedSystemPrompts[0] ?? ""}`);
    assert.ok(!(capturedSystemPrompts[0] ?? "").includes("IndexTTS"), `unexpected engine brand in: ${capturedSystemPrompts[0] ?? ""}`);

    // 4. 停用全局语音服务只暂停依赖角色，响应回带本次暂停名单。
    const disabledPatch = await fetch(`${rootUrl}/voice-services/${svc.serviceId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disabledPatch.status, 200);
    const maintenance = (await disabledPatch.json()) as { maintenance: { pausedRoleIds: string[] } };
    assert.deepEqual(maintenance.maintenance.pausedRoleIds, [fixture.roleId]);
    fixture.app.services.activity.resume(fixture.roleId);

    const previewDisabled = await configFetch(`${base}/voice/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "停用后不应试听成功。" }),
    });
    assert.equal(previewDisabled.status, 409);
    assert.equal(((await previewDisabled.json()) as { error: { code: string } }).error.code, "VOICE_SERVICE_DISABLED");

    const speechDisabled = await configFetch(`${base}/windows/${fixture.windowId}/segments/${seg1.segmentId}/speech`, { method: "POST" });
    assert.equal(speechDisabled.status, 409);
    assert.equal(((await speechDisabled.json()) as { error: { code: string } }).error.code, "VOICE_SERVICE_DISABLED");

    const saveDisabled = await configFetch(`${base}/voice`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        serviceId: svc.serviceId,
        voiceSource: { kind: "preset", voiceId: "cosy:v1" },
        capabilities: BASE_CAPABILITIES,
        speed: 1.1,
      }),
    });
    assert.equal(saveDisabled.status, 200);
    const keptVoice = ((await saveDisabled.json()) as { voice: { serviceId: string; service: { enabled: boolean }; speed: number } }).voice;
    assert.equal(keptVoice.serviceId, svc.serviceId);
    assert.equal(keptVoice.service.enabled, false);
    assert.equal(keptVoice.speed, 1.1);

    // 重新启用并切全局 defaultEngine -> cosyvoice
    const reEnabled = await configFetch(`${rootUrl}/voice-services/${svc.serviceId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        config: { protocol: "nowadays-tts-v1", baseUrl: fake.baseUrl, defaultEngine: "cosyvoice" },
      }),
    });
    assert.equal(reEnabled.status, 200);
    const previewReenabled = await configFetch(`${base}/voice/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "切回默认 CosyVoice。" }),
    });
    assert.equal(previewReenabled.status, 200);
    assert.equal(fake.calls.at(-1)!.engine, "cosyvoice");

    // 5. 角色显式切到 indextts，随后传 ttsEngine: null 清空覆盖 -> 重新回到全局 defaultEngine (cosyvoice)
    assert.equal((await configFetch(`${base}/voice`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        serviceId: svc.serviceId,
        ttsEngine: "indextts",
        engines: probeBody.probe.engines,
        voiceSource: { kind: "preset", voiceId: "index:v1" },
        capabilities: BASE_CAPABILITIES,
      }),
    })).status, 200);
    assert.equal((await configFetch(`${base}/voice/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "角色显式覆盖 IndexTTS。" }),
    })).status, 200);
    assert.equal(fake.calls.at(-1)!.engine, "indextts");

    const clearedOverride = await configFetch(`${base}/voice`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        serviceId: svc.serviceId,
        ttsEngine: null,
        engines: probeBody.probe.engines,
        voiceSource: { kind: "preset", voiceId: "cosy:v1" },
        capabilities: BASE_CAPABILITIES,
      }),
    });
    assert.equal(clearedOverride.status, 200);
    assert.equal(((await clearedOverride.json()) as { voice: { ttsEngine: string | null } }).voice.ttsEngine, null);
    assert.equal((await configFetch(`${base}/voice/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "清除后继承全局默认。" }),
    })).status, 200);
    assert.equal(fake.calls.at(-1)!.engine, "cosyvoice");

    // 6. 删除全局语音服务：角色读视图返回 service: null，播放/保存返回 404 VOICE_SERVICE_NOT_FOUND
    fixture.app.services.activity.requestStop(fixture.roleId);
    const deletedRes = await configFetch(`${rootUrl}/voice-services/${svc.serviceId}`, { method: "DELETE" });
    assert.equal(deletedRes.status, 200);
    fixture.app.services.activity.resume(fixture.roleId);
    const readAfterDelete = await (await fetch(`${base}/voice`)).json() as { voice: { serviceId: string; service: unknown } };
    assert.equal(readAfterDelete.voice.serviceId, svc.serviceId);
    assert.equal(readAfterDelete.voice.service, null);

    const speechDeleted = await configFetch(`${base}/windows/${fixture.windowId}/segments/${seg1.segmentId}/speech`, { method: "POST" });
    assert.equal(speechDeleted.status, 404);
    assert.equal(((await speechDeleted.json()) as { error: { code: string } }).error.code, "VOICE_SERVICE_NOT_FOUND");

    // 切到第二台全局服务时，原 preset 被 serviceChanged 拦截要求重新选择音色
    const created2 = await fetch(`${rootUrl}/voice-services`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "第二台服务",
        config: { protocol: "nowadays-tts-v1", baseUrl: secondary.baseUrl },
      }),
    });
    const svc2 = ((await created2.json()) as { service: { serviceId: string } }).service;
    const switchMissingSource = await configFetch(`${base}/voice`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serviceId: svc2.serviceId, capabilities: BASE_CAPABILITIES }),
    });
    assert.equal(switchMissingSource.status, 400);
    assert.equal(((await switchMissingSource.json()) as { error: { code: string } }).error.code, "VOICE_SOURCE_REQUIRED");
  } finally {
    await fixture.close();
    await fake.close();
    await secondary.close();
  }
});
