import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { MessageSegmentRecord } from "../../src/domain/conversation.js";
import type { ModelEvent } from "../../src/domain/model.js";
import type {
  SceneImagePlanRecord,
  SceneImagePlannerInput,
  SceneImagePlannerPort,
  SceneImageSnapshotContext,
} from "../../src/domain/scene-image.js";
import { buildSceneImagePlanPrompt } from "../../src/scene/model-planner.js";
import {
  createEmptyWindowSceneState,
  type SceneChangeFlags,
  type WindowSceneState,
} from "../../src/domain/scene-ledger.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { FakeSceneImageGenerator } from "../../src/scene/fake-generator.js";
import {
  createFixtureWithModel,
  ScriptedChatModel,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

/**
 * DL-210 阶段 3：过场图规划器与场景账本联动。
 *
 * 覆盖提示词契约（固定样貌／穿着增量／配角档案／不泄露 subtext、第一人称
 * POV 与双人镜头规则）以及服务侧最新轮／历史轮的快照选择：
 * 最新轮吃窗口当前账本（含用户手改），历史轮只读该消息保存的快照。
 */

function reply(text: string): ModelEvent[] {
  return [
    { type: "text_delta", text },
    { type: "completed", stopReason: "stop" },
  ];
}

function sceneTag(patch: Record<string, unknown>): string {
  return `\n[[nd:scene]]${JSON.stringify(patch)}[[/nd:scene]]`;
}

interface ListedReply {
  messageId: string;
  content: string;
  segmentIds: string[];
}

async function send(fixture: Fixture, content: string): Promise<ListedReply> {
  fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
    content,
    submissionId: randomUUID(),
    sourcePlatform: "nowadays",
  });
  await fixture.app.conversation.waitForIdle(fixture.roleId);
  const page = fixture.app.services.messages.list(
    fixture.roleId,
    fixture.windowId,
    null,
    50,
  );
  const assistant = page.items
    .filter((message) => message.sender === "assistant")
    .at(-1);
  assert.ok(assistant);
  const segments = page.segments.filter(
    (segment) => segment.messageId === assistant.messageId,
  );
  assert.ok(segments.length >= 1);
  return {
    messageId: assistant.messageId,
    content: assistant.content,
    segmentIds: segments.map((segment) => segment.segmentId),
  };
}

/** 记录规划输入并返回一个合法的区间；不消耗脚本化对话模型。 */
class RecordingPlanner implements SceneImagePlannerPort {
  readonly inputs: SceneImagePlannerInput[] = [];

  async plan(input: SceneImagePlannerInput): Promise<SceneImagePlanRecord> {
    this.inputs.push(input);
    const first = input.segments[0]!;
    const last = input.segments.at(-1)!;
    return {
      description: "按目标回复描绘画面的测试方案。",
      layerMode: input.requestedLayerMode ?? "background",
      startSegmentId: first.segmentId,
      endSegmentId: last.segmentId,
    };
  }
}

function segment(
  overrides: Partial<MessageSegmentRecord> = {},
): MessageSegmentRecord {
  return {
    segmentId: "segment-1",
    messageId: "message-1",
    windowId: "window-1",
    ordinal: 1,
    kind: "narration",
    text: "她站在窗边。",
    startOffset: 0,
    endOffset: 6,
    outfitId: null,
    spriteAssetId: null,
    homeAssetId: null,
    voiceEmotion: null,
    annotatedAt: null,
    createdAt: "2026-11-03T12:00:00.000Z",
    ...overrides,
  };
}

