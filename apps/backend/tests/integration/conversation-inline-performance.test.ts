import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ConversationPromptBuilder } from "../../src/application/conversation/conversation-prompt-builder.js";
import type { ConversationContext } from "../../src/application/conversation/conversation-internal-types.js";
import type { OutfitRecord } from "../../src/domain/appearance.js";
import type { ConversationTool, MessageSegmentRecord } from "../../src/domain/conversation.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import {
  createFixture,
  createFixtureWithModel,
  deferred,
  ScriptedChatModel,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function submit(fixture: Fixture, content: string): void {
  fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
    content,
    submissionId: randomUUID(),
    sourcePlatform: "nowadays",
  });
}

function reply(text: string): ModelEvent[] {
  return [
    { type: "text_delta", text },
    { type: "completed", stopReason: "stop" },
  ];
}

async function importOutfit(
  fixture: Fixture,
  name: string,
  spriteNames: readonly string[],
): Promise<OutfitRecord> {
  return fixture.app.services.appearance.importOutfit(fixture.roleId, {
    name,
    home: { fileName: "home.png", data: PNG_1X1 },
    sprites: spriteNames.map((spriteName) => ({
      fileName: `${spriteName}.png`,
      data: PNG_1X1,
    })),
  });
}

function annotationModelCalls(fixture: Fixture): number {
  return withStorage(fixture, (storage) =>
    (
      storage.business.db
        .prepare(
          "SELECT COUNT(*) AS count FROM model_calls WHERE role_id = ? AND call_kind = 'segment_annotation'",
        )
        .get(fixture.roleId) as { count: number }
    ).count,
  );
}

test("内联演出标记按净正文偏移落到后续句段，前后边界与回退准确，且跳过独立标注", { timeout: 30_000 }, async () => {
  const ids = { outfit: "", spriteA: "", spriteB: "" };
  const fixture = createFixture([
    (request: ModelRequest) => {
      // Layer 4（turnContext）只列当前服饰可用差分。
      const turn = request.turnContext ?? "";
      assert.match(turn, /当前服饰可用差分/);
      assert.match(turn, /微笑/);
      assert.match(turn, new RegExp(ids.spriteA));
      return reply(
        [
          "第一句话说得比较完整。",
          `[[nd:sprite=${ids.spriteA}]]第二句话也足够长，单独成为一段。`,
          `[[nd:sprite=${ids.spriteB};voice=温柔]]第三句呢？`,
          "",
        ].join("\n"),
      );
    },
  ]);
  try {
    const outfit = await importOutfit(fixture, "内联长裙", ["微笑", "侧目"]);
    ids.outfit = outfit.outfitId;
    ids.spriteA = outfit.sprites[0]!.assetId;
    ids.spriteB = outfit.sprites[1]!.assetId;
    fixture.app.services.roles.setState(fixture.roleId, {
      state: { outfitId: outfit.outfitId },
    });

    submit(fixture, "说说看");
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const listed = fixture.app.services.messages.list(
      fixture.roleId,
      fixture.windowId,
      0,
      50,
    );
    const assistant = listed.items.find(
      (message) => message.sender === "assistant",
    );
    assert.ok(assistant);
    // 正文、落库内容都不含标记。
    assert.equal(
      assistant.content,
      "第一句话说得比较完整。\n第二句话也足够长，单独成为一段。\n第三句呢？\n",
    );
    assert.equal(assistant.content.includes("[[nd:"), false);

    const detail = fixture.app.services.messages.get(
      fixture.roleId,
      fixture.windowId,
      assistant.messageId,
    );
    assert.deepEqual(
      detail.segments.map((segment) => segment.text),
      ["第一句话说得比较完整。", "第二句话也足够长，单独成为一段。", "第三句呢？"],
    );
    // 首个标记之前没有前置差分，回退默认立绘，且不标记为已标注。
    assert.equal(detail.segments[0]!.spriteAssetId, null);
    assert.equal(detail.segments[0]!.annotatedAt, null);
    // 标签位于第二句正文之前，边界不误伤第一句。
    assert.equal(detail.segments[1]!.spriteAssetId, ids.spriteA);
    assert.equal(detail.segments[2]!.spriteAssetId, ids.spriteB);
    // 语音情绪只写入台词句段。
    assert.equal(detail.segments[2]!.voiceEmotion, "温柔");
    assert.equal(detail.segments[1]!.voiceEmotion, null);

    // 内联已落段时不再调用独立标注模型。
    assert.equal(annotationModelCalls(fixture), 0);
    assert.equal((fixture.model as ScriptedChatModel).requests.length, 1);
  } finally {
    await fixture.close();
  }
});

