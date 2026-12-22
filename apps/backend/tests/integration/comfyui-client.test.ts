import { bindWorkflow, inspectWorkflow, workflowIssues } from "../../src/scene/workflow-library.js";
import { validateComfyWorkflow, type ComfyWorkflow } from "../../src/scene/comfyui-workflow.js";
import assert from "node:assert/strict";
import { configFetch } from "../fixtures/config-write.js";
import { randomUUID } from "node:crypto";
import http from "node:http";
import test from "node:test";
import sharp from "sharp";
import { listen } from "../../src/bootstrap/app.js";
import { ImageGenerationFailedError, ImageServiceUnavailableError } from "../../src/domain/errors.js";
import { sceneImageSettingsSchema } from "../../src/domain/scene-image-settings.js";
import type { ImageServiceProbe, WorkflowCheck } from "../../src/domain/image-service.js";
import type {
  SceneImageGeneratorPort,
  SceneImagePlanRecord,
  SceneImagePlannerInput,
  SceneImagePlannerPort,
  SceneImageTaskRecord,
} from "../../src/domain/scene-image.js";
import { FixedSceneImagePlanner } from "../../src/scene/fixed-planner.js";
import { FakeSceneImageGenerator } from "../../src/scene/fake-generator.js";
import { CHARACTER_PAINTING_STYLE, SCENE_PAINTING_STYLE } from "../../src/scene/comfyui-generator.js";
import { ComfyUiClient } from "../../src/scene/comfyui-client.js";
import {
  defaultComfyWorkflow,
  applyWorkflowParams,
  requiredNodeTypes,
} from "../../src/scene/comfyui-workflow.js";
import {
  createFixture,
  createFixtureWithModel,
  deferred,
  ScriptedChatModel,
  withStorage,
  type Deferred,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

const REPLY_CONTENT =
  "风从窗缝里钻进来，带着一点凉。\n（她把外套的领子拢了拢）\n那就早点回来。";

interface RecordedRequest {
  method: string;
  url: string;
  body: unknown;
  authorization: string | null;
}

interface FakeComfy {
  baseUrl: string;
  requests: RecordedRequest[];
  /** 提交过的工作流，按提交顺序。 */
  workflows: Record<string, unknown>[];
  missingNode: string | null;
  promptStatus: number;
  statsStatus: number;
  historyStatus: "success" | "error";
  viewStatus: number;
  historyPollsBeforeReady: number;
  /** 模拟卡住的 /history 请求，用于验证中止时的远端清理。 */
  historyDelayMs: number;
  /** 模拟不结束的 JSON / 图片响应，验证流式上限在完成前生效。 */
  objectInfoOverflow: boolean;
  objectInfoCompleted: boolean;
  viewOverflow: boolean;
  viewBytesSent: number;
  viewCompleted: boolean;
  close(): Promise<void>;
}

/**
 * 假 ComfyUI：只实现本适配器用到的五个公开接口。
 * 出图用 sharp 现造一张 64×64 PNG，保证解码校验也能通过。
 */
async function startFakeComfy(): Promise<FakeComfy> {
  const png = await sharp({
    create: {
      width: 64,
      height: 64,
      channels: 3,
      background: { r: 24, g: 48, b: 72 },
    },
  })
    .png()
    .toBuffer();
  const state: FakeComfy = {
    baseUrl: "",
    requests: [],
    workflows: [],
    missingNode: null,
    promptStatus: 200,
    statsStatus: 200,
    historyStatus: "success",
    viewStatus: 200,
    historyPollsBeforeReady: 1,
    historyDelayMs: 0,
    objectInfoOverflow: false,
    objectInfoCompleted: false,
    viewOverflow: false,
    viewBytesSent: 0,
    viewCompleted: false,
    close: async () => undefined,
  };
  let polls = 0;

  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const bytes = Buffer.concat(chunks);
    if (request.method === "POST" && request.url?.endsWith("/upload/image")) {
      const form = await new Response(new Uint8Array(bytes), { headers: { "content-type": String(request.headers["content-type"]) } }).formData();
      const file = form.get("image") as File;
      state.requests.push({ method: "POST", url: "/upload/image", body: Buffer.from(await file.arrayBuffer()), authorization: request.headers.authorization ?? null });
      respondJson(response, 200, { name: file.name, type: form.get("type"), subfolder: form.get("subfolder") });
      return;
    }
    const raw = bytes.toString("utf8");
    const body = raw.length === 0 ? null : (JSON.parse(raw) as unknown);
    state.requests.push({
      method: request.method ?? "",
      url: request.url ?? "",
      body,
      authorization: request.headers.authorization ?? null,
    });
    const rawUrl = request.url ?? "";
    const url = rawUrl.replace(/^\/custom(?=\/|$)/, "") || "/";

    if (url.startsWith("/userdata?")) {
      respondJson(response, 200, ["子目录/画面.json", "../secret.json", "bad%2Fname.json", "readme.txt"]);
      return;
    }
    if (url === "/userdata/" + encodeURIComponent("workflows/子目录/画面.json")) {
      respondJson(response, 200, defaultComfyWorkflow());
      return;
    }
    if (request.method === "GET" && url === "/system_stats") {
      if (state.statsStatus !== 200) {
        respondJson(response, state.statsStatus, { error: "unauthorized" });
        return;
      }
      respondJson(response, 200, {
        system: { comfyui_version: "0.3.60", python_version: "3.12" },
        devices: [{ name: "cuda:0 NVIDIA RTX 4090" }],
      });
      return;
    }
    if (request.method === "GET" && url === "/object_info") {
      if (state.objectInfoOverflow) {
        response.writeHead(200, { "content-type": "application/json" });
        streamOverflow(
          response,
          Buffer.alloc(64 * 1024, 0x20),
          20 * 1024 * 1024,
          () => undefined,
          () => {
            state.objectInfoCompleted = true;
          },
        );
        return;
      }
      const nodes: Record<string, unknown> = {
        FixtureSaveImage: { input: { required: { text: ["STRING"] }, optional: { images: ["IMAGE"] } }, output_node: true },
        LoadImage: { input: { required: { image: ["STRING"] } }, output: ["IMAGE"] },
        UNETLoader: {
          input: {
            required: {
              unet_name: [
                [
                  "moss_image_sft_int8_convrot.safetensors",
                  "moss-image-base.safetensors",
                ],
              ],
            },
          },
        },
        CLIPLoader: {
          input: {
            required: {
              clip_name: [["qwen3.5_9b_w4a8_gptq.safetensors"]],
              type: [["moss_image"]],
            },
          },
        },
        VAELoader: {
          input: { required: { vae_name: [["flux2-vae_small.safetensors"]] } },
        },
        CLIPTextEncode: { input: { required: { text: ["STRING"] } } },
        EmptyFlux2LatentImage: { input: { required: {} } },
        SpectrumMOSSImageManual: { input: { required: {} } },
        SkipLayerGuidanceDiTSimple: { input: { required: {} } },
        KSampler: { input: { required: {} } },
        VAEDecode: { input: { required: {} } },
        SaveImage: { input: { required: {} } },
        MOSSImageHFLoader: { input: { required: {} } },
        ModelSamplingSD3: { input: { required: {} } },
        CheckpointLoaderSimple: {
          input: { required: { ckpt_name: [["sd_xl_base_1.0.safetensors"]] } },
        },
        MOSSImageUNETLoader: {
          input: { required: { unet_name: [["moss-image-base.safetensors"]] } },
        },
      };
      if (state.missingNode !== null) {
        delete nodes[state.missingNode];
      }
      respondJson(response, 200, nodes);
      return;
    }
    if (request.method === "POST" && url === "/prompt") {
      if (state.promptStatus !== 200) {
        respondJson(response, state.promptStatus, {
          error: { type: "prompt_outputs_failed_validation" },
          node_errors: { "7": { errors: [{ message: "steps 必须为正整数" }] } },
        });
        return;
      }
      const workflow = (body as { prompt?: Record<string, unknown> } | null)?.prompt;
      if (workflow !== undefined) {
        state.workflows.push(workflow);
      }
      polls = 0;
      respondJson(response, 200, { prompt_id: "prompt-1", number: 1, node_errors: {} });
      return;
    }
    if (request.method === "GET" && url.startsWith("/history/")) {
      if (state.historyDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.historyDelayMs));
      }
      polls += 1;
      if (polls < state.historyPollsBeforeReady) {
        respondJson(response, 200, {});
        return;
      }
      if (state.historyStatus === "error") {
        respondJson(response, 200, {
          "prompt-1": {
            status: {
              status_str: "error",
              messages: [["execution_error", { exception_message: "CUDA out of memory" }]],
            },
            outputs: {},
          },
        });
        return;
      }
      respondJson(response, 200, {
        "prompt-1": {
          status: { status_str: "success", completed: true, messages: [] },
          outputs: {
            "11": { images: [{ filename: "out-1.png", subfolder: "", type: "output" }] },
          },
        },
      });
      return;
    }
    if (request.method === "GET" && url.startsWith("/view?")) {
      if (state.viewOverflow) {
        response.writeHead(200, { "content-type": "image/png" });
        streamOverflow(
          response,
          Buffer.alloc(64 * 1024, 0),
          40 * 1024 * 1024,
          (bytes) => {
            state.viewBytesSent = bytes;
          },
          () => {
            state.viewCompleted = true;
          },
        );
        return;
      }
      if (state.viewStatus !== 200) {
        response.writeHead(state.viewStatus, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      response.writeHead(200, { "content-type": "image/png" });
      response.end(png);
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  state.baseUrl = `http://127.0.0.1:${address.port}`;
  state.close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections?.();
    });
  return state;
}