function plannerInput(
  sceneSnapshot: SceneImageSnapshotContext | null,
  options: { trigger?: "manual" | "auto" } = {},
): SceneImagePlannerInput {
  return {
    roleId: "role-1",
    windowId: "window-1",
    messageId: "message-1",
    executionId: "execution-1",
    content: "窗外的雨停了，她收起伞。",
    segments: [segment()],
    outfit: {
      outfitId: null,
      name: "深色长外套",
      description: "深色长外套与围巾",
      hasCharacterReference: false,
    },
    context: [],
    textAnchors: {
      roleName: "阿澄",
      appearance: "琥珀瞳，黑色短发",
      clothing: "深色长外套与围巾",
      previousScene: null,
    },
    requestedLayerMode: "full_scene",
    ...(sceneSnapshot === null ? {} : { sceneSnapshot }),
    ...(options.trigger === undefined ? {} : { trigger: options.trigger }),
  };
}

function snapshotState(): WindowSceneState {
  const state = createEmptyWindowSceneState("story");
  state.timeAndScene.storyTime = "当日下午";
  state.timeAndScene.location = "书房";
  state.timeAndScene.subLocation = "靠窗的书桌";
  state.timeAndScene.fixedAppearance = "深色木书架与旧地毯，窗边有一盏铜台灯";
  state.timeAndScene.weather = "小雨";
  state.timeAndScene.lightingAndEnv = "暖黄台灯";
  state.present = [
    {
      name: "阿澄",
      kind: "role",
      position: "书桌旁",
      action: "整理书页",
      holding: "旧书",
      appearanceDelta: "肩上披着灰色薄毯",
      mood: "安静",
      subtext: "她其实很怕被看穿",
    },
    {
      name: "主角",
      kind: "protagonist",
      position: "窗边",
      action: "站着",
      holding: "",
      appearanceDelta: "",
      mood: "",
      subtext: "",
    },
  ];
  state.spatialRelations = "书桌靠窗，阿澄在桌旁，主角在窗边。";
  state.characterProfiles = [
    {
      name: "管家",
      appearance: "灰白头发，深色马甲",
      clothing: "白衬衫与黑领结",
      status: "present",
      offscreenLocation: "",
      offscreenActivity: "",
      knowledgeBoundary: "",
    },
    {
      name: "送信人",
      appearance: "瘦高个",
      clothing: "旧雨披",
      status: "offscreen",
      offscreenLocation: "巷口",
      offscreenActivity: "",
      knowledgeBoundary: "",
    },
  ];
  return state;
}

const EMPTY_FLAGS: SceneChangeFlags = {
  locationChanged: false,
  charactersChanged: false,
  outfitChanged: false,
  lightingChanged: false,
  majorBeat: false,
  summary: "",
};

test("目标轮实际着装取代过场图的原套装锚点", () => {
  const state = snapshotState();
  for (const [kind, clothing, expected] of [
    ["modified", "只穿棉袜", "只穿棉袜"],
    ["nude", "", "无衣物，浴水遮挡"],
  ] as const) {
    state.roleAttire = {
      state: kind, baseOutfitId: "base-outfit", effectiveClothing: clothing,
      occlusionNote: "浴水遮挡", hairAndBodyDelta: "高马尾",
    };
    const prompt = buildSceneImagePlanPrompt(plannerInput({ state, changeFlags: null }));
    const payload = JSON.parse(prompt.user);
    assert.equal(payload.textAnchors.clothing, expected);
    assert.equal(payload.outfit.description, expected);
    assert.equal(payload.sceneSnapshot.roleAttire.hairAndBodyDelta, "高马尾");
    assert.doesNotMatch(prompt.user, /深色长外套/);
  }
});

