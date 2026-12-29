import { RoleDialoguePresetStore } from "../../src/storage/role/role-dialogue-preset-store.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";
import { localDecision, rankSpeakers } from "../../src/domain/room-speaker.js";
import { playerAddress, playerLineForActor } from "../../src/application/conversation/room-address.js";
import { enrichRoomActor, warmRoomSummary, type RoomActorInput } from "../../src/application/conversation/room-actor.js";
import type { RoomTurn } from "../../src/domain/room-turn.js";
import { replaceWorldbooks } from "../../src/storage/role/worldbook-store.js";
import { setTimeout as sleep } from "node:timers/promises";
import { scriptedProof } from "../fixtures/stage-proof.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import { createLegacyRole } from "../fixtures/legacy-role-fixture.js";
import { deferred } from "../fixtures/conversation-fixture.js";
import type { GroupRooms } from "../../src/application/conversation/group-rooms.js";
async function until<T>(read: () => T | undefined) {
  const deadline = Date.now() + 8000;
  do {
    const value = read();
    if (value)
      return value;
    await sleep(10);
  } while (Date.now() < deadline);
  assert.fail("房间调度超时");
}
function end(rooms: GroupRooms, id: string) {
  const t = rooms.view(id).turns.at(-1)!;
  return rooms.presented(id, t.turnId, t.revision, t.segments.at(-1)!.segmentId);
}

test("本地导演只在合规候选中选人，明确交棒优先于席位顺序，无接话依据可留白", () => {
  const seats = ["甲","乙","丙","丁"];
  const last: RoomTurn = { turnId: "t", seq: 1, revision: 1, status: "completed", kind: "role", trigger: "director",
    speakerRoleId: "甲", name: "甲", witnesses: seats, addressedTo: ["丙"], content: "丙，你呢？", segments: [],
    assetId: null, createdAt: "2026-12-17", sealed: false, deliveryPending: false };
  const rank = (ids: string[]) => rankSpeakers(ids, seats, [last], [], new Map());
  assert.deepEqual(localDecision(rank(["乙", "丙"]), true), { kind: "speak", roleId: "丙" });
  assert.deepEqual(localDecision(rank(["丁", "乙"]), true), { kind: "yield" });
  assert.deepEqual(localDecision(rank(["丁"]), false), { kind: "speak", roleId: "丁" });
  assert.deepEqual(localDecision(rank([]), false), { kind: "yield" });
});

test("点名能辨别多字姓名的唯一简称，列举、转述、同名及多人提问不代导演选人", () => {
  const cast = [{ roleId: "a", name: "青山小雨" }, { roleId: "b", name: "晨风" }];
  const address = (text: string) => playerAddress(text, cast);
  assert.equal(address("青山，你有空吗？").called, "a");
  assert.equal(address("@晨风 这次你先选。").called, "b");
  assert.equal(address("小雨，晚饭想吃什么？").called, "a");
  assert.equal(address("“晨风，晚饭想吃什么？”").called, "b");
  assert.equal(address("【场景：次日早上 河边】晨风，来一下。").called, "b");
  for (const place of ["写字楼门口", "写字间", "读书角", "阅读区", "滨水步道"]) {
    assert.equal(address("【场景：下周三上午 " + place + "】@晨风 到了吗？").called, "b", place);
    assert.equal(address("（我走进" + place + "）“晨风，你先说。”").called, "b", place);
    assert.deepEqual([...address("【场景：周五傍晚 " + place + "】晨风，先别说话。").silent], ["b"]);
  }
  assert.equal(address("【场景：录音回放】晨风，来一下。").called, undefined);
  assert.equal(address("【场景：周日，晨风，来一下】我先坐一会儿。").called, undefined);
  assert.equal(address("【场景：台词排练】晨风，来一下。").called, undefined);
  assert.equal(address("【场景：周三下午 码头】司机问“晨风，来一下？”").called, undefined);
  assert.equal(address("青山，晨风都在。").called, undefined);
  assert.equal(address("青山，你和晨风分别说说。").called, undefined);
  assert.equal(address("@青山 @晨风 你们呢？").called, undefined);
  assert.equal(address("有人问过“晨风，你去吗？”").called, undefined);
  for (const lead of ["我低下头，把围巾往上拉了拉。", "*我推开车门* ", "车要开了。我站在原地。", "我问：",
    "（我推开车门）", "【场景：周六上午 车站】（我让了让。）（我指指座位。）"]) {
    assert.equal(address(lead + "“晨风，你还上车吗？”").called, "b");
    assert.equal(playerLineForActor(lead + "“晨风，你还上车吗？”", cast, "a"), "");
  }
  for (const lead of ["我听见她说。", "我念出纸上写的字。", "我想起他的原话。", "*我播放录音*", "我只是演练。", "司机问：",
    "（我读出纸条）", "【场景：排练台词】（我朝他挥手）", "（我听见她说）", "（司机探出头）", "（心声：晨风）"]) {
    assert.equal(address(lead + "“晨风，你还上车吗？”").called, undefined, lead);
  }
  assert.deepEqual([...address("（我抬起食指）“晨风，先别说话。”").silent], ["b"]);
  const mixed = address("青山，你先别回答。我拉开车窗。“晨风，你还上车吗？”");
  assert.equal(mixed.called, "b");
  assert.deepEqual([...mixed.silent], ["a"]);
  assert.equal(address("青山，你呢？晨风，你也讲讲。").called, undefined);
  const both = address("青山，你怎么看，晨风你呢？");
  assert.deepEqual(both.targets, ["a", "b"]);
  assert.equal(both.called, undefined);
  assert.equal(both.ordered, false);
  const order = address("晨风，你先说，青山接着说。");
  assert.deepEqual(order.targets, ["b", "a"]);
  assert.equal(order.ordered, true);
  assert.deepEqual([...address("青山，你先别回答，晨风也别回答。").silent], ["a", "b"]);
  assert.deepEqual([...address("青山、晨风都别回答。").silent].sort(), ["a", "b"]);
  for (const request of ["换晨风回答", "先听晨风说", "我问的是晨风"]) {
    assert.equal(address("青山，" + request + "。").called, undefined);
  }
  assert.deepEqual([...address("青山，晨风都在。晨风，怎么回复长辈？青山先别替她拿主意。").silent], ["a"]);
  assert.equal(address("晨风，你先别走。").called, "b");
  assert.equal(playerAddress("小雨，你呢？", [...cast, { roleId: "c", name: "陈小雨" }]).called, undefined);
});