function respondJson(
  response: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

/** 持续写出直到达到上限；客户端提前取消时停止，从而验证“完成前中止”。 */
function streamOverflow(
  response: http.ServerResponse,
  chunk: Buffer,
  limit: number,
  onSent: (bytes: number) => void,
  onComplete: () => void,
): void {
  let sent = 0;
  const writeMore = (): void => {
    if (response.destroyed || response.writableEnded) {
      return;
    }
    let flushed = true;
    while (flushed && sent < limit) {
      sent += chunk.byteLength;
      onSent(sent);
      flushed = response.write(chunk);
    }
    if (sent >= limit) {
      onComplete();
      response.end();
      return;
    }
    if (flushed) {
      setImmediate(writeMore);
    } else {
      response.once("drain", writeMore);
    }
  };
  writeMore();
}

interface ApiResponse {
  status: number;
  body: Record<string, unknown>;
}

async function api(
  base: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<ApiResponse> {
  const response = await configFetch(`${base}${route}`, {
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

interface Context {
  comfy: FakeComfy;
  fixture: Fixture;
  base: string;
  serviceId: string;
  close(): Promise<void>;
}

async function setup(
  options: Parameters<typeof createFixture>[1] = {},
  serviceOptions: { comfy?: FakeComfy; baseUrl?: string; secret?: string } = {},
): Promise<Context> {
  const comfy = serviceOptions.comfy ?? (await startFakeComfy());
  const fixture = createFixture(
    [[{ type: "text_delta", text: REPLY_CONTENT }, { type: "completed", stopReason: "stop" }]],
    { sceneImagePlanner: new FixedSceneImagePlanner(), ...options },
  );
  const port = await listen(fixture.app.server, 0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;
  const created = await api(base, "POST", "/v1/image-services", {
    name: "本机 ComfyUI",
    ...(serviceOptions.secret === undefined
      ? {}
      : { secret: serviceOptions.secret }),
    config: {
      protocol: "comfyui",
      baseUrl: serviceOptions.baseUrl ?? comfy.baseUrl,
    },
  });
  assert.equal(created.status, 201);
  const service = created.body.service as { serviceId: string };
  return {
    comfy,
    fixture,
    base,
    serviceId: service.serviceId,
    async close() {
      await fixture.close();
      await comfy.close();
    },
  };
}

function settingsBody(context: Context, overrides: Record<string, unknown> = {}) {
  return {
    serviceId: context.serviceId,
    modelType: "text2img",
    modelPath: "/models/MOSS-Image-Base",
    basePrompt: "银灰长发，琥珀色眼睛",
    negativePrompt: "模糊",
    outfitPrompts: { "outfit-1": "米色风衣" },
    width: 768,
    height: 1024,
    steps: 40,
    cfg: 3.5,
    sampler: "euler",
    scheduler: "sgm_uniform",
    seed: 7,
    workflow: null,
    outputNodeId: null,
    ...overrides,
  };
}

async function createTestOutfit(
  context: Context,
  name: string,
  roleId = context.fixture.roleId,
): Promise<string> {
  const outfit = await context.fixture.app.services.appearance.importOutfit(
    roleId,
    { name },
  );
  return outfit.outfitId;
}

test("outfit references are owned, replaceable and sent to the connected img2img node only", {timeout: 30_000}, async () => {
  const context = await setup();
  try {
    const role = context.fixture.roleId;
    const base = "/v1/roles/" + role + "/scene-image";
    const first = await createTestOutfit(context, "晴天");
    const second = await createTestOutfit(context, "雨天");
    const foreignRole = context.fixture.app.services.roles.createRole({ displayName: "另一个角色", definition: { text: "测试" } });
    const foreign = await createTestOutfit(context, "其他人的服饰", foreignRole.roleId);
    const picture = await sharp({create:{width:16,height:24,channels:3,background:"red"}}).png().toBuffer();
    const nextPicture = await sharp({create:{width:24,height:16,channels:3,background:"blue"}}).png().toBuffer();
    const endpoint = (outfit: string) => base + "/outfits/" + outfit + "/reference";
    async function upload(outfit: string, bytes: Buffer) {
      const form = new FormData(); form.append("image", new Blob([new Uint8Array(bytes)], {type:"image/png"}), "图.png");
      return configFetch(context.base + endpoint(outfit), { method: "PUT", body: form });
    }
    assert.equal((await upload(first, picture)).status, 200);
    assert.equal((await upload(foreign, nextPicture)).status, 404);
    assert.equal((await upload(first, Buffer.from("bad png"))).status, 400);
    assert.deepEqual(Buffer.from(await (await fetch(context.base + endpoint(first))).arrayBuffer()), picture);
    const invalid = await api(context.base, "PUT", base, settingsBody(context, {modelType:"img2img"}));
    assert.equal((invalid.body.error as {code: string}).code, "SCENE_REFERENCE_WORKFLOW_REQUIRED");
    const graph = defaultComfyWorkflow();
    graph["12"] = {class_type:"LoadImage", inputs:{ image:"stored.png" }};
    let invalidGraph = await api(context.base, "PUT", base, settingsBody(context, {modelType:"img2img", workflow:graph}));
    assert.equal(invalidGraph.status, 400, "unconnected LoadImage cannot satisfy the workflow");
    graph["13"] = {class_type:"VAEEncode",inputs:{pixels:["12",0],vae:["3",0]}};
    graph["9"]!.inputs.latent_image=["13",0];
    assert.equal((await api(context.base, "PUT", base, settingsBody(context, {modelType:"img2img", workflow:graph}))).status, 200);
    const missing = await api(context.base, "POST", base + "/preview", {outfitId:second});
    assert.equal((missing.body.error as {code:string}).code, "SCENE_REFERENCE_MISSING");
    assert.equal(context.comfy.workflows.length,0);
    await upload(first, nextPicture);
    const preview = await api(context.base, "POST", base + "/preview", {outfitId:first, prompt:"秋天"});
    assert.equal(preview.status,200, JSON.stringify(preview.body));
    assert.deepEqual(context.comfy.requests.filter(r=>r.url==="/upload/image").map(r=>r.body),[nextPicture]);
    const submitted = context.comfy.workflows.at(-1) as typeof graph;
    assert.match(String(submitted["12"]?.inputs.image), /^nowadays\/[a-f0-9]{64}\.png$/);
    assert.equal(submitted["6"], undefined);
    assert.deepEqual(submitted["9"]?.inputs.latent_image,["13",0]);
    assert.equal((await api(context.base,"DELETE",endpoint(first))).status,200);
    assert.equal((await fetch(context.base + endpoint(first))).status,404);
    assert.deepEqual((await api(context.base,"GET",base+"/references")).body.items,[]);
  } finally { await context.close(); }
});

test("img2img 保存校验多纯背景分支，生成纯背景按需隔离参考图或报缺", { timeout: 30_000 }, async () => {
  const context = await setup();
  try {
    const roleId = context.fixture.roleId;
    const base = "/v1/roles/" + roleId + "/scene-image";
    const multiBg = defaultComfyWorkflow();
    multiBg["12"] = { class_type: "LoadImage", inputs: { image: "stored.png" } };
    multiBg["13"] = { class_type: "VAEEncode", inputs: { pixels: ["12", 0], vae: ["3", 0] } };
    multiBg["9"]!.inputs.latent_image = ["13", 0];
    multiBg["20"] = { class_type: "EmptyFlux2LatentImage", inputs: { width: 512, height: 512, batch_size: 1 } };
    multiBg["21"] = { class_type: "KSampler", inputs: { model: ["8", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["20", 0], seed: 1, steps: 4, cfg: 2.5, sampler_name: "er_sde", scheduler: "simple", denoise: 1 } };
    multiBg["22"] = { class_type: "VAEDecode", inputs: { samples: ["21", 0], vae: ["3", 0] } };
    multiBg["23"] = { class_type: "SaveImage", inputs: { images: ["22", 0], filename_prefix: "bg-a" } };
    multiBg["24"] = { class_type: "SaveImage", inputs: { images: ["22", 0], filename_prefix: "bg-b" } };
    const duplicateBg = await api(context.base, "PUT", base, settingsBody(context, {
      modelType: "img2img",
      modelPath: "custom-flux.safetensors",
      workflow: multiBg,
      outputNodeId: "11",
    }));
    assert.equal(duplicateBg.status, 400);
    assert.equal((duplicateBg.body.error as { code: string }).code, "IMAGE_WORKFLOW_INVALID");

    const noBg = defaultComfyWorkflow();
    noBg["12"] = { class_type: "LoadImage", inputs: { image: "stored.png" } };
    noBg["13"] = { class_type: "VAEEncode", inputs: { pixels: ["12", 0], vae: ["3", 0] } };
    noBg["9"]!.inputs.latent_image = ["13", 0];
    assert.equal((await api(context.base, "PUT", base, settingsBody(context, {
      modelType: "img2img",
      modelPath: "custom-flux.safetensors",
      workflow: noBg,
      outputNodeId: "11",
    }))).status, 200);

    const replyId = await createReply(context);
    const missingBg = await api(
      context.base,
      "POST",
      `/v1/roles/${roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "bg-missing", layerMode: "background" },
    );
    assert.equal(missingBg.status, 201);
    const missingTaskId = (missingBg.body.task as SceneImageTaskRecord).taskId;
    await context.fixture.app.services.sceneImages.waitForIdle(roleId);
    const failedDetail = await api(
      context.base,
      "GET",
      `/v1/roles/${roleId}/windows/${context.fixture.windowId}/scene-images/${missingTaskId}`,
    );
    assert.equal((failedDetail.body.task as SceneImageTaskRecord).status, "failed");
    assert.equal((failedDetail.body.task as SceneImageTaskRecord).errorCode, "SCENE_BACKGROUND_WORKFLOW_REQUIRED");

    const singleBg = defaultComfyWorkflow();
    singleBg["12"] = { class_type: "LoadImage", inputs: { image: "stored.png" } };
    singleBg["13"] = { class_type: "VAEEncode", inputs: { pixels: ["12", 0], vae: ["3", 0] } };
    singleBg["9"]!.inputs.latent_image = ["13", 0];
    singleBg["23"] = { class_type: "SaveImage", inputs: { images: ["10", 0], filename_prefix: "full" } };
    singleBg["20"] = { class_type: "EmptyFlux2LatentImage", inputs: { width: 512, height: 512, batch_size: 1 } };
    singleBg["21"] = { class_type: "KSampler", inputs: { model: ["8", 0], positive: ["4", 0], negative: ["5", 0], latent_image: ["20", 0], seed: 1, steps: 4, cfg: 2.5, sampler_name: "er_sde", scheduler: "simple", denoise: 1 } };
    singleBg["22"] = { class_type: "VAEDecode", inputs: { samples: ["21", 0], vae: ["3", 0] } };
    singleBg["11"] = { class_type: "SaveImage", inputs: { images: ["22", 0], filename_prefix: "bg-only" } };
    assert.equal((await api(context.base, "PUT", base, settingsBody(context, {
      modelType: "img2img",
      modelPath: "custom-flux.safetensors",
      workflow: singleBg,
      outputNodeId: "23",
    }))).status, 200);

    const okBg = await api(
      context.base,
      "POST",
      `/v1/roles/${roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "bg-single", layerMode: "background" },
    );
    assert.equal(okBg.status, 201);
    const okTaskId = (okBg.body.task as SceneImageTaskRecord).taskId;
    await context.fixture.app.services.sceneImages.waitForIdle(roleId);
    const okDetail = await api(
      context.base,
      "GET",
      `/v1/roles/${roleId}/windows/${context.fixture.windowId}/scene-images/${okTaskId}`,
    );
    const okTask = okDetail.body.task as SceneImageTaskRecord;
    assert.equal(okTask.status, "succeeded");
    assert.equal(context.comfy.requests.filter(r => r.url === "/upload/image").length, 0);
    const submittedBg = context.comfy.workflows.at(-1) as Record<string, { inputs?: Record<string, unknown> }>;
    assert.equal(submittedBg["12"], undefined);
    assert.equal(submittedBg["23"], undefined);
    assert.ok(submittedBg["11"] && submittedBg["21"]);
    assert.equal(submittedBg["21"]?.inputs?.steps, 40);
  } finally { await context.close(); }
});

test("the built-in workflow is a MOSS-Image graph that can be patched by class type", () => {
  const workflow = defaultComfyWorkflow();
  assert.deepEqual(requiredNodeTypes(workflow), [
    "CLIPLoader",
    "CLIPTextEncode",
    "EmptyFlux2LatentImage",
    "KSampler",
    "SaveImage",
    "SkipLayerGuidanceDiTSimple",
    "SpectrumMOSSImageManual",
    "UNETLoader",
    "VAEDecode",
    "VAELoader",
  ]);
  const patched = applyWorkflowParams(workflow, {
    prompt: "场景",
    negativePrompt: "模糊",
    width: 768,
    height: 1024,
    steps: 25,
    cfg: 2.5,
    sampler: "er_sde",
    scheduler: "simple",
    seed: 11,
    modelPath: "moss_image_sft_int8_convrot.safetensors",
  });
  assert.equal(patched.outputNodeId, "11");
  assert.equal(
    patched.workflow["1"]?.inputs.unet_name,
    "moss_image_sft_int8_convrot.safetensors",
  );
  assert.equal(patched.workflow["4"]?.inputs.text, "场景");
  assert.equal(patched.workflow["5"]?.inputs.text, "模糊");
  assert.equal(patched.workflow["6"]?.inputs.width, 768);
  assert.equal(patched.workflow["6"]?.inputs.height, 1024);
  assert.equal(patched.workflow["9"]?.inputs.seed, 11);
  assert.equal(patched.workflow["9"]?.inputs.steps, 25);
  assert.equal(patched.workflow["9"]?.inputs.cfg, 2.5);
  assert.equal(patched.workflow["9"]?.inputs.sampler_name, "er_sde");
  assert.equal(patched.workflow["9"]?.inputs.scheduler, "simple");
  // 原模板不被改动，同一份配置可以重复使用。
  assert.equal(workflow["4"]?.inputs.text, "");
});

test("probing a comfyui service reports missing nodes and available models", { timeout: 30_000 }, async () => {
  const context = await setup();
  try {
    const ok = await api(
      context.base,
      "POST",
      `/v1/image-services/${context.serviceId}/probe`,
    );
    assert.equal(ok.status, 200);
    const probe = ok.body.probe as {
      workflowReady: boolean;
      missingNodes: string[];
      models: string[];
      comfyuiVersion: string | null;
    };
    assert.equal(probe.workflowReady, true);
    assert.deepEqual(probe.missingNodes, []);
    assert.equal(probe.comfyuiVersion, "0.3.60");
    assert.ok(probe.models.includes("moss-image-base.safetensors"));

    context.comfy.missingNode = "SpectrumMOSSImageManual";
    const missing = await api(
      context.base,
      "POST",
      `/v1/image-services/${context.serviceId}/probe`,
    );
    assert.equal(missing.status, 200);
    const broken = missing.body.probe as {
      workflowReady: boolean;
      missingNodes: string[];
    };
    assert.equal(broken.workflowReady, false);
    assert.deepEqual(broken.missingNodes, ["SpectrumMOSSImageManual"]);
  } finally {
    await context.close();
  }
});

test("scene image settings reject an unknown output node while retaining an existing disabled service", { timeout: 30_000 }, async () => {
  const context = await setup();
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    const unconfigured = await api(context.base, "POST", `${roleBase}/preview`, {});
    assert.equal(unconfigured.status, 409);
    assert.equal(
      (unconfigured.body.error as { code: string }).code,
      "SCENE_IMAGE_NOT_CONFIGURED",
    );

    const badNode = await api(context.base, "PUT", roleBase, {
      ...settingsBody(context),
      workflow: defaultComfyWorkflow(),
      outputNodeId: "42",
    });
    assert.equal(badNode.status, 400);
    assert.equal(
      (badNode.body.error as { code: string }).code,
      "IMAGE_WORKFLOW_INVALID",
    );

    const saved = await api(context.base, "PUT", roleBase, settingsBody(context));
    assert.equal(saved.status, 200);
    const view = saved.body as {
      configured: boolean;
      settings: { modelPath: string; width: number };
    };
    assert.equal(view.configured, true);
    assert.equal(view.settings.modelPath, "/models/MOSS-Image-Base");

    await api(context.base, "PATCH", `/v1/image-services/${context.serviceId}`, {
      enabled: false,
    });
    const disabled = await api(
      context.base,
      "PUT",
      roleBase,
      settingsBody(context, { modelPath: "/models/other" }),
    );
    assert.equal(disabled.status, 200);
    const kept = disabled.body as { configured: boolean; settings: { serviceId: string; modelPath: string } };
    assert.equal(kept.configured, false);
    assert.equal(kept.settings.serviceId, context.serviceId);
    assert.equal(kept.settings.modelPath, '/models/other');

    // 已保存的配置在服务停用后也不能继续出图。
    const preview = await api(context.base, "POST", `${roleBase}/preview`, {});
    assert.equal(preview.status, 409);
    assert.equal(
      (preview.body.error as { code: string }).code,
      "IMAGE_SERVICE_DISABLED",
    );
  } finally {
    await context.close();
  }
});

test("preview composes the anchor prompts and returns a decodable image", { timeout: 30_000 }, async () => {
  const context = await setup();
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    const outfitId = await createTestOutfit(context, "风衣");
    const saved = await api(
      context.base,
      "PUT",
      roleBase,
      settingsBody(context, { outfitPrompts: { [outfitId]: "米色风衣" } }),
    );
    assert.equal(saved.status, 200);

    const preview = await api(context.base, "POST", `${roleBase}/preview`, {
      prompt: "雨夜街头，远处有霓虹",
      outfitId,
    });
    assert.equal(preview.status, 200);
    const result = preview.body as {
      mediaType: string;
      width: number;
      height: number;
      dataBase64: string;
      prompt: string;
    };
    assert.equal(result.mediaType, "image/png");
    assert.equal(result.width, 64);
    assert.equal(result.height, 64);
    assert.equal(
      result.prompt,
      [SCENE_PAINTING_STYLE, "银灰长发，琥珀色眼睛。" + CHARACTER_PAINTING_STYLE, "米色风衣", "雨夜街头，远处有霓虹"].join("\n"),
    );
    const data = Buffer.from(result.dataBase64, "base64");
    assert.ok(data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));

    const submitted = context.comfy.workflows.at(-1) as Record<
      string,
      { inputs: Record<string, unknown> }
    >;
    assert.equal(submitted["1"]?.inputs.unet_name, "/models/MOSS-Image-Base");
    assert.equal(submitted["4"]?.inputs.text, result.prompt);
    assert.equal(submitted["5"]?.inputs.text, "模糊");
    assert.equal(submitted["6"]?.inputs.width, 768);
    assert.equal(submitted["9"]?.inputs.seed, 7);
    assert.equal(submitted["9"]?.inputs.steps, 40);
    assert.equal(submitted["9"]?.inputs.cfg, 3.5);
  } finally {
    await context.close();
  }
});

test("comfyui failures map to stable error codes", { timeout: 40_000 }, async () => {
  const context = await setup();
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    await api(context.base, "PUT", roleBase, settingsBody(context));

    context.comfy.promptStatus = 400;
    const invalid = await api(context.base, "POST", `${roleBase}/preview`, {});
    assert.equal(invalid.status, 400);
    assert.equal(
      (invalid.body.error as { code: string }).code,
      "IMAGE_WORKFLOW_INVALID",
    );

    context.comfy.promptStatus = 200;
    context.comfy.historyStatus = "error";
    const failed = await api(context.base, "POST", `${roleBase}/preview`, {});
    assert.equal(failed.status, 502);
    assert.equal(
      (failed.body.error as { code: string }).code,
      "IMAGE_GENERATION_FAILED",
    );

    context.comfy.statsStatus = 401;
    const unauthorized = await api(
      context.base,
      "POST",
      `/v1/image-services/${context.serviceId}/probe`,
    );
    assert.equal(unauthorized.status, 401);
    assert.equal(
      (unauthorized.body.error as { code: string }).code,
      "IMAGE_SERVICE_AUTH_FAILED",
    );
  } finally {
    await context.close();
  }
});

test("a scene image task uses the configured comfyui service", { timeout: 60_000 }, async () => {
  const context = await setup();
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    await api(context.base, "PUT", roleBase, settingsBody(context));

    context.fixture.app.conversation.submitMessage(
      context.fixture.roleId,
      context.fixture.windowId,
      { content: "今天做什么？", submissionId: randomUUID(), sourcePlatform: "nowadays" },
    );
    await context.fixture.app.conversation.waitForIdle(context.fixture.roleId);

    const messages = context.fixture.app.services.messages.list(
      context.fixture.roleId,
      context.fixture.windowId,
      null,
      50,
    );
    const reply = messages.items.find((message) => message.sender === "assistant");
    assert.ok(reply, "脚本化回复应已落库");

    const created = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${reply.messageId}/scene-images`,
      { idempotencyKey: "comfy-1" },
    );
    assert.equal(created.status, 201);
    const task = created.body.task as SceneImageTaskRecord;
    await context.fixture.app.services.sceneImages.waitForIdle(
      context.fixture.roleId,
    );
    const detail = await api(
      context.base,
      "GET",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/scene-images/${task.taskId}`,
    );
    assert.equal(detail.status, 200);
    const finished = detail.body.task as SceneImageTaskRecord;
    assert.equal(finished.status, "succeeded");
    assert.ok(finished.result !== null);
    assert.equal(finished.result.width, 64);

    const image = await configFetch(
      `${context.base}/v1/roles/${context.fixture.roleId}/scene-images/assets/${finished.result.assetId}`,
    );
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.ok((await image.arrayBuffer()).byteLength > 0);
  } finally {
    await context.close();
  }
});

class GatedScenePlanner implements SceneImagePlannerPort {
  readonly started: Deferred<void> = deferred<void>();
  readonly release: Deferred<void> = deferred<void>();
  private readonly fixed = new FixedSceneImagePlanner();

  async plan(
    input: SceneImagePlannerInput,
  ): Promise<SceneImagePlanRecord> {
    this.started.resolve();
    await this.release.promise;
    return this.fixed.plan(input);
  }
}

async function waitUntil(
  check: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) {
      throw new Error("WAIT_TIMEOUT");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function createReply(context: Context): Promise<string> {
  context.fixture.app.conversation.submitMessage(
    context.fixture.roleId,
    context.fixture.windowId,
    {
      content: "今天做什么？",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    },
  );
  await context.fixture.app.conversation.waitForIdle(context.fixture.roleId);
  const messages = context.fixture.app.services.messages.list(
    context.fixture.roleId,
    context.fixture.windowId,
    null,
    50,
  );
  const reply = messages.items.find((message) => message.sender === "assistant");
  assert.ok(reply, "脚本化回复应已落库");
  return reply.messageId;
}

test("a text-to-image background keeps the painting style and omits character details", { timeout: 60_000 }, async () => {
  const context = await setup();
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    await api(context.base, "PUT", roleBase, settingsBody(context));
    const replyId = await createReply(context);

    const created = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "background-1", layerMode: "background" },
    );
    assert.equal(created.status, 201);
    const task = created.body.task as SceneImageTaskRecord;
    await context.fixture.app.services.sceneImages.waitForIdle(
      context.fixture.roleId,
    );
    const detail = await api(
      context.base,
      "GET",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/scene-images/${task.taskId}`,
    );
    assert.equal((detail.body.task as SceneImageTaskRecord).status, "succeeded");

    const submitted = context.comfy.workflows.at(-1) as Record<
      string,
      { inputs: Record<string, unknown> }
    >;
    const prompt = String(submitted["4"]?.inputs.text ?? "");
    assert.equal(prompt, SCENE_PAINTING_STYLE + "\n用户第一人称视角（POV），与对话氛围相符的环境背景，不出现人物。");
    assert.ok(!prompt.includes("银灰长发"));
    assert.ok(!prompt.includes("米色风衣"));
  } finally {
    await context.close();
  }
});

test("文生图按出镜人替换外貌和服饰，历史重画与另一窗口各读自己的时间线", async t => {
  const comfy = await startFakeComfy();
  t.after(() => comfy.close());
  const cast = [
    { name: "阿澄", appearance: "琥珀色虹膜带细密放射纹，高马尾由深棕过渡到铜色", clothing: "红色亚光雨衣，袖口有白色铃兰刺绣" },
    { name: "同行者", appearance: "黑色短发", clothing: "蓝外套" },
  ];
  const scene = "热气球驶过雨后麦田，近处是吊篮藤条，远处的村庄笼着薄雾。";
  const characterActions = [
    { name: "阿澄", position: "坐在吊篮左侧", action: "右手举过肩膀，左手握住吊篮边缘", expression: "微笑", gaze: "望向远处村庄" },
    { name: "同行者", position: "坐在吊篮右侧", action: "左手抬起挥手" },
  ];
  const composition = "竖幅双人中景，脸和双手最清楚，村庄细节保留、对比度略低。";
  const lighting = "左侧薄云透过的暖光照亮发梢和袖口刺绣，篮内保留柔和阴影。";
  const previousScenes: unknown[] = [];
  const fixture = createFixtureWithModel({
    async *stream(request) {
      let text = "我把头发扎起来，穿上红雨衣，和短发朋友举手欢呼。";
      if (request.system.includes("过场图规划器")) {
        const data = JSON.parse(request.messages[0]!.content);
        assert.equal(data.textAnchors.appearance, "橘色披发，旧厚涂画风");
        assert.deepEqual(data.canvas, { width: 768, height: 1024 });
        previousScenes.push(data.textAnchors.previousScene?.cast ?? null);
        text = JSON.stringify({ scene, characterActions, composition, lighting, cast,
          layerMode: "full_scene", startSegmentId: data.segments[0].segmentId, endSegmentId: data.segments.at(-1).segmentId });
      }
      yield { type: "text_delta", text };
      yield { type: "completed", stopReason: "stop" };
    },
  });
  t.after(() => fixture.close());
  const { app, roleId, windowId } = fixture;
  const service = app.services.imageServices.create({ name: "文生图测试", config: { protocol: "comfyui", baseUrl: comfy.baseUrl } });
  app.services.sceneImageSettings.save(roleId, sceneImageSettingsSchema.parse({
    modelType: "text2img", modelPath: "moss", serviceId: service.serviceId, basePrompt: "橘色披发，旧厚涂画风", width: 768, height: 1024,
  }));
  async function addReply(window: string) {
    app.conversation.submitMessage(roleId, window, { content: "出发吧", sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForIdle(roleId);
    return app.services.messages.list(roleId, window, null, 100).items.filter(m => m.sender === "assistant").at(-1)!.messageId;
  }
  async function draw(window: string, message: string) {
    const { task } = app.services.sceneImages.requestManual(roleId, window, message, { layerMode: "full_scene", idempotencyKey: randomUUID() });
    await app.services.sceneImages.waitForIdle(roleId);
    const saved = app.services.sceneImages.getTask(roleId, window, task.taskId);
    assert.equal(saved.status, "succeeded", saved.errorSummary ?? undefined);
    assert.deepEqual(saved.plan?.cast, cast);
  }
  const first = await addReply(windowId);
  await draw(windowId, first);
  const submitted = comfy.workflows.at(-1) as Record<string, { inputs: { text: string } }>;
  const prompt = submitted["4"]!.inputs.text;
  // 八节模板：画风段在前，逐人使用规划后的可见穿着，
  // 其余出镜者服饰单独列出，场景/动作/构图/光照各自成节。
  assert.equal(prompt.split("\n\n")[0]!.startsWith(SCENE_PAINTING_STYLE), true);
  assert.equal(prompt.includes(cast[0]!.appearance), true);
  assert.equal(prompt.includes(`【服装设计】阿澄：${cast[0]!.clothing}；同行者：蓝外套`), true);
  assert.equal(prompt.includes(`【背景场景】${scene}`), true);
  assert.equal(prompt.includes("阿澄：坐在吊篮左侧，右手举过肩膀，左手握住吊篮边缘；微笑，望向远处村庄"), true);
  assert.equal(prompt.includes("同行者：坐在吊篮右侧，左手抬起挥手"), true);
  assert.equal(prompt.includes(composition), true);
  assert.equal(prompt.includes("左侧薄云透过的暖光照亮发梢和袖口刺绣"), true);
  assert.equal(prompt.includes("【构图要求】768×1024 竖版构图"), true);
  await draw(windowId, await addReply(windowId));
  await draw(windowId, first);
  const other = app.services.roles.createWindow(roleId, { kind: "custom", source: "nowadays" });
  await draw(other.windowId, await addReply(other.windowId));
  assert.deepEqual(previousScenes, [null, cast, null, null]);
});

test("scene image settings stay editable while the credential reference is missing", { timeout: 40_000 }, async () => {
  const envName = "NOWADAYS_SCENE_IMAGE_TEST_TOKEN";
  delete process.env[envName];
  const context = await setup();
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    await api(context.base, "PUT", roleBase, settingsBody(context));
    const patched = await api(
      context.base,
      "PATCH",
      `/v1/image-services/${context.serviceId}`,
      {
        config: {
          protocol: "comfyui",
          baseUrl: context.comfy.baseUrl,
          credentialRef: `env:${envName}`,
        },
      },
    );
    assert.equal(patched.status, 200);

    const read = await api(context.base, "GET", roleBase);
    assert.equal(read.status, 200);
    assert.equal(
      (read.body.settings as { modelPath: string }).modelPath,
      "/models/MOSS-Image-Base",
    );

    const updated = await api(
      context.base,
      "PUT",
      roleBase,
      settingsBody(context, { basePrompt: "缺失凭据时仍可编辑" }),
    );
    assert.equal(updated.status, 200);
    assert.equal(
      (updated.body.settings as { basePrompt: string }).basePrompt,
      "缺失凭据时仍可编辑",
    );

    for (const route of [`${roleBase}/probe`, `${roleBase}/preview`]) {
      const failed = await api(context.base, "POST", route, {});
      assert.equal(failed.status, 500);
      assert.equal(
        (failed.body.error as { code: string }).code,
        "MODEL_CREDENTIAL_UNAVAILABLE",
      );
    }

    process.env[envName] = "review-token";
    const restored = await api(context.base, "GET", roleBase);
    assert.equal(restored.status, 200);
    assert.equal(
      (restored.body.settings as { modelPath: string }).modelPath,
      "/models/MOSS-Image-Base",
    );
    const preview = await api(context.base, "POST", `${roleBase}/preview`, {});
    assert.equal(preview.status, 200);
  } finally {
    delete process.env[envName];
    await context.close();
  }
});

test("a task keeps the settings captured when it was accepted", { timeout: 60_000 }, async () => {
  const planner = new GatedScenePlanner();
  const context = await setup({ sceneImagePlanner: planner });
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    await api(
      context.base,
      "PUT",
      roleBase,
      settingsBody(context, {
        modelPath: "/models/accepted.safetensors",
        basePrompt: "接收时的锚点",
      }),
    );
    const replyId = await createReply(context);

    const created = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "pinned-1", layerMode: "full_scene" },
    );
    assert.equal(created.status, 201);
    const task = created.body.task as SceneImageTaskRecord;
    await planner.started.promise;

    const updated = await api(
      context.base,
      "PUT",
      roleBase,
      settingsBody(context, {
        modelPath: "/models/later.safetensors",
        basePrompt: "规划期间的新锚点",
      }),
    );
    assert.equal(updated.status, 200);

    planner.release.resolve();
    await context.fixture.app.services.sceneImages.waitForIdle(
      context.fixture.roleId,
    );
    const detail = await api(
      context.base,
      "GET",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/scene-images/${task.taskId}`,
    );
    assert.equal((detail.body.task as SceneImageTaskRecord).status, "succeeded");

    const submitted = context.comfy.workflows.at(-1) as Record<
      string,
      { inputs: Record<string, unknown> }
    >;
    assert.equal(
      submitted["1"]?.inputs.unet_name,
      "/models/accepted.safetensors",
    );
    const prompt = String(submitted["4"]?.inputs.text ?? "");
    assert.ok(prompt.includes("接收时的锚点"));
    assert.ok(!prompt.includes("规划期间的新锚点"));
  } finally {
    await context.close();
  }
});

