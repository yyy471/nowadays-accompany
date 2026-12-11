import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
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
      assert.match(prompt, /接续原话·玩家\] 下一站是哪儿/);
      assert.match(prompt, /阿澄 对 晓枫/);
      assert.doesNotMatch(prompt, /离场的人/);
    }
    assert.equal(prompts.length, 3);
  } finally {
    await f.close();
  }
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
    assert.ok(prompt.includes("接续原话·玩家] 等哪位？"));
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
