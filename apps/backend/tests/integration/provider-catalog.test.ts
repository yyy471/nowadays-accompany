import { reasoningProfile } from "../../src/domain/reasoning.js";
import sharp from "sharp";
import { validateCloudImageSize } from "../../src/domain/cloud-image-size.js";
import { strict as assert } from "node:assert";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";
import { ModelBindingResolver } from "../../src/application/resources/model-binding-resolver.js";
import { CredentialResolver } from "../../src/application/resources/credential-resolver.js";
import { SecretStore } from "../../src/storage/core/secret-store.js";
import { SecretCipher } from "../../src/security/secret-cipher.js";
import { GOOGLE_VERTEX_EXPRESS_URL, MODEL_PROVIDERS, providerPath } from "../../src/domain/model-providers.js";
import { catalogCapabilities } from "../../src/domain/model-capabilities.js";
import { HttpModelAdapter, serializeModelRequest } from "../../src/model/protocols.js";
import { retryDelay } from "../../src/model/response-body.js";
import { generateCloudImage } from "../../src/model/cloud-media.js";
import { synthesizeSpeech, probeSpeech } from "../../src/tts/cloud-speech.js";
import { ComfyUiClient } from "../../src/scene/comfyui-client.js";

const local = "https://offline.invalid/v1";
const base = { protocol: "openai-chat" as const, baseUrl: local };
const frame = (data: unknown) => "data: " + JSON.stringify(data) + "\n\n";

function isolated(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-offline-"));
  const app = createBackendApp(parseBackendConfig(["--app-root", root, "--port", "0"]));
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const credentials = new CredentialResolver(root, new SecretStore(app.appStore.db, new SecretCipher(root)));
  const resolver = new ModelBindingResolver(app.appStore, app.roleAccess, credentials);
  return { app, root, resolver, credentials, ...app.services };
}

test("Vertex 同一文件换内容即失效，三个型号别名共享路由，已领取凭据保持不变", async t => {
  const { root, resources, modelServices, credentials, resolver } = isolated(t);
  const modelName = "gemini-offline", file = path.join(root, "key.txt");
  fs.writeFileSync(file, "offline-a");
  const config = { protocol: "google-gemini", baseUrl: GOOGLE_VERTEX_EXPRESS_URL, modelName, credentialRef: "file:key.txt" };
  const { resourceId } = resources.create({ kind: "model", name: "mock vertex", config });
  t.mock.method(globalThis, "fetch", async (url: string) => String(url).startsWith(config.baseUrl)
    ? Response.json({ error: { status: "NOT_FOUND", message: "projects/123/locations/us-central1/publishers/google/models/" + modelName } }, { status: 404 })
    : new Response(frame({ candidates: [{ content: { role: "model", parts: [{ text: "pong" }] }, finishReason: "STOP" }] })));
  const test = await modelServices.testForResource(resourceId, "models/" + modelName);
  assert.equal(test.vertexRegion, "global");
  assert.equal(test.vision, "unknown");
  for (const name of [modelName, "models/" + modelName, "publishers/google/models/" + modelName]) {
    assert.match(resolver.resolveDirector(resourceId, name).config.baseUrl, /projects\/123\/locations\/global/);
  }
  assert.equal(resources.getView(resourceId).lastTest?.stale, false);
  const held = resolver.resolveDirector(resourceId, modelName);
  fs.writeFileSync(file, "offline-b");
  assert.equal(credentials.boundValue(resourceId, held.config), "offline-a");
  assert.equal(resources.getView(resourceId).lastTest?.stale, true);
  assert.equal(resolver.resolveDirector(resourceId, modelName).config.baseUrl, config.baseUrl);
  assert.ok(!JSON.stringify(held).includes("offline-a"));
});