test("disabling a service waits for a previously accepted image task", { timeout: 60_000 }, async () => {
  const planner = new GatedScenePlanner();
  const context = await setup({ sceneImagePlanner: planner });
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    await api(context.base, "PUT", roleBase, settingsBody(context));
    const replyId = await createReply(context);

    const created = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "disabled-1", layerMode: "full_scene" },
    );
    assert.equal(created.status, 201);
    const task = created.body.task as SceneImageTaskRecord;
    await planner.started.promise;
    let committed = false;
    const disabled = api(context.base, "PATCH", `/v1/image-services/${context.serviceId}`, { enabled: false })
      .then(result => { committed = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(committed, false, "已接收任务未完成前不能停用服务");
    const route = `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`;
    const repeated = await api(context.base, "POST", route, { idempotencyKey: "disabled-1", layerMode: "background" });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.duplicate, true);
    assert.equal((repeated.body.task as SceneImageTaskRecord).taskId, task.taskId);
    assert.equal((repeated.body.task as SceneImageTaskRecord).layerMode, "full_scene");
    const blockedNew = await api(context.base, "POST", route, { idempotencyKey: "during-maintenance", layerMode: "full_scene" });
    assert.equal(blockedNew.status, 409);
    assert.equal((blockedNew.body.error as { code: string }).code, "MEDIA_SERVICE_MAINTENANCE");
    const inserted = withStorage(context.fixture, storage => storage.business.db.prepare("SELECT COUNT(*) AS n FROM scene_image_tasks WHERE idempotency_key = ?").get("during-maintenance") as { n: number });
    assert.equal(inserted.n, 0, "维护中拒绝新请求前不得创建任务");
    planner.release.resolve();
    await context.fixture.app.services.sceneImages.waitForIdle(context.fixture.roleId);
    assert.equal((await disabled).status, 200);
    const detail = await api(context.base, "GET", `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/scene-images/${task.taskId}`);
    const finished = detail.body.task as SceneImageTaskRecord;
    assert.equal(finished.status, "succeeded");
    assert.equal(context.comfy.workflows.length, 1);
  } finally {
    await context.close();
  }
});