test("内联能力启用但模型漏标或只有无效标记时仍走默认立绘且不调用独立标注", { timeout: 30_000 }, async () => {
  const fixture = createFixture([
    // 完全漏标。
    reply("没有演出标记的普通回复。"),
    // 只有不在当前服饰白名单内的无效差分标记，解析后不产生有效指令。
    reply("[[nd:sprite=not-a-real-sprite]]被剥离的无效标记。"),
  ]);
  try {
    const outfit = await importOutfit(fixture, "无标记长裙", ["微笑"]);
    fixture.app.services.roles.setState(fixture.roleId, {
      state: { outfitId: outfit.outfitId },
    });

    submit(fixture, "第一轮");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    submit(fixture, "第二轮");
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const listed = fixture.app.services.messages.list(
      fixture.roleId,
      fixture.windowId,
      0,
      50,
    );
    const assistants = listed.items.filter(
      (message) => message.sender === "assistant",
    );
    assert.equal(assistants.length, 2);
    for (const assistant of assistants) {
      assert.equal(assistant.content.includes("[[nd:"), false);
      const detail = fixture.app.services.messages.get(
        fixture.roleId,
        fixture.windowId,
        assistant.messageId,
      );
      assert.ok(detail.segments.length > 0);
      for (const segment of detail.segments) {
        // 默认立绘链：保留当前服饰与主页立绘，不写入差分、不标记为已标注。
        assert.equal(segment.outfitId, outfit.outfitId);
        assert.equal(segment.spriteAssetId, null);
        assert.ok(segment.homeAssetId);
        assert.equal(segment.annotatedAt, null);
      }
    }
    // 内联能力启用后不再提交独立标注任务：没有额外模型调用。
    assert.equal(annotationModelCalls(fixture), 0);
    assert.equal((fixture.model as ScriptedChatModel).requests.length, 2);
  } finally {
    await fixture.close();
  }
});