test("玩家两段台词之间的动作不吞掉点名、顺序和安静要求，也不把转述当成发言", () => {
  const cast = [{ roleId: "a", name: "小雨" }, { roleId: "b", name: "晨风" }];
  const ordered = "【场景：周日 车站】“晨风，你先说。”（我把车票收好。）“小雨，接着说。”";
  assert.deepEqual(playerAddress(ordered, cast).targets, ["b", "a"]);
  assert.equal(playerAddress(ordered, cast).ordered, true);
  const twoLines = playerAddress("“晨风，你先说。”\n“小雨，接着说。”", cast);
  assert.deepEqual(twoLines.targets, ["b", "a"]);
  assert.equal(twoLines.ordered, true);
  assert.equal(playerAddress("【心声：等等。晨风，你先说。】", cast).called, undefined);
  assert.equal(playerLineForActor(ordered, cast, "a"), "小雨,接着说。");
  const request = "“小雨，先别说话。”*我往旁边让了让*「晨风，你先回答。」（我坐下了。）";
  assert.deepEqual([...playerAddress(request, cast).silent], ["a"]);
  assert.equal(playerLineForActor(request, cast, "a"), "");
  assert.equal(playerLineForActor(request, cast, "b"), "晨风,你先回答。");
  for (const lead of ["“她当时说的是”（我低下头）", "“原来如此。”（我念出纸上的字）",
    "“他当时说：”（我看向她）", "“她问我：”（我看向她）",
    "“我听着。”（司机转头）", "“等等。”（心声：我还没想好）", "（我放了一段录音）“第一句。”（我竖起耳朵）"]) {
    assert.equal(playerAddress(lead + "“晨风，你先说。”", cast).called, undefined, lead);
  }
});

test("同句多人提问交导演，指定顺序逐个回应原话，全部静默后继续不再沿用旧要求", async () => {
  let directors = 0;
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      directors++;
      const { present } = JSON.parse(req.messages[0]!.content as string);
      yield { type: "text_delta", text: JSON.stringify({
        nextSpeakerRoleId: present[0].roleId, addressedTo: [present[1].roleId],
      }) };
    } else {
      yield { type: "text_delta", text: "“行。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const rooms = f.app.services.rooms;
    const id = rooms.create("商议", [f.roleId, f.secondId]).roomId;
    rooms.submit(id, randomUUID(), "阿澄，你怎么看，晓枫你呢？");
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    assert.equal(directors, 1);
    const request = rooms.submit(id, randomUUID(), "晓枫，你先说，阿澄接着说。").turns[2]!;
    await until(() => rooms.view(id).turns[3]?.status === "completed");
    end(rooms, id);
    await until(() => rooms.view(id).turns[4]?.status === "completed");
    const replies = rooms.view(id).turns.slice(3);
    assert.deepEqual(replies.map(t => t.speakerRoleId), [f.secondId, f.roleId]);
    assert.ok(replies.every(t => t.replyToTurnId === request.turnId && t.addressedTo?.[0] === "player"));
    assert.equal(directors, 1);
    rooms.submit(id, randomUUID(), "阿澄，你先别回答，晓枫也别回答。");
    await until(() => rooms.view(id).waitReason === "PLAYER");
    assert.equal(rooms.view(id).turns.length, 6);
    assert.equal(rooms.view(id).used, 0);
    rooms.resume(id, randomUUID());
    await until(() => rooms.view(id).turns[6]?.status === "completed");
    end(rooms, id);
    await until(() => rooms.view(id).turns[7]?.status === "completed");
    assert.deepEqual(rooms.view(id).turns.slice(6).map(t => t.speakerRoleId), [f.roleId, f.secondId]);
    assert.equal(directors, 2);
  } finally { await f.close(); }
});

test("玩家指名时无需导演且同伴不抢答，记录发言者和受话人，下一轮恢复发言", async () => {
  let calls = 0;
  const reminders: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) calls++;
    if (req.system.includes("【群聊现场】")) reminders.push(req.turnContext ?? "");
    yield { type: "text_delta", text: "“好。”" };
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const rooms = f.app.services.rooms;
    const id = rooms.create("走廊", [f.roleId, f.secondId]).roomId;
    rooms.submit(id, randomUUID(), "阿澄，晓枫都在。晓枫，怎么回复长辈？阿澄先别替她拿主意。");
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    const [player, actor] = rooms.view(id).turns;
    assert.deepEqual(player!.addressedTo, [f.secondId]);
    assert.equal(actor!.speakerRoleId, f.secondId);
    assert.deepEqual(actor!.addressedTo, ["player"]);
    end(rooms, id);
    await until(() => rooms.view(id).waitReason === "PLAYER");
    rooms.submit(id, randomUUID(), "阿澄，你刚才听到了什么？");
    await until(() => rooms.view(id).turns[3]?.status === "completed");
    assert.equal(rooms.view(id).turns[3]?.speakerRoleId, f.roleId);
    assert.equal(calls, 0);
    const speakers = f.app.roleAccess.withStore(f.roleId, s => s.business.db
      .prepare("SELECT speakerName FROM group_turn_mirrors WHERE roomId=? ORDER BY seq").pluck().all(id));
    assert.deepEqual(speakers, ["玩家 对 晓枫", "晓枫 对 玩家", "玩家 对 阿澄"]);
    assert.equal(reminders.length, 2);
    for (const prompt of reminders) assert.match(prompt, /别当人名写进台词或旁白/u);
  } finally { await f.close(); }
});

test("同轮不同指令不把安静要求套给讲故事的人，转述也不触发提醒", () => {
  const cast = [{ roleId: "a", name: "晓枫" }, { roleId: "b", name: "乐乐" }];
  const line = (text: string) => playerLineForActor(text, cast, "b");
  assert.equal(line("晓枫，先别说话。乐乐，你讲三段故事。"), "乐乐,你讲三段故事。");
  assert.equal(line("晓枫，昨天到底是谁拿的？乐乐，哪封信是你写的？"), "乐乐,哪封信是你写的?");
  assert.doesNotMatch(line("晓枫，别碰我，我想静一静。乐乐，你先说。"), /别碰我|静一静/u);
  assert.doesNotMatch(line("他跟我说“别碰我”，你听到了吗？"), /别碰我/u);
  assert.match(line("“乐乐，别碰我。”"), /别碰我/u);
});

