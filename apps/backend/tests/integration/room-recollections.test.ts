import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelRequest } from "../../src/domain/model.js";
import type { RoomTurn } from "../../src/domain/room-turn.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import { roomRecollections } from "../../src/application/conversation/room-recollections.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

test("所有听众都要出现在见证数组，重复编号和错误类型都不能代替缺席者", async t => {
  const f = createRoomFixture({ async *stream() { assert.fail("只检查存储层"); } });
  const { rooms } = f.app.services;
  const a = f.roleId, b = f.secondId;
  const { roomId } = rooms.create("见证", [a, b]);
  const db = new RoomStore(join(f.app.config.dataRoot, "rooms", roomId, "room.sqlite"), rooms.list()[0]!);
  t.after(async () => { db.db.close(); await f.close(); });
  const entries = [[a, a], [a, "other"], null, JSON.stringify([a, b]), { a, b }, [b, a, b]];
  const write = db.db.prepare("INSERT INTO group_turns(turnId,data) VALUES(?,?)");
  entries.forEach((witnesses, i) => write.run("m" + i, JSON.stringify({
    turnId: "m" + i, seq: i + 1, revision: 1, status: "completed", kind: "role", speakerRoleId: a,
    content: "共同见证", segments: [], witnesses,
  })));
  const audience = [b, b, a];
  assert.deepEqual(db.actorHistory(a, 7, 20, audience).map(t => t.seq), [6]);
  assert.deepEqual(db.summaryBatch(a, audience, 0, 7, 20).map(t => t.seq), [6]);
  assert.deepEqual(db.earlierSharedLines(7, audience).map(t => t.seq), [6]);
  assert.equal(db.hasEarlierSpeech(a, audience, 6), false);
  assert.equal(db.hasEarlierSpeech(a, audience, 7), true);
});

test("历史回看按当棒确认的呼语识别日期，保留同日换区，隔日不再提醒上次同名星期的约定", async t => {
  const f = createRoomFixture({ async *stream() { assert.fail("只检查玩家棒和历史投影"); } });
  const { rooms } = f.app.services;
  const audience = [f.roleId];
  const { roomId } = rooms.create("短途", audience);
  const db = new RoomStore(join(f.app.config.dataRoot, "rooms", roomId, "room.sqlite"), rooms.list()[0]!);
  t.after(async () => { db.db.close(); await f.close(); });
  t.mock.method(f.app.conversation, "isRunning", () => true);
  const send = (text: string) => rooms.submit(roomId, randomUUID(), text, "scene").turns.at(-1)!;
  const ask = (text: string) => {
    const question = send(text);
    return roomRecollections(question, question.seq, before => db.earlierSharedLines(before, audience)).join("");
  };
  send("周日八点在钟楼碰头。");
  send("@阿澄 【场景：周日上午 钟楼】");
  send("（我把雨伞放在楼下。）");
  send("下午四点要还车。");
  send("阿澄，【场景：周日中午 茶室】");
  send("陌生人说，【场景：周一上午 公园】");
  assert.match(ask("还来得及吃饭吗？"), /还车/u);
  send("阿澄，【次日清晨】出门吧。");
  assert.equal(ask("我少拿了什么？"), "");
  assert.equal(ask("还来得及吃饭吗？"), "");
  send("周日九点在花园集合。");
  const current = ask("【场景：周日上午 河畔】");
  assert.match(current, /花园/u);
  assert.doesNotMatch(current, /钟楼/u);
});