test("换装当轮使用新服饰差分，下一轮按唯一名称绑定", { timeout: 30_000 }, async () => {
  const ids = { oldSprite: "", newOutfit: "", newSprite: "" };
  const before = "她听见你的提议，先放下手里的书，站在原地想了想，随后转头望向窗边。窗帘被风轻轻吹起来，她暂时还穿着原来的衣服。\n";
  const after = "她换好衣服，从房间里走出来，朝你微微一笑。";
  const fixture = createFixture([
    (): ModelEvent[] => [
      { type: "text_delta", text: `[[nd:sprite=${ids.oldSprite}]]${before}` },
      {
        type: "tool_call",
        callId: "switch-outfit",
        name: "state_update",
        arguments: { patch: { outfitId: ids.newOutfit } },
      },
      { type: "completed", stopReason: "tool_use" },
    ],
    (request) => {
      const turn = request.turnContext ?? "";
      assert.match(turn, /当前穿着：新长裙/);
      assert.ok(turn.includes(ids.newSprite));
      assert.ok(!turn.includes(ids.oldSprite));
      // 续轮复述的前缀被去重，新差分仍应绑定到第一个实际显示的句段。
      return reply(`${before}[[nd:sprite=${ids.newSprite}]]${after}\n`);
    },
    reply("[[nd:sprite=smile]]她继续微笑。"),
    reply("[[nd:sprite=listen]]她安静地听你说完。"),
  ]);
  try {
    const oldOutfit = await importOutfit(fixture, "旧长裙", ["smile"]);
    const newOutfit = await importOutfit(fixture, "新长裙", ["smile", "listen", "listen"]);
    ids.oldSprite = oldOutfit.sprites[0]!.assetId;
    ids.newOutfit = newOutfit.outfitId;
    ids.newSprite = newOutfit.sprites.find((sprite) => sprite.displayName === "smile")!.assetId;
    fixture.app.services.roles.setState(fixture.roleId, {
      state: { outfitId: oldOutfit.outfitId },
    });

    for (const message of ["换一套看看", "这套很适合你", "我还有话想说"]) {
      submit(fixture, message);
      await fixture.app.conversation.waitForIdle(fixture.roleId);
    }
    const snapshot = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, 0, 50);
    const assistants = snapshot.items.filter((message) => message.sender === "assistant");
    assert.deepEqual(assistants.map((message) => message.content), [
      `${before}${after}\n`,
      "她继续微笑。",
      "她安静地听你说完。",
    ]);
    const [switchReply, nextReply, ambiguousReply] = assistants.map((message) =>
      snapshot.segments.filter((segment) => segment.messageId === message.messageId),
    );
    assert.ok(switchReply!.length > 1);
    assert.deepEqual(
      switchReply!.map((segment) => [segment.outfitId, segment.homeAssetId, segment.spriteAssetId]),
      switchReply!.map((segment) => [ids.newOutfit, newOutfit.home!.assetId, segment.text === after ? ids.newSprite : null]),
    );
    assert.deepEqual(nextReply!.map((segment) => segment.spriteAssetId), [ids.newSprite]);
    assert.deepEqual(ambiguousReply!.map((segment) => segment.spriteAssetId), [null]);

    const liveSegments = withStorage(fixture, (storage) =>
      new ConversationStore(storage.business.db, fixture.roleId).listStreamEventsAfter(fixture.windowId, 0)
        .filter((event) => event.type === "message_segments" && event.payload.partial === true)
        .flatMap((event) => event.payload.segments as MessageSegmentRecord[]),
    );
    const live = liveSegments.find((segment) => segment.text === after);
    assert.deepEqual(
      [live?.outfitId, live?.homeAssetId, live?.spriteAssetId],
      [ids.newOutfit, newOutfit.home!.assetId, ids.newSprite],
    );
    assert.equal(annotationModelCalls(fixture), 0);
  } finally {
    await fixture.close();
  }
});