test("获取目录后按型号同步实际档位，换凭据、换型号不串用，只有字段白名单进入故事", async t => {
  const { resources, modelServices, modelDirectory, resolver } = isolated(t);
  const modelName = "offline-proxy";
  const config = { ...base, modelName };
  const { resourceId } = resources.create({ kind: "model", name: "chat", config, secret: "test-only" });
  let levels = ["none", "high", "unsupported"];
  const wires: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (String(url).endsWith("/models")) return Response.json({ data: [
      { id: modelName, capabilities: { reasoning: { supported_levels: levels } }, max_output_tokens: 3072 },
      { id: "gpt-5.4", capabilities: { reasoning: { supported: false, supported_levels: ["low"] } } },
      { id: "gpt-5", supported_reasoning_efforts: levels },
    ] });
    wires.push(JSON.parse(String(init.body)));
    return new Response(frame({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
  });
  await modelServices.listModelsForResource(resourceId);
  const view = () => modelDirectory.list().models.find(row => row.resourceId === resourceId)!;
  assert.deepEqual(reasoningProfile(view())?.levels, ["off", "high"]);
  assert.equal(view().maxOutputTokens, 3072);
  assert.doesNotMatch(JSON.stringify(view()), /test-only|baseUrl|credential|https?:/);
  const resolved = (id = modelName) => resolver.resolveDirector(resourceId, id).config;
  assert.deepEqual(resolved().declaredLevels, levels);
  assert.equal(resolved("other").declaredLevels, undefined);
  assert.equal(reasoningProfile({ ...resolved("gpt-5.4"), modelName: "gpt-5.4" }), undefined);
  for (const reasoningEffort of ["high", "low"] as const) {
    const adapter = new HttpModelAdapter(resolved(), "test-only");
    for await (const _event of adapter.stream({ modelName, system: "", messages: [{ role: "user", content: "ping" }],
      tools: [], sampling: { reasoningEffort } })) { /* 离线捕获完整请求 */ }
  }
  assert.deepEqual(wires.map(row => row.reasoning_effort), ["high", undefined]);
  assert.doesNotMatch(JSON.stringify(wires), /declaredLevels|unsupported/);
  const builtInLevels = () => reasoningProfile({ ...resolved("gpt-5"), modelName: "gpt-5" })?.levels;
  assert.deepEqual(builtInLevels(), ["off", "high"], "目录能扩充或缩减内置型号的档位");
  for (const unavailable of [[], ["unknown"]]) {
    levels = unavailable;
    await modelServices.listModelsForResource(resourceId);
    assert.equal(builtInLevels(), undefined, "空列表或只有未知值时不恢复内置档位");
  }
  levels = ["low", "medium"];
  await modelServices.listModelsForResource(resourceId);
  assert.deepEqual(reasoningProfile(view())?.levels, levels);
  resources.update(resourceId, { secret: "rotated" });
  assert.equal(reasoningProfile(view()), undefined);
  assert.equal(resolved().declaredLevels, undefined);
  assert.deepEqual(catalogCapabilities({ capabilities: { thinking: { supported: true,
    types: { adaptive: { supported: true }, disabled: { supported: true } } },
    effort: { supported: true, low: { supported: true }, high: { supported: true }, xhigh: { supported: false } } } }),
    { reasoning: true, levels: ["off", "low", "high"] });
});

test("按型号保留目录能力与容量上限，截断仅记录连通，切换型号不沿用旧结果", async t => {
  const { resources, modelServices, resolver } = isolated(t);
  const config = { ...base, provider: "openrouter" as const, modelName: "a", maxOutputTokens: 500 };
  t.mock.method(globalThis, "fetch", async (url: string) => String(url).endsWith("/models/user")
    ? Response.json({ data: [{ id: "a", context_length: 16384, top_provider: { max_completion_tokens: 800 },
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] }, supported_parameters: ["tools", "reasoning"] }] })
    : new Response(frame({ choices: [{ delta: {}, finish_reason: "length" }] }) + "data: [DONE]\n\n"));
  const list = await modelServices.listModels({ ...config, secret: "dummy" });
  assert.deepEqual(list.capabilities?.a, { contextWindowTokens: 16384, maxOutputTokens: 800,
    vision: true, tools: true, reasoning: true, text: true, embedding: false });
  const { resourceId } = resources.create({ kind: "model", name: "router", config, secret: "dummy" });
  const resolved = resolver.resolveDirector(resourceId, "a").config;
  assert.equal(resolved.contextWindowTokens, 16384);
  assert.equal(resolved.maxOutputTokens, 500);
  assert.equal(resolved.vision, undefined);
  const result = await modelServices.testForResource(resourceId, "a");
  assert.equal(result.replyComplete, false);
  assert.equal(result.vision, "unknown");
  assert.equal(resources.getView(resourceId).lastTest?.replyComplete, false);
  resources.update(resourceId, { config: { ...config, modelName: "b" } });
  assert.equal(resources.getView(resourceId).lastTest, null);
  resources.update(resourceId, { secret: "rotated" });
  assert.equal(resolver.resolveDirector(resourceId, "a").config.contextWindowTokens, undefined);
});

