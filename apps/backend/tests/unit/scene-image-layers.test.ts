import assert from "node:assert/strict";
import test from "node:test";
import { availableSceneImageLayers, ComfyUiImageGenerator } from "../../src/scene/comfyui-generator.js";
import { sceneImageSettingsSchema } from "../../src/domain/scene-image-settings.js";
import {
  defaultComfyWorkflow,
  type ComfyWorkflow,
} from "../../src/scene/comfyui-workflow.js";

/** 最小图生图工作流：输出分支里恰好一个 LoadImage 服饰参考输入。 */
function referenceWorkflow(): ComfyWorkflow {
  return {
    "1": { class_type: "LoadImage", inputs: { image: "reference.png" } },
    "2": {
      class_type: "ImageScale",
      inputs: { image: ["1", 0], width: 1024, height: 1024 },
    },
    "3": { class_type: "VAELoader", inputs: { vae_name: "vae.safetensors" } },
    "4": {
      class_type: "VAEEncode",
      inputs: { pixels: ["2", 0], vae: ["3", 0] },
    },
    "5": {
      class_type: "KSampler",
      inputs: {
        model: ["3", 0],
        positive: ["7", 0],
        negative: ["7", 0],
        latent_image: ["4", 0],
      },
    },
    "6": {
      class_type: "CLIPTextEncode",
      inputs: { text: "", clip: ["3", 0] },
    },
    "7": { class_type: "CLIPTextEncode", inputs: { text: "", clip: ["3", 0] } },
    "8": {
      class_type: "VAEDecode",
      inputs: { samples: ["5", 0], vae: ["3", 0] },
    },
    "9": {
      class_type: "SaveImage",
      inputs: { images: ["8", 0], filename_prefix: "reference" },
    },
  };
}

test("文生图两层都可用，不需要服饰参考图", () => {
  const result = availableSceneImageLayers(
    {
      modelType: "text2img",
      workflow: null,
      outputNodeId: null,
      modelPath: "offline.safetensors",
    },
    false,
  );
  assert.deepEqual(result.layers, ["background", "full_scene"]);
  assert.deepEqual(result.unavailable, []);
});

test("按用途绑定后映射无效的图层不列为可用，正式生成也在提交前拒绝", async () => {
  const slot = { name: "private-folder/name.json", hash: "a".repeat(64), source: "file", output: "11",
    graph: defaultComfyWorkflow(), negativeMode: "keep", mapping: { prompt: "4.text" } };
  const now = new Date().toISOString();
  const settings = { roleId: "role", updatedAt: now, ...sceneImageSettingsSchema.parse({
    serviceId: "local", modelType: "text2img",
    workflows: { person: slot, background: { ...slot, mapping: { prompt: "404.text" } } },
  }) };
  const result = availableSceneImageLayers(settings, false);
  assert.deepEqual(result.layers, ["full_scene"]);
  assert.equal(result.unavailable[0]?.layer, "background");
  assert.match(result.unavailable[0]!.reason, /映射无效/);
  assert.doesNotMatch(result.unavailable[0]!.reason, /private-folder/);
  await assert.rejects(new ComfyUiImageGenerator().generate({
    settings, token: undefined, service: { serviceId: "local", name: "local", enabled: true, createdAt: now, updatedAt: now,
      config: { protocol: "comfyui", baseUrl: "http://127.0.0.1:1" } },
  }, "测试", undefined, undefined, "background"), { code: "IMAGE_WORKFLOW_INVALID" });
});

test("图生图无工作流时 MOSS 模型回退纯背景，中文说明指出整幅图需要工作流", () => {
  const result = availableSceneImageLayers(
    {
      modelType: "img2img",
      workflow: null,
      outputNodeId: null,
      modelPath: "moss_image_sft_int8.safetensors",
    },
    true,
  );
  assert.deepEqual(result.layers, ["background"]);
  assert.ok(result.unavailable.some(
    (item) =>
      item.layer === "full_scene" &&
      /图生图需要导入带 LoadImage 的 ComfyUI API 工作流/.test(item.reason),
  ));
});

test("图生图无工作流且非 MOSS 模型时没有可用图层，并给出可展示原因", () => {
  const result = availableSceneImageLayers(
    {
      modelType: "img2img",
      workflow: null,
      outputNodeId: null,
      modelPath: "offline.safetensors",
    },
    false,
  );
  assert.deepEqual(result.layers, []);
  assert.equal(result.unavailable.length, 2);
  assert.ok(result.unavailable.every((item) => item.reason.length > 0));
});

test("内置 MOSS 工作流不含 LoadImage 时只支持纯背景", () => {
  const result = availableSceneImageLayers(
    {
      modelType: "img2img",
      workflow: defaultComfyWorkflow() as unknown as Record<string, unknown>,
      outputNodeId: null,
      modelPath: "offline.safetensors",
    },
    true,
  );
  assert.deepEqual(result.layers, ["background"]);
  assert.ok(result.unavailable.some((item) => item.layer === "full_scene"));
});

test("带 LoadImage 的图生图工作流在有参考图时两层都可用", () => {
  const result = availableSceneImageLayers(
    {
      modelType: "img2img",
      workflow: referenceWorkflow() as unknown as Record<string, unknown>,
      outputNodeId: null,
      modelPath: "moss_image_sft_int8.safetensors",
    },
    true,
  );
  assert.deepEqual(result.layers, ["background", "full_scene"]);
  assert.deepEqual(result.unavailable, []);
});

test("图生图工作流可用但目标服饰缺少参考图时只支持纯背景", () => {
  const result = availableSceneImageLayers(
    {
      modelType: "img2img",
      workflow: referenceWorkflow() as unknown as Record<string, unknown>,
      outputNodeId: null,
      modelPath: "moss_image_sft_int8.safetensors",
    },
    false,
  );
  assert.deepEqual(result.layers, ["background"]);
  assert.ok(result.unavailable.some(
    (item) =>
      item.layer === "full_scene" &&
      /目标回复的服饰没有可用的图生图参考图/.test(item.reason),
  ));
});

test("型号禁用参考图时，即使已上传服饰，图层菜单也不能误导用户重复上传", () => {
  const result = availableSceneImageLayers({
    modelType: "img2img", workflow: referenceWorkflow() as unknown as Record<string, unknown>,
    outputNodeId: null, modelPath: "moss_image_sft_int8.safetensors",
  }, true, 0);
  assert.deepEqual(result.layers, ["background"]);
  assert.equal(result.unavailable[0]!.layer, "full_scene");
  assert.match(result.unavailable[0]!.reason, /默认模型 → 管理可选型号/);
});

test("文生图的自定义工作流不可解析时也不提供图层", () => {
  const result = availableSceneImageLayers(
    {
      modelType: "text2img",
      workflow: { "1": { class_type: "SaveImage" } },
      outputNodeId: null,
      modelPath: "offline.safetensors",
    },
    false,
  );
  assert.deepEqual(result.layers, []);
  assert.equal(result.unavailable.length, 2);
});

test("无效工作流两层都不可用，原因来自实际工作流校验", () => {
  const result = availableSceneImageLayers(
    {
      modelType: "img2img",
      workflow: { "1": { class_type: "LoadImage" } },
      outputNodeId: null,
      modelPath: "moss_image_sft_int8.safetensors",
    },
    true,
  );
  assert.deepEqual(result.layers, []);
  assert.equal(result.unavailable.length, 2);
  assert.ok(result.unavailable.every((item) => /节点 1 缺少 inputs/.test(item.reason)));
});