test("旧快照接近 500 字符的造型事实完整进入生图规划与后续对话上下文", async () => {
  const { normalizeWindowSceneState } = await import("../../src/domain/scene-ledger.js");
  const { ConversationPromptBuilder } = await import("../../src/application/conversation/conversation-prompt-builder.js");
  const tail = "外套已经脱下，只穿蓝衬衫";
  const body = "高马尾发梢微湿，领口松开了一颗扣子。".repeat(30);
  for (const targetLength of [417, 495]) {
    const legacyAppearance = `${body.slice(0, targetLength - tail.length)}${tail}`;
    assert.equal(legacyAppearance.length, targetLength);
    const normalized = normalizeWindowSceneState({
      timeAndScene: { location: "书房" },
      present: [{ name: "阿澄", kind: "role", appearanceDelta: legacyAppearance }],
    }, "story");
    const prompt = buildSceneImagePlanPrompt(plannerInput({ state: normalized, changeFlags: null }));
    const payload = JSON.parse(prompt.user) as { sceneSnapshot: { roleAttire?: { hairAndBodyDelta?: string } } };
    assert.equal(payload.sceneSnapshot.roleAttire?.hairAndBodyDelta, legacyAppearance);
    assert.ok(prompt.user.includes(tail));

    const builder = new ConversationPromptBuilder({
      maxToolRounds: 5,
      now: () => new Date("2026-11-10T00:00:00.000Z"),
      timeZone: undefined,
    } as never);
    const dialoguePrompt = builder.buildSystemPrompt({
      roleContext: {
        builtinKey: null,
        isBuiltin: false,
        displayName: "阿澄",
        bioText: "",
        definitionText: "设定",
        definitionPayload: {},
        state: {},
        stateVersion: 1,
      },
      recallBriefs: [],
      recallWarning: null,
      skillBriefs: [],
      warnings: [],
      tools: [],
      pendingMessages: [],
      taskBrief: null,
      continuation: null,
      autonomy: null,
      outfitBrief: null,
      segmentHalt: null,
      sceneLedger: { enabled: true, state: normalized },
    });
    assert.ok((dialoguePrompt.turnRequired ?? "").includes(tail));
    assert.ok((dialoguePrompt.turnRequired ?? "").includes(legacyAppearance));
  }
});

test("img2img 非 intact 且已包含主角色 cast 时，最终正向词不重复拼接服饰覆盖描述", async () => {
  const { resolveSceneImageGenerationPrompt } = await import("../../src/scene/comfyui-generator.js");
  const baseText = "窗边站着";
  const finalWithCast = resolveSceneImageGenerationPrompt({
    settings: { basePrompt: "1girl", modelType: "img2img", width: 1024, height: 1024 },
    layerMode: "full_scene",
    prompt: `${baseText}。发型与体表：高马尾`,
    cast: [{ name: "阿澄", appearance: "长发", clothing: "只穿棉袜" }],
  });
  assert.equal(finalWithCast.split("只穿棉袜").length - 1, 1);
  assert.match(finalWithCast, /阿澄的当下服饰：只穿棉袜/);
});

test("场景快照提示词：固定样貌、穿着增量与在场配角入提示，subtext 不外泄", () => {
  const state = snapshotState();
  const prompt = buildSceneImagePlanPrompt(
    plannerInput({ state, changeFlags: { ...EMPTY_FLAGS, locationChanged: true, summary: "进入书房" } }),
  );
  const payload = JSON.parse(prompt.user) as {
    sceneSnapshot: {
      timeAndScene: Record<string, string>;
      present: Array<Record<string, string>>;
      characterProfiles: Array<Record<string, string>>;
      spatialRelations?: string;
      changeFlags?: SceneChangeFlags;
      protagonistAppearance?: string;
    };
  };
  assert.ok(payload.sceneSnapshot);
  assert.equal(payload.sceneSnapshot.timeAndScene.location, "书房");
  assert.equal(
    payload.sceneSnapshot.timeAndScene.fixedAppearance,
    "深色木书架与旧地毯，窗边有一盏铜台灯",
  );
  assert.equal(
    payload.sceneSnapshot.present[0]?.appearanceDelta,
    "肩上披着灰色薄毯",
  );
  assert.equal(payload.sceneSnapshot.spatialRelations, "书桌靠窗，阿澄在桌旁，主角在窗边。");
  // 在场配角档案进入提示；离场档案不进入。
  assert.deepEqual(payload.sceneSnapshot.characterProfiles, [
    { name: "管家", appearance: "灰白头发，深色马甲", clothing: "白衬衫与黑领结" },
  ]);
  assert.equal(payload.sceneSnapshot.changeFlags?.summary, "进入书房");
  // 不可见的心理独白不得进入画面提示。
  assert.equal(
    JSON.stringify(payload.sceneSnapshot).includes("她其实很怕被看穿"),
    false,
  );
  assert.equal(prompt.user.includes("subtext"), false);
  // 未提供主角外观时，主角外观字段不应凭空出现。
  assert.equal(payload.sceneSnapshot.protagonistAppearance, undefined);

  // 系统指令包含场景锚定、穿着叠加与第一人称兼容规则。
  assert.match(prompt.system, /sceneSnapshot/);
  assert.match(prompt.system, /fixedAppearance/);
  // 动态环境统一由 lightingAndEnv 承载，账本没有 dynamicObjects 字段。
  assert.match(prompt.system, /光线天气与动态环境（lightingAndEnv）/);
  assert.match(prompt.system, /appearanceDelta/);
  assert.match(prompt.system, /只叠加已经发生且尚未撤销的变化/);
  assert.match(prompt.system, /使用新服饰锚点/);
  assert.match(prompt.system, /第一人称视角（POV）/);
});