test("本机 Ollama 从详情识别能力，单项缺失保留名称，不跨代理路径探测", async t => {
  const config = { ...base, baseUrl: "http://127.0.0.1:11434/v1", provider: "ollama" as const };
  const adapter = new HttpModelAdapter(config, undefined);
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "chat" }, { id: "vector" }, { id: "other" }] });
    const { model } = JSON.parse(String(init.body));
    calls.push(String(url));
    if (model === "other") return new Response(null, { status: 404 });
    if (model === "vector") return Response.json({ capabilities: ["embedding"] });
    return Response.json({ capabilities: ["completion", "vision", "tools", "thinking"],
      model_info: { "general.architecture": "mock", "mock.context_length": 4096 } });
  });
  assert.deepEqual(await adapter.listModels(), ["chat", "vector", "other"]);
  assert.deepEqual(adapter.capabilities.get("chat"), { text: true, vision: true, tools: true, reasoning: true, embedding: false, contextWindowTokens: 4096 });
  assert.equal(adapter.capabilities.get("vector")?.embedding, true);
  assert.equal(adapter.capabilities.has("other"), false);
  await new HttpModelAdapter({ ...config, baseUrl: "http://localhost/gateway/v1" }, undefined).listModels();
  await new HttpModelAdapter({ ...config, baseUrl: local }, undefined).listModels();
  assert.deepEqual(calls, Array(3).fill("http://127.0.0.1:11434/api/show"));
  const localSwitch = catalogCapabilities({ thinking: { values: [true, false] } }, "ollama");
  assert.deepEqual(localSwitch.levels, ["off", "on"]);
  assert.deepEqual(catalogCapabilities({ thinking: { values: [false] } }, "ollama"), { reasoning: false });
  assert.deepEqual(catalogCapabilities({ thinking: { values: ["low", "high"] } }, "ollama").levels, ["low", "high"]);
  assert.deepEqual(catalogCapabilities({ effort: { supported_levels: ["low", "high", "max"] } }), { reasoning: true, levels: ["low", "high", "max"] });
});

test("目录翻页、重复游标保护和响应正文截止时间", async t => {
  const adapter = new HttpModelAdapter({ ...base, protocol: "anthropic-messages" }, "mock");
  const mock = t.mock.method(globalThis, "fetch", async (url: string) => {
    const cursor = new URL(url).searchParams.get("after_id");
    return Response.json({ data: [{ id: cursor ? "two" : "one" }], has_more: !cursor, last_id: "one" });
  });
  assert.deepEqual(await adapter.listModels(), ["one", "two"]);
  mock.mock.mockImplementation(async () => Response.json({ data: [], has_more: true, last_id: "dup" }));
  await assert.rejects(adapter.listModels(), { code: "MODEL_LIST_INCOMPATIBLE" });
  mock.mock.mockImplementation(async () => new Response(new ReadableStream()));
  const hold = setTimeout(() => {}, 600);
  try { await assert.rejects(new HttpModelAdapter(base, undefined, { listTimeoutMs: 35 }).listModels(), { code: "MODEL_REQUEST_TIMEOUT" }); }
  finally { clearTimeout(hold); }
});

test("官方端点参数与兼容网关隔离，厂商推理档位和用量开关区分", () => {
  const req = { modelName: "o3", system: "test", tools: [], messages: [], maxOutputTokens: 300 };
  const official = "https://api.openai.com/v1";
  const wire = (url: string, modelName = req.modelName) =>
    JSON.parse(serializeModelRequest("openai-chat", url, { ...req, modelName }));
  for (const modelName of ["o3", "gpt-4.1", "gpt-6-sol", "gpt-6.2-sol", "gpt-future-x"]) {
    assert.equal(wire(official, modelName).max_completion_tokens, 300);
    assert.equal(wire(official, modelName).max_tokens, undefined);
    assert.equal(wire(local, modelName).max_tokens, 300);
    assert.equal(wire(local, modelName).max_completion_tokens, undefined);
  }
  assert.equal(wire("https://api.openai.com:443/v1", "gpt-6-sol").max_completion_tokens, 300);
  assert.equal(wire("https://api.openai.com.example/v1", "gpt-6-sol").max_tokens, 300);
  assert.equal(JSON.parse(serializeModelRequest("openai-responses", official, req)).store, false);
  assert.equal(JSON.parse(serializeModelRequest("openai-chat", local, req, "zai")).stream_options, undefined);
  for (const reasoningEffort of ["low","medium","high"] as const) {
    const chat = { ...req, modelName: "deepseek-flash", sampling: { reasoningEffort } };
    assert.equal(JSON.parse(serializeModelRequest("openai-chat", local, chat, "deepseek")).reasoning_effort,
      reasoningEffort === "medium" ? undefined : reasoningEffort);
    assert.equal(JSON.parse(serializeModelRequest("openai-responses", local, { ...chat, modelName: "grok-4.7" }, "xai")).reasoning.effort, reasoningEffort);
  }
  assert.equal(retryDelay("13"), 13000);
  assert.equal(retryDelay("unparseable"), undefined);
  assert.equal(catalogCapabilities({ supportedGenerationMethods: ["embedContent"] }).embedding, true);
  assert.equal(catalogCapabilities({ capabilities: { image_input: { supported: false } } }).vision, false);
  for (const provider of ["bailian","ark","siliconflow","hunyuan","ollama"] as const) assert.equal(MODEL_PROVIDERS[provider].protocol, "openai-chat");
});