test("本轮点名叫停只提醒实际受话人，临场指令不会变成下一棒的要求", async () => {
  const contexts: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    contexts.push(req.turnContext ?? "");
    yield { type: "text_delta", text: "“好。”" };
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const rooms = f.app.services.rooms;
    const id = rooms.create("茶室", [f.roleId, f.secondId]).roomId;
    rooms.submit(id, randomUUID(), "晓枫，别碰我，我想静一静。");
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    const actor = rooms.view(id).turns[1]!;
    assert.equal(actor.speakerRoleId, f.secondId);
    assert.match(contexts[0]!, /刚拒绝或叫停.*想安静/u);
    rooms.nominate(id,randomUUID(),f.roleId,actor.turnId,actor.revision);
    end(rooms, id);
    await until(() => rooms.view(id).turns[2]?.status === "completed");
    assert.doesNotMatch(contexts[1]!, /刚拒绝或叫停|想安静/u);
  } finally { await f.close(); }
});

test("两人房间里演员问玩家时可留白，明确交棒时直接由受话人接话", async () => {
  const calls: string[] = [];
  let askPlayer = true;
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      const input = JSON.parse(req.messages[0]!.content as string);
      calls.push("导演");
      const decision = input.seats.length === 1 ? { yieldToPlayer: true } : {
        nextSpeakerRoleId: input.present[0].roleId, addressedTo: [askPlayer ? "player" : input.present[1].roleId],
      };
      yield { type: "text_delta", text: JSON.stringify(decision) };
    } else {
      calls.push("演员");
      yield { type: "text_delta", text: askPlayer ? "“你想坐哪边？”" : "“晓枫，你呢？”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const rooms = f.app.services.rooms;
    const id = rooms.create("车厢", [f.roleId, f.secondId]).roomId;
    rooms.submit(id, randomUUID(), "还有座位吗？");
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    end(rooms, id);
    await until(() => rooms.view(id).waitReason === "PLAYER");
    assert.equal(rooms.view(id).used, 1);
    assert.deepEqual(calls, ["导演","演员","导演"]);
    askPlayer = false;
    rooms.submit(id, randomUUID(), "我坐左边，你们呢？");
    await until(() => rooms.view(id).turns[3]?.status === "completed");
    end(rooms, id);
    await until(() => rooms.view(id).turns[4]?.status === "completed");
    assert.deepEqual(calls.slice(3), ["导演","演员","演员"]);
    assert.equal(rooms.view(id).turns[4]?.speakerRoleId, f.secondId);
    assert.deepEqual(rooms.view(id).turns[4]?.addressedTo, [f.roleId]);
  } finally { await f.close(); }
});