test("重演后玩家只更正颜色，离开当前窗口仍能核对更正所指的版本", async t => {
  const actors: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    let text = '{"yieldToPlayer":true}';
    if (req.system.includes("简短摘要")) text = "我们逛了旧城。";
    else if (req.turnContext?.includes("本棒发言人")) {
      actors.push(req);
      text = actors.length === 1 ? "铜铃配草绿的绳子。" : "铜铃配海蓝的绳子。";
    }
    yield { type: "text_delta", text };
    yield { type: "completed", stopReason: "stop" };
  } });
  const { rooms } = f.app.services;
  const witnesses = [f.roleId, f.secondId];
  const { roomId } = rooms.create("更正", witnesses);
  const db = new RoomStore(join(f.app.config.dataRoot, "rooms", roomId, "room.sqlite"), rooms.list()[0]!);
  t.after(async () => { db.db.close(); await f.close(); });
  async function waitForReply(revision: number) {
    for (let i = 0; i < 250; i++) {
      const turn = db.latest();
      if (turn?.kind === "role" && turn.status === "completed" && turn.revision === revision) return turn;
      await delay(10);
    }
    assert.fail("未收到对应版本");
  }
  rooms.submit(roomId, randomUUID(), "@晓枫 帮我选个颜色。", "phone");
  const first = await waitForReply(1);
  rooms.revise(roomId, randomUUID(), first.turnId, first.revision, "regenerate");
  const second = await waitForReply(2);
  const pause = t.mock.method(f.app.conversation, "isRunning", () => true);
  rooms.submit(roomId, randomUUID(), "不，改成白的。", "phone");
  const change = db.latest()!;
  assert.equal(change.replyToTurnId, second.turnId);
  assert.equal(change.replyToRevision, 2);
  db.db.transaction(() => {
    for (let i = 4; i <= 105; i++) db.insert({ ...change, seq: i, turnId: randomUUID(), replyToTurnId: null,
      content: "我们路过第" + i + "棵树。", segments: [], sealed: true });
  })();
  pause.mock.restore();
  rooms.submit(roomId, randomUUID(), "@晓枫 那个铜铃最后选了什么颜色？", "phone");
  await waitForReply(1);
  const recall = actors.at(-1)!.turnContext!;
  assert.match(recall, /第2棒·短信.*铜铃配海蓝的绳子.*第3棒·短信.*改成白的/su);
  assert.doesNotMatch(recall, /草绿/u);
});

test("同一批同伴重新碰面，沿用本人已封存的同组摘要，不恢复旧席位或借同伴和缺席期间的进度", async t => {
  const actors: ModelRequest[] = [], summaries: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(req) {
    if (req.system.includes("简短摘要")) summaries.push(req);
    else if (req.turnContext?.includes("本棒发言人")) actors.push(req);
    yield { type: "text_delta", text: "好呀。" };
    yield { type: "completed", stopReason: "stop" };
  } });
  const rooms = f.app.services.rooms;
  const audience = [f.roleId, f.secondId];
  const { roomId } = rooms.create("回来", audience);
  const db = new RoomStore(join(f.app.config.dataRoot, "rooms", roomId, "room.sqlite"), rooms.list()[0]!);
  t.after(async () => { db.db.close(); await f.close(); });
  db.db.transaction(() => {
    const state = db.read(), first = state.seats.find(s => s.roleId === f.roleId)!;
    const insert = (seq: number, change: Partial<RoomTurn> = {}) => db.insert({
      turnId: "t" + seq, seq, revision: 1, kind: "user", name: "我", speakerRoleId: null, trigger: "user",
      channel: "phone", witnesses: audience, content: "走过第" + seq + "条街。", status: "completed",
      sealed: true, segments: [], assetId: null, deliveryPending: false, createdAt: new Date().toISOString(), ...change,
    });
    for (let seq = 1; seq <= 90; seq++) insert(seq);
    const own = { ...first, assetId: "过时立绘", summary: "相约去河畔慢跑。", summarizedThrough: 60,
      summaryWitnessIds: [...audience].reverse() };
    const role = { speakerRoleId: f.roleId, kind: "role" as const, name: first.name, seatSnapshot: own };
    insert(91, role);
    insert(92, { ...role, seatSnapshot: { ...own, summary: "另一人的暗语", roleId: f.secondId }, speakerRoleId: f.secondId });
    insert(93, { ...role, seatSnapshot: { ...own, summary: "未封存的暗语" }, sealed: false });
    insert(94, { ...role, seatSnapshot: { ...own, summary: "撤销的暗语" }, deleted: true });
    insert(95, { ...role, seatSnapshot: { ...own, summary: "越过来源的暗语", summarizedThrough: 96 } });
    insert(96, { ...role, seatSnapshot: { ...own, summary: "不同听众的暗语", summaryWitnessIds: [...audience, "c"] } });
    Object.assign(first, { summary: "离席期间的暗语", summaryWitnessIds: [f.roleId], summarizedThrough: 81 });
    insert(97, { ...role, witnesses: [f.roleId], seatSnapshot: first, content: "悄悄话。" });
    db.save(state);
  })();
  rooms.submit(roomId, randomUUID(), "@阿澄 要出门吗？", "phone");
  for (let i = 0; i < 500; i++) {
    const turn = db.latest();
    if (turn?.kind === "role" && turn.status === "completed") break;
    await delay(10);
  }
  assert.equal(actors.length, 1);
  assert.equal(summaries.length, 0);
  const supplied = JSON.stringify(actors);
  assert.match(supplied, /相约去河畔慢跑/u);
  assert.match(supplied, /走过第61条街/u);
  assert.doesNotMatch(supplied, /走过第60条街|暗语|过时立绘|悄悄话/u);
  const seat = db.read().seats.find(s => s.roleId === f.roleId)!;
  assert.equal(seat.summarizedThrough, 60);
  assert.notEqual(seat.assetId, "过时立绘");
  assert.doesNotMatch(JSON.stringify(rooms.view(roomId)), /相约去河畔慢跑|暗语/u);
});