test("Go 向量测试与运行时使用同一路径，实际失败后展示降级状态", async t => {
  const { resources, memoryEmbeddingSettings: embedding } = isolated(t);
  const { baseUrl, protocol } = MODEL_PROVIDERS["opencode-go"];
  const { resourceId } = resources.create({ name: "Go", kind: "model", config: { provider: "opencode-go", baseUrl, protocol } });
  const input = { resourceId, modelName: "offline-vector" };
  embedding.update({ ...input, enabled: true });
  const paths: string[] = [];
  const mock = t.mock.method(globalThis, "fetch", async (url: string) => {
    paths.push(String(url)); return Response.json({ data: [{ index: 0, embedding: [1,2] }] });
  });
  await embedding.testConnection(input);
  const port = embedding.resolvePort()!;
  await port.embed(["text"]);
  assert.deepEqual(paths, Array(2).fill(baseUrl + "/openai/v1/embeddings"));
  assert.equal(providerPath("opencode-go","embeddings",local), "/embeddings");
  assert.equal(embedding.get().lastCheck, "verified");
  mock.mock.mockImplementation(async () => new Response("", { status: 503 }));
  await assert.rejects(port.embed(["offline"]));
  assert.equal(embedding.get().lastCheck, "degraded");
});

test("账本按调用去重，区分估算、实际费用、无回报和限流", t => {
  const { tokenUsage, resources } = isolated(t);
  const { resourceId } = resources.create({ name: "offline", kind: "model", config: { ...base,
    pricing: { model: "mock", currency: "CNY", input: 2, output: 4, cached: 1 } } });
  const call = { resourceId, roleId: null, sourceCallId: "price", modelName: "mock", protocol: base.protocol, category: "dialogue" as const,
    status: "succeeded" as const, occurredAt: new Date().toISOString(), usage: { inputTokens: 1000, cachedTokens: 500, outputTokens: 100 },
    diagnostics: { firstTextMs: 125, elapsedMs: 400, reasoningMs: 80 } };
  tokenUsage.recordCall(call);
  tokenUsage.recordCall(call);
  tokenUsage.recordCall({ ...call, sourceCallId: "reported", usage: { ...call.usage, costUsd: 0.02 } });
  tokenUsage.recordCall({ ...call, sourceCallId: "limited", status: "failed", usage: null, diagnostics: { failure: "HTTP_429", rateLimited: true } });
  const totals = tokenUsage.getSummary({ range: "all" }).totals;
  assert.equal(totals.cacheHitRate, 0.5);
  assert.deepEqual(totals.diagnostics, { firstTextMs: 125, elapsedMs: 400, reasoningMs: 80, estimates: 1,
    pricedCalls: 2, fees: { USD: 0.02, CNY: 0.0019 }, rateLimited: 1, failures: { HTTP_429: 1 } });
});