test("主角外观：填写后才传入规划器，已知外貌也遵循用户视点", () => {
  const state = snapshotState();
  state.userLocked.protagonistAppearance = "黑色短发，灰色风衣，清瘦";
  const prompt = buildSceneImagePlanPrompt(
    plannerInput({ state, changeFlags: null }),
  );
  const payload = JSON.parse(prompt.user) as {
    sceneSnapshot: { protagonistAppearance?: string };
  };
  assert.equal(
    payload.sceneSnapshot.protagonistAppearance,
    "黑色短发，灰色风衣，清瘦",
  );
  assert.match(prompt.system, /禁止旁观者机位/);
});

test("没有场景快照时仍使用用户视点，不出现场景规则与 sceneSnapshot 字段", () => {
  const prompt = buildSceneImagePlanPrompt(plannerInput(null));
  const payload = JSON.parse(prompt.user) as Record<string, unknown>;
  assert.equal(payload.sceneSnapshot, undefined);
  assert.doesNotMatch(prompt.system, /sceneSnapshot/);
  assert.match(prompt.system, /第一人称视角（POV）/);
});

test("账本只有窗口规则与便签时不注入空 sceneSnapshot", () => {
  const state = createEmptyWindowSceneState("story");
  state.userLocked.windowRules = ["保持同一间书房的装修布局"];
  state.notes = ["记得带上旧书"];
  const prompt = buildSceneImagePlanPrompt(
    plannerInput({ state, changeFlags: EMPTY_FLAGS }),
  );
  const payload = JSON.parse(prompt.user) as Record<string, unknown>;
  // 非视觉内容（窗口规则／便签）不构成快照，user JSON 不得出现空对象。
  assert.equal(
    Object.prototype.hasOwnProperty.call(payload, "sceneSnapshot"),
    false,
  );
  assert.doesNotMatch(prompt.system, /sceneSnapshot/);
  assert.match(prompt.system, /第一人称视角（POV）/);
});

test("自动判图联动：存在变化标记时提示结合 changeFlags 判断是否值得绘制", () => {
  const state = snapshotState();
  const prompt = buildSceneImagePlanPrompt(
    plannerInput(
      {
        state,
        changeFlags: {
          ...EMPTY_FLAGS,
          locationChanged: true,
          majorBeat: true,
          summary: "进入书房并完成关键节点",
        },
      },
      { trigger: "auto" },
    ),
  );
  assert.match(prompt.system, /自动判图联动/);
  assert.match(prompt.system, /locationChanged/);
  assert.match(prompt.system, /majorBeat/);
});

