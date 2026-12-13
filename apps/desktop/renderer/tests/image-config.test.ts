// 生图配置表单映射、校验与文案的纯逻辑测试。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from "node:test";
import assert from "node:assert/strict";
import * as targetModule from "../src/image-config.ts";

const load = async () => targetModule;

test("角色探测与试画使用同一份多用途草稿，清除旧图和输出，明确逐项检查结果", async () => {
  const { createImageForm, toSceneImagePreviewPayload, toSceneImageProbePayload, evaluateImageConnectionTest } = await load();
  const slot = { name: "人物.json", source: "server", graph: {}, hash: "a".repeat(64),
    output: "9", mapping: { prompt: "1.text" }, negativeMode: "keep" } as const;
  const form = { ...createImageForm(null), serviceId: "draft", workflow: { stale: {} }, outputNodeId: "1",
    workflows: { person: slot, background: { ...slot, name: "背景.json", output: "7" } } };
  const body = toSceneImageProbePayload(form);
  assert.deepEqual(body, toSceneImagePreviewPayload(form).settings);
  assert.equal(body.workflows?.background?.output, "7");
  assert.equal(body.workflow, null);
  assert.equal(body.outputNodeId, null);
  assert.equal(toSceneImageProbePayload({ ...form, workflows: null }).workflows, null);
  const check = { source: "bound", digest: slot.hash, missingNodes: [], issues: [], unchecked: [] } as const;
  const result = evaluateImageConnectionTest({ reachable: true, workflowReady: false, models: [], devices: [],
    comfyuiVersion: null, missingNodes: ["BackgroundOnlyNode"], workflowChecks: [
      { ...check, kind: "person", name: slot.name, outputNodeId: "9", status: "ready" },
      { ...check, kind: "background", name: "背景.json", outputNodeId: "7", status: "invalid", missingNodes: ["BackgroundOnlyNode"] },
      { ...check, kind: "reference", name: "参考图.json", outputNodeId: "8", status: "unchecked", unchecked: ["5.image"] },
    ] });
  assert.equal(result.role, "alert");
  assert.match(result.text, /人物.*输出 9.*检查通过.*背景.*aaaaaaaa.*输出 7.*BackgroundOnlyNode.*参考图.*试画确认/);
  const verified = { reachable: true, workflowReady: true, models: ["moss"], devices: [], comfyuiVersion: null,
    missingNodes: [], workflowChecks: [{ ...check, kind: "person", name: null, source: "builtin", outputNodeId: "9", status: "ready" }] };
  assert.match(evaluateImageConnectionTest(verified, "moss", 3).text, /已确认模型.*人物.*输出 9/);
  assert.equal(evaluateImageConnectionTest(verified, "missing", 3).role, "alert");
  assert.equal(evaluateImageConnectionTest(verified, "missing", 3, true).role, "status");
});

const saved = {
  serviceId: "svc-1",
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
  outputNodeId: null
};

test("createImageForm 用默认值填补未配置的角色", async () => {
  const { createImageForm } = await load();
  const form = createImageForm(null);
  assert.equal(form.serviceId, "");
  assert.equal(form.modelType, "text2img");
  assert.equal(form.width, 1024);
  assert.equal(form.height, 1024);
  assert.equal(form.steps, 25);
  assert.equal(form.cfg, 2.5);
  assert.equal(form.sampler, "er_sde");
  assert.equal(form.scheduler, "simple");
  assert.equal(form.seed, null);
  assert.deepEqual(form.outfitPrompts, {});
  assert.equal(form.workflow, null);
});

test("createImageForm 复制已保存配置，不共享 outfitPrompts 引用", async () => {
  const { createImageForm } = await load();
  const form = createImageForm(saved);
  assert.equal(form.modelPath, "/models/MOSS-Image-Base");
  assert.equal(form.outfitPrompts["outfit-1"], "米色风衣");
  form.outfitPrompts["outfit-1"] = "改过的";
  assert.equal(saved.outfitPrompts["outfit-1"], "米色风衣");
});