test("同一角色在私聊和群聊发言只使用手选档位，导演和本人私下判断不改写偏好", async t => {
  const captured: Array<string | undefined> = [];
  const auxiliary: Array<string | undefined> = [];
  const f = createRoomFixture({ async *stream(request) {
    if (request.system.includes("私人记忆判断")) {
      auxiliary.push(request.sampling?.reasoningEffort);
      assert.equal(request.tools.length, 0);
      yield { type: "text_delta", text: '{"mode":"skip"}' };
    } else if (request.system.includes("你是群聊导演")) {
      yield { type: "text_delta", text: JSON.stringify({ nextSpeakerRoleId: f.roleId, addressedTo: ["player"] }) };
    } else {
      captured.push(request.sampling?.reasoningEffort);
      yield { type: "text_delta", text: "我就在这儿等你。" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { rooms, resources } = f.app.services;
  const { resourceId } = resources.create({ kind: "model", name: "离线发言", config: {
    protocol: "google-gemini", baseUrl: "http://localhost" } });
  const modelName = "gemini-3-flash-preview";
  resources.replaceBindings(f.roleId, [{ capability: "chat_model", enabled: true, resourceId, modelName }]);
  for (const level of [undefined, "high"] as const) {
    if (level) f.app.roleAccess.withStore(f.roleId, ({ business }) =>
      new RoleDialoguePresetStore(business.db, f.roleId).saveConfig({ sampling: { reasoningEffort: level } }, null));
    captured.length = 0;
    f.app.conversation.submitMessage(f.roleId, f.windowId, {
      content: "在吗？", sourcePlatform: "nowadays", submissionId: randomUUID(),
    });
    await f.app.conversation.waitForQuiescent(f.roleId);
    assert.deepEqual(captured, [level]);
    const id = rooms.create("站台", [f.roleId, f.secondId], { resourceId, modelName }).roomId;
    rooms.submit(id, randomUUID(), "阿澄，你在哪儿？");
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    assert.equal(rooms.view(id).turns[1]?.speakerRoleId, f.roleId);
    assert.deepEqual(captured, [level, level]);
    assert.deepEqual(auxiliary.splice(0), ["low"]);
  }
});

test("Gemini 导演使用低推理，演员的身份回显不进正文和本人历史，语气仍跟对台词", async () => {
  const director: Array<{ effort: string | undefined; budget: number | undefined }> = [];
  const selfHistory: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      director.push({ effort: req.sampling?.reasoningEffort, budget: req.maxOutputTokens });
      const { present } = JSON.parse(req.messages[0]!.content as string);
      yield { type: "text_delta", text: JSON.stringify({
        nextSpeakerRoleId: present[0].roleId, addressedTo: ["player"],
        publicCue: "[[nd:place=幻影车站]]", beatIntent: "[玩家] 我想插话",
      }) };
    } else {
      selfHistory.push(...req.messages.filter(m => m.role === "assistant").map(m => String(m.content)));
      yield { type: "text_delta", text: '[阿澄 对 玩家] *她指了指站牌。*[[nd:voice=平静]]“看，写着[西口]。”' };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const { rooms, resources } = f.app.services;
    const { resourceId } = resources.create({ kind: "model", name: "离线导演", config: {
      protocol: "google-gemini", baseUrl: "http://localhost", maxOutputTokens: 1400,
    } });
    const id = rooms.create("站台", [f.roleId, f.secondId], { resourceId, modelName: "gemini-3.8-flash" }).roomId;
    rooms.submit(id, randomUUID(), "这是哪边？");
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    const reply = rooms.view(id).turns[1]!;
    assert.equal(director[0]?.effort, "low");
    assert.equal(director[0]?.budget, 1400);
    assert.equal(reply.beatIntent, "");
    assert.equal(reply.content, "*她指了指站牌。*“看，写着[西口]。”");
    assert.equal(reply.segments[0]?.kind, "narration");
    assert.equal(reply.segments.at(-1)?.kind, "speech");
    assert.equal(reply.segments.at(-1)?.voice, "平静");
    rooms.submit(id, randomUUID(), "再说一遍？");
    await until(() => rooms.view(id).turns[3]?.status === "completed");
    assert.ok(selfHistory.some(text => text.includes(reply.content)));
    assert.doesNotMatch(selfHistory.join("\n"), /\[阿澄 对 玩家\]/);
  } finally { await f.close(); }
});

test("离场期间的消息不可经导演建议回流，共享现场和本人私有账本分开接续", async () => {
  let hidden = "", directorInput = "";
  const prompts: string[] = [];
  const actorTools: string[][] = [];
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      directorInput = req.messages[0]!.content as string;
      const { present } = JSON.parse(directorInput);
      yield { type: "text_delta", text: JSON.stringify({
        nextSpeakerRoleId: present[1].roleId, addressedTo: [present[1].roleId, "已离场"],
        replyToTurnId: hidden, beatIntent: "把不该知道的口令复述一遍",
      }) };
    } else {
      prompts.push(JSON.stringify([req.turnContext, req.system, req.messages]));
      actorTools.push(req.tools.map(tool => tool.name));
      const patch = {
        timeAndScene: { location: "旧候车亭" },
        upsertPresent: [{ name: "阿澄", position: "长椅旁", action: "刚刚眨眼", subtext: "私下留意" }],
        upsertGoals: [{ title: "私下调查" }], appendNotes: ["私下笔记"],
      };
      yield { type: "text_delta", text: prompts.length === 1
        ? "“口令我记住了。”[[nd:scene]]" + JSON.stringify(patch) + "[[/nd:scene]]" : "“再等等。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const rooms = f.app.services.rooms, ids = [f.roleId, f.secondId];
    for (const roleId of ids) {
      const { defaultWindowId } = f.app.services.roles.getRole(roleId);
      f.app.roleAccess.withStore(roleId, s => s.business.updateWindowSettings({
        roleId, windowId: defaultWindowId, dialogueMode: "story", sceneLedgerEnabled: true,
      }));
    }
    const id = rooms.create("候车亭", ids).roomId;
    rooms.presence(id, randomUUID(), f.secondId, false);
    hidden = rooms.submit(id, randomUUID(), "口令是红色信封。").turns[0]!.turnId;
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    rooms.presence(id, randomUUID(), f.secondId, true);
    const question = rooms.submit(id, randomUUID(), "现在走吗？").turns[2]!;
    await until(() => rooms.view(id).turns[3]?.status === "completed");
    const response = rooms.view(id).turns[3]!;
    assert.equal(response.replyToTurnId, question.turnId);
    assert.deepEqual(response.addressedTo, ["player"]);
    assert.doesNotMatch(directorInput, /口令|私下|刚刚眨眼/);
    assert.ok(!directorInput.includes(hidden));
    assert.match(directorInput, /旧候车亭/);
    assert.doesNotMatch(prompts[1]!, /口令|红色信封|私下留意|私下调查|私下笔记|刚刚眨眼/);
    assert.match(prompts[1]!, /接续第3棒 \[玩家\]/);
    assert.match(prompts[1]!, /\[玩家\] 现在走吗？/);
    assert.doesNotMatch(prompts[1]!, /接续原话·/);
    assert.match(prompts[1]!, /另有阿澄在场/);
    assert.match(prompts[1]!, /长椅旁/);
    rooms.nominate(id, randomUUID(), f.roleId, response.turnId, response.revision);
    end(rooms, id);
    await until(() => rooms.view(id).turns[4]?.status === "completed");
    // 个人记录可以留在席位，但在新听众面前连本人也只能接收封闭行为约束。
    assert.doesNotMatch(prompts[2]!, /私下留意|私下调查|私下笔记|红色信封/);
    assert.doesNotMatch(JSON.stringify(rooms.view(id)), /私下留意|私下调查|私下笔记/);
    for (const names of actorTools) {
      assert.ok(!names.includes("state_update"), "群聊只提交房间账本，不提供角色全局状态写入");
      assert.ok(names.includes("memory_query") && names.includes("wardrobe_list"));
    }
  } finally { await f.close(); }
});

test("导演指定跨六棒原话时，演员能查到原话触发的本人世界书", async () => {
  let turnId = "", actorPrompt = "";
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      const { present, history } = JSON.parse(req.messages[0]!.content as string);
      turnId ||= history[0].turnId;
      yield { type: "text_delta", text: history.length < 7 ? '{"yieldToPlayer":true}' : JSON.stringify({
        nextSpeakerRoleId: present[1].roleId, replyToTurnId: turnId, addressedTo: ["player"],
      }) };
    } else {
      actorPrompt = JSON.stringify([req.system, req.turnContext, req.messages]);
      yield { type: "text_delta", text: "“记起来了。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    f.app.roleAccess.withStore(f.secondId, s => replaceWorldbooks(s.business.db, f.secondId, 0, [{
      id: "book", name: "港口", enabled: true, entries: [
        { id: "known", title: "海灯", keywords: ["海灯"], content: "每逢涨潮亮两次", visibility: "known", enabled: true },
        { id: "secret", title: "秘密", keywords: ["海灯"], content: "海灯通往密室", visibility: "author_only", enabled: true },
      ],
    }]));
    const rooms = f.app.services.rooms, id = rooms.create("港口", [f.roleId, f.secondId]).roomId;
    for (let i = 0; i < 6; i++) {
      rooms.submit(id, randomUUID(), i ? "说起第" + i + "班船。" : "海灯何时亮？");
      await until(() => rooms.view(id).waitReason === "PLAYER");
    }
    rooms.submit(id, randomUUID(), "还记得第一个问题吗？");
    await until(() => rooms.view(id).turns[7]?.status === "completed");
    assert.match(actorPrompt, /接续第1棒 \[玩家\]/);
    assert.match(actorPrompt, /\[玩家\] 海灯何时亮/);
    assert.doesNotMatch(actorPrompt, /接续原话·/);
    assert.match(actorPrompt, /每逢涨潮亮两次/);
    assert.doesNotMatch(actorPrompt, /海灯通往密室/);
  } finally { await f.close(); }
});