test("最新助手轮：规划使用用户手改后的窗口场景并保留该消息的变化标记", { timeout: 60_000 }, async () => {
  const planner = new RecordingPlanner();
  const fixture = createFixtureWithModel(
    new ScriptedChatModel([
      reply(
        `第一轮正文。${sceneTag({
          timeAndScene: {
            clockMode: "story",
            storyTime: "当日下午",
            location: "书房",
            subLocation: "靠窗的书桌",
            fixedAppearance: "深色木书架与旧地毯",
            weather: "小雨",
            lightingAndEnv: "暖黄台灯",
          },
          present: [
            { name: "阿澄", kind: "role", position: "书桌旁", action: "整理书页" },
            { name: "主角", kind: "protagonist", position: "窗边", action: "站着" },
          ],
          changeFlags: { locationChanged: true, summary: "进入书房" },
        })}`,
      ),
      reply(
        `第二轮正文。${sceneTag({
          timeAndScene: {
            location: "庭院",
            subLocation: "石阶旁",
            weather: "雨停了",
          },
          characterProfiles: [
            {
              name: "管家",
              appearance: "灰白头发，深色马甲",
              clothing: "白衬衫与黑领结",
              status: "present",
            },
          ],
          changeFlags: {
            locationChanged: true,
            outfitChanged: true,
            summary: "移到庭院并换上薄外套",
          },
        })}`,
      ),
    ]),
    {
      sceneImagePlanner: planner,
      sceneImageGenerator: new FakeSceneImageGenerator(),
    },
  );
  try {
    // 故事模式默认启用场景账本；回复中的 [[nd:scene]] 会形成窗口账本与消息快照。
    withStorage(fixture, ({ business }) => {
      business.updateWindowSettings({
        roleId: fixture.roleId,
        windowId: fixture.windowId,
        dialogueMode: "story",
      });
    });

    await send(fixture, "我们在书房坐下。");
    const second = await send(fixture, "去庭院吧。");
    const latest = fixture.app.services.messages
      .list(fixture.roleId, fixture.windowId, null, 50)
      .items.filter((message) => message.sender === "assistant")
      .at(-1);
    assert.ok(latest);
    assert.equal(latest.messageId, second.messageId);

    // 用户在场景面板手改当前账本：地点、固定样貌与主角外观都变化。
    withStorage(fixture, ({ business }) => {
      const store = new SceneLedgerStore(business.db, fixture.roleId);
      const current = store.getWindowState(fixture.windowId, "story");
      const state = current.state;
      state.timeAndScene.location = "天台";
      state.timeAndScene.subLocation = "雨棚下";
      state.timeAndScene.fixedAppearance = "锈迹斑斑的天台与灰色雨棚";
      state.userLocked.protagonistAppearance = "黑色短发，灰色风衣";
      store.saveWindowState({
        windowId: fixture.windowId,
        state,
        now: new Date().toISOString(),
      });
    });

    const task = fixture.app.services.sceneImages.requestManual(
      fixture.roleId,
      fixture.windowId,
      latest.messageId,
      { idempotencyKey: randomUUID(), layerMode: "background" },
    );
    await fixture.app.services.sceneImages.waitForIdle(fixture.roleId);
    assert.equal(
      fixture.app.services.sceneImages.getTask(
        fixture.roleId,
        fixture.windowId,
        task.task.taskId,
      ).status,
      "succeeded",
    );

    const input = planner.inputs.at(-1);
    assert.ok(input?.sceneSnapshot, "最新轮应带上场景快照");
    assert.equal(
      input.sceneSnapshot.state.timeAndScene.location,
      "天台",
      "规划器必须拿到用户手改后的最新窗口场景",
    );
    assert.equal(
      input.sceneSnapshot.state.timeAndScene.fixedAppearance,
      "锈迹斑斑的天台与灰色雨棚",
    );
    assert.equal(
      input.sceneSnapshot.state.userLocked.protagonistAppearance,
      "黑色短发，灰色风衣",
    );
    // 变化标记仍来自目标消息保存的快照，而不是手改后的窗口状态。
    assert.equal(
      input.sceneSnapshot.changeFlags?.summary,
      "移到庭院并换上薄外套",
    );
    assert.equal(input.sceneSnapshot.changeFlags?.outfitChanged, true);
  } finally {
    await fixture.close();
  }
});