test("media maintenance waits for a timed-out generator that ignores cancellation", { timeout: 30_000 }, async () => {
  const entered = deferred<void>();
  const finish = deferred<void>();
  let context: Context;
  const generator: SceneImageGeneratorPort = {
    lock(roleId) {
      const settings = context.fixture.app.services.sceneImageSettings.get(roleId).settings;
      assert.ok(settings);
      return { version: 1, settings, service: { protocol: "comfyui", baseUrl: context.comfy.baseUrl, timeoutMs: null } };
    },
    async generate() {
      entered.resolve();
      await finish.promise;
      throw new Error("controlled late completion");
    },
  };
  context = await setup({ sceneImageGenerator: generator, sceneImageGenerationTimeoutMs: 100 });
  try {
    await api(context.base, "PUT", `/v1/roles/${context.fixture.roleId}/scene-image`, settingsBody(context));
    const replyId = await createReply(context);
    const created = await api(context.base, "POST", `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`, { idempotencyKey: "timeout-claim", layerMode: "full_scene" });
    assert.equal(created.status, 201);
    await entered.promise;
    await context.fixture.app.services.sceneImages.waitForIdle(context.fixture.roleId);
    let committed = false;
    const update = api(context.base, "PATCH", `/v1/image-services/${context.serviceId}`, { enabled: false }).then(result => { committed = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(committed, false, "外层任务超时后，维护仍须等待实际生成调用");
    finish.resolve();
    assert.equal((await update).status, 200);
  } finally {
    finish.resolve();
    await context.close();
  }
});

test("aborting a poll cancels the queued prompt remotely", { timeout: 30_000 }, async () => {
  const comfy = await startFakeComfy();
  try {
    comfy.historyDelayMs = 400;
    const controller = new AbortController();
    const client = new ComfyUiClient({
      baseUrl: comfy.baseUrl,
      generationTimeoutMs: 30_000,
      pollIntervalMs: 10,
    });
    const result = client
      .run(defaultComfyWorkflow(), { signal: controller.signal })
      .then(
        () => null,
        (error: unknown) => error,
      );
    await waitUntil(() =>
      comfy.requests.some((request) => request.url.startsWith("/history/")),
    );
    controller.abort();
    const error = await result;
    assert.ok(error instanceof ImageGenerationFailedError);
    const cancel = comfy.requests.find(
      (request) => request.method === "POST" && request.url === "/queue",
    );
    assert.ok(cancel, "中止后应尝试清理远端任务");
    assert.deepEqual(cancel.body, { delete: ["prompt-1"] });
  } finally {
    await comfy.close();
  }
});

test("a configured service timeout ends the task and clears the remote prompt", { timeout: 40_000 }, async () => {
  const context = await setup();
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    const patched = await api(
      context.base,
      "PATCH",
      `/v1/image-services/${context.serviceId}`,
      {
        config: {
          protocol: "comfyui",
          baseUrl: context.comfy.baseUrl,
          timeoutMs: 5_000,
        },
      },
    );
    assert.equal(patched.status, 200);
    await api(context.base, "PUT", roleBase, settingsBody(context));
    const replyId = await createReply(context);
    context.comfy.historyDelayMs = 5_500;

    const startedAt = Date.now();
    const created = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "timeout-1", layerMode: "background" },
    );
    assert.equal(created.status, 201);
    const task = created.body.task as SceneImageTaskRecord;
    await context.fixture.app.services.sceneImages.waitForIdle(
      context.fixture.roleId,
      20_000,
    );
    assert.ok(Date.now() - startedAt >= 4_500, "外层超时应采用服务配置的 5 秒");

    const detail = await api(
      context.base,
      "GET",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/scene-images/${task.taskId}`,
    );
    const finished = detail.body.task as SceneImageTaskRecord;
    assert.equal(finished.status, "failed");
    assert.equal(finished.errorCode, "SCENE_IMAGE_GENERATION_TIMEOUT");
    await waitUntil(() =>
      context.comfy.requests.some(
        (request) => request.method === "POST" && request.url === "/queue",
      ),
    );
  } finally {
    await context.close();
  }
});

test("a task accepted before configuration keeps the fallback generator", { timeout: 60_000 }, async () => {
  const planner = new GatedScenePlanner();
  // 正式路径未配置即 409；这里显式注入占位生成器验证任务接收时的快照语义。
  const context = await setup({
    sceneImagePlanner: planner,
    sceneImageGenerator: new FakeSceneImageGenerator(),
  });
  try {
    const replyId = await createReply(context);
    const created = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "fallback-1", layerMode: "full_scene" },
    );
    assert.equal(created.status, 201);
    const task = created.body.task as SceneImageTaskRecord;
    await planner.started.promise;

    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    const saved = await api(context.base, "PUT", roleBase, settingsBody(context));
    assert.equal(saved.status, 200);

    planner.release.resolve();
    await context.fixture.app.services.sceneImages.waitForIdle(
      context.fixture.roleId,
    );
    const detail = await api(
      context.base,
      "GET",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/scene-images/${task.taskId}`,
    );
    assert.equal((detail.body.task as SceneImageTaskRecord).status, "succeeded");
    assert.equal(context.comfy.workflows.length, 0);
  } finally {
    await context.close();
  }
});