test("toImagePayload 去空白并丢掉空的服饰提示词", async () => {
  const { createImageForm, toImagePayload, withOutfitPrompt } = await load();
  let form = createImageForm(saved);
  form = withOutfitPrompt(form, "outfit-2", "   ");
  form = withOutfitPrompt(form, "outfit-3", " 深色长裤 ");
  form.modelPath = "  /models/MOSS-Image-SFT  ";
  const payload = toImagePayload(form);
  assert.equal(payload.modelPath, "/models/MOSS-Image-SFT");
  assert.deepEqual(payload.outfitPrompts, {
    "outfit-1": "米色风衣",
    "outfit-3": "深色长裤"
  });
  assert.equal(payload.modelType, "text2img");
  assert.equal(payload.seed, 7);
});

test("validateImageForm 拦住缺服务、缺模型目录与越界参数", async () => {
  const { createImageForm, validateImageForm } = await load();
  const empty = validateImageForm(createImageForm(null));
  assert.deepEqual(
    empty.map(issue => issue.code),
    ["SERVICE_REQUIRED", "MODEL_PATH_REQUIRED"]
  );

  const form = {
    ...createImageForm(saved),
    width: 1000,
    height: 4096,
    steps: 0,
    cfg: 31,
    seed: -1
  };
  const codes = validateImageForm(form).map(issue => issue.code);
  assert.ok(codes.includes("SIZE_NOT_ALIGNED"));
  assert.ok(codes.includes("SIZE_OUT_OF_RANGE"));
  assert.ok(codes.includes("STEPS_OUT_OF_RANGE"));
  assert.ok(codes.includes("CFG_OUT_OF_RANGE"));
  assert.ok(codes.includes("SEED_OUT_OF_RANGE"));
});

test("validateImageForm 接受符合 MOSS-Image 约束的配置", async () => {
  const { createImageForm, validateImageForm } = await load();
  assert.deepEqual(validateImageForm(createImageForm(saved)), []);
  assert.deepEqual(
    validateImageForm({ ...createImageForm(saved), seed: null }),
    []
  );
});

test("describeImageSummary 标出未配置与不可用", async () => {
  const { describeImageSummary } = await load();
  assert.equal(
    describeImageSummary({ settings: null, service: null, configured: false }),
    "这个角色还没有配置生图服务。"
  );
  const unavailable = describeImageSummary({
    settings: saved,
    service: null,
    configured: false
  });
  assert.ok(unavailable.startsWith("不可用 · 服务已被删除"));
  const ready = describeImageSummary({
    settings: saved,
    service: { serviceId: "svc-1", name: "本机 ComfyUI", enabled: true, baseUrl: "http://127.0.0.1:8188" },
    configured: true
  });
  assert.equal(ready, "本机 ComfyUI · 文生图 · 768×1024 · 40 steps");
});

test("summarizeImageProbe 区分就绪、缺节点与连不上", async () => {
  const { summarizeImageProbe } = await load();
  assert.equal(
    summarizeImageProbe({
      reachable: true,
      comfyuiVersion: "0.3.60",
      devices: ["cuda:0"],
      workflowReady: true,
      missingNodes: [],
      models: ["a", "b"]
    }),
    "工作流就绪 · ComfyUI 0.3.60 · 探测到 2 个可用模型"
  );
  assert.equal(
    summarizeImageProbe({
      reachable: true,
      comfyuiVersion: null,
      devices: [],
      workflowReady: false,
      missingNodes: ["MOSSImageHFLoader", "EmptyFlux2LatentImage"],
      models: []
    }),
    "工作流还缺节点：MOSSImageHFLoader、EmptyFlux2LatentImage"
  );
  assert.equal(
    summarizeImageProbe({
      reachable: false,
      comfyuiVersion: null,
      devices: [],
      workflowReady: false,
      missingNodes: [],
      models: []
    }),
    "连不上服务。"
  );
});