test("历史旧助手轮：即使后续轮次更换地点，仍只读该轮保存的消息快照", { timeout: 60_000 }, async () => {
  const planner = new RecordingPlanner();
  const fixture = createFixtureWithModel(
    new ScriptedChatModel([
      reply(
        `第一轮正文。${sceneTag({
          timeAndScene: {
            clockMode: "story",
            storyTime: "当日下午",
            location: "书房",
            subLocation: "靠窗的书桌",
            fixedAppearance: "深色木书架与旧地毯",
            weather: "小雨",
            lightingAndEnv: "暖黄台灯",
          },
          characterProfiles: [
            {
              name: "管家",
              appearance: "灰白头发，深色马甲",
              clothing: "白衬衫与黑领结",
              status: "present",
            },
          ],
          upsertPresent: [{ name: "阿澄", kind: "role", appearanceDelta: "高马尾，已脱下开衫" }],
          changeFlags: { locationChanged: true, summary: "进入书房" },
        })}`,
      ),
      reply(
        `第二轮正文。${sceneTag({
          timeAndScene: {
            location: "庭院",
            subLocation: "石阶旁",
            weather: "雨停了",
          },
          characterProfiles: [
            {
              name: "管家",
              appearance: "灰白头发，深色马甲",
              clothing: "深蓝外套",
              status: "present",
            },
          ],
          changeFlags: {
            locationChanged: true,
            outfitChanged: true,
            summary: "移到庭院并换上深蓝外套",
          },
          upsertPresent: [{ name: "阿澄", appearanceDelta: "高马尾" }],
        })}`,
      ),
    ]),
    {
      sceneImagePlanner: planner,
      sceneImageGenerator: new FakeSceneImageGenerator(),
    },
  );
  try {
    withStorage(fixture, ({ business }) => {
      business.updateWindowSettings({
        roleId: fixture.roleId,
        windowId: fixture.windowId,
        dialogueMode: "story",
      });
    });

    const first = await send(fixture, "我们在书房坐下。");
    await send(fixture, "去庭院吧。");

    // 窗口最新状态已经是庭院；历史轮重画不得吃到它。
    const current = withStorage(fixture, ({ business }) =>
      new SceneLedgerStore(business.db, fixture.roleId).getWindowState(
        fixture.windowId,
        "story",
      ),
    );
    assert.equal(current.state.timeAndScene.location, "庭院");
    assert.equal(current.state.present.find(p => p.name === "阿澄")?.appearanceDelta, "高马尾");

    const task = fixture.app.services.sceneImages.requestManual(
      fixture.roleId,
      fixture.windowId,
      first.messageId,
      { idempotencyKey: randomUUID(), layerMode: "background" },
    );
    await fixture.app.services.sceneImages.waitForIdle(fixture.roleId);
    assert.equal(
      fixture.app.services.sceneImages.getTask(
        fixture.roleId,
        fixture.windowId,
        task.task.taskId,
      ).status,
      "succeeded",
    );

    const input = planner.inputs.at(-1);
    assert.ok(input?.sceneSnapshot, "历史轮应读取该消息保存的快照");
    assert.equal(input.sceneSnapshot.state.present.find(p => p.name === "阿澄")?.appearanceDelta, "高马尾，已脱下开衫");
    assert.equal(
      input.sceneSnapshot.state.timeAndScene.location,
      "书房",
      "历史轮不得被后续轮次更换的地点倒灌",
    );
    assert.equal(
      input.sceneSnapshot.state.timeAndScene.fixedAppearance,
      "深色木书架与旧地毯",
    );
    assert.equal(
      input.sceneSnapshot.state.characterProfiles[0]?.clothing,
      "白衬衫与黑领结",
      "历史轮配角穿着应保持该轮快照",
    );
    assert.equal(input.sceneSnapshot.changeFlags?.summary, "进入书房");
  } finally {
    await fixture.close();
  }
});