test("a pinned task does not send new-site credentials to the old address", { timeout: 60_000 }, async () => {
  const siteA = await startFakeComfy();
  const siteB = await startFakeComfy();
  const planner = new GatedScenePlanner();
  const context = await setup(
    { sceneImagePlanner: planner },
    { comfy: siteA, baseUrl: siteA.baseUrl, secret: "token-a" },
  );
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    await api(context.base, "PUT", roleBase, settingsBody(context));
    const replyId = await createReply(context);

    const created = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "cross-site-1", layerMode: "full_scene" },
    );
    assert.equal(created.status, 201);
    const task = created.body.task as SceneImageTaskRecord;
    await planner.started.promise;

    let committed = false;
    const moved = api(context.base, "PATCH", `/v1/image-services/${context.serviceId}`, {
      config: { protocol: "comfyui", baseUrl: siteB.baseUrl }, secret: "token-b",
    }).then(result => { committed = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(committed, false, "迁移连接必须等待已接收任务结算");
    planner.release.resolve();
    await context.fixture.app.services.sceneImages.waitForIdle(context.fixture.roleId);
    assert.equal((await moved).status, 200);
    const detail = await api(context.base, "GET", `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/scene-images/${task.taskId}`);
    assert.equal((detail.body.task as SceneImageTaskRecord).status, "succeeded");
    const oldPrompts = siteA.requests.filter(request => request.url === "/prompt");
    assert.equal(oldPrompts.length, 1);
    assert.equal(oldPrompts[0]?.authorization, "Bearer token-a");
    assert.equal(siteA.requests.some(request => request.authorization === "Bearer token-b"), false);
    assert.equal(siteB.requests.length, 0);
    if (context.fixture.app.services.activity.view(context.fixture.roleId).state === "stopped") context.fixture.app.services.activity.resume(context.fixture.roleId);
    const next = await api(context.base, "POST", `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`, { idempotencyKey: "cross-site-2", layerMode: "full_scene" });
    assert.equal(next.status, 201);
    await context.fixture.app.services.sceneImages.waitForIdle(context.fixture.roleId);
    const newPrompts = siteB.requests.filter(request => request.url === "/prompt");
    assert.equal(newPrompts.length, 1);
    assert.equal(newPrompts[0]?.authorization, "Bearer token-b");
    assert.equal(siteA.requests.some(request => request.authorization === "Bearer token-b"), false);
  } finally {
    await context.close();
    await siteB.close();
  }
});