test("describeImageFailure 优先用已知错误码的说明", async () => {
  const { describeImageFailure } = await load();
  assert.equal(
    describeImageFailure("IMAGE_GENERATION_TIMEOUT", "raw"),
    "出图超时。首次加载模型可能较慢，可以调大等待上限。"
  );
  assert.equal(
    describeImageFailure("ROLES_NOT_STOPPED", "raw"),
    "还有角色处于活动状态，请先暂停相关角色后再修改全局生图服务。"
  );
  assert.equal(describeImageFailure("SOMETHING_NEW", "服务返回 500"), "服务返回 500");
  assert.equal(describeImageFailure(null, ""), "操作失败，请重试。");
});

test("toSceneImagePreviewPayload 与 toImageServiceProbePayload 构造草稿请求载荷", async () => {
  const {
    createImageForm,
    toSceneImagePreviewPayload,
    toImageServiceProbePayload,
  } = await load();
  const form = createImageForm(saved);
  form.modelPath = "  /models/MOSS-Draft  ";
  form.width = 512;
  const preview = toSceneImagePreviewPayload(form, {
    prompt: "  雨夜咖啡馆  ",
    outfitId: "  outfit-1  ",
  });
  assert.equal(preview.prompt, "雨夜咖啡馆");
  assert.equal(preview.outfitId, "outfit-1");
  assert.equal(preview.settings.modelPath, "/models/MOSS-Draft");
  assert.equal(preview.settings.width, 512);

  const probeNew = toImageServiceProbePayload({
    baseUrl: " http://127.0.0.1:8188 ",
    secret: "draft-token",
    timeoutMs: 30000,
  });
  assert.deepEqual(probeNew, {
    config: {
      protocol: "comfyui",
      baseUrl: "http://127.0.0.1:8188",
      timeoutMs: 30000,
    },
    secret: "draft-token",
  });
});

test("imageServiceSnapshotKey 随启用状态、连接参数或修改代次变化而失配", async () => {
  const { imageServiceSnapshotKey, describeImageFailure } = await load();
  const base = {
    serviceId: "svc-1",
    enabled: true,
    updatedAt: "2026-11-14T10:00:00.000Z",
    config: { protocol: "comfyui", baseUrl: "http://127.0.0.1:8188", timeoutMs: 30000 },
    credential: { status: "unset", reference: null },
  };
  const key0 = imageServiceSnapshotKey(base, 0);
  assert.equal(imageServiceSnapshotKey(null), "");
  assert.notEqual(key0, "");
  assert.equal(key0, imageServiceSnapshotKey({ ...base }, 0));
  assert.notEqual(key0, imageServiceSnapshotKey({ ...base, enabled: false }, 0));
  assert.notEqual(
    key0,
    imageServiceSnapshotKey({ ...base, config: { ...base.config, baseUrl: "http://127.0.0.1:8189" } }, 0),
  );
  assert.notEqual(
    key0,
    imageServiceSnapshotKey({ ...base, config: { ...base.config, timeoutMs: 60000 } }, 0),
  );
  assert.notEqual(
    key0,
    imageServiceSnapshotKey({ ...base, credential: { status: "inline", reference: null } }, 0),
  );
  assert.notEqual(key0, imageServiceSnapshotKey(base, 1));
  assert.notEqual(
    key0,
    imageServiceSnapshotKey(
      { ...base, config: { ...base.config, modelName: "moss-v1.safetensors" } },
      0,
    ),
  );
  assert.equal(describeImageFailure("OUTFIT_NOT_FOUND", ""), "当前选择的服饰不存在，刷新后重试。");
  assert.equal(
    describeImageFailure("SCENE_IMAGE_ANCHOR_IMAGE_REQUIRED", ""),
    "还没有可用的角色锚点图片，请先在外观中导入立绘或点击旁边的参考图上传。",
  );
  assert.equal(
    describeImageFailure("SCENE_IMAGE_CHAT_MODEL_REQUIRED", ""),
    "当前角色还没有绑定并启用对话模型，请先在「模型 -> 对话」中配置并保存。",
  );
});

