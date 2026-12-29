import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { PendingAction } from "../../src/application/role/admin-delegation.js";
import { createDiagnosticsTool } from "../../src/application/role/admin-diagnostics.js";
import { createMediaTool } from "../../src/application/role/admin-media.js";
import { SceneVisualLibrary } from "../../src/application/media/scene-visuals.js";
import type { ConversationToolContext } from "../../src/domain/conversation.js";
import { sceneImageSettingsSchema } from "../../src/domain/scene-image-settings.js";
import { createFixture, type Fixture } from "../fixtures/conversation-fixture.js";

function context({ app, roleId, windowId }: Fixture): ConversationToolContext {
  const { executionId } = app.roleAccess.withStore(roleId, ({ business }) =>
    business.createExecution({ roleId, windowId, triggerType: "tool_result" }));
  return { roleId, windowId, executionId, taskId: null, signal: new AbortController().signal };
}

test("主角色分组查询账本、动态、记忆与手机状态，保留缺报和翻页，剔除私下内容", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { roleId, windowId, app } = f;
  const ctx = context(f);
  const { resourceId } = app.services.resources.listBindings(roleId)[0]!;
  const startedAt = new Date().toISOString();
  const call = { roleId, resourceId, category: "dialogue", modelName: "D:\\PRIVATE\\offline", protocol: "openai-chat", occurredAt: startedAt } as const;
  app.services.tokenUsage.recordCall({ ...call, sourceCallId: "ok", status: "succeeded", usage: { inputTokens: 2, outputTokens: 3 } });
  app.services.tokenUsage.recordCall({ ...call, sourceCallId: "fail", modelName: "offline-2", status: "failed", usage: null,
    diagnostics: { failure: "HTTP_429", rateLimited: true } });
  const tool = createDiagnosticsTool({
    ...app.services,
    mobileStatus: () => ({ running: true, paired: true, roleCount: 1, roomCount: 0, liveEnabled: false,
      remoteRunning: false, awaitingApproval: false, deviceId: "PRIVATE", connectionUrl: "PRIVATE" }),
    conversation: { listFeedActions: (id, limit, offset) => {
      assert.deepEqual([id, limit, offset], [roleId, 2, 4]);
      return ["e1", "e2"].map(executionId => ({
        executionId, roleId, windowId, replyMessageId: null, status: "completed", startedAt, finishedAt: startedAt,
        actions: [{ kind: "diary", status: "completed", label: "PRIVATE", dailyText: "PRIVATE", occurredAt: startedAt }],
      }));
    } },
  });
  const usage = await tool.prepare({ action: "usage", group: "model", range: "all", limit: 1 }, ctx);
  assert.partialDeepStrictEqual(usage, { nextOffset: 1, items: [{ modelKey: null, modelName: "已隐藏" }],
    totals: { totalTokens: "5", missingUsageCount: "1",
    failedCallCount: "1", rateLimited: 1, failures: [{ code: "HTTP_429", count: 1 }] } });
  const feed = await tool.prepare({ action: "feed", roleId, offset: 4, limit: 1 }, ctx);
  assert.partialDeepStrictEqual(feed, { nextOffset: 5, items: [{ executionId: "e1", actions: [{ kind: "diary" }] }] });
  const mobile = await tool.prepare({ action: "mobile" }, ctx);
  assert.partialDeepStrictEqual(mobile, { paired: true, roleCount: 1 });
  assert.doesNotMatch(JSON.stringify([feed, mobile, usage]), /PRIVATE|baseUrl|\.invalid/);
  assert.partialDeepStrictEqual(await tool.prepare({ action: "memory", roleId }, ctx), { roleId, items: [], nextOffset: null });
  assert.partialDeepStrictEqual(await tool.prepare({ action: "feed", roleId, source: "autonomy" }, ctx), { items: [] });
  assert.throws(() => tool.prepare({ action: "mobile", pair: true }, ctx));
  assert.throws(() => tool.prepare({ action: "usage", limit: 11 }, ctx));
});

test("媒体目录和过场图任务只交付公开元数据，不允许替换试用连接", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { roleId, windowId, app } = f;
  const ctx = context(f);
  const tool = createMediaTool({
    ...app.services,
    visuals: new SceneVisualLibrary(app.services.modelDirectory, app.roleAccess),
    sceneImages: { getTask: (id, win, taskId) => ({
      taskId, roleId: id, windowId: win, messageId: "m1", executionId: ctx.executionId, trigger: "manual",
      layerMode: "background", startSegmentId: "s1", endSegmentId: "s2", status: "failed", attempt: 1, plan: null,
      errorCode: "IMAGE_PREVIEW_CANCELED", errorSummary: "PRIVATE", result: null, createdAt: "a", updatedAt: "b",
    }) },
  });
  const catalog = await tool.prepare({ action: "catalog", roleId }, ctx);
  assert.partialDeepStrictEqual(catalog, { roleId, voiceCount: 0, voices: [] });
  const task = await tool.prepare({ action: "scene_task", taskId: "t1", roleId }, ctx);
  assert.partialDeepStrictEqual(task, { roleId, windowId, taskId: "t1", status: "failed", errorCode: "IMAGE_PREVIEW_CANCELED" });
  assert.doesNotMatch(JSON.stringify([task, catalog]), /PRIVATE|relativePath|errorSummary/);
  assert.throws(() => tool.prepare({ action: "voice_preview", roleId, text: "试音", baseUrl: "PRIVATE" }, ctx));
  await assert.rejects(async () => tool.prepare({ action: "image_preview", roleId, prompt: "token=PRIVATE" }, ctx),
    { code: "MEDIA_PREVIEW_PRIVATE" });
  await assert.rejects(async () => tool.prepare({ action: "voice_preview", roleId, text: "试音" }, ctx), { code: "VOICE_SERVICE_REQUIRED" });
});