test("群聊阶段只认亲历和当事人，能跨棒累计，锁定或复核失败时沿用原阶段", async () => {
  const calls: string[] = [];
  let respond: (content: string) => unknown = () => ({ approved: false });
  const f = createRoomFixture({ async *stream(req) {
    const raw = String(req.messages[0]!.content);
    calls.push(raw);
    yield { type: "text_delta", text: JSON.stringify(respond(raw)) };
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const stageCardSet = {
      spec: "nowadays.stage-card-bundle/v1", name: "山岚", defaultStageId: "waiting",
      stages: [
        { stageId: "waiting", order: 1, title: "等信", profile: "在等来信。",
          transitions: [{ toStageId: "received", trigger: "玩家递给山岚两封信封", actorScope: "user", minimumDistinctEvents: 2, exclude: "转述或交给旁人" }] },
        { stageId: "received", order: 2, title: "收信", profile: "已经收妥。",
          transitions: [{ toStageId: "waiting", trigger: "玩家当众取回山岚手里的信封", actorScope: "user" }] },
      ],
    };
    const roleId = f.secondId;
    f.app.services.roles.updateDefinition(roleId, { definition: { text: "山岚", payload: { stageCardSet } } });
    const cast = [{ roleId, name: "山岚" }, { roleId: f.roleId, name: "阿澄" }];
    const witnesses = cast.map(s => s.roleId);
    function entry(seq: number, kind: "user" | "role", content: string): RoomTurn {
      return {
        seq, kind, content, witnesses, turnId: "t" + seq, revision: 1, status: "completed",
        name: kind === "role" ? "阿澄" : "我", speakerRoleId: kind === "role" ? f.roleId : null,
        addressedTo: kind === "role" ? [roleId] : [], trigger: kind === "role" ? "director" : "user",
        before: { cast, present: witnesses, background: null }, assetId: null,
        createdAt: new Date().toISOString(), segments: [], sealed: true, deliveryPending: false,
      };
    }
    const input: RoomActorInput = {
      publication: { async publish() { throw new Error("UNEXPECTED_PUBLICATION"); } },
      roomId: randomUUID(), name: "车站", signal: new AbortController().signal, releaseSlot() {}, reclaimSlot: async () => {},
      turn: { ...entry(18, "role", ""), name: "山岚", speakerRoleId: roleId, status: "generating" },
      seat: { roleId, name: "山岚", present: true, assetId: null, stageId: "waiting" },
      history: [
        entry(1, "user", "我递给山岚第一封信封。"),
        { ...entry(2, "user", "离场期间的密谈"), witnesses: [f.roleId] },
        ...Array.from({ length: 13 }, (_, i) => entry(i + 3, "role", "车还没到。")),
        entry(16, "role", "我看见玩家递给你两封信封了。"),
        entry(17, "user", "我递给山岚第二封信封。"),
      ],
    };
    const review = (answer: typeof respond) => {
      respond = answer;
      return enrichRoomActor(input, f.app.roleAccess, f.app.conversation.stageVerifier);
    };
    const check = (...sequences: number[]) => review(raw => scriptedProof(raw, sequences));
    input.seat.stageLocked = true;
    await check(1, 17);
    assert.equal(calls.length, 0);
    input.seat.stageLocked = false;
    await check(16);
    assert.equal(input.seat.stageId, "waiting", "同伴发言不能替代玩家行为");
    assert.doesNotMatch(calls[0]!, /密谈/);
    assert.match(calls[0]!, /第一封信封/);
    assert.match(calls[0]!, /"speaker":"阿澄","kind":"role","addressedTo":\["山岚"\]/);
    await check(2, 17);
    assert.equal(input.seat.stageId, "waiting", "缺席时的序号禁止作为证据");
    await review(() => ({ approved: true, ruleId: "rule-1", evidenceSequences: [1, 17] }));
    assert.equal(input.seat.stageId, "waiting", "序号不能代替逐字正证");
    await check(17);
    assert.equal(input.seat.stageId, "waiting", "缺一件独立事件");
    await check(17, 17);
    assert.equal(input.seat.stageId, "waiting", "同一引文不可重复计数");
    await review(raw => {
      const proof = scriptedProof(raw, [1, 17]);
      proof.events[0]!.evidence[0]!.quote = "山岚已经收信。";
      return proof;
    });
    assert.equal(input.seat.stageId, "waiting", "通过也要核对原话");
    const second = input.history.at(-1)!;
    second.addressedTo = [f.roleId];
    await check(1, 17);
    assert.equal(input.seat.stageId, "waiting", "当前受话人是别人");
    second.addressedTo = [roleId];
    second.content = "山岚，我递给阿澄第二封信封。";
    await check(1, 17);
    assert.equal(input.seat.stageId, "waiting", "点名与实际对象须分开");
    const quoteSecond = (quote: string) => review(raw => {
      const proof = scriptedProof(raw, [1, 17]);
      proof.events[1]!.evidence[0]!.quote = quote;
      return proof;
    });
    second.content = "山岚，我把第二封信封递给阿澄。";
    await quoteSecond("我把第二封信封递给");
    assert.equal(input.seat.stageId, "waiting", "截短原话不可绕过同句中实际收件人");
    second.witnesses = input.turn.witnesses = [roleId];
    second.before!.present = [roleId];
    await quoteSecond("我把第二封信封递给");
    assert.equal(input.seat.stageId, "waiting", "仅一席在场时也不能领取给离场人的物品");
    second.witnesses = input.turn.witnesses = second.before!.present = witnesses;
    second.content = "山岚，等信封。" + "。".repeat(820) + "我递给山岚第二封信封。" + "。".repeat(820);
    await quoteSecond("我递给山岚第二封信封。");
    assert.doesNotMatch(calls.at(-1)!, /第二封信封/);
    assert.equal(input.seat.stageId, "waiting", "不可引用没有送审的中段原话");
    second.content = "阿澄在检票。我递给山岚第二封信封。";
    await review(() => { throw new Error("TEST_VERIFIER_FAILURE"); });
    assert.equal(input.seat.stageId, "waiting");
    await quoteSecond("我递给山岚第二封信封。");
    assert.equal(input.seat.stageId, "received", "相邻独立句中出现同伴不妨碍取证");
    assert.equal(input.seat.enteredAfter, 17);

    const withdraw = entry(19, "user", "我当众取回山岚手里的信封。");
    input.history = [withdraw];
    input.turn.seq = 20;
    const counter = (confirmed: boolean) => review(raw =>
      raw.includes("【待反证的初次证词】") ? { confirmed } : scriptedProof(raw, [19]));
    withdraw.witnesses = input.turn.witnesses = withdraw.before!.present = [roleId];
    await counter(true);
    assert.equal(input.seat.stageId, "received", "独处时自称当众不能满足公开条件");
    withdraw.witnesses = input.turn.witnesses = withdraw.before!.present = witnesses;
    await counter(false);
    assert.match(calls.at(-1)!, /【待反证的初次证词】/);
    assert.equal(input.seat.stageId, "received", "回退边须经独立反证");
    assert.equal(input.seat.enteredAfter, 17);
    await counter(true);
    assert.equal(input.seat.stageId, "waiting");
    assert.equal(input.seat.enteredAfter, 19);
    input.history = Array.from({ length: 80 }, (_, i) => entry(i + 18, "user", "车还没来。"));
    input.turn.seq = 98;
    await review(respond);
    assert.equal(input.seat.summarizedThrough, undefined, "前台不推进预热游标");
    const batch = input.history.slice(0,60);
    await assert.rejects(warmRoomSummary("山岚","",batch,async () => { throw new Error("TEST_SUMMARY_FAILURE"); }));
    assert.equal(input.seat.summarizedThrough, undefined);
    const summary = await warmRoomSummary("山岚","",batch,async () => "在车站等车。");
    assert.equal(batch[summary!.count-1]!.seq, 77);
    assert.equal(summary?.text, "在车站等车。");
  } finally { await f.close(); }
});

test("群聊演员采用已复核的新阶段，重演复核原话，直聊和其他席位不跟着切换", async () => {
  const actors: string[] = [], reviews: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("严格复核器（Verifier）")) {
      const raw = String(req.messages[0]!.content);
      reviews.push(raw);
      const sequence = JSON.parse(raw).evidence.at(-1).sequence;
      yield { type: "text_delta", text: JSON.stringify(scriptedProof(raw, [sequence])) };
    } else {
      actors.push(req.system + (req.turnContext ?? ""));
      yield { type: "text_delta", text: "“记下了。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const { app, roleId, windowId } = f;
    app.services.roles.updateDefinition(roleId, { definition: { text: "等信", payload: { stageCardSet: {
      spec: "nowadays.stage-card-bundle/v1", name: "阿澄", defaultStageId: "waiting", stages: [
        { stageId: "waiting", order: 1, title: "等信", profile: "正在等候回音。",
          transitions: [{ toStageId: "received", trigger: "玩家递给阿澄信封" }] },
        { stageId: "received", order: 2, title: "收信", profile: "已收到无署名回信。" },
      ],
    } } } });
    app.conversation.setWindowStage(roleId, windowId, { stageId: "waiting" });
    const rooms = app.services.rooms;
    const id = rooms.create("车站", [roleId, f.secondId]).roomId;
    rooms.submit(id, randomUUID(), "阿澄，今晚去哪里？");
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    assert.match(actors[0]!, /正在等候回音/);
    assert.doesNotMatch(actors[0]!, /此刻的起点/);
    assert.doesNotMatch(actors[0]!, /stageProposal|无署名回信|received/);
    rooms.submit(id, randomUUID(), "阿澄，我把信封递给你。");
    await until(() => rooms.view(id).turns[3]?.status === "completed");
    const received = rooms.view(id).turns[3]!;
    rooms.revise(id, randomUUID(), received.turnId, received.revision, "regenerate");
    await until(() => rooms.view(id).turns[3]?.revision === 2 && rooms.view(id).turns[3]?.status === "completed");
    assert.equal(reviews.length, 2);
    for (const prompt of actors.slice(1)) {
      assert.match(prompt, /已收到无署名回信/);
      assert.match(prompt, /【此刻的起点】.*无需重走旧门槛/);
      assert.doesNotMatch(prompt, /stageProposal|正在等候回音/);
    }
    assert.equal(app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId, "waiting");
    rooms.submit(id, randomUUID(), "晓枫，你也说说吧。");
    await until(() => rooms.view(id).turns[5]?.status === "completed");
    assert.doesNotMatch(actors[3]!, /无署名回信|正在等候回音|此刻的起点/);
    rooms.submit(id, randomUUID(), "阿澄，你把信放在哪儿？");
    await until(() => rooms.view(id).turns[7]?.status === "completed");
    assert.match(actors[4]!, /已收到无署名回信/);
    assert.doesNotMatch(actors[4]!, /此刻的起点|stageProposal|正在等候回音/);
  } finally { await f.close(); }
});

test("自动导演跳过缺凭据的首位并使用免密本地模型，显式失效则报告不可用", async t => {
  const requests: string[] = [];
  const server = http.createServer(async (req,res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body).model);
    res.writeHead(200, {"content-type":"text/event-stream"});
    const response = {choices:[{delta:{content:'{"yieldToPlayer":true}'},finish_reason:"stop"}]};
    res.end("data: " + JSON.stringify(response) + "\n\ndata: [DONE]\n\n");
  });
  const port = await listen(server, 0, "127.0.0.1");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-director-"));
  const app = createBackendApp(parseBackendConfig(["--app-root",root,"--port","0"]),
    {disableMemoryRuntime:true, disablePresetAssistant:true});
  t.after(async () => {
    await app.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(root,{recursive:true,force:true});
  });
  const {rooms,resources,activity} = app.services;
  const ids = ["甲","乙"].map(displayName =>
    createLegacyRole(app,{displayName,definition:{text:displayName}}).roleId).sort();
  const bindings = ids.map((roleId,i) => {
    const modelName = i === 0 ? "missing" : "local";
    const {resourceId} = resources.create({kind:"model",name:modelName,config:{
      protocol:"openai-chat", baseUrl:`http://127.0.0.1:${port}/v1`,
      ...(i === 0 && {credentialRef:"file:missing-director-key.txt"}),
    }});
    resources.replaceBindings(roleId,[{capability:"chat_model",enabled:true,modelName,resourceId}]);
    activity.resume(roleId);
    return {resourceId,modelName};
  });
  const id = rooms.create("候车厅",ids).roomId;
  rooms.submit(id,randomUUID(),"什么时候出发？");
  await until(() => rooms.view(id).waitReason === "PLAYER");
  assert.deepEqual(requests,["local"]);
  assert.throws(() => rooms.setDirector(id, bindings[0]!, 0), {code:"ROOM_DIRECTOR_UNAVAILABLE"});
  assert.deepEqual(requests,["local"]);
});