test("savedImageModelOf、toImageServiceProbePayload 与 evaluateImageConnectionTest 支持默认模型校验", async () => {
  const {
    savedImageModelOf,
    toImageServiceProbePayload,
    evaluateImageConnectionTest,
  } = await load();

  assert.equal(savedImageModelOf(null), "");
  assert.equal(savedImageModelOf({ config: { modelName: "  moss_image.safetensors  " } }), "moss_image.safetensors");

  const payload = toImageServiceProbePayload({
    serviceId: "svc-1",
    baseUrl: "http://127.0.0.1:8188",
    modelName: " moss_image.safetensors ",
  });
  assert.deepEqual(payload, {
    serviceId: "svc-1",
    config: {
      protocol: "comfyui",
      baseUrl: "http://127.0.0.1:8188",
      modelName: "moss_image.safetensors",
    },
  });

  assert.deepEqual(evaluateImageConnectionTest({ reachable: false }, "", 12), {
    role: "alert",
    text: "测试失败：连不上服务。",
  });
  assert.deepEqual(
    evaluateImageConnectionTest(
      { reachable: true, workflowReady: false, missingNodes: ["CheckpointLoaderSimple"], models: [] },
      "",
      15,
    ),
    {
      role: "alert",
      text: "工作流还缺节点：CheckpointLoaderSimple",
    },
  );
  const twoModelsProbe = {
    reachable: true,
    comfyuiVersion: "0.3.60",
    workflowReady: true,
    missingNodes: [],
    models: ["moss-v1.safetensors", "moss-v2.safetensors"],
  };
  assert.deepEqual(evaluateImageConnectionTest(twoModelsProbe, "", 18), {
    role: "status",
    text: "测试通过 · 工作流就绪 · ComfyUI 0.3.60 · 探测到 2 个模型 · 18 ms",
  });
  assert.deepEqual(evaluateImageConnectionTest(twoModelsProbe, "moss-v2.safetensors", 19), {
    role: "status",
    text: "测试通过 · ComfyUI 0.3.60 · 已确认模型「moss-v2.safetensors」· 19 ms",
  });
  assert.deepEqual(evaluateImageConnectionTest(twoModelsProbe, "missing-model.safetensors", 20), {
    role: "alert",
    text: "工作流就绪 · ComfyUI 0.3.60 · 20 ms，但探测列表中未找到「missing-model.safetensors」",
  });
  assert.deepEqual(evaluateImageConnectionTest(twoModelsProbe, "custom-node-model", 21, true), {
    role: "status",
    text: "测试通过 · 工作流就绪 · ComfyUI 0.3.60 · 探测到 2 个模型 · 21 ms",
  });
});

test("imageServiceIssues 按字段拆分名称、地址与凭据原因", async () => {
  const { imageServiceIssues } = await load();
  assert.deepEqual(
    imageServiceIssues({ name: "  ", baseUrl: "" }).map((item) => [item.field, item.message]),
    [
      ["name", "请填写名称。"],
      ["baseUrl", "请填写服务地址。"]
    ]
  );
  assert.deepEqual(
    imageServiceIssues(
      { name: "本机 ComfyUI", baseUrl: "http://127.0.0.1:8188" },
      { credentialMessage: "换了站点，请重新填写密钥。" },
    ),
    [{ field: "credential", message: "换了站点，请重新填写密钥。" }],
    "凭据原因由调用方按站点与密钥状态注入"
  );
  assert.deepEqual(imageServiceIssues({ name: "本机 ComfyUI", baseUrl: "http://127.0.0.1:8188" }), []);
});

