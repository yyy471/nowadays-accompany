import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import type { OutfitRecord } from "../../src/domain/appearance.js";
import { parseInlineSceneTags } from "../../src/domain/inline-scene-tags.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import type { Worldbook } from "../../src/domain/worldbook.js";
import { INTERNAL_WINDOW_SOURCE } from "../../src/storage/memory/evidence.js";
import type { MessageSegmentRecord } from "../../src/domain/conversation.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import {
  createFixture,
  createFixtureWithModel,
  deferred,
  GatedChatModel,
  ScriptedChatModel,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";

function placeSegments(fixture: Fixture, messageId: string): MessageSegmentRecord[] {
  return withStorage(fixture, ({ business }) =>
    new ConversationStore(business.db, fixture.roleId).listMessageSegments(messageId));
}

test("DL-242 流式地点连续切换，恢复快照、重生成与删除使用有效场景", { timeout: 30_000 }, async () => {
  const fixture = createFixture([
    reply("[[nd:place=书房;category=indoor]]我把书合上。"),
    [
      { type: "text_delta", text: "明天也去白鹭吗？[[nd:pla" },
      { type: "text_delta", text: "ce=长街;category=street]]我们踏上长街。[[nd:place=白鹭;area=吧台;category=cafe]]" },
      { type: "text_delta", text: "我们推开白鹭的门。[[nd:place=陌生店;area=咖啡台;category=outdoor]]我们到了陌生店。" },
      { type: "completed", stopReason: "stop" },
    ],
    reply("我们点头。[[nd:place=厨房;category=indoor]]我们走进厨房。"),
  ]);
  try {
    const base = await start(fixture);
    assert.equal((await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" })).status, 200);
    const image = { mediaType: "image/png", data: (await sharp({ create: {
      width: 2, height: 2, channels: 3, background: "blue",
    } }).png().toBuffer()).toString("base64") };
    const books = [{ id: "places", name: "现场地点", enabled: true, entries: [
      { id: "egret", title: "白鹭", keywords: ["探店"], content: "街角小店", enabled: true, visibility: "known",
        place: { aliases: ["吧台", "咖啡台"], category: "cafe", image } },
      { id: "egret-lobby", title: "白鹭旅社", keywords: ["旅社"], content: "路口旅社", enabled: true, visibility: "known",
        place: { aliases: ["白鹭"], category: "indoor" } },
      { id: "tern", title: "燕鸥", keywords: ["燕鸥"], content: "河边小店", enabled: true, visibility: "known",
        place: { aliases: ["吧台"], category: "indoor" } },
    ] }];
    const saved = await api(base, "PUT", `/v1/roles/${fixture.roleId}/worldbooks`, { expectedRevision: 0, books });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const imageId = fixture.app.services.roles.getWorldbookRuntime(fixture.roleId).books[0]!.entries[0]!.place!.image!.imageId;
    for (const message of ["我们在书房。", "出门吧。"]) {
      await submitMessage(base, fixture, message);
      await fixture.app.conversation.waitForIdle(fixture.roleId);
    }
    const latest = (await listMessages(base, fixture)).filter(item => item.sender === "assistant").at(-1)!;
    assert.equal(latest.content, "明天也去白鹭吗？我们踏上长街。我们推开白鹭的门。我们到了陌生店。");
    const expected = [
      ["明天也去白鹭吗？", "书房", "indoor", undefined],
      ["我们踏上长街。", "长街", "street", undefined],
      ["我们推开白鹭的门。", "白鹭", "cafe", imageId],
      ["我们到了陌生店。", "陌生店", "outdoor", undefined],
    ];
    const segmentFields = (segment: MessageSegmentRecord) =>
      [segment.text, segment.background?.location, segment.background?.category, segment.background?.assetId];
    const stored = placeSegments(fixture, latest.messageId);
    assert.deepEqual(stored.map(segmentFields), expected);
    const live = withStorage(fixture, ({ business }) =>
      new ConversationStore(business.db, fixture.roleId).listStreamEventsAfter(fixture.windowId, 0)
        .filter(event => event.type === "message_segments" && event.payload.partial === true)
        .flatMap(event => event.payload.segments as MessageSegmentRecord[])
        .filter(segment => segment.messageId === latest.messageId));
    assert.deepEqual(live.map(segmentFields), expected.slice(0, live.length));
    assert.ok(live.length >= 3);
    assert.equal((await getSceneState(base, fixture)).state.timeAndScene.location, "陌生店");

    assert.equal((await api(base, "POST", `${messageRoute(fixture, latest.messageId)}/regenerate`)).status, 200);
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const regenerated = (await listMessages(base, fixture)).filter(item => item.sender === "assistant").at(-1)!;
    assert.notEqual(regenerated.messageId, latest.messageId);
    assert.deepEqual(placeSegments(fixture, regenerated.messageId).map(segment => segment.background?.location), ["书房", "厨房"]);
    assert.equal((await getSceneState(base, fixture)).state.timeAndScene.location, "厨房");
    assert.equal((await api(base, "DELETE", messageRoute(fixture, regenerated.messageId))).status, 200);
    assert.equal((await getSceneState(base, fixture)).state.timeAndScene.location, "书房");
    assert.equal((await listMessages(base, fixture)).filter(item => item.sender === "assistant").at(-1)?.content, "我把书合上。");
  } finally {
    await fixture.close();
  }
});

test("DL-242 关闭账本后不记录地点且仍剥离换场标记", { timeout: 15_000 }, async () => {
  const fixture = createFixture([reply("[[nd:place=白鹭;category=cafe]]我们推开门。")]);
  try {
    const base = await start(fixture);
    assert.equal((await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story", sceneLedgerEnabled: false })).status, 200);
    await submitMessage(base, fixture, "走吧。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const latest = (await listMessages(base, fixture)).find(item => item.sender === "assistant")!;
    assert.equal(latest.content, "我们推开门。");
    assert.equal(placeSegments(fixture, latest.messageId)[0]?.background, undefined);
    assert.equal((await getSceneState(base, fixture)).state.timeAndScene.location, "");
    assert.doesNotMatch(modelRequests(fixture)[0]?.turnContext ?? "", /nd:place/u);
  } finally {
    await fixture.close();
  }
});

test("DL-242 新消息中断保留已到地点，下一轮尾部补丁仍可更新账本", { timeout: 15_000 }, async () => {
  const delivered = deferred<void>();
  const release = deferred<void>();
  let calls = 0;
  const fixture = createFixtureWithModel({
    async *stream(): AsyncIterable<ModelEvent> {
      if (calls++ === 0) {
        yield { type: "text_delta", text: "[[nd:place=街道;category=street]]我们来到街口。" };
        yield { type: "text_delta", text: "[[nd:place=白鹭;category=cafe]]" };
        delivered.resolve();
        await release.promise;
        yield { type: "text_delta", text: "我们进了白鹭。" };
      } else {
        yield { type: "text_delta", text: "等我一下。" + sceneTag({ timeAndScene: { location: "广场", backgroundCategory: "outdoor" } }) };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    const base = await start(fixture);
    assert.equal((await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" })).status, 200);
    await submitMessage(base, fixture, "去街上。");
    await delivered.promise;
    await submitMessage(base, fixture, "先等一下。");
    release.resolve();
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const [interrupted, completed] = (await listMessages(base, fixture)).filter(item => item.sender === "assistant");
    assert.equal(interrupted?.status, "interrupted");
    assert.equal(interrupted.content, "我们来到街口。");
    assert.equal(placeSegments(fixture, interrupted.messageId).at(-1)?.background?.location, "街道");
    assert.equal(completed?.status, "completed");
    assert.equal(placeSegments(fixture, completed.messageId)[0]?.background?.location, "街道");
    assert.equal((await getSceneState(base, fixture)).state.timeAndScene.location, "广场");
  } finally {
    release.resolve();
    await fixture.close();
  }
});

test("中断续聊的提示和世界书使用实际抵达地，随后再次换场不擦掉本轮新站位", { timeout: 15_000 }, async () => {
  const delivered = deferred<void>();
  const release = deferred<void>();
  const contexts: string[] = [];
  const fixture = createFixtureWithModel({
    async *stream(request): AsyncIterable<ModelEvent> {
      contexts.push(request.turnContext ?? "");
      if (contexts.length === 1) {
        yield { type: "text_delta", text: "[[nd:place=石桥;category=outdoor]]走这边。" };
        yield { type: "text_delta", text: "[[nd:place=公馆;category=indoor]]" };
        delivered.resolve();
        await release.promise;
        yield { type: "text_delta", text: "我们进屋了。" };
      } else {
        yield { type: "text_delta", text: "[[nd:place=码头;area=北岸;category=outdoor]]到了。" + sceneTag({
          timeAndScene: { fixedAppearance: "防浪堤" },
          upsertPresent: [{ name: "阿澄", position: "栈桥上" }],
          spatialRelations: "两人并肩",
        }) };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  });
  try {
    const base = await start(fixture);
    assert.equal((await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" })).status, 200);
    const saved = await api(base, "PUT", sceneStateRoute(fixture), {
      state: {
        timeAndScene: { location: "钟表店", subLocation: "柜台后", fixedAppearance: "老摆钟" },
        present: [
          { name: "阿澄", kind: "role", position: "窗边", holding: "雨伞" },
          { name: "我", kind: "protagonist", subtext: "私密备注" },
        ],
      },
    });
    assert.equal(saved.status, 200);
    fixture.app.services.roles.putWorldbooks(fixture.roleId, 0, [{
      id: "sites", name: "地方志", enabled: true, entries: [
        { id: "shop", title: "店面", keywords: ["钟表店"], content: "红木门牌", enabled: true, visibility: "known" },
        { id: "bridge", title: "桥西", keywords: ["石桥"], content: "青瓦驿站", enabled: true, visibility: "known" },
      ],
    }]);
    await submitMessage(base, fixture, "走吧。");
    await delivered.promise;
    await submitMessage(base, fixture, "换条路吧。");
    release.resolve();
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    assert.match(contexts[0]!, /红木门牌/);
    assert.match(contexts[1]!, /【时空与场景】[^\n]*石桥/);
    assert.match(contexts[1]!, /青瓦驿站/);
    assert.match(contexts[1]!, /雨伞/);
    assert.doesNotMatch(contexts[1]!, /红木门牌|钟表店|柜台后|老摆钟|窗边|私密备注/);
    const view = await getSceneState(base, fixture);
    assert.equal(view.state.timeAndScene.location, "码头");
    assert.equal(view.state.timeAndScene.fixedAppearance, "防浪堤");
    assert.equal(view.state.present[0]?.position, "栈桥上");
    assert.equal(view.state.spatialRelations, "两人并肩");
  } finally {
    release.resolve();
    await fixture.close();
  }
});

test("DL-242 恢复未结算句段后，同一时刻的手动账本更新优先", { timeout: 15_000 }, async () => {
  const delivered = deferred<void>();
  const release = deferred<void>();
  const now = "2026-12-09T04:30:00.000Z";
  let calls = 0;
  const fixture = createFixtureWithModel({
    async *stream(): AsyncIterable<ModelEvent> {
      if (calls++ === 0) {
        yield { type: "text_delta", text: "[[nd:place=街道;category=street]]我们来到街口。" };
        delivered.resolve();
        await release.promise;
        throw new Error("模拟模型进程中止");
      }
      yield { type: "text_delta", text: "我们再等一会儿。" };
      yield { type: "completed", stopReason: "stop" };
    },
  }, { now: () => new Date(now) });
  try {
    const base = await start(fixture);
    assert.equal((await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" })).status, 200);
    await submitMessage(base, fixture, "走到街口。");
    await delivered.promise;
    const recovered = withStorage(fixture, ({ business }) =>
      new ConversationStore(business.db, fixture.roleId).recoverInterruptedExecutions(now));
    assert.equal(recovered.length, 1);
    release.resolve();
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const recoveredReply = (await listMessages(base, fixture)).find(item => item.sender === "assistant")!;
    assert.equal(recoveredReply.status, "interrupted");
    assert.equal(recoveredReply.content, "我们来到街口。");
    assert.equal(placeSegments(fixture, recoveredReply.messageId).at(-1)?.background?.location, "街道");

    const { version } = await getSceneState(base, fixture);
    const corrected = await api(base, "PUT", sceneStateRoute(fixture), {
      state: { timeAndScene: { location: "站厅", backgroundCategory: "indoor" } }, expectedVersion: version,
    });
    assert.equal(corrected.status, 200);
    await submitMessage(base, fixture, "再等一会儿吧。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const latest = (await listMessages(base, fixture)).filter(item => item.sender === "assistant").at(-1)!;
    assert.equal(latest.status, "completed");
    assert.equal(placeSegments(fixture, latest.messageId)[0]?.background?.location, "站厅");
    assert.equal((await getSceneState(base, fixture)).state.timeAndScene.location, "站厅");
  } finally {
    release.resolve();
    await fixture.close();
  }
});

/**
 * DL-210 阶段 2：对话执行链路接入场景账本。
 *
 * 覆盖默认开关、首轮全量写入与次轮增量合并、正文／续轮上下文零残留、
 * Layer 4 仅注入最新一份、与内联演出标签共存、userLocked 只读、
 * 世界书由账本持续触发、HTTP 读写与乐观锁／生成中拒绝、DL-204 回退。
 */

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function settingsRoute(fixture: Fixture): string {
  return `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/settings`;
}

function messagesRoute(fixture: Fixture): string {
  return `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`;
}

function sceneStateRoute(fixture: Fixture): string {
  return `/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/scene-state`;
}

function messageRoute(fixture: Fixture, messageId: string): string {
  return `${messagesRoute(fixture)}/${messageId}`;
}

async function submitMessage(
  base: string,
  fixture: Fixture,
  content: string,
): Promise<string> {
  const result = await api(base, "POST", messagesRoute(fixture), {
    content,
    submissionId: randomUUID(),
  });
  assert.equal(result.status, 201);
  return (result.body.message as { messageId: string }).messageId;
}

interface ListedMessage {
  messageId: string;
  sender: "user" | "assistant";
  content: string;
  status: string;
}

async function listMessages(
  base: string,
  fixture: Fixture,
): Promise<ListedMessage[]> {
  const result = await api(base, "GET", messagesRoute(fixture));
  assert.equal(result.status, 200);
  return (result.body.items as ListedMessage[]) ?? [];
}

function reply(text: string): ModelEvent[] {
  return [
    { type: "text_delta", text },
    { type: "completed", stopReason: "stop" },
  ];
}

function sceneTag(patch: Record<string, unknown>): string {
  return `\n[[nd:scene]]${JSON.stringify(patch)}[[/nd:scene]]`;
}

function modelRequests(fixture: Fixture): ModelRequest[] {
  return (fixture.model as ScriptedChatModel).requests;
}

/** 首轮全量补丁：时空、在场人物、空间关系、配角档案、目标、关系基调与便签。 */
function fullScenePatch(location = "书房"): Record<string, unknown> {
  return {
    timeAndScene: {
      clockMode: "story",
      storyTime: "当日下午",
      location,
      subLocation: "靠窗的书桌",
      fixedAppearance: "深色木书架与旧地毯",
      weather: "小雨",
      lightingAndEnv: "暖黄台灯",
    },
    present: [
      {
        name: "阿澄",
        kind: "role",
        position: "书桌旁",
        action: "整理书页",
        holding: "旧书",
        mood: "安静",
      },
      {
        name: "主角",
        kind: "protagonist",
        position: "窗边",
        action: "站着",
      },
    ],
    spatialRelations: "书桌靠窗，阿澄在桌旁，主角在窗边。",
    characterProfiles: [
      {
        name: "管家",
        appearance: "灰白头发",
        status: "offscreen",
        offscreenLocation: "楼下",
      },
    ],
    goals: [{ title: "找到旧信", progress: "刚开始", status: "active" }],
    relationshipAndTone: {
      tone: "安静",
      relationshipDynamics: "彼此熟悉",
    },
    notes: ["台灯接触不良"],
    changeFlags: { locationChanged: true, summary: "进入书房" },
  };
}

/** 次轮增量补丁：只给变化字段，追加便签并完成旧目标。 */
function incrementalScenePatch(): Record<string, unknown> {
  return {
    timeAndScene: {
      location: "庭院",
      subLocation: "石阶旁",
      weather: "雨停了",
    },
    present: [
      {
        name: "阿澄",
        kind: "role",
        position: "石阶旁",
        action: "收伞",
        holding: "纸伞",
        mood: "放松",
      },
      {
        name: "主角",
        kind: "protagonist",
        position: "庭院门口",
        action: "停下",
      },
    ],
    appendNotes: ["雨停了"],
    goals: [{ title: "找到旧信", progress: "读完了", status: "completed" }],
    changeFlags: { locationChanged: true, summary: "移到庭院" },
  };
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

type SceneStateBody = {
  dialogueMode: string;
  explicitEnabled: boolean | null;
  enabled: boolean;
  version: number;
  lastMessageId: string | null;
  updatedAt: string | null;
  busy: boolean;
  lastScenePatchInvalid: boolean;
  state: {
    timeAndScene: { location: string; fixedAppearance: string };
    relationshipAndTone: { tone: string; relationshipDynamics: string };
    present: Array<{ name: string; position: string }>;
    spatialRelations: string;
    notes: string[];
    goals: Array<{ title: string; status: string }>;
    userLocked: {
      windowRules: string[];
      protagonistAppearance: string;
    };
  };
};

async function getSceneState(
  base: string,
  fixture: Fixture,
): Promise<SceneStateBody> {
  const result = await api(base, "GET", sceneStateRoute(fixture));
  assert.equal(result.status, 200);
  return result.body as unknown as SceneStateBody;
}

test("跳日后无依据进展不能冲掉计划，用户带来回执后可以正常办结", { timeout: 20_000 }, async () => {
  const title = "领取回执";
  const planned = { title, progress: "打算去问", status: "active" };
  const finished = { title, progress: "已拿到回执", status: "completed" };
  const actual = "我亲手把回执放在桌上了。";
  const fixture = createFixture([
    reply("“我会去问。”" + sceneTag({ upsertGoals: [{ ...planned, step: "intent", basis: "我会去问。" }] })),
    reply("“茶给我吧。”" + sceneTag({ upsertGoals: [{ title, progress: "已经向对方交涉", step: "started", basis: "茶给我吧" }] })),
    reply("“回执到了。”" + sceneTag({ upsertGoals: [{ ...finished, step: "confirmed", basis: actual }] })),
  ]);
  try {
    const base = await start(fixture);
    assert.equal((await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" })).status, 200);
    for (const cue of ["明天去问一下回执的事吧。", "三天后。我带了茶。", actual]) {
      await submitMessage(base, fixture, cue);
      await fixture.app.conversation.waitForIdle(fixture.roleId);
      const { state } = await getSceneState(base, fixture);
      assert.deepEqual(state.goals, [cue === actual
        ? { ...finished, lastStep: { step: "confirmed", source: "user", sequence: 5 } }
        : { ...planned, lastStep: { step: "intent", source: "self", sequence: 2 } }]);
    }
  } finally {
    await fixture.close();
  }
});

test("相处条件独立于待办保存，气氛变化不抹掉条件，后来改口可以覆盖", async () => {
  const initial = "彼此约好每次值班时用职称，下班后仍叫名字";
  const changed = "两人相处自然，值班讲职称的事到此为止，往常怎么叫都行";
  const fixture = createFixture([
    reply("“成，上班按规矩，下班还叫阿澄。”" + sceneTag({
      relationshipAndTone: { relationshipDynamics: initial },
      upsertGoals: [{ title: "称呼", status: "completed", step: "accepted", basis: "他点了头" }],
    })),
    reply("“今天可算忙完了。”" + sceneTag({ relationshipAndTone: { tone: "松快" } })),
    reply("“那就都叫名字。”" + sceneTag({ relationshipAndTone: { relationshipDynamics: changed } })),
    reply("“明儿见，阿澄。”" + sceneTag({})),
  ]);
  try {
    const base = await start(fixture);
    await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" });
    for (const [line, expected] of [["咱俩值班时改叫职称，行吗？", initial],
      ["下班了。", initial], ["改成一直叫名字吧。", changed], ["明天见。", changed]] as const) {
      await submitMessage(base, fixture, line);
      await fixture.app.conversation.waitForIdle(fixture.roleId);
      const { state } = await getSceneState(base, fixture);
      assert.equal(state.relationshipAndTone.relationshipDynamics, expected);
      assert.deepEqual(state.goals, []);
    }
    const requests = modelRequests(fixture);
    assert.ok(requests[1]!.turnContext?.includes(initial) || requests[1]!.system.includes(initial));
    const after = [requests[3]!.system, requests[3]!.turnContext].join("\n");
    assert.ok(after.includes(changed));
    assert.ok(!after.includes(initial));
  } finally {
    await fixture.close();
  }
});

test("跳日时提示与落库同时解除旧站位，后续空补丁也不会复活旧动作", { timeout: 20_000 }, async () => {
  const fixture = createFixture([reply("又见面了。" + sceneTag({})), reply("今天弹哪首？" + sceneTag({}))]);
  try {
    const base = await start(fixture);
    assert.equal((await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" })).status, 200);
    const saved = await api(base, "PUT", sceneStateRoute(fixture), {
      state: {
        spatialRelations: "紧挨着站在桥头", contactPresence: "face_to_face",
        timeAndScene: { clockMode: "story", storyTime: "初一深夜", lightingAndEnv: "打烊的霓虹灯", fixedAppearance: "桥边石碑" },
        present: [{ name: "阿澄", kind: "role", position: "栏杆左侧", action: "轻扣住手腕", actionOngoing: true, holding: "蓝琴盒" }],
        relationshipAndTone: { relationshipDynamics: "答应试着合奏" },
      },
    });
    assert.equal(saved.status, 200);
    for (const cue of ["第二晚，我又走到桥上。", "我们开始吧。"]) {
      await submitMessage(base, fixture, cue);
      await fixture.app.conversation.waitForIdle(fixture.roleId);
      const context = modelRequests(fixture).at(-1)?.turnContext ?? "";
      assert.match(context, /蓝琴盒/u);
      assert.match(context, /桥边石碑/u);
      assert.doesNotMatch(context, /紧挨着站在桥头|栏杆左侧|轻扣住手腕|初一深夜|打烊的霓虹灯/u);
      const { state } = await getSceneState(base, fixture);
      assert.equal(state.spatialRelations, "");
      assert.equal(state.present[0]?.position, "");
    }
  } finally {
    await fixture.close();
  }
});

test("默认开关：故事模式开启、普通对话关闭，显式覆写与 null 恢复跟随", async () => {
  const fixture = createFixture([]);
  try {
    const base = await start(fixture);

    const initial = await getSceneState(base, fixture);
    assert.equal(initial.dialogueMode, "chat");
    assert.equal(initial.explicitEnabled, null);
    assert.equal(initial.enabled, false);
    assert.equal(initial.version, 0);
    assert.equal(initial.lastMessageId, null);
    assert.equal(initial.busy, false);

    // 切到故事模式：未显式覆写时默认启用。
    assert.equal(
      (await api(base, "PATCH", settingsRoute(fixture), {
        dialogueMode: "story",
      })).status,
      200,
    );
    const storyView = await getSceneState(base, fixture);
    assert.equal(storyView.dialogueMode, "story");
    assert.equal(storyView.explicitEnabled, null);
    assert.equal(storyView.enabled, true);

    // 普通对话手动开启。
    assert.equal(
      (await api(base, "PATCH", settingsRoute(fixture), {
        dialogueMode: "chat",
        sceneLedgerEnabled: true,
      })).status,
      200,
    );
    const chatOnView = await getSceneState(base, fixture);
    assert.equal(chatOnView.dialogueMode, "chat");
    assert.equal(chatOnView.explicitEnabled, true);
    assert.equal(chatOnView.enabled, true);

    // 显式关闭。
    assert.equal(
      (await api(base, "PATCH", settingsRoute(fixture), {
        sceneLedgerEnabled: false,
      })).status,
      200,
    );
    const chatOffView = await getSceneState(base, fixture);
    assert.equal(chatOffView.explicitEnabled, false);
    assert.equal(chatOffView.enabled, false);

    // null 清除覆写：普通对话恢复默认关闭。
    assert.equal(
      (await api(base, "PATCH", settingsRoute(fixture), {
        sceneLedgerEnabled: null,
      })).status,
      200,
    );
    const clearedView = await getSceneState(base, fixture);
    assert.equal(clearedView.explicitEnabled, null);
    assert.equal(clearedView.enabled, false);

    // 同样的 null 在故事模式下恢复默认开启。
    assert.equal(
      (await api(base, "PATCH", settingsRoute(fixture), {
        dialogueMode: "story",
        sceneLedgerEnabled: null,
      })).status,
      200,
    );
    const storyFollowView = await getSceneState(base, fixture);
    assert.equal(storyFollowView.explicitEnabled, null);
    assert.equal(storyFollowView.enabled, true);

    // 三项至少提供一项：空对象仍被拒绝。
    assert.equal(
      (await api(base, "PATCH", settingsRoute(fixture), {})).status,
      400,
    );
  } finally {
    await fixture.close();
  }
});

test("首轮全量写入与次轮增量合并：正文零残留、Layer 4 仅一份最新快照且 Layer 1 不变", { timeout: 30_000 }, async () => {
  const fixture = createFixture([
    reply(`第一轮正文。${sceneTag(fullScenePatch("书房"))}`),
    reply(`第二轮正文。${sceneTag(incrementalScenePatch())}`),
  ]);
  try {
    const base = await start(fixture);
    await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" });

    await submitMessage(base, fixture, "我们在书房坐下。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const firstPage = await listMessages(base, fixture);
    const firstReply = firstPage.find((item) => item.sender === "assistant");
    assert.ok(firstReply);
    assert.equal(firstReply.content, "第一轮正文。\n");
    assert.equal(firstReply.content.includes("[[nd:"), false);

    const afterFirst = await getSceneState(base, fixture);
    assert.equal(afterFirst.version, 1);
    assert.equal(afterFirst.lastMessageId, firstReply.messageId);
    assert.equal(afterFirst.state.timeAndScene.location, "书房");
    assert.deepEqual(
      afterFirst.state.present.map((entry) => entry.name),
      ["阿澄", "主角"],
    );
    assert.deepEqual(
      afterFirst.state.goals.map((goal) => [goal.title, goal.status]),
      [["找到旧信", "active"]],
    );

    await submitMessage(base, fixture, "继续。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const secondPage = await listMessages(base, fixture);
    const secondReply = secondPage.find(
      (item) =>
        item.sender === "assistant" && item.messageId !== firstReply.messageId,
    );
    assert.ok(secondReply);
    assert.equal(secondReply.content, "第二轮正文。\n");

    const requests = modelRequests(fixture);
    assert.equal(requests.length, 2);
    const firstRequest = requests[0]!;
    const secondRequest = requests[1]!;

    // Layer 1/2 稳定系统块跨轮逐字节一致，账本实时快照仅在 Layer 4。
    assert.equal(secondRequest.system, firstRequest.system);
    assert.equal(firstRequest.system.includes("【当前场景账本"), false);
    assert.equal(secondRequest.system.includes("【当前场景账本"), false);
    // 空账本首轮在 turnContext 提示初始化；静态 [[nd:scene]] 示例位于 sessionStable（request.system）。
    assert.match(firstRequest.turnContext ?? "", /尚未初始化/);
    const promptExample = parseInlineSceneTags(firstRequest.system);
    assert.equal(promptExample.invalidCount, 0);
    assert.equal(promptExample.patches.length, 1, "账本示例必须通过实际流式解析器");
    assert.equal(promptExample.patches[0]?.timeAndScene?.location, "书房");
    assert.equal(promptExample.patches[0]?.upsertPresent?.[0]?.kind, "role");
    assert.deepEqual(promptExample.patches[0]?.roleAttire, {
      state: "modified", effectiveClothing: "仍穿白衬衫", hairAndBodyDelta: "已扎高马尾",
    });
    assert.match(firstRequest.system, /未变时省略 appearanceDelta/);
    assert.equal(promptExample.patches[0]?.changeFlags, undefined, "B-05 示例不再教模型手动输出 changeFlags");
    const secondTurn = secondRequest.turnContext ?? "";
    assert.equal(
      secondTurn.split("【当前场景账本（最新一份，仅此一份）】").length - 1,
      1,
    );
    assert.equal(secondTurn.split("【时空与场景】").length - 1, 1);
    assert.match(secondTurn, /书房/);
    // 次轮开始时的账本仍是上一轮状态，尚未包含本轮才提交的庭院。
    assert.equal(secondTurn.includes("庭院"), false);

    // 续轮上下文（历史消息）中无任何场景标签残留。
    for (const request of requests) {
      for (const message of request.messages) {
        assert.equal(message.content.includes("[[nd:scene]]"), false);
      }
    }
    const history = secondRequest.messages.find(
      (message) => message.role === "assistant",
    );
    assert.equal(history?.content, "第一轮正文。\n");

    const afterSecond = await getSceneState(base, fixture);
    assert.equal(afterSecond.version, 2);
    assert.equal(afterSecond.lastMessageId, secondReply.messageId);
    assert.equal(afterSecond.state.timeAndScene.location, "庭院");
    assert.deepEqual(afterSecond.state.notes, ["台灯接触不良", "雨停了"]);
    assert.deepEqual(
      afterSecond.state.goals.map((goal) => [goal.title, goal.status]),
      [["找到旧信", "completed"]],
    );
  } finally {
    await fixture.close();
  }
});

test("真实格式错误只标记当前快照，合法补丁可建立账本并清除标记", async () => {
  const wrongShape = sceneTag({ timeAndScene: "傍晚的书房", present: ["阿澄"], changeFlags: ["地点变化"] });
  const fixture = createFixture([
    reply(`第一轮正文。${wrongShape}`),
    reply(`第二轮正文。${sceneTag(fullScenePatch("书房"))}`),
    reply(`第三轮正文。${wrongShape}`),
  ]);
  try {
    const base = await start(fixture);
    await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" });
    for (const [content, invalid, location] of [
      ["先看看四周。", true, ""],
      ["现在坐下来。", false, "书房"],
      ["接着读信。", true, "书房"],
    ] as const) {
      await submitMessage(base, fixture, content);
      await fixture.app.conversation.waitForIdle(fixture.roleId);
      const view = await getSceneState(base, fixture);
      assert.equal(view.lastScenePatchInvalid, invalid);
      assert.equal(view.state.timeAndScene.location, location);
      const messages = await listMessages(base, fixture);
      const latest = messages.find(message => message.messageId === view.lastMessageId);
      assert.match(latest?.content ?? "", /^第[一二三]轮正文。\n$/);
    }
  } finally {
    await fixture.close();
  }
});

test("与 [[nd:sprite=...]] 共存：场景块先剥离、演出标签仍按净正文绑定", { timeout: 30_000 }, async () => {
  const ids = { sprite: "" };
  const fixture = createFixture([
    () =>
      reply(
        `[[nd:sprite=${ids.sprite}]]第一句。\n第二句。${sceneTag(
          fullScenePatch("书房"),
        )}`,
      ),
  ]);
  try {
    const base = await start(fixture);
    await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" });
    const outfit = await importOutfit(fixture, "书房长裙", ["微笑"]);
    ids.sprite = outfit.sprites[0]!.assetId;
    fixture.app.services.roles.setState(fixture.roleId, {
      state: { outfitId: outfit.outfitId },
    });

    await submitMessage(base, fixture, "看看书房");
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const page = await listMessages(base, fixture);
    const assistant = page.find((item) => item.sender === "assistant");
    assert.ok(assistant);
    assert.equal(assistant.content, "第一句。\n第二句。\n");
    assert.equal(assistant.content.includes("[[nd:"), false);

    const detail = fixture.app.services.messages.get(
      fixture.roleId,
      fixture.windowId,
      assistant.messageId,
    );
    assert.deepEqual(
      detail.segments.map((segment) => segment.text),
      ["第一句。", "第二句。"],
    );
    assert.equal(detail.segments[0]!.spriteAssetId, ids.sprite);

    const view = await getSceneState(base, fixture);
    assert.equal(view.state.timeAndScene.location, "书房");
    assert.equal(view.enabled, true);
  } finally {
    await fixture.close();
  }
});

test("userLocked 只读：模型补丁不得改写，世界书由账本地点与人物持续触发", { timeout: 30_000 }, async () => {
  const fixture = createFixture([
    reply(
      `第一轮正文。${sceneTag({
        ...fullScenePatch("书房"),
        // 模型越权尝试；Zod 会剥离该字段，合并时同样强制忽略。
        userLocked: {
          windowRules: ["模型越权改规则"],
          protagonistAppearance: "金色长发",
        },
      })}`,
    ),
    reply(`第二轮正文。${sceneTag({ appendNotes: ["继续待在书房"] })}`),
  ]);
  try {
    const base = await start(fixture);
    await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" });

    const locked = {
      windowRules: ["不要替主角说话"],
      protagonistAppearance: "黑色短发",
    };
    const seeded = await api(base, "PUT", sceneStateRoute(fixture), {
      state: { userLocked: locked },
      expectedVersion: 0,
    });
    assert.equal(seeded.status, 200);
    assert.deepEqual(
      (seeded.body.state as { userLocked: unknown }).userLocked,
      locked,
    );

    // 世界书条目只由地点关键词触发；第二轮用户不再提「书房」。
    const books: Worldbook[] = [
      {
        id: "study",
        name: "书房志",
        enabled: true,
        entries: [
          {
            id: "clock",
            title: "旧钟",
            keywords: ["书房"],
            content: "书房的旧钟停在三点。",
            enabled: true,
            visibility: "known",
          },
        ],
      },
    ];
    fixture.app.services.roles.putWorldbooks(
      fixture.roleId,
      fixture.app.services.roles.getWorldbooks(fixture.roleId).revision,
      books,
    );

    await submitMessage(base, fixture, "我们去书房。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await submitMessage(base, fixture, "继续。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    // 第二轮用户输入与历史都不含「书房」，仍由账本线索触发条目。
    const secondRequest = modelRequests(fixture)[1]!;
    assert.match(secondRequest.turnContext ?? "", /书房的旧钟停在三点/);

    const view = await getSceneState(base, fixture);
    // 用户锁定区 100% 保留，模型越权内容不落库。
    assert.deepEqual(view.state.userLocked, locked);
    assert.equal(view.state.timeAndScene.location, "书房");
    assert.deepEqual(
      view.state.present.map((entry) => entry.name),
      ["阿澄", "主角"],
    );
    assert.deepEqual(view.state.notes, ["台灯接触不良", "继续待在书房"]);
  } finally {
    await fixture.close();
  }
});

test("scene-state 读写：乐观锁 409、生成中 409 WINDOW_GENERATING、重置保留或清空 userLocked", { timeout: 30_000 }, async () => {
  const model = new GatedChatModel();
  const fixture = createFixtureWithModel(model);
  try {
    const base = await start(fixture);

    const locked = {
      windowRules: ["别替主角说话"],
      protagonistAppearance: "黑发",
    };
    const created = await api(base, "PUT", sceneStateRoute(fixture), {
      state: {
        timeAndScene: { location: "天台" },
        userLocked: locked,
      },
      expectedVersion: 0,
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.version, 1);
    assert.equal(
      (created.body.state as { timeAndScene: { location: string } }).timeAndScene
        .location,
      "天台",
    );

    const stale = await api(base, "PUT", sceneStateRoute(fixture), {
      state: { timeAndScene: { location: "地下" } },
      expectedVersion: 0,
    });
    assert.equal(stale.status, 409);
    assert.equal(errorCode(stale), "SCENE_STATE_VERSION_CONFLICT");

    // 生成中的窗口拒绝账本写入与重置。
    await submitMessage(base, fixture, "先说一句");
    await model.started.promise;
    const busyPut = await api(base, "PUT", sceneStateRoute(fixture), {
      state: { timeAndScene: { location: "地下" } },
      expectedVersion: 1,
    });
    assert.equal(busyPut.status, 409);
    assert.equal(errorCode(busyPut), "WINDOW_GENERATING");
    const busyDelete = await api(base, "DELETE", sceneStateRoute(fixture));
    assert.equal(busyDelete.status, 409);
    assert.equal(errorCode(busyDelete), "WINDOW_GENERATING");

    model.release.resolve();
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    // 默认重置保留用户锁定区，清空场景内容。
    const reset = await api(base, "DELETE", sceneStateRoute(fixture));
    assert.equal(reset.status, 200);
    const resetBody = reset.body as unknown as SceneStateBody;
    assert.equal(resetBody.state.timeAndScene.location, "");
    assert.deepEqual(resetBody.state.userLocked, locked);
    assert.equal(resetBody.lastMessageId, null);

    // 显式 preserveUserLocked=0 一并清空锁定区。
    const cleared = await api(
      base,
      "DELETE",
      `${sceneStateRoute(fixture)}?preserveUserLocked=0`,
    );
    assert.equal(cleared.status, 200);
    const clearedBody = cleared.body as unknown as SceneStateBody;
    assert.deepEqual(clearedBody.state.userLocked, {
      windowRules: [],
      protagonistAppearance: "",
    });

    // 内部自主窗口不属于直接对话：读取同样拒绝。
    const internal = withStorage(fixture, ({ business }) =>
      business.getOrCreateWindow({
        roleId: fixture.roleId,
        kind: "custom",
        source: INTERNAL_WINDOW_SOURCE,
      }),
    );
    const denied = await api(
      base,
      "GET",
      `/v1/roles/${fixture.roleId}/windows/${internal.windowId}/scene-state`,
    );
    assert.equal(denied.status, 400);
    assert.equal(errorCode(denied), "WINDOW_SOURCE_RESERVED");
  } finally {
    model.release.resolve();
    await fixture.close();
  }
});

test("DL-204 末轮软删除：助手回复删除后账本回退到上一轮快照并保留 userLocked", { timeout: 30_000 }, async () => {
  const fixture = createFixture([
    reply(`第一轮正文。${sceneTag(fullScenePatch("书房"))}`),
    reply(
      `第二轮正文。${sceneTag({
        timeAndScene: { location: "庭院" },
        changeFlags: { locationChanged: true, summary: "移到庭院" },
      })}`,
    ),
  ]);
  try {
    const base = await start(fixture);
    await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" });
    const locked = {
      windowRules: ["不要替主角说话"],
      protagonistAppearance: "黑色短发",
    };
    assert.equal(
      (await api(base, "PUT", sceneStateRoute(fixture), {
        state: { userLocked: locked },
        expectedVersion: 0,
      })).status,
      200,
    );

    await submitMessage(base, fixture, "我们在书房。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await submitMessage(base, fixture, "去庭院。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    const page = await listMessages(base, fixture);
    const assistants = page.filter((item) => item.sender === "assistant");
    assert.equal(assistants.length, 2);
    const firstReply = assistants[0]!;
    const secondReply = assistants[1]!;
    assert.equal((await getSceneState(base, fixture)).state.timeAndScene.location, "庭院");

    const deleted = await api(base, "DELETE", messageRoute(fixture, secondReply.messageId));
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.alreadyDeleted, false);

    const view = await getSceneState(base, fixture);
    // 回退到第一轮有效快照，锚点同步指回该消息。
    assert.equal(view.state.timeAndScene.location, "书房");
    assert.equal(view.lastMessageId, firstReply.messageId);
    assert.deepEqual(view.state.userLocked, locked);
  } finally {
    await fixture.close();
  }
});

test("DL-204 重新生成：开始前账本先回退，模型看到上一轮状态并保留 userLocked", { timeout: 30_000 }, async () => {
  const fixture = createFixture([
    reply(`第一轮正文。${sceneTag(fullScenePatch("书房"))}`),
    reply(
      `第二轮正文。${sceneTag({
        timeAndScene: { location: "庭院" },
        changeFlags: { locationChanged: true, summary: "移到庭院" },
      })}`,
    ),
    reply(
      `重生成正文。${sceneTag({
        timeAndScene: { location: "厨房" },
        changeFlags: { locationChanged: true, summary: "移到厨房" },
      })}`,
    ),
  ]);
  try {
    const base = await start(fixture);
    await api(base, "PATCH", settingsRoute(fixture), { dialogueMode: "story" });
    const locked = {
      windowRules: ["不要替主角说话"],
      protagonistAppearance: "黑色短发",
    };
    assert.equal(
      (await api(base, "PUT", sceneStateRoute(fixture), {
        state: { userLocked: locked },
        expectedVersion: 0,
      })).status,
      200,
    );

    await submitMessage(base, fixture, "我们在书房。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    await submitMessage(base, fixture, "去庭院。");
    await fixture.app.conversation.waitForIdle(fixture.roleId);
    const page = await listMessages(base, fixture);
    const secondReply = page.filter((item) => item.sender === "assistant")[1]!;
    assert.equal((await getSceneState(base, fixture)).state.timeAndScene.location, "庭院");

    const regenerated = await api(
      base,
      "POST",
      `${messageRoute(fixture, secondReply.messageId)}/regenerate`,
    );
    assert.equal(regenerated.status, 200);
    await fixture.app.conversation.waitForIdle(fixture.roleId);

    // 重新生成请求看到的是被作废回复之前的状态，而不是庭院。
    const thirdRequest = modelRequests(fixture)[2]!;
    const turn = thirdRequest.turnContext ?? "";
    assert.match(turn, /书房/);
    assert.equal(turn.includes("庭院"), false);

    const view = await getSceneState(base, fixture);
    assert.equal(view.state.timeAndScene.location, "厨房");
    assert.deepEqual(view.state.userLocked, locked);
    const finalPage = await listMessages(base, fixture);
    const finalReply = finalPage
      .filter((item) => item.sender === "assistant")
      .at(-1);
    assert.ok(finalReply);
    assert.equal(finalReply.content, "重生成正文。\n");
    assert.equal(view.lastMessageId, finalReply.messageId);
  } finally {
    await fixture.close();
  }
});
