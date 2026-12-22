import assert from "node:assert/strict";
import test from "node:test";
import {
  composeShotImagePrompt,
  resolveSceneImageGenerationPrompt,
  SCENE_PAINTING_STYLE,
  SCENE_CLOSING_DAILY,
  SCENE_CLOSING_INTIMATE,
} from "../../src/scene/comfyui-generator.js";
import { classifyShotTone, strongerShotTone } from "../../src/scene/shot-tone.js";
import type { SceneShot } from "../../src/domain/scene-image.js";
import type { SceneImageSettingsRecord } from "../../src/domain/scene-image-settings.js";

/** 最小可用设置：只保留拼装会用到的字段。 */
function settings(overrides: Partial<SceneImageSettingsRecord> = {}): SceneImageSettingsRecord {
  return {
    roleId: "role-1",
    serviceId: "service-1",
    modelType: "text2img",
    modelPath: "moss_image_sft_int8_convrot.safetensors",
    basePrompt: "银灰长发，琥珀色眼睛，身形修长。",
    negativePrompt: "",
    outfitPrompts: { "outfit-a": "米色风衣，及膝，袖口收紧" },
    width: 832,
    height: 1216,
    steps: 40,
    cfg: 5.5,
    sampler: "er_sde",
    scheduler: "simple",
    seed: null,
    workflow: null,
    outputNodeId: null,
    updatedAt: "2026-12-02T00:00:00.000Z",
    autoGenerateEnabled: false,
    autoCooldownMinutes: 30,
    ...overrides,
  } as SceneImageSettingsRecord;
}

const shot: SceneShot = {
  scene: "深夜的出租屋卧室，床头灯亮着，床褥凌乱。",
  characterActions: [
    { name: "林晚", position: "仰躺在床铺中央", action: "双腿朝镜头大幅张开", expression: "眼尾泛红" },
  ],
  composition: "近距离俯视，主体居中偏下。",
  lighting: "右侧床头灯暖黄侧光。",
  focus: { subject: "林晚", region: "腿心", position: "画面中下部", ratio: "四分之一", occlusion: "未被遮挡" },
};

test("尺度判定：日常文本判 daily，强词判 explicit，两个亲密词判 intimate", () => {
  assert.equal(classifyShotTone({ text: ["她把书放回书架，转身去泡茶。"] }), "daily");
  assert.equal(classifyShotTone({ text: ["他进入她的体内，她低声呻吟。"] }), "explicit");
  assert.equal(classifyShotTone({ text: ["她靠进他怀里，脸颊发烫。"] }), "intimate");
  // 显式档位优先，不再做关键词判定
  assert.equal(classifyShotTone({ text: [], declared: "intimate" }), "intimate");
});

test("尺度合并取更高一档", () => {
  assert.equal(strongerShotTone("daily", "intimate"), "intimate");
  assert.equal(strongerShotTone("explicit", "intimate"), "explicit");
  assert.equal(strongerShotTone("daily", "daily"), "daily");
});

test("八节模板：顺序、标题、定格服饰取代默认服装", () => {
  const prompt = composeShotImagePrompt({
    settings: settings(),
    layerMode: "full_scene",
    shot,
    cast: [{ name: "林晚", appearance: "银灰长发", clothing: "风衣滑落到臂弯，胸口露出" }],
    tone: "intimate",
    width: 832,
    height: 1216,
  });
  const sections = prompt.split("\n\n");
  assert.equal(sections[0]!.startsWith(SCENE_PAINTING_STYLE), true);
  for (const title of ["【人物设定】", "【服装设计】", "【人物动作】", "【背景场景】", "【光影与画面】", "【构图要求】"]) {
    assert.equal(prompt.includes(title), true, `缺少 ${title}`);
  }
  assert.equal(sections.at(-1), SCENE_CLOSING_INTIMATE);
  assert.equal(prompt.includes("【服装设计】林晚：风衣滑落到臂弯，胸口露出"), true);
  assert.equal(prompt.includes("焦点=林晚（腿心），位于画面中下部，约占四分之一，未被遮挡"), true);
  assert.equal(prompt.includes("832×1216 竖版构图"), true);
});