test("rotating the token on the same site keeps generation working", { timeout: 60_000 }, async () => {
  const context = await setup({}, { secret: "token-a" });
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    await api(context.base, "PUT", roleBase, settingsBody(context));
    const replyId = await createReply(context);
    const route = `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`;

    const first = await api(context.base, "POST", route, {
      idempotencyKey: "rotate-1",
      layerMode: "full_scene",
    });
    assert.equal(first.status, 201);
    await context.fixture.app.services.sceneImages.waitForIdle(
      context.fixture.roleId,
    );
    const firstPrompts = context.comfy.requests.filter(
      (request) => request.url === "/prompt",
    );
    assert.equal(firstPrompts.at(-1)?.authorization, "Bearer token-a");

    const rotated = await api(
      context.base,
      "PATCH",
      `/v1/image-services/${context.serviceId}`,
      { secret: "token-b" },
    );
    assert.equal(rotated.status, 200);

    const second = await api(context.base, "POST", route, {
      idempotencyKey: "rotate-2",
      layerMode: "full_scene",
    });
    assert.equal(second.status, 201);
    const task = second.body.task as SceneImageTaskRecord;
    await context.fixture.app.services.sceneImages.waitForIdle(
      context.fixture.roleId,
    );
    const detail = await api(
      context.base,
      "GET",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/scene-images/${task.taskId}`,
    );
    assert.equal((detail.body.task as SceneImageTaskRecord).status, "succeeded");
    const prompts = context.comfy.requests.filter(
      (request) => request.url === "/prompt",
    );
    assert.equal(prompts.at(-1)?.authorization, "Bearer token-b");
  } finally {
    await context.close();
  }
});

test("draft image service probe checks origin credentials and supports delete", { timeout: 30_000 }, async () => {
  const siteB = await startFakeComfy();
  const context = await setup({}, { secret: "token-a" });
  try {
    const draftNew = await api(context.base, "POST", "/v1/image-services/probe", {
      config: { protocol: "comfyui", baseUrl: siteB.baseUrl },
      secret: "draft-token",
    });
    assert.equal(draftNew.status, 200);
    assert.equal((draftNew.body.probe as { workflowReady: boolean }).workflowReady, true);
    assert.equal(siteB.requests.at(-1)?.authorization, "Bearer draft-token");

    // 冲突凭据（secret + credentialRef）在探针入口即拒绝。
    const conflict = await api(context.base, "POST", "/v1/image-services/probe", {
      config: {
        protocol: "comfyui",
        baseUrl: siteB.baseUrl,
        credentialRef: "env:TEST_COMFY_KEY",
      },
      secret: "draft-token",
    });
    assert.equal(conflict.status, 400);
    assert.equal(
      (conflict.body.error as { code: string }).code,
      "RESOURCE_CREDENTIAL_CONFLICT",
    );

    // 同站点改路径时允许复用已保存密钥，不会泄露明文。
    const sameOrigin = await api(context.base, "POST", "/v1/image-services/probe", {
      serviceId: context.serviceId,
      config: { protocol: "comfyui", baseUrl: `${context.comfy.baseUrl}/custom` },
    });
    assert.equal(sameOrigin.status, 200);
    assert.equal(context.comfy.requests.at(-1)?.authorization, "Bearer token-a");

    // 换站点但仍尝试复用旧服务凭据时必须拒绝（RESOURCE_CREDENTIAL_STALE）。
    const stale = await api(context.base, "POST", "/v1/image-services/probe", {
      serviceId: context.serviceId,
      config: { protocol: "comfyui", baseUrl: siteB.baseUrl },
    });
    assert.equal(stale.status, 400);
    assert.equal(
      (stale.body.error as { code: string }).code,
      "RESOURCE_CREDENTIAL_STALE",
    );

    // 删除生图服务要求停止态并清掉记录（由 configFetch 走停止-操作-恢复流程）。
    const deleted = await api(
      context.base,
      "DELETE",
      `/v1/image-services/${context.serviceId}`,
    );
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.deleted, true);
    const listed = await api(context.base, "GET", "/v1/image-services");
    assert.deepEqual(listed.body.items, []);
  } finally {
    await context.close();
    await siteB.close();
  }
});

test("draft scene image probe and preview use draft settings without overwriting saved config", { timeout: 40_000 }, async () => {
  const siteB = await startFakeComfy();
  const context = await setup({}, { secret: "token-a" });
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    const customWorkflow = defaultComfyWorkflow();
    customWorkflow["4"]!.inputs.width = 512;

    // 未保存角色配置时即可用草稿探测与测试生图，且不写入正式库表。
    const probeRes = await api(context.base, "POST", `${roleBase}/probe`, {
      serviceDraft: {
        config: { protocol: "comfyui", baseUrl: siteB.baseUrl },
        secret: "draft-b",
      },
      workflow: customWorkflow,
    });
    assert.equal(probeRes.status, 200);
    assert.equal(siteB.requests.at(-1)?.authorization, "Bearer draft-b");

    const draftOutfitId = await createTestOutfit(context, "学院外套");
    const savedOutfitId = await createTestOutfit(context, "风衣");

    const draftOnlyPreview = await api(context.base, "POST", `${roleBase}/preview`, {
      serviceDraft: {
        serviceId: context.serviceId,
        config: { protocol: "comfyui", baseUrl: `${context.comfy.baseUrl}` },
      },
      modelPath: "/models/MOSS-Draft-V1",
      basePrompt: "银发草稿",
      negativePrompt: "水印",
      outfitPrompts: { [draftOutfitId]: "学院外套" },
      width: 512,
      height: 512,
      steps: 12,
      cfg: 4,
      sampler: "euler",
      scheduler: "sgm_uniform",
      seed: 99,
      prompt: "图书馆夕阳",
      outfitId: draftOutfitId,
    });
    assert.equal(draftOnlyPreview.status, 200);
    assert.equal(
      draftOnlyPreview.body.prompt,
      [SCENE_PAINTING_STYLE, "银发草稿。" + CHARACTER_PAINTING_STYLE, "学院外套", "图书馆夕阳"].join("\n"),
    );
    const draftSubmitted = context.comfy.workflows.at(-1) as Record<
      string,
      { inputs: Record<string, unknown> }
    >;
    assert.equal(draftSubmitted["1"]?.inputs.unet_name, "/models/MOSS-Draft-V1");
    assert.equal(draftSubmitted["5"]?.inputs.text, "水印");
    assert.equal(draftSubmitted["6"]?.inputs.width, 512);
    assert.equal(draftSubmitted["9"]?.inputs.steps, 12);
    assert.equal(draftSubmitted["9"]?.inputs.seed, 99);

    // 确认草稿预览从未写入角色生图配置。
    const afterDraft = await api(context.base, "GET", roleBase);
    assert.equal(afterDraft.body.configured, false);
    assert.equal(afterDraft.body.settings, null);

    // 写入正式配置 A，再用草稿 B 覆盖预览：预览走 B，正式保存与后台任务仍走 A。
    const saved = await api(
      context.base,
      "PUT",
      roleBase,
      settingsBody(context, { outfitPrompts: { [savedOutfitId]: "米色风衣" } }),
    );
    assert.equal(saved.status, 200);

    const overridePreview = await api(context.base, "POST", `${roleBase}/preview`, {
      settings: {
        modelPath: "/models/MOSS-Draft-Override",
        basePrompt: "临时短发",
        width: 512,
      },
      prompt: "夜间散步",
      outfitId: savedOutfitId,
    });
    assert.equal(overridePreview.status, 200);
    assert.equal(
      overridePreview.body.prompt,
      [SCENE_PAINTING_STYLE, "临时短发。" + CHARACTER_PAINTING_STYLE, "米色风衣", "夜间散步"].join("\n"),
    );
    const overrideSubmitted = context.comfy.workflows.at(-1) as Record<
      string,
      { inputs: Record<string, unknown> }
    >;
    assert.equal(
      overrideSubmitted["1"]?.inputs.unet_name,
      "/models/MOSS-Draft-Override",
    );
    assert.equal(overrideSubmitted["6"]?.inputs.width, 512);
    assert.equal(overrideSubmitted["6"]?.inputs.height, 1024);

    // 确认已保存配置 A 纹丝未动，且跨站点凭据复用被拦下。
    const savedCheck = await api(context.base, "GET", roleBase);
    assert.equal(
      (savedCheck.body.settings as { modelPath: string; basePrompt: string }).modelPath,
      "/models/MOSS-Image-Base",
    );
    assert.equal(
      (savedCheck.body.settings as { basePrompt: string }).basePrompt,
      "银灰长发，琥珀色眼睛",
    );

    const stalePreview = await api(context.base, "POST", `${roleBase}/preview`, {
      serviceDraft: {
        serviceId: context.serviceId,
        config: { protocol: "comfyui", baseUrl: siteB.baseUrl },
      },
      prompt: "跨站点拒绝",
    });
    assert.equal(stalePreview.status, 400);
    assert.equal(
      (stalePreview.body.error as { code: string }).code,
      "RESOURCE_CREDENTIAL_STALE",
    );

    const badWorkflow = await api(context.base, "POST", `${roleBase}/preview`, {
      workflow: customWorkflow,
      outputNodeId: "999",
    });
    assert.equal(badWorkflow.status, 400);
    assert.equal(
      (badWorkflow.body.error as { code: string }).code,
      "IMAGE_WORKFLOW_INVALID",
    );
  } finally {
    await context.close();
    await siteB.close();
  }
});

test("preview validates outfitId ownership and active status before calling ComfyUI", { timeout: 30_000 }, async () => {
  const context = await setup();
  try {
    const roleId = context.fixture.roleId;
    const roleBase = `/v1/roles/${roleId}/scene-image`;
    const ownOutfitId = await createTestOutfit(context, "常服");
    const deletableOutfitId = await createTestOutfit(context, "旧裙");
    const otherRole = context.fixture.app.services.roles.createRole({
      displayName: "他人",
      definition: { text: "另一个角色。" },
    });
    const otherOutfitId = await createTestOutfit(
      context,
      "他人服饰",
      otherRole.roleId,
    );

    const saved = await api(
      context.base,
      "PUT",
      roleBase,
      settingsBody(context, {
        outfitPrompts: {
          [ownOutfitId]: "白色衬衫",
          [deletableOutfitId]: "格子裙",
          [otherOutfitId]: "越权服饰",
          "nonexistent-outfit-id": "虚构提示词",
        },
      }),
    );
    assert.equal(saved.status, 200);
    assert.equal(context.comfy.workflows.length, 0);

    // 1. 当前角色有效服饰 / 未指定 / null / 空串均放行。
    const ownRes = await api(context.base, "POST", `${roleBase}/preview`, {
      prompt: "午后书房",
      outfitId: ownOutfitId,
    });
    assert.equal(ownRes.status, 200);
    assert.equal(ownRes.body.prompt, [SCENE_PAINTING_STYLE, "银灰长发，琥珀色眼睛。" + CHARACTER_PAINTING_STYLE, "白色衬衫", "午后书房"].join("\n"));

    const omittedRes = await api(context.base, "POST", `${roleBase}/preview`, {
      prompt: "无服饰键",
    });
    assert.equal(omittedRes.status, 200);

    const nullRes = await api(context.base, "POST", `${roleBase}/preview`, {
      prompt: "空值服饰",
      outfitId: null,
    });
    assert.equal(nullRes.status, 200);

    const emptyRes = await api(context.base, "POST", `${roleBase}/preview`, {
      prompt: "空串服饰",
      outfitId: "",
    });
    assert.equal(emptyRes.status, 200);
    assert.equal(context.comfy.workflows.length, 4);

    // 2. 他人角色服饰 ID（包括草稿覆盖 outfitPrompts）在生图前被拒绝，ComfyUI 收到 0 次新请求。
    const foreignRes = await api(context.base, "POST", `${roleBase}/preview`, {
      prompt: "越权测试",
      outfitId: otherOutfitId,
      draft: undefined,
      settings: { outfitPrompts: { [otherOutfitId]: "恶意草稿服饰" } },
    });
    assert.equal(foreignRes.status, 404);
    assert.equal((foreignRes.body.error as { code: string }).code, "OUTFIT_NOT_FOUND");
    assert.equal(context.comfy.workflows.length, 4);

    // 3. 当前角色已删除服饰在生图前被拒绝。
    context.fixture.app.services.appearance.deleteOutfit(roleId, deletableOutfitId);
    const deletedRes = await api(context.base, "POST", `${roleBase}/preview`, {
      prompt: "已删服饰测试",
      outfitId: deletableOutfitId,
    });
    assert.equal(deletedRes.status, 404);
    assert.equal((deletedRes.body.error as { code: string }).code, "OUTFIT_NOT_FOUND");
    assert.equal(context.comfy.workflows.length, 4);

    // 4. 不存在服饰 ID 在生图前被拒绝。
    const missingRes = await api(context.base, "POST", `${roleBase}/preview`, {
      prompt: "不存在服饰测试",
      outfitId: "nonexistent-outfit-id",
    });
    assert.equal(missingRes.status, 404);
    assert.equal((missingRes.body.error as { code: string }).code, "OUTFIT_NOT_FOUND");
    assert.equal(context.comfy.workflows.length, 4);
  } finally {
    await context.close();
  }
});

test("image service saves optional default modelName without disturbing stored credentials", async () => {
  const context = await setup({}, { secret: "comfy-token-1" });
  try {
    const created = await api(context.base, "POST", "/v1/image-services", {
      name: "双模型 ComfyUI",
      config: {
        protocol: "comfyui",
        baseUrl: context.comfy.baseUrl,
        modelName: "moss_image_sft_int8_convrot.safetensors",
      },
      secret: "comfy-token-2",
    });
    assert.equal(created.status, 201);
    const service = created.body.service as {
      serviceId: string;
      config: { baseUrl: string; modelName?: string };
      credential: { status: string };
    };
    assert.equal(
      service.config.modelName,
      "moss_image_sft_int8_convrot.safetensors",
    );

    const updated = await api(
      context.base,
      "PATCH",
      `/v1/image-services/${service.serviceId}`,
      {
        config: {
          protocol: "comfyui",
          baseUrl: context.comfy.baseUrl,
          modelName: "miaomiaoRealskin_anima11.safetensors",
        },
      },
    );
    assert.equal(updated.status, 200);
    const updatedService = updated.body.service as typeof service;
    assert.equal(
      updatedService.config.modelName,
      "miaomiaoRealskin_anima11.safetensors",
    );
    assert.equal(updatedService.credential.status, "stored");
    // 服务已保存的默认型号不在目录里。草稿临时选择已有型号，不得误用内置值或写回服务。
    const probeSaved = () => api(context.base, "POST", `/v1/image-services/${service.serviceId}/probe`);
    const saved = await probeSaved();
    assert.equal((saved.body.probe as { workflowReady: boolean }).workflowReady, false);
    assert.match(JSON.stringify(saved.body.probe), /1\.unet_name/);
    const draft = await api(context.base, "POST", "/v1/image-services/probe", {
      serviceId: service.serviceId,
      config: { protocol: "comfyui", baseUrl: context.comfy.baseUrl, modelName: "moss-image-base.safetensors" },
    });
    assert.equal((draft.body.probe as { workflowReady: boolean }).workflowReady, true);
    assert.equal(((await probeSaved()).body.probe as { workflowReady: boolean }).workflowReady, false);
  } finally {
    await context.close();
  }
});

test("anchor-prompts invokes bound chat model with outfit or uploaded image and supports repeated regeneration", async () => {
  const pngA = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 80, b: 80 } },
  })
    .png()
    .toBuffer();
  const pngB = await sharp({
    create: { width: 24, height: 24, channels: 3, background: { r: 60, g: 120, b: 220 } },
  })
    .png()
    .toBuffer();
  const pngUpload = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 40, g: 180, b: 90 } },
  })
    .png()
    .toBuffer();

  const chatModel = new ScriptedChatModel([
    [
      { type: "text_delta", text: "基础锚点提示词：银灰长发，琥珀色眼瞳，二次元厚涂" },
      { type: "completed", stopReason: "stop" },
    ],
    [
      { type: "text_delta", text: "```text\n银灰高马尾长发，温暖琥珀瞳色，细腻二次元厚涂\n```" },
      { type: "completed", stopReason: "stop" },
    ],
    [
      { type: "text_delta", text: "米色长款风衣，深色直筒长裤，棕色短靴" },
      { type: "completed", stopReason: "stop" },
    ],
    [
      { type: "text_delta", text: "红色羊绒披肩，白色荷叶领衬衫，黑色百褶长裙" },
      { type: "completed", stopReason: "stop" },
    ],
    [{ type: "text_delta", text: "银灰短发，琥珀眼睛\n【画风】水彩纸纹，透明色层" }, { type: "completed", stopReason: "stop" }],
    [{ type: "text_delta", text: "细线，平涂" }, { type: "completed", stopReason: "stop" }],
    [{ type: "text_delta", text: "没有按约定分开" }, { type: "completed", stopReason: "stop" }],
  ]);

  const fixture = createFixtureWithModel(chatModel, {
    sceneImagePlanner: new FixedSceneImagePlanner(),
  });
  try {
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const roleId = fixture.roleId;
    const endpoint = `/v1/roles/${roleId}/scene-image/anchor-prompts`;

    // 1. 尚无可用锚点图时明确返回 SCENE_IMAGE_ANCHOR_IMAGE_REQUIRED。
    const noImg = await api(base, "POST", endpoint, { target: "base" });
    assert.equal(noImg.status, 400);
    assert.equal(
      (noImg.body.error as { code: string }).code,
      "SCENE_IMAGE_ANCHOR_IMAGE_REQUIRED",
    );

    // 2. 导入两套服饰，并把第二套设为当前穿搭，验证基础锚点优先使用当前服饰立绘。
    const outfitDaily = await fixture.app.services.appearance.importOutfit(roleId, {
      name: "日常",
      home: { fileName: "daily.png", data: pngA },
    });
    const outfitCoat = await fixture.app.services.appearance.importOutfit(roleId, {
      name: "秋日风衣",
      description: "外出用长风衣",
      sprites: [{ fileName: "coat-sprite.png", data: pngB }],
    });
    fixture.app.services.roles.setState(roleId, {
      state: { outfitId: outfitCoat.outfitId },
    });
    // outfitDaily 有 home 而 outfitCoat 只有 sprite，因此基础锚点优先取有 home 立绘的服饰。
    // 再给当前服饰补一张 home 立绘后应切到当前服饰。
    await fixture.app.services.appearance.replaceHome(roleId, outfitCoat.outfitId, {
      fileName: "coat-home.png",
      data: pngB,
    });

    const firstBase = await api(base, "POST", endpoint, { target: "base" });
    assert.equal(firstBase.status, 200);
    assert.equal(firstBase.body.target, "base");
    assert.equal(firstBase.body.prompt, "银灰长发，琥珀色眼瞳，二次元厚涂");
    assert.deepEqual(firstBase.body.source, {
      kind: "outfit_asset",
      fileName: "coat-home.png",
      outfitId: outfitCoat.outfitId,
      outfitName: "秋日风衣",
    });
    assert.equal(
      chatModel.requests[0]?.messages[0]?.role === "user"
        ? chatModel.requests[0].messages[0].images?.[0]?.dataBase64
        : undefined,
      pngB.toString("base64"),
    );

    // 3. 再次调用传入 previousPrompt 触发重新生成，不写入持久配置。
    const regenBase = await api(base, "POST", endpoint, {
      target: "base",
      previousPrompt: String(firstBase.body.prompt),
    });
    assert.equal(regenBase.status, 200);
    assert.equal(
      regenBase.body.prompt,
      "银灰高马尾长发，温暖琥珀瞳色，细腻二次元厚涂",
    );
    assert.ok(
      chatModel.requests[1]?.messages[0]?.role === "user" &&
        chatModel.requests[1].messages[0].content.includes("银灰长发，琥珀色眼瞳"),
    );

    // 4. 指定服饰生成服饰锚点提示词，支持仅包含立绘（回退 sprite）的服饰；不存在服饰返回 404。
    const missingOutfit = await api(base, "POST", endpoint, {
      target: "outfit",
      outfitId: "nonexistent-outfit-id",
    });
    assert.equal(missingOutfit.status, 404);
    assert.equal(
      (missingOutfit.body.error as { code: string }).code,
      "OUTFIT_NOT_FOUND",
    );

    const outfitOnlySprite = await fixture.app.services.appearance.importOutfit(
      roleId,
      {
        name: "备用立绘",
        sprites: [{ fileName: "alt.png", data: pngA }],
      },
    );
    const outfitPrompt = await api(base, "POST", endpoint, {
      target: "outfit",
      outfitId: outfitOnlySprite.outfitId,
    });
    assert.equal(outfitPrompt.status, 200);
    assert.equal(outfitPrompt.body.outfitId, outfitOnlySprite.outfitId);
    assert.equal(outfitPrompt.body.prompt, "米色长款风衣，深色直筒长裤，棕色短靴");
    assert.equal(
      (outfitPrompt.body.source as { fileName: string }).fileName,
      "alt.png",
    );

    // 5. 手动上传一张临时参考图生成，不改衣柜内容也不改已保存的生图配置。
    const form = new FormData();
    form.append(
      "payload",
      JSON.stringify({ target: "outfit", outfitId: outfitDaily.outfitId }),
    );
    form.append(
      "image",
      new Blob([new Uint8Array(pngUpload)], { type: "image/png" }),
      "manual-ref.png",
    );
    const uploadRes = await fetch(`${base}${endpoint}`, {
      method: "POST",
      body: form,
    });
    assert.equal(uploadRes.status, 200);
    const uploadBody = (await uploadRes.json()) as {
      prompt: string;
      source: { kind: string; fileName: string; outfitId: string | null };
    };
    assert.equal(uploadBody.prompt, "红色羊绒披肩，白色荷叶领衬衫，黑色百褶长裙");
    assert.equal(uploadBody.source.kind, "uploaded");
    assert.equal(uploadBody.source.fileName, "manual-ref.png");
    assert.equal(
      chatModel.requests[3]?.messages[0]?.role === "user"
        ? chatModel.requests[3].messages[0].images?.[0]?.dataBase64
        : undefined,
      pngUpload.toString("base64"),
    );

    const pair = await api(base, "POST", endpoint, { target: "base-style" });
    assert.equal(pair.status, 200);
    assert.equal(pair.body.prompt, "银灰短发，琥珀眼睛");
    assert.equal(pair.body.style, "水彩纸纹，透明色层");
    assert.equal(chatModel.requests.length, 5, "两项共用一次看图");
    const art = await api(base, "POST", endpoint, { target: "style" });
    assert.equal(art.body.prompt, "细线，平涂");
    assert.match(chatModel.requests.at(-1)!.system!, /排除具体身份/);
    assert.notEqual((await api(base, "POST", endpoint, { target: "base-style" })).status, 200);

    // 6. 校验未配置对话模型时明确提示 SCENE_IMAGE_CHAT_MODEL_REQUIRED。
    await api(base, "PUT", `/v1/roles/${roleId}/bindings`, { bindings: [] });
    const missingChat = await api(base, "POST", endpoint, { target: "base" });
    assert.equal(missingChat.status, 409);
    assert.equal(
      (missingChat.body.error as { code: string }).code,
      "SCENE_IMAGE_CHAT_MODEL_REQUIRED",
    );

    // 7. 读取角色生图配置仍为空：生成锚点提示词仅更新前端草稿，不直接落库。
    const savedAfter = await api(base, "GET", `/v1/roles/${roleId}/scene-image`);
    assert.equal(savedAfter.status, 200);
    assert.equal(savedAfter.body.configured, false);
    assert.equal(savedAfter.body.settings, null);
  } finally {
    await fixture.close();
  }
});

test("POST /scene-image/preview 接受包含 autoGenerateEnabled 与 autoCooldownMinutes 的完整设置草稿", async () => {
  const context = await setup();
  try {
    const res = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/scene-image/preview`,
      {
        prompt: "雨夜街角咖啡馆",
        settings: {
          ...settingsBody(context),
          autoGenerateEnabled: true,
          autoCooldownMinutes: 15,
        },
      },
    );
    assert.equal(res.status, 200);
    assert.equal(typeof res.body.dataBase64, "string");
    assert.ok((res.body.dataBase64 as string).length > 0);
  } finally {
    await context.close();
  }
});