test("导演按在场成员稳定选择，专用导演全局记账并保护资源直到解绑定", async () => {
  const models: string[] = [];
  const f = createRoomFixture({async *stream(req) {
    models.push(req.modelName);
    yield {type:"text_delta", text:'{"yieldToPlayer":true}'};
    yield {type:"usage", inputTokens:12, outputTokens:4};
    yield {type:"completed", stopReason:"stop"};
  }});
  try {
    const {rooms, resources, activity} = f.app.services;
    const {resourceId} = resources.create({kind:"model", name:"仅导演", config:{protocol:"openai-chat", baseUrl:"http://offline.invalid/v1"}});
    const members = ["甲", "乙"].map(displayName => {
      const role = createLegacyRole(f.app, {displayName, definition:{text:displayName}});
      resources.replaceBindings(role.roleId, [{capability:"chat_model", modelName:displayName, enabled:true,
        resourceId:resources.listBindings(f.roleId)[0]!.resourceId}]);
      activity.resume(role.roleId);
      return role;
    }).sort((a,b) => a.roleId < b.roleId ? -1 : 1);
    const ids = members.map(role => role.roleId);
    const binding = {resourceId, modelName:"独立"};
    const run = async (seats: string[], dedicated: boolean) => {
      const id = rooms.create("站台", seats, dedicated ? binding : null).roomId;
      rooms.submit(id,randomUUID(),"还要等多久？");
      await until(() => rooms.view(id).waitReason === "PLAYER");
      return id;
    };
    await run(ids, false);
    await run([...ids].reverse(), false);
    const roomA = await run(ids, true);
    const roomB = await run([...ids].reverse(), true);
    assert.deepEqual(models,[members[0]!.displayName,members[0]!.displayName,"独立","独立"]);
    assert.deepEqual(f.app.appStore.db.prepare("SELECT role_id FROM token_usage_records WHERE resource_id=?").pluck().all(resourceId), [null,null]);
    assert.equal(resources.impact(resourceId).directorRooms?.length,2);
    assert.equal(resources.references(resourceId).references.filter(r => r.reason === "ROOM_DIRECTOR").length,2);
    assert.throws(() => resources.remove(resourceId), {code:"RESOURCE_IN_USE"});
    resources.update(resourceId,{enabled:false});
    rooms.submit(roomA,randomUUID(),"有人吗？");
    await until(() => rooms.view(roomA).waitReason === "ROOM_DIRECTOR_UNAVAILABLE");
    assert.equal(models.length,4);
    rooms.setDirector(roomA,null,0);
    rooms.setDirector(roomB,null,0);
    const claim = resources.claimModelCall(null,resourceId);
    assert.throws(() => resources.remove(resourceId), {code:"RESOURCE_IN_USE"});
    claim.release();
    resources.remove(resourceId);
  } finally { await f.close(); }
});
test("导演可把话说给上一位演员，跨棒接续玩家原话，重演保留目标", async () => {
  const prompts: string[] = [];
  let calls = 0;
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      const input = JSON.parse(req.messages[0]!.content as string);
      const [first, second] = input.present;
      const direction = calls++ === 0
        ? { nextSpeakerRoleId: first.roleId, addressedTo: [second.roleId], beatIntent: "向晓枫确认站名" }
        : { nextSpeakerRoleId: second.roleId, replyToTurnId: input.history[0].turnId,
            addressedTo: [first.roleId, second.roleId, first.roleId, "离场的人"] };
      yield { type: "text_delta", text: JSON.stringify(direction) };
    } else {
      prompts.push(JSON.stringify([req.turnContext, req.system, req.messages]));
      yield { type: "text_delta", text: prompts.length === 1 ? "“晓枫，站名是什么？”" : "“下一站是青山。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const {app, roleId, secondId} = f;
    const third = createLegacyRole(app, { displayName: "远山", definition: { text: "你是远山。" } });
    app.services.resources.replaceBindings(third.roleId, [{ capability: "chat_model", enabled: true,
      resourceId: app.services.resources.listBindings(roleId)[0]!.resourceId, modelName: "offline-chat" }]);
    app.services.activity.resume(third.roleId);
    const rooms = app.services.rooms;
    const id = rooms.create("车厢", [roleId, secondId, third.roleId]).roomId;
    const player = rooms.submit(id, randomUUID(), "下一站是哪儿？").turns[0]!;
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    assert.match(prompts[0]!, /本棒受话人：晓枫/);
    assert.match(prompts[0]!, /向晓枫确认站名/);
    end(rooms, id);
    await until(() => rooms.view(id).turns[2]?.status === "completed");
    const reply = rooms.view(id).turns[2]!;
    assert.equal(reply.speakerRoleId, secondId);
    assert.deepEqual(reply.addressedTo, [roleId]);
    assert.equal(reply.replyToTurnId, player.turnId);
    rooms.revise(id, randomUUID(), reply.turnId, reply.revision, "regenerate");
    await until(() => rooms.view(id).turns[2]?.status === "completed" && rooms.view(id).turns[2]?.revision === 2);
    assert.equal(calls, 2);
    for (const prompt of prompts.slice(1)) {
      assert.match(prompt, /本棒受话人：阿澄/);
      assert.match(prompt, /接续第1棒 \[玩家\]/);
      assert.match(prompt, /\[玩家\] 下一站是哪儿/);
      assert.doesNotMatch(prompt, /接续原话·/);
      assert.match(prompt, /阿澄 对 晓枫/);
      assert.doesNotMatch(prompt, /离场的人/);
    }
    assert.equal(prompts.length, 3);
  } finally {
    await f.close();
  }
});