test("试听绑定已保存音色，确认后才调用并暂存 WAV，派发和交付分别复核", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { roleId, app } = f;
  const ctx = context(f);
  const { voice, voiceServices } = app.services;
  const { serviceId } = voiceServices.create({ name: "测试语音", config: { protocol: "nowadays-tts-v1", baseUrl: "http://localhost:9100" } });
  const save = (voiceId: string) => voice.saveVoice(roleId, { serviceId, voiceSource: { kind: "preset", voiceId } });
  save("a");
  let checks = 0, calls = 0;
  ctx.checkDispatch = () => { checks++; };
  const args = { action: "voice_preview", roleId, text: "一句\n试听" };
  voice.preview = async (id, input, signal) => {
    calls++;
    assert.equal(checks, 1);
    assert.equal(id, roleId);
    assert.deepEqual(input, { text: args.text });
    assert.equal(signal, ctx.signal);
    return { mediaType: "audio/wav", data: Buffer.from("RIFF-PRIVATE") };
  };
  const tool = createMediaTool({ ...app.services, visuals: new SceneVisualLibrary(app.services.modelDirectory, app.roleAccess) });
  const original = await tool.prepare(args, ctx);
  assert.ok(original instanceof PendingAction);
  assert.doesNotMatch(original.summary, /localhost|\n/);
  save("b");
  const latest = await tool.prepare(args, ctx);
  assert.ok(latest instanceof PendingAction);
  assert.notEqual(original.version, latest.version);
  assert.equal(calls, 0);
  const receipt = await latest.run(ctx);
  assert.equal(calls, 1);
  assert.equal(checks, 2);
  assert.partialDeepStrictEqual(receipt, { staged: true, fileName: "试听.wav" });
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE|relativePath/);
});

test("试画只暂存确认轮样图，取消时通知对应任务并阻止附件交付", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { roleId, app } = f;
  const ctx = context(f);
  const { imageServices, sceneImageSettings } = app.services;
  const { serviceId } = imageServices.create({ name: "测试生图", config: { protocol: "comfyui", baseUrl: "http://127.0.0.1:1" } });
  sceneImageSettings.save(roleId, sceneImageSettingsSchema.parse({ serviceId, modelType: "text2img", modelPath: "PRIVATE.safetensors" }));
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "white" } }).png().toBuffer();
  let limit = 0;
  const tool = createMediaTool({ ...app.services, visuals: { referencePolicy: () => ({ limit, worldbook: limit > 0 }) } });
  const args = { action: "image_preview", roleId, prompt: "雨后", layer: "background" };
  let calls = 0, cancelId: string | undefined;
  const abort = new AbortController();
  sceneImageSettings.previewState = (id, previewId, cancel) => {
    assert.equal(id, roleId);
    assert.equal(cancel, true);
    cancelId = previewId;
    return { stage: null };
  };
  sceneImageSettings.preview = async (id, input) => {
    calls++;
    assert.equal(id, roleId);
    assert.equal(input?.layer, "background");
    assert.equal(input?.prompt, "雨后");
    assert.ok(input?.previewId);
    if (calls === 2) {
      abort.abort();
      assert.equal(cancelId, input.previewId);
    }
    return { mediaType: "image/png", dataBase64: png.toString("base64"), width: 32, height: 32, byteSize: png.length, prompt: "PRIVATE" };
  };
  await assert.rejects(async () => tool.prepare({ ...args, outfitId: "1" }, ctx), { code: "IMAGE_BACKGROUND_OUTFIT" });
  const pending = await tool.prepare(args, ctx);
  assert.ok(pending instanceof PendingAction);
  assert.doesNotMatch(pending.summary, /PRIVATE|127\.0\.0/);
  limit = 1;
  const changed = tool.prepare(args, ctx);
  assert.ok(changed instanceof PendingAction);
  assert.notEqual(changed.version, pending.version);
  limit = 0;
  assert.equal(calls, 0);
  const receipt = await pending.run(ctx);
  assert.partialDeepStrictEqual(receipt, { staged: true, fileName: "试画.png", mediaType: "image/png" });
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE|dataBase64/);
  await assert.rejects(async () => pending.run({ ...ctx, signal: abort.signal }), { name: "AbortError" });
});