test("云端生图和预置语音只发指定参数、拒绝跳转和参考音频", async t => {
  const png = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: "blue" } }).png().toBuffer();
  const speech = { model: "gpt-4o-mini-tts", keyEnv: "NOWADAYS_TEST_SPEECH" };
  const previous = process.env[speech.keyEnv];
  process.env[speech.keyEnv] = "fake";
  t.after(() => { if (previous === undefined) delete process.env[speech.keyEnv]; else process.env[speech.keyEnv] = previous; });
  const mock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "manual");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fake");
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: speech.model }] });
    const body = JSON.parse(String(init.body));
    if (String(url).endsWith("/images/generations")) {
      assert.deepEqual(body, { model: "gpt-image-1", prompt: "test", n: 1, size: "1024x1024" });
      return Response.json({ data: [{ b64_json: png.toString("base64") }] });
    }
    assert.equal(String(url), local + "/audio/speech");
    assert.equal(body.response_format, "wav");
    assert.equal(body.voice, "alloy");
    const wav = Buffer.alloc(244);
    wav.write("RIFF"); wav.writeUInt32LE(236, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24);
    wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write("data", 36); wav.writeUInt32LE(200, 40);
    return new Response(wav, { headers: { "content-type": "audio/wav" } });
  });
  const signal = AbortSignal.timeout(2000);
  assert.equal((await probeSpeech(local, speech, signal)).ready, true);
  assert.deepEqual((await generateCloudImage(local, "fake", { model: "gpt-image-1", prompt: "test", width: 1024, height: 1024 }, signal)).data, png);
  const input = { text: "test", source: { kind: "preset" as const, voiceId: "alloy" }, language: null, speed: 1 };
  assert.equal((await synthesizeSpeech(local, speech, input, 500)).mediaType, "audio/wav");
  await assert.rejects(synthesizeSpeech(local, speech, { ...input, source: { kind: "reference", reference: { data: Buffer.alloc(2), fileName: "test", text: null, mode: "x", mediaType: "audio/wav" } } }, 500), { code: "VOICE_PRESET_REQUIRED" });
  mock.mock.mockImplementation(async () => new Response("", { status: 302 }));
  await assert.rejects(probeSpeech(local, speech, signal), { code: "CLOUD_MEDIA_FAILED" });
});

test("ComfyUI 仅按本次任务编号取消，旧版不发全局中断，完成缺图立即失败", async t => {
  const hits: unknown[] = [];
  let version = "0.45.0";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/system_stats")) return Response.json({ system: { comfyui_version: version } });
    if (path.endsWith("/prompt")) return Response.json({ prompt_id: "a" });
    if (path.endsWith("/history/a")) return Response.json({ a: { status: { completed: true }, outputs: { "2": { images: [{ filename: "ok.png" }] } } } });
    hits.push([path, JSON.parse(String(init.body))]);
    return Response.json({});
  });
  const client = new ComfyUiClient({ baseUrl: local });
  await client.cancel("a");
  version = "0.3.2";
  await client.cancel("b");
  assert.deepEqual(hits, [["/v1/queue", { delete: ["a"] }], ["/v1/interrupt", { prompt_id: "a" }], ["/v1/queue", { delete: ["b"] }]]);
  await assert.rejects(client.run({}, { outputNodeId: "9" }), /节点 9.*2/);
});

test("云端生图在发送前校验已知型号，拒绝未知、伪造和截断格式", async t => {
  let bytes: Buffer = Buffer.from("abc");
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ b64_json: bytes.toString("base64") }] }));
  const generate = (model = "custom") => generateCloudImage(local, undefined, { model, prompt: "test", width: 512, height: 512 }, AbortSignal.timeout(2000));
  for (const name of ["gpt-image-1", "gpt-image-1-mini", "gpt-image-1.5", "gpt-image-2", "dall-e-3"]) {
    await assert.rejects(generate(name), { code: "CLOUD_IMAGE_SIZE_INVALID" });
  }
  assert.equal(mock.mock.callCount(), 0);
  validateCloudImageSize("dall-e-2", 512, 512);
  validateCloudImageSize("dall-e-3", 1792, 1024);
  validateCloudImageSize("gpt-image-2", 1536, 864);
  validateCloudImageSize("gpt-image-1", 1536, 1024);
  for (const bad of ["616263", "ff00", "ffd8", "89504e470d0a1a0a", "524946460000000057454250"]) {
    bytes = Buffer.from(bad, "hex");
    await assert.rejects(generate(), { code: "IMAGE_GENERATION_FAILED" });
  }
  for (const format of ["jpeg", "webp", "png"] as const) {
    bytes = await sharp({ create: { width: 512, height: 512, channels: 3, background: "blue" } }).toFormat(format).toBuffer();
    const result = await generate();
    assert.equal(result.mediaType, "image/" + format);
    assert.equal(result.width, 512);
  }
});