test("object info rejects a streamed JSON response over the limit before completion", { timeout: 30_000 }, async () => {
  const comfy = await startFakeComfy();
  try {
    comfy.objectInfoOverflow = true;
    const client = new ComfyUiClient({
      baseUrl: comfy.baseUrl,
      requestTimeoutMs: 10_000,
    });
    await assert.rejects(
      client.objectInfo(),
      (error: unknown) =>
        error instanceof ImageServiceUnavailableError &&
        error.message.includes("16 MiB"),
    );
    assert.equal(comfy.objectInfoCompleted, false, "应在服务端完成前中止");
  } finally {
    await comfy.close();
  }
});

test("view rejects a streamed image over 32 MiB before completion", { timeout: 30_000 }, async () => {
  const comfy = await startFakeComfy();
  try {
    comfy.viewOverflow = true;
    const client = new ComfyUiClient({
      baseUrl: comfy.baseUrl,
      requestTimeoutMs: 10_000,
      generationTimeoutMs: 10_000,
      pollIntervalMs: 10,
    });
    await assert.rejects(
      client.run(defaultComfyWorkflow()),
      (error: unknown) =>
        error instanceof ImageGenerationFailedError &&
        error.message.includes("32 MiB"),
    );
    assert.equal(comfy.viewCompleted, false, "应在服务端完成前中止");
  } finally {
    await comfy.close();
  }
});

test("JSON responses reject an oversized declared length before reading", { timeout: 10_000 }, async () => {
  const server = http.createServer((request, response) => {
    request.resume();
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(17 * 1024 * 1024),
    });
    response.flushHeaders();
  });
  const port = await listen(server, 0, "127.0.0.1");
  try {
    const client = new ComfyUiClient({
      baseUrl: `http://127.0.0.1:${port}`,
      requestTimeoutMs: 2_000,
    });
    await assert.rejects(client.objectInfo(), ImageServiceUnavailableError);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

test("scene image persists both submitted prompts and keeps redraw overrides scoped to the task", { timeout: 60_000 }, async () => {
  let plannerCalls = 0;
  const fixed = new FixedSceneImagePlanner();
  const planner: SceneImagePlannerPort = {
    async plan(input) {
      plannerCalls += 1;
      return fixed.plan(input);
    },
  };
  const context = await setup({ sceneImagePlanner: planner });
  try {
    const roleBase = `/v1/roles/${context.fixture.roleId}/scene-image`;
    const defaultNegativePrompt = "low quality, blurry, low resolution, bad anatomy, extra fingers, missing fingers, fused fingers, extra arms, extra legs, duplicated character, deformed hands, asymmetrical eyes, distorted face, unnatural body proportions, stiff pose, poorly drawn clothes, simple flat background, messy composition, excessive bloom, harsh shadows, oversaturated colors, plastic skin, 3d render, photorealism, chibi proportions, text, watermark, signature, cropped head, cropped feet";
    await api(context.base, "PUT", roleBase, settingsBody(context, { negativePrompt: undefined }));
    const config = await api(context.base, "GET", roleBase);
    assert.equal(config.body.defaultNegativePrompt, defaultNegativePrompt);
    const replyId = await createReply(context);

    const first = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "final-prompt-1", layerMode: "full_scene" },
    );
    assert.equal(first.status, 201);
    const firstTask = first.body.task as SceneImageTaskRecord;
    await context.fixture.app.services.sceneImages.waitForIdle(context.fixture.roleId);
    assert.equal(plannerCalls, 1);

    const firstDetail = await api(
      context.base,
      "GET",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/scene-images/${firstTask.taskId}`,
    );
    const finishedFirst = firstDetail.body.task as SceneImageTaskRecord;
    assert.equal(finishedFirst.status, "succeeded");
    const firstSubmitted = context.comfy.workflows.at(-1) as Record<string, { inputs: Record<string, unknown> }>;
    const firstSentPrompt = String(firstSubmitted["4"]?.inputs.text ?? "");
    assert.ok(firstSentPrompt.includes(SCENE_PAINTING_STYLE));
    assert.equal(finishedFirst.plan?.finalPrompt, firstSentPrompt);
    assert.equal(finishedFirst.plan?.rawPrompt, undefined);
    assert.equal(firstSubmitted["5"]?.inputs.text, defaultNegativePrompt);
    assert.equal(finishedFirst.plan?.negativePrompt, defaultNegativePrompt);
    assert.equal(finishedFirst.plan?.negativePromptSource, "snapshot");

    const badBlank = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "blank-prompt", layerMode: "full_scene", prompt: "   " },
    );
    assert.equal(badBlank.status, 400);

    const customPrompt = "用户手改正向提示词：黄昏书桌前，一盏琥珀台灯\n" + "书架保留黄铜标签和木纹。".repeat(750);
    const second = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "custom-prompt-1", layerMode: "full_scene", prompt: customPrompt, negativePrompt: "" },
    );
    assert.equal(second.status, 201);
    const secondTask = second.body.task as SceneImageTaskRecord;
    await context.fixture.app.services.sceneImages.waitForIdle(context.fixture.roleId);
    assert.equal(plannerCalls, 1, "使用手工修改提示词重绘时不应再调用模型规划");

    const secondDetail = await api(
      context.base,
      "GET",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/scene-images/${secondTask.taskId}`,
    );
    const finishedSecond = secondDetail.body.task as SceneImageTaskRecord;
    assert.equal(finishedSecond.status, "succeeded");
    assert.equal(finishedSecond.plan?.finalPrompt, customPrompt);
    assert.equal(finishedSecond.plan?.description, customPrompt);
    assert.equal(finishedSecond.plan?.rawPrompt, true);

    const secondSubmitted = context.comfy.workflows.at(-1) as Record<string, { inputs: Record<string, unknown> }>;
    assert.equal(String(secondSubmitted["4"]?.inputs.text ?? ""), customPrompt, "手工提示词应原样送入 ComfyUI，不得二次拼接风格模板");
    assert.equal(secondSubmitted["5"]?.inputs.text, "");
    assert.equal(finishedSecond.plan?.negativePrompt, "");

    const thirdNegative = "excessive grain, motion blur";
    const third = await api(
      context.base,
      "POST",
      `/v1/roles/${context.fixture.roleId}/windows/${context.fixture.windowId}/messages/${replyId}/scene-images`,
      { idempotencyKey: "replan-prompt", layerMode: "full_scene", negativePrompt: thirdNegative },
    );
    assert.equal(third.status, 201);
    await context.fixture.app.services.sceneImages.waitForIdle(context.fixture.roleId);
    assert.equal(plannerCalls, 2);
    const thirdSubmitted = context.comfy.workflows.at(-1) as Record<string, { inputs: Record<string, unknown> }>;
    assert.equal(thirdSubmitted["5"]?.inputs.text, thirdNegative);
    const { app, roleId, windowId } = context.fixture;
    assert.equal(app.services.sceneImageSettings.get(roleId).settings?.negativePrompt, defaultNegativePrompt);
    await api(context.base, "PUT", roleBase, settingsBody(context, { negativePrompt: "" }));
    assert.equal(app.services.sceneImageSettings.get(roleId).settings?.negativePrompt, "");
    assert.equal(app.services.sceneImages.getTask(roleId, windowId, firstTask.taskId).plan?.negativePrompt, defaultNegativePrompt);
    withStorage(context.fixture, storage => storage.business.db.prepare("UPDATE scene_image_tasks SET config_json = NULL WHERE task_id = ?").run(firstTask.taskId));
    const legacyPlan = app.services.sceneImages.getTask(roleId, windowId, firstTask.taskId).plan;
    assert.equal(legacyPlan?.negativePromptSource, "role");
    assert.equal(legacyPlan?.negativePrompt, "");
  } finally {
    await context.close();
  }
});