for (const mode of ["滚动摘要", "摘要失败", "缩小过的见证范围", "有人离开", "旧摘要缺少见证", "千条记录前的约定"] as const) {
  test("长群聊从当前版本补回共同见证的原话，保护私有来源和用户改口：" + mode, async t => {
    const actors: ModelRequest[] = [], directors: ModelRequest[] = [], summaries: ModelRequest[] = [];
    const f = createRoomFixture({ async *stream(req) {
      let text = "听到了。";
      if (req.system.includes("你是群聊导演")) {
        directors.push(req);
        const data = JSON.parse(String(req.messages[0]!.content));
        text = JSON.stringify({ nextSpeakerRoleId: data.seats[0].roleId, addressedTo: ["player"] });
      } else if (req.system.includes("简短摘要")) {
        summaries.push(req);
        text = mode === "摘要失败" ? " " : "曾经一起走过很远的路。";
      } else if (req.turnContext?.includes("本棒发言人")) actors.push(req);
      yield { type: "text_delta", text };
      yield { type: "completed", stopReason: "stop" };
    } });
    const { rooms } = f.app.services;
    const audience = [f.roleId, f.secondId];
    const { roomId } = rooms.create("旧城", audience);
    const db = new RoomStore(join(f.app.config.dataRoot, "rooms", roomId, "room.sqlite"), rooms.list()[0]!);
    t.after(async () => { db.db.close(); await f.close(); });
    const make = (n: number, content: string, opts: Partial<RoomTurn> = {}): RoomTurn => ({
      turnId: "t" + n, revision: 1, seq: n, speakerRoleId: null, kind: "user", name: "我", trigger: "user",
      channel: "scene", content, segments: [], assetId: null, status: "completed", witnesses: audience,
      sealed: true, deliveryPending: false, createdAt: new Date().toISOString(), ...opts,
    });
    db.db.transaction(() => {
      const line = make(1, "背面的落款叫旧稿甲。印泥用蓝色。", { channel: "phone" });
      db.insert(line, "（心声：落款原本是藏在日记里的秘密。）");
      db.update({ ...line, revision: 2, content: "背面的落款叫烟雨十里。印泥用蓝色。" });
      db.insert(make(2, "等等，改成朱红色，原来的不用了。", { channel: "phone", replyToTurnId: "t1", replyToRevision: 2 }));
      db.insert(make(3, "落款是离席暗语。", { witnesses: [f.roleId] }));
      db.insert(make(4, "落款是已删暗语。", { deleted: true }));
      db.insert(make(5, "落款是中断暗语。", { status: "interrupted" }));
      db.insert(make(6, "落款是孤证暗语。", { witnesses: [] }));
      const count = mode === "千条记录前的约定" ? 1167 : 167;
      for (let i = 7; i <= count; i++) {
        const repeated = mode === "千条记录前的约定" && i >= 100 && i <= 142;
        if (repeated && i === 120) db.insert(make(i, "印盒上刻着ＫＳ９７，里面缺了一角。"));
        else if (repeated && i === 121) db.insert(make(i, "印盒上的缺口是离席暗语。", { witnesses: [f.roleId] }));
        else db.insert(make(i, repeated ? "落款写好了吗？" : "从第" + i + "条街走了过去。"));
      }
      if (mode === "千条记录前的约定") {
        const state = db.read();
        for (const s of state.seats) {
          s.summary = "一起散步。";
          s.summarizedThrough = 1000;
          s.summaryWitnessIds = audience;
        }
        db.save(state);
      }
      if (mode === "缩小过的见证范围" || mode === "有人离开" || mode === "旧摘要缺少见证") {
        const state = db.read();
        for (const s of state.seats) {
          s.summary = "落款是旧摘要暗语。";
          s.summarizedThrough = 125;
          if (mode === "缩小过的见证范围") s.summaryWitnessIds = [f.roleId];
          else if (mode === "有人离开") s.summaryWitnessIds = [...audience, "left"];
          else delete s.summaryWitnessIds;
        }
        db.save(state);
      }
    })();
    assert.deepEqual(db.earlierSharedLines(7, audience).map(s => [s.seq, s.revision]), [[1, 2], [2, 1]]);
    assert.deepEqual(db.earlierSharedLines(2, []).map(s => s.seq), []);
    if (mode === "千条记录前的约定") {
      // “落款”反复出现，“印盒”仅当中提过一次。新旧两端的复问都不能把那一条挤掉。
      const lookup = (before: number, terms?: readonly string[]) => db.earlierSharedLines(before, audience, terms);
      const text = roomRecollections(make(1168, "还记得落款用的印盒上有什么记号吗？"), 1110, lookup).join("");
      assert.match(text, /第120棒.*缺了一角/u);
      assert.doesNotMatch(text, /暗语/u);
      assert.ok(lookup(1110, ["ks97"]).some(t => t.seq === 120));
    }
    rooms.submit(roomId, randomUUID(), "我们当初说好的落款叫什么？还有那个颜色后来变过吗？", "scene");
    for (let i = 0; i < 500 && !actors.length; i++) await delay(10);
    assert.equal(directors.length, 1);
    assert.equal(actors.length, 1);
    assert.equal(summaries.length, 0, "前台不用等待摘要");
    for (let i = 0; i < 500 && !summaries.length; i++) await delay(10);
    assert.equal(summaries.length, 1, "空闲后预热");
    const chunk = JSON.parse(String(summaries[0]!.messages[0]!.content));
    assert.equal(chunk.turns[0].sequence, 1, "独立检查点从完整授权前缀开始");
    assert.ok(chunk.turns.length <= 60);
    assert.ok(JSON.stringify(actors[0]!.messages).includes(mode === "千条记录前的约定" ? "从第1167条街" : "从第167条街"));
    const directions = JSON.parse(String(directors[0]!.messages[0]!.content));
    assert.equal(directions.history.length, 8);
    assert.ok(directions.recollections.length <= 4);
    for (const evidence of [directions.recollections.join("\n"), actors[0]!.turnContext]) {
      assert.match(evidence, /第1棒·短信.*烟雨十里.*蓝色/s);
      assert.match(evidence, /第2棒·短信.*改成朱红色，原来的不用了/s);
    }
    assert.doesNotMatch(JSON.stringify(actors[0]!.messages), /烟雨十里/);
    assert.doesNotMatch(JSON.stringify([actors, directors, summaries]), /旧稿甲|藏在日记|暗语/);
  });
}