test("imageFieldErrors 每个字段只保留首条原因", async () => {
  const { createImageForm, validateImageForm, imageFieldErrors } = await load();
  const form = {
    ...createImageForm(saved),
    width: 1000,
    height: 4096,
    steps: 0,
    cfg: 31,
    seed: -1,
  };
  assert.deepEqual(imageFieldErrors(validateImageForm(form)), {
    width: "宽度必须是 16 的倍数",
    height: "高度需在 256～2048 之间",
    steps: "步数需为 1～150 的整数",
    cfg: "CFG 需在 0～30 之间",
    seed: "种子需为 0～2147483647 的整数",
  });
});

test("syncImageFormServices 自动选中首个可用生图服务并补全默认模型，同时保留已有草稿", async () => {
  const { createImageForm, syncImageFormServices } = await load();
  const initial = createImageForm(null);
  assert.equal(syncImageFormServices(initial, []), initial);

  const services = [
    { serviceId: "img-disabled", enabled: false, config: { modelName: "disabled.safetensors" } },
    { serviceId: "img-enabled", enabled: true, config: { modelName: "moss-v1.safetensors" } },
  ];
  const picked = syncImageFormServices(initial, services);
  assert.equal(picked.serviceId, "img-enabled");
  assert.equal(picked.modelPath, "moss-v1.safetensors");
  assert.equal(syncImageFormServices(picked, services), picked);

  // 已填写模型草稿或已绑定已删除服务时，不得静默改写。
  const customDraft = { ...picked, modelPath: "custom.safetensors" };
  assert.equal(syncImageFormServices(customDraft, services), customDraft);
  const missing = createImageForm({ ...initial, serviceId: "img-missing" });
  assert.equal(syncImageFormServices(missing, services), missing);
});

test("img2img、自动生成配置校验、摘要与参考图错误文案正确", async () => {
  const { createImageForm, toImagePayload, validateImageForm, describeImageSummary, describeImageFailure } = await load();
  const img2imgSaved = {
    ...saved,
    modelType: "img2img",
    autoGenerateEnabled: true,
    autoCooldownMinutes: 15,
    workflow: { "1": { class_type: "LoadImage", inputs: { image: "a.png" } } },
    outputNodeId: "1",
  };
  const form = createImageForm(img2imgSaved);
  assert.equal(form.modelType, "img2img");
  assert.equal(form.autoGenerateEnabled, true);
  assert.equal(form.autoCooldownMinutes, 15);
  const payload = toImagePayload(form);
  assert.equal(payload.modelType, "img2img");
  assert.equal(payload.autoGenerateEnabled, true);
  assert.equal(payload.autoCooldownMinutes, 15);
  assert.deepEqual(validateImageForm(form), []);

  const missingWorkflow = validateImageForm({ ...form, workflow: null }).map(issue => issue.code);
  assert.ok(missingWorkflow.includes("SCENE_REFERENCE_WORKFLOW_REQUIRED"));
  const badCooldown = validateImageForm({ ...form, autoCooldownMinutes: 10081 }).map(issue => issue.code);
  assert.ok(badCooldown.includes("INVALID_AUTO_COOLDOWN"));
  const negativeCooldown = validateImageForm({ ...form, autoCooldownMinutes: -1 }).map(issue => issue.code);
  assert.ok(negativeCooldown.includes("INVALID_AUTO_COOLDOWN"));

  assert.equal(
    describeImageSummary({
      settings: img2imgSaved,
      service: { serviceId: "svc-1", name: "本机 ComfyUI", enabled: true, baseUrl: "http://127.0.0.1:8188" },
      configured: true,
    }),
    "本机 ComfyUI · 图生图 · 768×1024 · 40 steps",
  );

  for (const code of [
    "SCENE_REFERENCE_WORKFLOW_REQUIRED",
    "SCENE_REFERENCE_MISSING",
    "SCENE_REFERENCE_UNAVAILABLE",
    "SCENE_REFERENCE_TOO_LARGE",
    "SCENE_BACKGROUND_WORKFLOW_REQUIRED",
  ]) {
    const text = describeImageFailure(code, "fallback");
    assert.notEqual(text, "fallback");
    assert.ok(text.length > 0);
  }
});