test("角色探测按实际用途读回和检查冻结分支，未绑定、未检查、缺节点与可用分开报告", async t => {
  const context = await setup();
  t.after(() => context.close());
  const target = "/v1/roles/" + context.fixture.roleId + "/scene-image";
  const slot = (name: string, type = "FixtureSaveImage") => ({
    name, hash: "f".repeat(64), source: "file", output: "11", negativeMode: "keep", mapping: { prompt: "11.text" },
    graph: { "11": { class_type: type, inputs: { text: "" } }, "99": { class_type: "UnusedNode", inputs: {} } },
  });
  const person = slot("人物"), background = slot("背景", "BackgroundOnlySaveImage");
  const workflows = { person, background };
  const saved = await api(context.base, "PUT", target, settingsBody(context, { workflows }));
  assert.equal(saved.status, 200);
  const before = saved.body.workflowChecks as WorkflowCheck[];
  assert.deepEqual(before.map(c => c.status), ["unchecked", "unchecked", "unbound"]);
  assert.notEqual(before[0]!.digest, person.hash);
  assert.notEqual(before[0]!.digest, before[1]!.digest);
  const probe = async (body: Record<string, unknown>) => {
    const offset = context.comfy.requests.length;
    const response = await api(context.base, "POST", target + "/probe", body);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(context.comfy.requests.slice(offset).map(req => req.url), ["/system_stats", "/object_info"]);
    return response.body.probe as ImageServiceProbe;
  };
  const all = await probe({});
  assert.ok(all.reachable);
  assert.equal(all.workflowReady, false);
  assert.deepEqual(all.missingNodes, ["BackgroundOnlySaveImage"]);
  assert.deepEqual(all.workflowChecks!.map(c => c.status), ["ready", "invalid", "unbound"]);
  assert.deepEqual(all.workflowChecks!.map(c => c.digest), before.map(c => c.digest));
  assert.equal(all.workflowChecks![1]!.outputNodeId, "11");
  assert.deepEqual(all.workflowChecks![1]!.missingNodes, ["BackgroundOnlySaveImage"]);
  const single = await probe({ kind: "person" });
  assert.ok(single.workflowReady);
  assert.deepEqual(single.workflowChecks!.map(c => c.status), ["ready", "unchecked", "unbound"]);
  assert.equal((await probe({ kind: "reference" })).workflowReady, false);
  assert.equal((await probe({ kind: "background", workflow: null })).workflowReady, false);
  const draft = await probe({ workflow: null, workflows: { person, background: slot("新背景") } });
  assert.ok(draft.workflowReady);
  const reference = { ...person, mapping: { prompt: "11.text", image: "1.image" }, graph: {
    "11": { class_type: "FixtureSaveImage", inputs: { text: "", images: ["1", 0] } },
    "1": { class_type: "LoadImage", inputs: { image: "placeholder.png" } },
  } };
  const pending = await probe({ workflows: { reference }, modelType: "img2img" });
  assert.equal(pending.workflowReady, false);
  assert.deepEqual(pending.missingNodes, []);
  assert.equal(pending.workflowChecks![2]!.status, "unchecked");
  assert.deepEqual(pending.unchecked, ["1.image"]);
  const rejected = await api(context.base, "PUT", target, { workflow: person.graph });
  assert.equal(rejected.status, 400);
  assert.match(JSON.stringify(rejected.body), /SCENE_WORKFLOW_MODE_CONFLICT/);
  assert.deepEqual((await api(context.base, "GET", target)).body.settings, saved.body.settings);
  const switched = await api(context.base, "PUT", target, { workflows: null, workflow: person.graph, outputNodeId: "11" });
  assert.equal(switched.status, 200);
  const legacy = await probe({ kind: "background" });
  assert.ok(legacy.workflowReady);
  assert.equal(legacy.workflowChecks![1]!.source, "legacy");
  assert.equal((await api(context.base, "POST", target + "/preview", { layer: "background" })).status, 200);
  assert.deepEqual(Object.keys(context.comfy.workflows.at(-1)!), ["11"]);
});

test("角色画法独立保存，换型号、纯背景、工作流原画法和恢复默认互不覆盖", async t => {
  const context = await setup();
  t.after(() => context.close());
  const target = "/v1/roles/" + context.fixture.roleId + "/scene-image";
  const artStyle = { preset: "watercolor", detail: "青蓝色纸纹" };
  const save = await api(context.base, "PUT", target, settingsBody(context, { artStyle }));
  assert.equal(save.status, 200, JSON.stringify(save.body));
  await api(context.base, "PUT", target, { modelPath: "moss-image-dev" });
  const read = (await api(context.base, "GET", target)).body.settings as ReturnType<typeof sceneImageSettingsSchema.parse>;
  assert.deepEqual(read.artStyle, artStyle);
  assert.equal(read.modelPath, "moss-image-dev");
  const preview = async (layer: string) => {
    const result = await api(context.base, "POST", target + "/preview", { layer, prompt: "晨雾街头" });
    assert.equal(result.status, 200, JSON.stringify(result.body.error));
    const sent = context.comfy.workflows.at(-1) as ComfyWorkflow;
    assert.equal(sent["5"]!.inputs.text, "模糊", "保留玩家手填负向词");
    return String(sent["4"]!.inputs.text);
  };
  for (const layer of ["full_scene", "background"]) {
    const text = await preview(layer);
    assert.match(text, /水彩绘本.*青蓝色纸纹/);
    assert.doesNotMatch(text, /日系动画|半厚涂/);
    if (layer === "background") assert.doesNotMatch(text, /银灰长发/);
    else assert.match(text, /银灰长发/);
  }
  await api(context.base, "PUT", target, { artStyle: { preset: "model" } });
  assert.equal(await preview("background"), "晨雾街头");
  await api(context.base, "PUT", target, { artStyle: null });
  assert.match(await preview("background"), /日系动画/);
});

test("服务工作流目录只读，按用途持久化副本，试画不再读源文件也不替换未映射参数", async t => {
  const context = await setup();
  t.after(() => context.close());
  const root = "/v1/image-services/" + context.serviceId + "/workflows";
  const target = "/v1/roles/" + context.fixture.roleId + "/scene-image";
  const name = "子目录/画面.json";
  assert.deepEqual((await api(context.base, "GET", root)).body.items, [name]);
  assert.equal((await api(context.base, "POST", root + "/inspect", { name: "../x.json" })).status, 400);
  const result = await api(context.base, "POST", root + "/inspect", { name });
  assert.equal(result.status, 200);
  const { graph, outputs, hash } = result.body as ReturnType<typeof inspectWorkflow>;
  assert.equal(outputs[0]?.mapping.prompt, "4.text");
  const slot = { name, hash, graph, source: "server", output: "11", mapping: outputs[0]!.mapping, negativeMode: "keep" };
  const background = { ...slot, negativeMode: "append", mapping: { ...slot.mapping, steps: "9.steps" } };
  const settings = settingsBody(context, { workflows: { person: slot, background } });
  const save = await api(context.base, "PUT", target, settings);
  assert.equal(save.status, 200, JSON.stringify(save.body));
  const snapshot = (await api(context.base, "GET", target)).body.settings as ReturnType<typeof sceneImageSettingsSchema.parse>;
  assert.deepEqual(snapshot.workflows, { person: slot, background });
  const calls = context.comfy.requests.length;
  for (const layer of ["full_scene", "background"]) {
    const preview = await api(context.base, "POST", target + "/preview", { layer, prompt: "街头" });
    assert.equal(preview.status, 200);
    const sent = context.comfy.workflows.at(-1) as ComfyWorkflow;
    assert.equal(sent["1"]!.inputs.unet_name, graph["1"]!.inputs.unet_name);
    assert.equal(sent["9"]!.inputs.steps, layer === "background" ? 40 : 25);
    assert.equal(sent["5"]!.inputs.text, layer === "background" ? "模糊" : "");
    assert.match(String(sent["4"]!.inputs.text), /街头/);
  }
  assert.ok(context.comfy.requests.slice(calls).every(req => !req.url.includes("/userdata")));
  assert.deepEqual((await api(context.base, "GET", target)).body.settings, snapshot);
  assert.equal((await api(context.base, "PUT", target, { workflows: null })).status, 200);
  assert.equal(((await api(context.base, "GET", target)).body.settings as typeof snapshot).workflows, undefined);
});

test("试画状态和取消按角色与请求编号隔离，结束后释放状态", async t => {
  const context = await setup();
  t.after(() => context.close());
  const target = "/v1/roles/" + context.fixture.roleId + "/scene-image";
  assert.equal((await api(context.base, "PUT", target, settingsBody(context))).status, 200);
  context.comfy.historyPollsBeforeReady = 100;
  const previewId = randomUUID();
  const path = target + "/preview/" + previewId;
  const result = api(context.base, "POST", target + "/preview", { previewId });
  await waitUntil(() => context.comfy.requests.some(r => r.url.startsWith("/history/")));
  assert.equal((await api(context.base, "DELETE", path.replace(context.fixture.roleId, randomUUID()))).body.stage, null);
  assert.equal((await api(context.base, "DELETE", path.replace(previewId, randomUUID()))).body.stage, null);
  assert.ok((await api(context.base, "GET", path)).body.stage);
  assert.equal((await api(context.base, "POST", target + "/preview", { previewId })).status, 409);
  assert.ok((await api(context.base, "DELETE", path)).body.stage);
  const canceled = await result;
  assert.equal((canceled.body.error as { code: string }).code, "IMAGE_PREVIEW_CANCELED");
  assert.equal((await api(context.base, "GET", path)).body.stage, null);
  assert.deepEqual(context.comfy.requests.filter(r => r.method === "POST" && r.url === "/queue").map(r => r.body),
    [{ delete: ["prompt-1"] }]);
});

test("双分支与共享上游均只提交指定输出，拒绝采样器输出及跨分支映射", () => {
  const graph = defaultComfyWorkflow();
  const other = defaultComfyWorkflow();
  for (const [id, node] of Object.entries(other)) {
    for (const link of Object.values(node.inputs)) if (Array.isArray(link)) link[0] = String(Number(link[0]) + 100);
    graph[String(Number(id) + 100)] = node;
  }
  const settings = sceneImageSettingsSchema.parse({ serviceId: "x", modelType: "text2img", modelPath: "other", steps: 17 });
  const patched = applyWorkflowParams(graph, { ...settings, prompt: "new", seed: 33 }, "111");
  assert.equal(Object.keys(patched.workflow).length, 11);
  assert.equal(patched.workflow["9"], undefined);
  assert.equal(patched.workflow["104"]!.inputs.text, "new");
  assert.equal(patched.workflow["109"]!.inputs.steps, 17);
  assert.equal(patched.workflow["101"]!.inputs.unet_name, "other");
  assert.throws(() => validateComfyWorkflow(graph, "9"), /图片输出/);
  graph["109"]!.inputs.positive = ["4", 0];
  const slot = { graph, source: "file" as const, name: "shared", hash: "a".repeat(64), output: "111", negativeMode: "keep" as const, mapping: { prompt: "4.text" } };
  const shared = bindWorkflow(slot, "person", settings, "new", 1);
  assert.equal(shared.workflow["4"]!.inputs.text, "new");
  assert.equal(shared.workflow["104"], undefined);
  assert.notEqual(graph["4"]!.inputs.text, "new");
  assert.throws(() => bindWorkflow({ ...slot, mapping: { prompt: "104.text" } }, "person", settings, "new", 1), /映射/);
});

test("编辑器控件与连线转换，未知子图给出 API 导出提示，CLIP 和 VAE 缺失分别报告", () => {
  const editor = { nodes: [
    { id: 3, type: "MakeImage", inputs: [], widgets_values: [31, "randomize", 5] },
    { id: 7, type: "SaveImage", inputs: [{ name: "images", link: 5 }], widgets_values: ["test"] },
  ], links: [[5, 3, 0, 7, 0, "IMAGE"]] };
  const info = {
    MakeImage: { input: { required: { seed: ["INT"], steps: ["INT", { max: 10 }] } }, output: ["IMAGE"] },
    SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } }, output_node: true },
  };
  const result = inspectWorkflow(editor, info);
  assert.deepEqual(result.graph["3"]!.inputs, { seed: 31, steps: 5 });
  assert.deepEqual(result.graph["7"]!.inputs.images, ["3", 0]);
  assert.deepEqual(result.outputs[0]?.issues, []);
  assert.match(workflowIssues(result.graph, { ...info, MakeImage: { ...info.MakeImage, output: ["MASK"] } }).issues.join(), /需要 IMAGE/);
  assert.throws(() => inspectWorkflow(editor, {}), /导出（API）/);
  const problems = workflowIssues(defaultComfyWorkflow(), {
    CLIPLoader: { input: { required: { clip_name: [["wrong"]] } } },
    VAELoader: { input: { required: { vae_name: [["wrong"]] } } },
  }).issues.join();
  assert.match(problems, /clip_name/);
  assert.match(problems, /vae_name/);
});