for (const intended of ["同伴", "玩家"]) test("导演原拟对" + intended + "说话，本人明确把选择交给同伴时按实际受话人接续", async t => {
  const prompts: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      const { present } = JSON.parse(String(req.messages[0]!.content));
      yield { type: "text_delta", text: JSON.stringify({ nextSpeakerRoleId: present[0].roleId, addressedTo: [intended === "玩家" ? "player" : present[1].roleId] }) };
    } else {
      prompts.push(req.system + (req.turnContext ?? ""));
      yield { type: "text_delta", text: prompts.length === 1 ? "“晓枫，赶船还是留宿，你怎么选？”" : "“我想留下。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(f.close);
  const rooms = f.app.services.rooms;
  const id = rooms.create("码头", [f.roleId, f.secondId]).roomId;
  rooms.submit(id, randomUUID(), "船刚刚进港。");
  await until(() => rooms.view(id).turns[1]?.status === "completed");
  assert.deepEqual(rooms.view(id).turns[1]?.addressedTo, [f.secondId]);
  end(rooms, id);
  await until(() => rooms.view(id).turns[2]?.status === "completed");
  assert.doesNotMatch(prompts[0]!, /【此刻的取舍】/);
  assert.match(prompts[1]!, /接续第2棒 \[阿澄 对 晓枫\]/);
  assert.match(prompts[1]!, /【此刻的取舍】/);
  assert.deepEqual(rooms.view(id).turns[2]?.addressedTo, [f.roleId]);
});
test("重演前收回演员临时转向的同伴和交接，重写后仍可直接答玩家", async t => {
  let replies = 0;
  const f = createRoomFixture({ async *stream(req) {
    assert.doesNotMatch(req.system, /你是群聊导演/);
    yield { type: "text_delta", text: replies++ ? "“我会选竹篓。”" : "“晓枫，麻烦你帮我选一个。”" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(f.close);
  const rooms = f.app.services.rooms;
  const id = rooms.create("带哪个", [f.roleId, f.secondId]).roomId;
  rooms.submit(id, randomUUID(), "@阿澄 竹篓和篮子选哪个？");
  const view = () => rooms.view(id);
  await until(() => view().turns[1]?.status === "completed");
  const prior = view().turns[1]!;
  assert.deepEqual(prior.addressedTo, [f.secondId]);
  assert.equal("proposedAudience" in prior, false);
  rooms.revise(id, randomUUID(), prior.turnId, prior.revision, "regenerate");
  await until(() => view().turns[1]?.status === "completed" && view().turns[1]?.revision === 2);
  assert.deepEqual(view().turns[1]?.addressedTo, ["player"]);
  assert.equal(view().turns[1]?.explicitHandoff, false);
  end(rooms, id);
  await until(() => view().waitReason === "PLAYER");
  assert.equal(replies, 2);
});
test("同名成员按席位区分受话人，非法接话编号回退到见证的原话", async () => {
  let prompt = "";
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("你是群聊导演")) {
      const { present } = JSON.parse(req.messages[0]!.content as string);
      yield { type: "text_delta", text: JSON.stringify({
        nextSpeakerRoleId: present[0].roleId, addressedTo: [present[2].roleId], replyToTurnId: "不存在的发言",
      }) };
    } else {
      prompt = JSON.stringify([req.turnContext, req.system, req.messages]);
      yield { type: "text_delta", text: "“等我一下。”" };
    }
    yield { type: "completed", stopReason: "stop" };
  } });
  try {
    const { app, roleId, secondId } = f;
    const namesake = createLegacyRole(app, { displayName: "晓枫", definition: { text: "你也是晓枫。" } });
    app.services.activity.resume(namesake.roleId);
    const rooms = app.services.rooms;
    const id = rooms.create("车站", [roleId, secondId, namesake.roleId]).roomId;
    const player = rooms.submit(id, randomUUID(), "等哪位？").turns[0]!;
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    assert.equal(rooms.view(id).turns[1]!.replyToTurnId, player.turnId);
    assert.ok(prompt.includes("本棒受话人：晓枫（席位 " + namesake.roleId + "）"));
    assert.ok(prompt.includes("接续第1棒 [玩家]"));
    assert.ok(prompt.includes("[玩家] 等哪位？"));
    assert.doesNotMatch(prompt, /接续原话·/);
  } finally {
    await f.close();
  }
});

test("迟到导演与重复输入不能抢占玩家预约，旁白同样消耗自动额度", async () => {
  const held = deferred<void>();
  let choosing = false, count = 0;
  const f = createRoomFixture({ async *stream(req) {
      if (req.system.includes("你是群聊导演")) {
        choosing = true;
        if (!count++)
          await held.promise;
        yield { type: "text_delta", text: '{"publicCue":"车铃响了。"}' };
      }
      else
        yield { type: "text_delta", text: "到站了。" };
      yield { type: "completed", stopReason: "stop" };
    } });
  try {
    const rooms = f.app.services.rooms, id = rooms.create("电车", [f.roleId, f.secondId]).roomId;
    const key = randomUUID();
    const user = rooms.submit(id, key, "请等我").turns[0]!;
    await until(() => choosing);
    rooms.nominate(id, randomUUID(), f.secondId, user.turnId, user.revision);
    rooms.submit(id, key, "请等我");
    held.resolve();
    await until(() => rooms.view(id).turns[1]?.status === "completed");
    assert.equal(rooms.view(id).turns[1]?.speakerRoleId, f.secondId);
    assert.equal(rooms.view(id).used, 0);
    end(rooms, id);
    await until(() => rooms.view(id).turns[2]?.status === "completed");
    assert.equal(rooms.view(id).turns[2]?.speakerRoleId, f.roleId);
    end(rooms, id);
    await until(() => rooms.view(id).turns[3]?.status === "completed");
    end(rooms, id);
    assert.equal(rooms.view(id).waitReason, "PLAYER");
    assert.equal(rooms.view(id).used, 2);
    rooms.submit(id, randomUUID(), "听见了什么？");
    await until(() => rooms.view(id).turns.at(-1)?.kind === "narrator");
    assert.equal(rooms.view(id).used, 1);
  }
  finally {
    held.resolve();
    await f.close();
  }
});
test("角色正在私聊时，房间改点可立即交棒；已受理的新消息才中断发言", async () => {
  const gate = deferred<void>(), started = deferred<void>();
  let calls = 0;
  const f = createRoomFixture({ async *stream(req) {
      if (calls++ === 0) {
        started.resolve();
        await gate.promise;
      }
      yield { type: "text_delta", text: req.system.includes("你是群聊导演") ? "{}" : "已收到。" };
      yield { type: "completed", stopReason: "stop" };
    } });
  try {
    const { app, roleId, secondId } = f, rooms = app.services.rooms;
    app.conversation.submitMessage(roleId, f.windowId, { submissionId: randomUUID(), sourcePlatform: "nowadays", content: "私聊先说。" });
    await started.promise;
    const id = rooms.create("其他人先说", [roleId, secondId]).roomId;
    rooms.nominate(id, randomUUID(), roleId, null, null);
    assert.equal(rooms.view(id).waitReason, "ROLE_BUSY");
    rooms.nominate(id, randomUUID(), secondId, null, null);
    await until(() => rooms.view(id).turns[0]?.status === "completed");
    assert.equal(rooms.view(id).turns[0]?.speakerRoleId, secondId);
    assert.equal(rooms.view(id).used, 0);
    gate.resolve();
    await app.conversation.waitForIdle(roleId);
  }
  finally {
    gate.resolve();
    await f.close();
  }
});
