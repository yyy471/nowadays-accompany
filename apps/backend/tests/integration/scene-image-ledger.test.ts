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
  assert.match(prompt.system, /第一人称主视角（POV）/);
  assert.match(prompt.system, /不把主角（kind="protagonist"）写入 cast/);
  assert.match(prompt.system, /背影、侧影、剪影/);
  assert.match(prompt.system, /严禁凭空编造主角正脸/);
});

test("主角外观：填写后才传入规划器，特殊双人镜头按外貌写入 cast", () => {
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
  assert.match(
    prompt.system,
    /若 protagonistAppearance 非空（或本轮对话明确交代了主角外貌衣着），才可按该外貌写入 cast/,
  );
});

test("没有场景快照时提示词保持原样，不出现场景规则与 sceneSnapshot 字段", () => {
  const prompt = buildSceneImagePlanPrompt(plannerInput(null));
  const payload = JSON.parse(prompt.user) as Record<string, unknown>;
  assert.equal(payload.sceneSnapshot, undefined);
  assert.doesNotMatch(prompt.system, /sceneSnapshot/);
  assert.doesNotMatch(prompt.system, /第一人称主视角/);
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
  assert.doesNotMatch(prompt.system, /第一人称主视角/);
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
