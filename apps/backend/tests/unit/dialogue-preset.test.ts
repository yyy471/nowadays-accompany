import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILTIN_SCENE_GROUP_KEYS,
  buildManualDialoguePreset,
  createDefaultRoleDialoguePresetConfig,
  importDialoguePreset,
  renderDialoguePresetText,
  resolveEffectiveRolePreset,
  SYSTEM_DIALOGUE_PRESET_ID,
} from "../../src/domain/dialogue-preset.js";

test("importDialoguePreset 兼容 v1、v2 与 SillyTavern 格式并记录跳过原因", () => {
  const v2 = importDialoguePreset("rpg.json", {
    version: 2,
    name: "奇幻 RPG",
    defaultDialogueMode: "story",
    items: [
      { id: "world", title: "世界观", kind: "prompt", text: "{{char}} 身处浮空城，向 {{user}} 报到。", enabled: true },
      {
        id: "hp",
        title: "生命值",
        kind: "custom_scene",
        text: "每轮输出当前生命值",
        enabled: true,
        showInDialogue: true,
        customSchema: { key: "hp", valueKind: "text" },
      },
      {
        id: "panel",
        title: "状态栏",
        kind: "tag_capture",
        text: "总结角色状态",
        enabled: true,
        showInDialogue: false,
        captureTags: { open: "<status>", close: "</status>" },
      },
    ],
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.items.length, 3);
  assert.equal(v2.items[0]?.kind, "prompt");
  assert.equal(v2.items[0]?.showInDialogue, false);
  assert.equal(v2.items[1]?.customSchema?.key, "hp");
  assert.equal(v2.items[2]?.captureTags?.open, "<status>");
  assert.equal(renderDialoguePresetText(v2.items[0]!.text, "阿尔"), "阿尔 身处浮空城，向 用户 报到。");

  const tavern = importDialoguePreset("酒馆.json", {
    prompts: [
      { identifier: "a", name: "背景", content: "测试正文" },
      { identifier: "b", name: "标记", marker: true },
      { identifier: "c", name: "宏", content: "{{lastMessage}}" },
    ],
    prompt_order: [{ character_id: 100001, order: [
      { identifier: "a", enabled: true },
      { identifier: "b", enabled: true },
      { identifier: "c", enabled: true },
    ] }],
  });
  assert.deepEqual(tavern.skipped, ["标记", "宏"]);
  assert.equal(tavern.skippedDetails?.length, 2);
  assert.equal(tavern.items.length, 1);
});

test("buildManualDialoguePreset 校验自定义键名、冲突与标签合法性", () => {
  assert.throws(
    () =>
      buildManualDialoguePreset({
        name: "非法键",
        description: "",
        items: [
          {
            id: "bad",
            title: "冲突",
            kind: "custom_scene",
            text: "测试",
            enabled: true,
            customSchema: { key: "timeAndScene", valueKind: "text" },
          },
        ],
      }),
    /DIALOGUE_PRESET_CUSTOM_KEY_INVALID|冲突/,
  );

  assert.throws(
    () =>
      buildManualDialoguePreset({
        name: "非法标签",
        description: "",
        items: [
          {
            id: "bad_tag",
            title: "冲突标签",
            kind: "tag_capture",
            text: "测试",
            enabled: true,
            captureTags: { open: "[[nd:foo]]", close: "[[/nd:foo]]" },
          },
        ],
      }),
    /DIALOGUE_PRESET_TAG_INVALID|\[\[nd:/,
  );
});

test("resolveEffectiveRolePreset 支持 7 个统一分组、自由叠加与读写分离判定", () => {
  const config = createDefaultRoleDialoguePresetConfig("2026-12-01T00:00:00.000Z", {
    dialogueMode: "story",
    storyAutoContinue: true,
    explicitSceneLedgerEnabled: false,
  });
  assert.equal(config.presetId, SYSTEM_DIALOGUE_PRESET_ID);
  assert.equal(BUILTIN_SCENE_GROUP_KEYS.length, 7);

  // 仅启用 user_locked 时：有场景上下文（只读注入），但不可由模型写入 [[nd:scene]]。
  config.builtinGroups.user_locked = { enabled: true, showInDialogue: true };
  config.guardrailsEnabled = false;
  const userLockedOnly = resolveEffectiveRolePreset(config);
  assert.equal(userLockedOnly.hasAnyEnabledBuiltinGroup, true);
  assert.equal(userLockedOnly.hasAnyWritableBuiltinGroup, false);
  assert.equal(userLockedOnly.hasAnyWritableSceneOutput, false);
  assert.equal(userLockedOnly.hasAnySceneFeatureForGuardrails, true);
  assert.equal(userLockedOnly.guardrailsEnabled, false);

  // 绑定带自定义结构化字段与抓标签条目的预设副本，同时保留故事模式与部分系统分组。
  config.presetSnapshot = buildManualDialoguePreset({
    name: "冒险状态",
    description: "",
    items: [
      { id: "p1", title: "文风", kind: "prompt", text: "冷峻写实。", enabled: true },
      {
        id: "rpg_bag",
        title: "背包",
        kind: "custom_scene",
        text: "记录携带物",
        enabled: true,
        showInDialogue: true,
        customSchema: { key: "bag", valueKind: "list" },
      },
      {
        id: "tag1",
        title: "面板",
        kind: "tag_capture",
        text: "输出状态块",
        enabled: true,
        showInDialogue: false,
        captureTags: { open: "<stat>", close: "</stat>" },
      },
    ],
  });
  config.presetId = config.presetSnapshot.id;
  const resolved = resolveEffectiveRolePreset(config);
  assert.equal(resolved.promptItems.length, 1);
  assert.equal(resolved.customSceneItems.length, 1);
  assert.equal(resolved.hasAnyWritableSceneOutput, true);
  assert.equal(resolved.visibleCustomKeys.has("bag"), true);
  assert.equal(resolved.visibleCaptureIds.has("tag1"), false);
  assert.equal(resolved.captureSpecs.length, 1);
});