test("流式 partial 句段在揭示时即带差分，最终提交保持同一绑定", { timeout: 30_000 }, async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  const ids = { sprite: "" };
  const fixture = createFixtureWithModel({
    async *stream() {
      yield {
        type: "text_delta",
        text: `[[nd:sprite=${ids.sprite}]]我在这里。\n`,
      };
      started.resolve();
      await release.promise;
      yield { type: "text_delta", text: "然后继续。" };
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    const outfit = await importOutfit(fixture, "流式长裙", ["微笑"]);
    ids.sprite = outfit.sprites[0]!.assetId;
    fixture.app.services.roles.setState(fixture.roleId, {
      state: { outfitId: outfit.outfitId },
    });

    submit(fixture, "你好");
    await started.promise;

    const live = fixture.app.services.messages.list(
      fixture.roleId,
      fixture.windowId,
      null,
      50,
    );
    assert.ok(live.activeReply);
    assert.deepEqual(
      live.segments.map((segment) => segment.text),
      ["我在这里。"],
    );
    assert.equal(live.segments[0]!.spriteAssetId, ids.sprite);

    release.resolve();
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const detail = fixture.app.services.messages.get(
      fixture.roleId,
      fixture.windowId,
      live.activeReply.messageId,
    );
    assert.equal(detail.message.content, "我在这里。\n然后继续。");
    assert.equal(detail.message.content.includes("[[nd:"), false);
    // 单个差分标记延续到下一个标记，后续句段沿用同一差分。
    assert.deepEqual(
      detail.segments.map((segment) => segment.spriteAssetId),
      [ids.sprite, ids.sprite],
    );
    assert.equal(annotationModelCalls(fixture), 0);
  } finally {
    release.resolve();
    await fixture.close();
  }
});

test("提示词动态层只在语音开启时要求语音情绪，并仅列当前服饰差分", () => {
  const builder = new ConversationPromptBuilder({
    maxToolRounds: 5,
    now: () => new Date("2026-11-10T00:00:00.000Z"),
    timeZone: undefined,
  } as unknown as ConversationContext);
  const base = {
    roleContext: {
      builtinKey: null,
      isBuiltin: false,
      displayName: "测试角色",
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
  };

  const sprites = [{ assetId: "sprite-a", displayName: "微笑" }];
  const withVoice = builder.buildSystemPrompt({
    ...base,
    inlinePerformance: { sprites, voiceEmotion: true },
  });
  assert.match(withVoice.turnRequired ?? "", /当前服饰可用差分/);
  assert.match(withVoice.turnRequired ?? "", /sprite-a/);
  assert.match(withVoice.turnRequired ?? "", /voice=/);

  const withoutVoice = builder.buildSystemPrompt({
    ...base,
    inlinePerformance: { sprites, voiceEmotion: false },
  });
  assert.match(withoutVoice.turnRequired ?? "", /当前服饰可用差分/);
  assert.doesNotMatch(withoutVoice.turnRequired ?? "", /voice=/);

  const disabled = builder.buildSystemPrompt({
    ...base,
    inlinePerformance: null,
  });
  assert.doesNotMatch(disabled.turnRequired ?? "", /当前服饰可用差分/);
});

test("自主活动暂停收尾提示只在非互聊分支要求先主动分享问题", () => {
  const builder = new ConversationPromptBuilder({
    maxToolRounds: 5,
    now: () => new Date("2026-11-10T00:00:00.000Z"),
    timeZone: undefined,
  } as unknown as ConversationContext);
  const tool = (name: string) =>
    ({ name, description: "", inputSchema: { type: "object" } }) as unknown as ConversationTool;
  const base = {
    roleContext: {
      builtinKey: null,
      isBuiltin: false,
      displayName: "测试角色",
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
    pendingMessages: [],
    taskBrief: null,
    continuation: null,
    outfitBrief: null,
  };

  const autonomous = builder.buildSystemPrompt({
    ...base,
    tools: [tool("autonomy_share"), tool("task_pause")],
    autonomy: { intent: "整理书架", resumed: false },
    segmentHalt: "pause_requested",
  });
  assert.match(autonomous.turnRequired ?? "", /task_pause 之前用 autonomy_share/);
  assert.match(autonomous.turnRequired ?? "", /内部进度记录/);
  assert.doesNotMatch(autonomous.turnRequired ?? "", /面向用户的澄清提问/);

  const direct = builder.buildSystemPrompt({
    ...base,
    // 与自主活动使用同一工具清单，仅切换 autonomy，验证稳定前缀不变。
    tools: [tool("autonomy_share"), tool("task_pause")],
    autonomy: null,
    segmentHalt: "pause_requested",
  });
  assert.match(direct.turnRequired ?? "", /面向用户的澄清提问/);
  assert.doesNotMatch(direct.turnRequired ?? "", /内部进度记录/);

  const exchange = builder.buildSystemPrompt({
    ...base,
    tools: [tool("role_chat_reply"), tool("task_pause")],
    autonomy: { intent: "回另一角色", resumed: false },
    segmentHalt: "pause_requested",
  });
  assert.doesNotMatch(exchange.turnRequired ?? "", /自主活动窗口里的收尾文字/);
  assert.match(exchange.turnRequired ?? "", /面向用户的澄清提问/);

  assert.equal(
    autonomous.stablePrefix,
    direct.stablePrefix,
    "自主活动只改本轮可变层，稳定前缀缓存保持一致",
  );
});
