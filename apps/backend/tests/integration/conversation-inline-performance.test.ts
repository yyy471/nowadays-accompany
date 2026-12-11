import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ConversationPromptBuilder } from "../../src/application/conversation/conversation-prompt-builder.js";
import type { ConversationContext } from "../../src/application/conversation/conversation-internal-types.js";
import type { OutfitRecord } from "../../src/domain/appearance.js";
import type { ConversationTool, MessageSegmentRecord } from "../../src/domain/conversation.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import { buildManualDialoguePreset, createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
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

test("纯立绘内联换装按句段保存，撤销首轮恢复原窗口着装", async () => {
  const fixture = createFixture([
    reply("“等我一下。”[[nd:outfit=睡衣]]“换好衣服啦。”"),
    request => {
      assert.match(request.turnContext ?? "", /当前在身着装】雨衣/);
      assert.doesNotMatch(request.turnContext ?? "", /睡衣/);
      return reply("“我还穿着雨衣。”");
    },
  ]);
  try {
    const raincoat = await importOutfit(fixture, "雨衣", []);
    const pajamas = await importOutfit(fixture, "睡衣", []);
    fixture.app.services.roles.setState(fixture.roleId, { state: { outfitId: raincoat.outfitId } });
    submit(fixture, "换睡衣吧。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const page = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, 0, 50);
    const assistant = page.items.find(message => message.sender === "assistant");
    assert.equal(assistant?.content, "“等我一下。”“换好衣服啦。”");
    assert.deepEqual(page.segments.map(segment => [segment.outfitId, segment.homeAssetId]), [
      [raincoat.outfitId, raincoat.home?.assetId],
      [pajamas.outfitId, pajamas.home?.assetId],
    ]);
    assert.equal(fixture.app.services.roles.getState(fixture.roleId).state.outfitId, pajamas.outfitId);
    fixture.app.conversation.softDeleteLatestMessage(fixture.roleId, fixture.windowId, assistant!.messageId);
    withStorage(fixture, storage => {
      const ledger = new SceneLedgerStore(storage.business.db, fixture.roleId);
      assert.equal(ledger.getWindowState(fixture.windowId, "chat").state.roleAttire?.baseOutfitId, raincoat.outfitId);
    });
    submit(fixture, "接着聊吧。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const after = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, 0, 50);
    assert.equal(after.segments.at(-1)?.outfitId, raincoat.outfitId);
  } finally {
    await fixture.close();
  }
});

test("半角引号与无引号内联换装不在换装边界处短句合并", async () => {
  const fixture = createFixture([
    reply('"等我一下。"[[nd:outfit=睡衣]]"换好衣服啦。"'),
    reply("等我一下。[[nd:outfit=外套]]换回外套了。"),
  ]);
  try {
    const coat = await importOutfit(fixture, "外套", []);
    const pajamas = await importOutfit(fixture, "睡衣", []);
    fixture.app.services.roles.setState(fixture.roleId, { state: { outfitId: coat.outfitId } });

    submit(fixture, "换睡衣吧。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const first = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, 0, 50);
    const firstAssistant = first.items.filter(message => message.sender === "assistant").at(-1)!;
    assert.equal(firstAssistant.content, '"等我一下。""换好衣服啦。"');
    const firstSegments = first.segments.filter(segment => segment.messageId === firstAssistant.messageId);
    assert.deepEqual(firstSegments.map(segment => segment.text), ['"等我一下。"', '"换好衣服啦。"']);
    assert.deepEqual(firstSegments.map(segment => [segment.outfitId, segment.homeAssetId]), [
      [coat.outfitId, coat.home?.assetId],
      [pajamas.outfitId, pajamas.home?.assetId],
    ]);

    submit(fixture, "再换回外套吧。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const second = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, 0, 50);
    const secondAssistant = second.items.filter(message => message.sender === "assistant").at(-1)!;
    const secondSegments = second.segments.filter(segment => segment.messageId === secondAssistant.messageId);
    assert.deepEqual(secondSegments.map(segment => segment.text), ["等我一下。", "换回外套了。"]);
    assert.deepEqual(secondSegments.map(segment => [segment.outfitId, segment.homeAssetId]), [
      [pajamas.outfitId, pajamas.home?.assetId],
      [coat.outfitId, coat.home?.assetId],
    ]);
  } finally {
    await fixture.close();
  }
});

test("已有衣柜套装且缺少基准ID时，普通续聊与重载保留 custom 特殊着装，显式穿回才复原", async () => {
  const { createEmptyWindowSceneState, roleAttireSchema } = await import("../../src/domain/scene-ledger.js");
  const { createBackendApp } = await import("../../src/bootstrap/app.js");
  const fixture = createFixture([
    request => {
      assert.match(request.turnContext ?? "", /当前在身着装】雨披/);
      return reply("“外面风还挺大的。”");
    },
  ]);
  let reloaded: ReturnType<typeof createBackendApp> | undefined;
  try {
    const coat = await importOutfit(fixture, "外套", []);
    fixture.app.services.roles.setState(fixture.roleId, { state: { outfitId: coat.outfitId } });
    withStorage(fixture, storage => {
      const state = createEmptyWindowSceneState("chat");
      state.roleAttire = roleAttireSchema.parse({
        state: "custom",
        baseOutfitId: null,
        effectiveClothing: "雨披",
      });
      new SceneLedgerStore(storage.business.db, fixture.roleId).saveWindowState({
        windowId: fixture.windowId,
        state,
        now: new Date().toISOString(),
      });
    });

    submit(fixture, "冷不冷？");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    withStorage(fixture, storage => {
      const attire = new SceneLedgerStore(storage.business.db, fixture.roleId)
        .getWindowState(fixture.windowId, "chat").state.roleAttire;
      assert.equal(attire?.state, "custom");
      assert.equal(attire?.effectiveClothing, "雨披");
      assert.equal(attire?.baseOutfitId, coat.outfitId);
    });

    await fixture.app.close();
    const model = new ScriptedChatModel([
      request => {
        assert.match(request.turnContext ?? "", /当前在身着装】雨披/);
        return reply("“还是先披着雨披。”");
      },
      reply("“回到屋里了。”[[nd:outfit=外套]]“穿回外套啦。”"),
    ]);
    reloaded = createBackendApp(fixture.app.config, {
      disableMemoryRuntime: true,
      modelPortFactory: () => model,
    });
    reloaded.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "继续走吧。",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await reloaded.conversation.waitForIdle(fixture.roleId);
    reloaded.roleAccess.withStore(fixture.roleId, storage => {
      const attire = new SceneLedgerStore(storage.business.db, fixture.roleId)
        .getWindowState(fixture.windowId, "chat").state.roleAttire;
      assert.equal(attire?.state, "custom");
      assert.equal(attire?.effectiveClothing, "雨披");
      assert.equal(attire?.baseOutfitId, coat.outfitId);
    });

    reloaded.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "进屋换回外套。",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await reloaded.conversation.waitForIdle(fixture.roleId);
    reloaded.roleAccess.withStore(fixture.roleId, storage => {
      const attire = new SceneLedgerStore(storage.business.db, fixture.roleId)
        .getWindowState(fixture.windowId, "chat").state.roleAttire;
      assert.equal(attire?.state, "intact");
      assert.equal(attire?.effectiveClothing, "");
      assert.equal(attire?.baseOutfitId, coat.outfitId);
    });
  } finally {
    await reloaded?.close();
    await fixture.close();
  }
});

test("剧情连续穿脱以实际在身状态进入下一轮并随快照回退", async () => {
  const turns = [
    { state: "modified", effectiveClothing: "挽起袖口，仍穿白衬衫、裙子和棉袜" },
    { state: "modified", effectiveClothing: "只穿棉袜" },
    { state: "nude", occlusionNote: "浴水遮挡" },
    { state: "custom", effectiveClothing: "裹着浴巾" },
    { state: "modified", effectiveClothing: "只披着白衬衫", occlusionNote: "" },
    { state: "intact" },
  ] as const;
  const anchors = [
    "书房常服：白衬衫、裙子和棉袜",
    "挽起袖口，仍穿白衬衫、裙子和棉袜",
    "只穿棉袜", "无衣物，遮挡：浴水遮挡", "裹着浴巾", "只披着白衬衫",
  ];
  const fixture = createFixture(turns.map((roleAttire, index) => request => {
    const anchor = (request.turnContext ?? "").split("\n").find(line => line.startsWith("【当前在身着装】"));
    assert.equal(anchor, `【当前在身着装】${anchors[index]}`);
    return reply(`“继续。”[[nd:scene]]${JSON.stringify({ roleAttire })}[[/nd:scene]]`);
  }));
  try {
    const outfit = await fixture.app.services.appearance.importOutfit(fixture.roleId, {
      name: "书房常服", description: "白衬衫、裙子和棉袜",
      home: { fileName: "home.png", data: PNG_1X1 },
    });
    fixture.app.services.roles.setState(fixture.roleId, { state: { outfitId: outfit.outfitId } });
    withStorage(fixture, storage => storage.business.updateWindowSettings({
      roleId: fixture.roleId, windowId: fixture.windowId, dialogueMode: "story", sceneLedgerEnabled: true,
    }));
    let latestId = "";
    for (const expected of turns) {
      submit(fixture, "继续这一幕。");
      await fixture.app.conversation.waitForIdle(fixture.roleId);
      withStorage(fixture, storage => {
        const ledger = new SceneLedgerStore(storage.business.db, fixture.roleId);
        const record = ledger.getWindowState(fixture.windowId, "story");
        latestId = record.lastMessageId!;
        assert.equal(record.state.roleAttire?.state, expected.state);
        assert.equal(record.state.roleAttire?.baseOutfitId, outfit.outfitId);
        assert.equal(ledger.getMessageSnapshot(latestId)?.snapshot.roleAttire?.state, expected.state);
      });
    }
    fixture.app.conversation.softDeleteLatestMessage(fixture.roleId, fixture.windowId, latestId);
    withStorage(fixture, storage => {
      const attire = new SceneLedgerStore(storage.business.db, fixture.roleId).getWindowState(fixture.windowId, "story").state.roleAttire;
      assert.equal(attire?.state, "modified");
      assert.equal(attire.effectiveClothing, "只披着白衬衫");
    });
  } finally {
    await fixture.close();
  }
});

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
      assert.doesNotMatch(turn, new RegExp(ids.spriteA), "唯一差分名称不再冗余附加 id=");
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
      assert.match(turn, /当前在身着装】新长裙/);
      assert.ok(turn.includes("smile") && !turn.includes(ids.newSprite), "唯一差分名 smile 不带 id=");
      assert.ok(turn.includes(`listen（id=`), "重名差分 listen 仍附带 id=");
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

test("连续短句分别落表情与语气，未绑定差分继续遵循模型，旁白和配角不借声", async () => {
  const fixture = createFixture([reply(
    "[[nd:voice=平声]]好。[[nd:sprite=微笑]]嗯。[[nd:sprite=侧目]]咦？[[nd:voice=轻声]]听。\n店员：「欢迎。」\n（她摆了摆手）",
  )]);
  try {
    const outfit = await importOutfit(fixture, "日常", ["微笑", "侧目"]);
    const smile = outfit.sprites.find(s => s.displayName === "微笑")!;
    const glance = outfit.sprites.find(s => s.displayName === "侧目")!;
    await fixture.app.services.appearance.renameOutfit(fixture.roleId, outfit.outfitId, {
      spritePerformances: { [smile.assetId]: { voice: "带笑", motion: "lean" }, [glance.assetId]: { motion: "back" } },
    });
    fixture.app.services.roles.setState(fixture.roleId, { state: { outfitId: outfit.outfitId } });
    submit(fixture, "在吗？");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const { segments } = fixture.app.services.messages.list(fixture.roleId, fixture.windowId, null, 50);
    assert.deepEqual(segments.slice(0, 4).map(s => [s.text, s.voiceEmotion, s.spriteMotion]), [
      ["好。", "平声", undefined], ["嗯。", "带笑", "lean"], ["咦？", "平声", "back"], ["听。", "轻声", "back"],
    ]);
    const guest = segments.find(s => s.otherSpeaker === "店员");
    assert.ok(guest);
    assert.equal(guest.voiceEmotion, null);
    assert.equal(guest.spriteMotion, undefined);
    assert.equal(segments.at(-1)?.voiceEmotion, null);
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
        text: `[[nd:sprite=${ids.sprite};voice=严肃]][现`,
      };
      yield { type: "text_delta", text: "场]\n我在这里。\n" };
      started.resolve();
      await release.promise;
      yield { type: "text_delta", text: "然后继续。" };
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    const outfit = await importOutfit(fixture, "流式长裙", ["微笑"]);
    ids.sprite = outfit.sprites[0]!.assetId;
    await fixture.app.services.appearance.renameOutfit(fixture.roleId, outfit.outfitId, {
      spritePerformances: { [ids.sprite]: { voice: "带笑", motion: "nod" } },
    });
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
    assert.equal(live.segments[0]!.voiceEmotion, "带笑");
    assert.equal(live.segments[0]!.spriteMotion, "nod");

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
    assert.deepEqual(detail.segments.map(s => [s.voiceEmotion, s.spriteMotion]), [["带笑", "nod"], ["带笑", "nod"]]);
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
  assert.match(withVoice.turnRequired ?? "", /当前服饰可用差分：微笑。/);
  assert.doesNotMatch(withVoice.turnRequired ?? "", /sprite-a/);
  assert.match(withVoice.sessionStable ?? "", /voice=/);

  const withoutVoice = builder.buildSystemPrompt({
    ...base,
    inlinePerformance: { sprites, voiceEmotion: false },
  });
  assert.match(withoutVoice.turnRequired ?? "", /当前服饰可用差分/);
  assert.doesNotMatch(withoutVoice.sessionStable ?? "", /voice=/);

  const disabled = builder.buildSystemPrompt({
    ...base,
    inlinePerformance: null,
  });
  assert.doesNotMatch(disabled.turnRequired ?? "", /当前服饰可用差分/);

  const standeeOnly = builder.buildSystemPrompt({
    ...base,
    outfitBrief: {
      current: { outfitId: "o1", name: "常服", description: "白衬衫", sprites: [] },
      items: [{ outfitId: "o1", name: "常服", sprites: [] }, { outfitId: "o2", name: "睡衣", sprites: [] }],
    },
    inlinePerformance: { sprites: [], voiceEmotion: false },
  });
  assert.match(standeeOnly.sessionStable ?? "", /\[\[nd:outfit=/);
  assert.match(standeeOnly.sessionStable ?? "", /用户看不到标记，也不要解释标记本身/);

  const config = createDefaultRoleDialoguePresetConfig();
  config.presetSnapshot = buildManualDialoguePreset({
    name: "现场",
    description: "",
    items: [{ id: "style", title: "口吻", kind: "prompt", text: "措辞简洁。", enabled: true }],
  });
  config.presetId = config.presetSnapshot.id;
  config.builtinGroups.present_and_spatial.enabled = true;
  const dialoguePreset = resolveEffectiveRolePreset(config);
  for (const prompt of [
    withVoice,
    builder.buildSystemPrompt({ ...base, dialogueMode: "chat", dialoguePreset }),
    builder.buildSystemPrompt({ ...base, dialogueMode: "story", dialoguePreset }),
  ]) {
    assert.match(prompt.sessionStable ?? "", /中文双引号“\.\.\.”/);
    assert.match(prompt.sessionStable ?? "", /单星号 \*\.\.\.\*/);
    assert.match(prompt.sessionStable ?? "", /不要在公开正文展开角色内心独白/);
  }
  const phone = builder.buildSystemPrompt({
    ...base, dialogueMode: "story", replyChannel: "phone", dialoguePreset,
    inlinePerformance: { sprites, voiceEmotion: true },
  });
  assert.match(phone.sessionStable ?? "", /纯口语短消息/);
  assert.doesNotMatch(phone.sessionStable ?? "", /客观白描|\[\[nd:|当前是故事模式/);
  assert.match(
    builder.buildSystemPrompt({ ...base, dialoguePreset }).sessionStable ?? "",
    /只记入场景账本 present\[\]\.subtext/,
  );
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
    tools: [tool("autonomy_share"), tool("task_control")],
    autonomy: { intent: "整理书架", resumed: false },
    segmentHalt: "pause_requested",
  });
  assert.match(autonomous.turnRequired ?? "", /暂停之前用 autonomy_share|task_control\(action="pause"\) 之前用 autonomy_share/);
  assert.match(autonomous.turnRequired ?? "", /内部进度记录/);
  assert.doesNotMatch(autonomous.turnRequired ?? "", /面向用户的澄清提问/);

  const direct = builder.buildSystemPrompt({
    ...base,
    // 与自主活动使用同一工具清单，仅切换 autonomy，验证稳定前缀不变。
    tools: [tool("autonomy_share"), tool("task_control")],
    autonomy: null,
    segmentHalt: "pause_requested",
  });
  assert.match(direct.turnRequired ?? "", /面向用户的澄清提问/);
  assert.doesNotMatch(direct.turnRequired ?? "", /内部进度记录/);

  const exchange = builder.buildSystemPrompt({
    ...base,
    tools: [tool("role_chat_reply"), tool("task_control")],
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