test("两档的动作约束不同：日常保 POV 边缘，亲密要求不遮挡焦点", () => {
  const daily = composeShotImagePrompt({
    settings: settings(),
    layerMode: "full_scene",
    shot,
    tone: "daily",
    width: 1024,
    height: 1024,
  });
  const intimate = composeShotImagePrompt({
    settings: settings(),
    layerMode: "full_scene",
    shot,
    tone: "intimate",
    width: 1024,
    height: 1024,
  });
  assert.equal(daily.includes("不得遮挡主体的五官、手部与重点动作"), true);
  assert.equal(intimate.includes("不得遮挡或压住焦点部位"), true);
  assert.equal(daily.includes(SCENE_CONTACT_ALLOWANCE_TEXT), false);
  assert.equal(intimate.includes(SCENE_CONTACT_ALLOWANCE_TEXT), true);
  assert.equal(daily.endsWith(SCENE_CLOSING_DAILY), true);
});

const SCENE_CONTACT_ALLOWANCE_TEXT = "画面允许呈现明确的身体接触与裸露";

test("无结构化镜头时保持旧四段拼装（向后兼容）", () => {
  const prompt = resolveSceneImageGenerationPrompt({
    settings: settings(),
    layerMode: "full_scene",
    prompt: "雨夜街头，远处有霓虹",
    cast: [{ name: "林晚", appearance: "银灰长发，琥珀色眼睛", clothing: "米色风衣" }],
  });
  assert.deepEqual(
    prompt.split("\n"),
    [
      SCENE_PAINTING_STYLE,
      "林晚，银灰长发，琥珀色眼睛。人物的眼睫和眼角勾勒细致，眼睛有多层透明色泽与细小高光，发丝精细分层，皮肤明暗过渡柔和。",
      "林晚，米色风衣",
      "雨夜街头，远处有霓虹",
    ],
  );
});

test("未穿默认服装时不会带回衣柜锚点", () => {
  const prompt = resolveSceneImageGenerationPrompt({
    settings: settings(),
    layerMode: "full_scene",
    prompt: "旧式散文不应再出现于最终提示词",
    cast: [{ name: "林晚", appearance: "银灰长发", clothing: "未着衣物" }],
    shot,
    shotTone: "intimate",
    canvas: { width: 832, height: 1216 },
  });
  assert.doesNotMatch(prompt, /米色风衣|袖口收紧/);
  assert.equal(prompt.includes("旧式散文不应再出现于最终提示词"), false);
  assert.equal(prompt.includes("【服装设计】林晚：未着衣物"), true);
  assert.equal(prompt.includes("【构图要求】832×1216 竖版构图"), true);
});

test("缺少人物规划时，文生图只采用目标回复中的服装信息", () => {
  const prompt = resolveSceneImageGenerationPrompt({
    settings: settings(),
    layerMode: "full_scene",
    prompt: "用户第一人称视角（POV），她换上蓝色雨衣。",
  });
  assert.match(prompt, /蓝色雨衣/);
  assert.doesNotMatch(prompt, /米色风衣|袖口收紧/);
});

test("暗场的光源与远处焦点不受模板强制提亮、居中或虚化", () => {
  const prompt = resolveSceneImageGenerationPrompt({
    settings: settings(), layerMode: "full_scene", prompt: "车站停电", shotTone: "daily",
    cast: [{ name: "站长", appearance: "短发", clothing: "制服" }],
    shot: { scene: "深夜车站", characterActions: [{ name: "站长", action: "举起信号灯", position: "左侧边缘" }],
      lighting: "只有远处车灯的蓝灰暗光。", composition: "沿铁轨望向远方", focus: { subject: "隧道出口" } },
  });
  assert.match(prompt, /左侧边缘/);
  assert.match(prompt, /焦点=隧道出口/);
  assert.match(prompt, /蓝灰暗光。/);
  assert.doesNotMatch(prompt, /绝对视觉中心|明亮|清晰度低于人物/);
});
