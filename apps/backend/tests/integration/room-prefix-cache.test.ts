import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { RoleplayRuntimeFactory } from "../../src/application/conversation/roleplay/roleplay-runtime.js";
import { roomRecallEvidence } from "../../src/application/conversation/room-recollections.js";
import { compareWirePrefixes } from "../../src/application/conversation/context-budget.js";
import {
  isRoomSummaryHiddenByWitness,
  projectRoomHistory,
  ROOM_STAGE_HISTORY_LIMIT,
  roomReplyHint,
  type RoomActorInput,
} from "../../src/application/conversation/room-actor.js";
import { RoomStore } from "../../src/storage/conversation/room-store.js";
import type { RoomTurn } from "../../src/domain/room-turn.js";
import type { ModelProtocol, ModelRequest } from "../../src/domain/model.js";
import { serializeModelRequest } from "../../src/model/protocols.js";

const protocols: ModelProtocol[] = ["openai-chat", "openai-responses", "anthropic-messages", "google-gemini"];
const cast = [{ roleId: "a", name: "阿澄" }, { roleId: "b", name: "晓枫" }];
function line(seq: number, speakerRoleId: string | null, content: string): RoomTurn {
  return {
    seq, turnId: "t" + seq, revision: 1, status: "completed", trigger: speakerRoleId ? "director" : "user",
    kind: speakerRoleId ? "role" : "user", name: cast.find(s => s.roleId === speakerRoleId)?.name ?? "玩家",
    speakerRoleId, content, addressedTo: [speakerRoleId ? "player" : "a"],
    before: { cast, background: null, present: ["a", "b"] }, witnesses: ["a", "b"],
    sealed: true, deliveryPending: false, segments: [], assetId: null, createdAt: "2026-12-01T08:00:00Z",
  };
}
function input(target = 1, extra: RoomTurn[] = []): RoomActorInput {
  const history = [line(1, null, "蓝信封放哪了？"), line(2, "a", "[接续原话·阿澄 对 玩家] 收好了。"),
    line(3, "b", "西口的纸箱里。"), ...extra];
  return {
    roomId: "r", name: "站台", history, publication: { async publish() { throw new Error("UNEXPECTED_PUBLICATION"); } },
    turn: { ...line(history.length + 1, "a", ""), status: "generating", replyToTurnId: "t" + target, replyToRevision: 1 },
    seat: { ...cast[0]!, present: true, assetId: null, summary: "冻存摘要甲", summaryWitnessIds: ["a", "b"] },
    signal: new AbortController().signal, releaseSlot() {}, async reclaimSlot() {},
  };
}
function wire(protocol: ModelProtocol, data: RoomActorInput, options: {
  limit?: number; budget?: number; model?: string; stage?: string; tool?: string;
} = {}) {
  const projection = projectRoomHistory(data, options.limit ?? 80);
  const baseUrl = "https://offline.invalid/v1";
  const request = selectAgentContext({
    protocol, baseUrl, resuming: false, evidenceQuery: "",
    ...(options.budget && { maxInputChars: options.budget, maxOutputChars: 100 }),
    prompt: {
      required: "角色", stablePrefix: "演员身份" + data.seat.name, sessionStable: options.stage ?? "现场文风",
      cycleStable: data.seat.summary ?? "", optional: [],
      turnRequired: "本轮提示 " + roomReplyHint(projection.anchor) + (projection.ownAddresses ?? ""),
    },
    request: { modelName: options.model ?? "offline", system: "",
      tools: [{ name: options.tool ?? "lookup", description: "查阅", inputSchema: { type: "object" } }],
      messages: [...projection.committed, ...(projection.currentRequest ? [projection.currentRequest] : [])] },
  });
  return serializeModelRequest(protocol, baseUrl, request);
}

function assertPrefix(left: string, right: string, through: string, protocol: ModelProtocol) {
  const diff = compareWirePrefixes(left, right);
  assert.ok(left.includes(through) && right.includes(through), protocol);
  assert.ok(diff.commonPrefixLength >= left.indexOf(through) + through.length, JSON.stringify({ protocol, diff }));
  assert.notEqual(diff.firstDiffIndex, null);
}

test("room_reply_target_does_not_mutate_committed_history", () => {
  const a = projectRoomHistory(input(1), 80), b = projectRoomHistory(input(3), 80);
  assert.deepEqual(a.committed.map(m => [m.role, m.content]), b.committed.map(m => [m.role, m.content]));
  assert.deepEqual(a.committed.map(m => !!m.source?.replyTarget), [true, false, false]);
  assert.deepEqual(b.committed.map(m => !!m.source?.replyTarget), [false, false, true]);
  for (const p of protocols) {
    const first = wire(p, input(1)), second = wire(p, input(3));
    assertPrefix(first, second, "本轮提示", p);
    assert.doesNotMatch(first + second, /接续原话·/);
    assert.match(second, /第3棒.*晓枫 对 玩家/);
  }
});

test("多位受话人只用本人台词辨认旧话，旁白和代演配角不作近端引文", () => {
  const a = line(4, "a", "“我的红伞归你。”");
  const data = input(5, [a, line(5, null, "两把伞给谁？")]);
  const b = data.history[1]!;
  b.content = "*他收起票根。*“我的蓝伞归你。”店员道：“黄伞留在店里。”";
  b.segments = [
    { segmentId: "a", kind: "narration", text: "他收起票根。" },
    { segmentId: "b", kind: "speech", text: "我的蓝伞归你。" },
    { segmentId: "c", kind: "speech", text: "黄伞留在店里。", otherSpeaker: "店员" },
  ];
  assert.doesNotMatch(projectRoomHistory(data, 80).ownAddresses!, /原话节选/);
  b.addressedTo = ["b"];
  const projection = projectRoomHistory(data, 80);
  assert.match(projection.ownAddresses!, /晓枫.*蓝伞.*玩家.*红伞/);
  assert.doesNotMatch(projection.ownAddresses!, /黄伞|票根/);
  assert.ok(projection.committed.some(m => m.content === b.content));
});

test("本人旧承诺只变更受话人时，四种协议的尾部能区分对象，历史正文保持干净", () => {
  const data = input(4, [line(4, null, "刚才你答应带给谁？")]);
  const promise = data.history[1]!;
  promise.content = "明天我给你带一份。";
  for (const p of protocols) {
    promise.addressedTo = ["b"];
    const a = wire(p, data);
    const clue = projectRoomHistory(data, 80).ownAddresses!;
    assert.match(clue, /晓枫/);
    assert.doesNotMatch(clue, /t2|roleId/);
    promise.addressedTo = ["player"];
    const b = wire(p, data);
    assertPrefix(a, b, "明天我给你带一份。", p);
    assert.notEqual(a, b);
    assert.match(projectRoomHistory(data, 80).ownAddresses!, /玩家/);
  }
  promise.witnesses = ["a"];
  assert.equal(projectRoomHistory(data, 80).ownAddresses, undefined);
  promise.witnesses = ["a","b"];
  data.seat.summarizedThrough = 2;
  assert.equal(projectRoomHistory(data, 80).ownAddresses, undefined);
});

test("room_summarized_target_is_quoted_only_in_tail", () => {
  const data = input();
  data.seat.summarizedThrough = 1;
  data.history[0]!.content = "摘要前原话" + "雨".repeat(1800) + "尾句";
  const projection = projectRoomHistory(data, 80);
  assert.equal(projection.anchor?.inVisibleHistory, false);
  assert.ok(projection.anchor!.quotedText!.length <= 600);
  assert.match(projection.anchor!.quotedText!, /摘要前原话.*尾句/);
  assert.deepEqual(projection.committed.map(m => m.source?.roomTurnId), ["t2", "t3"]);
  for (const p of protocols) {
    const body = wire(p, data);
    assert.equal(body.split("摘要前原话").length, 2);
    assert.ok(body.indexOf("摘要前原话") > body.indexOf("本轮提示"));
    assert.ok(body.indexOf("本轮提示") > body.indexOf("西口的纸箱里"));
  }
  data.seat.summarizedThrough = 0;
  assert.equal(projectRoomHistory(data, 2).anchor?.inVisibleHistory, false);
  const source = data.history.shift()!;
  data.replySource = source;
  assert.match(projectRoomHistory(data, 80).anchor?.quotedText ?? "", /摘要前原话/);
});

test("群聊预算先留原问答，完整近史不叠放引文，太长的原件才用摘录", () => {
  const runtime = new RoleplayRuntimeFactory({
    now: () => new Date("2026-01-01T10:00:00Z"), timeZone: "Asia/Shanghai", maxToolRounds: 3,
  });
  const data = input(27, [
    ...Array.from({ length: 23 }, (_, i) => line(4 + i, "b", "映在湖面的云朵。".repeat(50))),
    line(27, null, "那年提到的蓝信封，你怎么回答的来着？"),
  ]);
  const original = data.history[0]!, reply = data.history[1]!;
  original.content = "蓝信封上的编号是P233，愿意帮我保管吗？";
  Object.assign(reply, { replyToTurnId: original.turnId, content: "好，我只收到周六傍晚。" });
  const request = (budget: number) => {
    const projection = projectRoomHistory(data, ROOM_STAGE_HISTORY_LIMIT);
    const earlier = roomRecallEvidence(data.history.at(-1), data.turn.seq, () => [original, reply]);
    const prompt = runtime.create({
      roleContext: { displayName: "阿澄", builtinKey: null, isBuiltin: false, bioText: "", definitionText: "湖畔的居民。",
        definitionPayload: {}, state: {}, stateVersion: 1 },
      groupChat: true, dialogueMode: "story", replyChannel: "scene",
      room: { cast: ["本棒发言人阿澄。"], replyHint: roomReplyHint(projection.anchor), earlier },
      pendingMessages: [], recallBriefs: [], recallWarning: null, skillBriefs: [], tools: [], warnings: [],
      taskBrief: null, continuation: null, autonomy: null, outfitBrief: null, segmentHalt: null,
    });
    const selected = selectAgentContext({
      protocol: "openai-chat", baseUrl: "https://offline.invalid/v1", resuming: false, evidenceQuery: "",
      maxInputChars: budget, maxOutputChars: 100, prompt, request: { modelName: "offline", system: "", tools: [],
        messages: [...projection.committed, projection.currentRequest!] },
    });
    return [selected.messages.map(m => m.content).join("\n"), selected.turnContext ?? ""] as const;
  };
  for (const size of [6200, 30_000]) {
    const [history, context] = request(size);
    assert.match(history, /P233.*只收到周六傍晚/su);
    assert.doesNotMatch(context, /更早的共同经历|P233/u);
  }
  original.content = "云朵。".repeat(5000) + original.content;
  const [history, context] = request(6200);
  assert.match(history, /只收到周六傍晚/u);
  assert.match(context, /更早的共同经历.*节选.*P233/su);
  assert.doesNotMatch(context, /只收到周六傍晚/u);
});

test("room_unwitnessed_target_is_never_projected", () => {
  for (const change of [{ witnesses: ["b"] }, { deleted: true }, { revision: 2 }, { status: "interrupted" as const }]) {
    const data = input();
    Object.assign(data.history[0]!, change);
    assert.equal(projectRoomHistory(data, 80).anchor, undefined);
    for (const p of protocols) assert.doesNotMatch(wire(p, data), /蓝信封/);
    data.replySource = data.history.shift()!;
    assert.equal(projectRoomHistory(data, 80).anchor, undefined);
  }
});

test("room_own_messages_remain_clean_assistant_text", () => {
  const data = input();
  for (const [text, expected] of [
    ["[接续原话·阿澄 对 玩家] 收好了。", "收好了。"],
    ["[第2棒] [阿澄 对 玩家] 收好了。", "收好了。"],
    ["[第2棒] [晓枫 对 玩家] 这段是引文。", "[第2棒] [晓枫 对 玩家] 这段是引文。"],
    ["[第2棒] 这是笔记。", "[第2棒] 这是笔记。"],
  ] as const) {
    data.history[1]!.content = text;
    const own = projectRoomHistory(data, 80).committed[1]!;
    assert.deepEqual([own.role, own.content], ["assistant", expected]);
  }
  const other = projectRoomHistory(input(), 80).committed[2]!;
  assert.equal(other.role, "user");
  assert.match(other.content, /\[晓枫 对 玩家\] 西口的纸箱里。/);
});

test("room_actor_prefix_survives_appended_turn", () => {
  for (const p of protocols) {
    const original = wire(p, input());
    const next = wire(p, input(4, [line(4, "b", "车来了。")]));
    assertPrefix(original, next, "西口的纸箱里。", p);
    const player = input(4, [line(4, null, "看车。")]);
    const continuation = wire(p, input(5, [...player.history.slice(3), line(5, "b", "知道了。")]));
    assertPrefix(wire(p, player), continuation, "西口的纸箱里。", p);
  }
});

test("群房、另一间房与直聊各自维护世界书轮次，动态条目不改三层前缀", async t => {
  const requests:ModelRequest[] = [];
  const f = createRoomFixture({async *stream(req) {
    requests.push(req);
    yield {type:"text_delta",text:"我在这里。"};
    yield {type:"completed",stopReason:"stop"};
  }});
  t.after(() => f.close());
  const {app,roleId,windowId} = f;
  const {rooms,roles} = app.services;
  roles.putWorldbooks(roleId,0,[{id:"b",enabled:true,name:"雾港",entries:[
    {id:"a",enabled:true,visibility:"known",keywords:["雾港"],title:"码头",content:"木牌编号四十七",
      activation:{stickyTurns:1,cooldownTurns:2}},
  ]}]);
  const a = rooms.create("甲",[roleId]), b = rooms.create("乙",[roleId]);
  const act = async (roomId:string,text:string,seq:number) => {
    rooms.submit(roomId,randomUUID(),text);
    const reply = () => rooms.view(roomId).turns[seq*2-1];
    for (let i=0;i<200 && reply()?.status!=="completed";i++) await delay(10);
    assert.equal(reply()?.status,"completed");
    return requests.at(-1)!;
  };
  const first = await act(a.roomId,"记得雾港吗",1);
  const other = await act(b.roomId,"那里呢",1);
  assert.doesNotMatch(other.turnContext ?? "",/木牌编号/);
  app.conversation.submitMessage(roleId,windowId,{content:"那里呢",sourcePlatform:"nowadays",submissionId:randomUUID()});
  await app.conversation.waitForIdle(roleId);
  assert.doesNotMatch(requests.at(-1)?.turnContext ?? "",/木牌编号/);
  const second = await act(a.roomId,"那里呢",2);
  const third = await act(a.roomId,"还有呢",3);
  assert.match(first.turnContext ?? "",/木牌编号/);
  assert.match(second.turnContext ?? "",/木牌编号/);
  assert.doesNotMatch(third.turnContext ?? "",/木牌编号/);
  assert.equal(first.system,third.system);
  assert.deepEqual(first.systemBlocks,third.systemBlocks);
  app.roleAccess.withStore(roleId,({business}) => assert.deepEqual(business.db.prepare(
    "SELECT scope_key,activated_count FROM worldbook_activation_states").all(),[{scope_key:"room:"+a.roomId,activated_count:2}]));
});

test("真实演员连续接棒时，完整组装后的四协议请求保留已提交前缀", async t => {
  const requests: ModelRequest[] = [];
  const f = createRoomFixture({ async *stream(request) {
    requests.push(request);
    yield { type: "text_delta", text: "“收到第" + requests.length + "封。”" };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const { rooms } = f.app.services;
  const { roomId } = rooms.create("邮局", [f.roleId]);
  for (let seq = 1; seq <= 3; seq++) {
    rooms.submit(roomId, randomUUID(), "寄出第" + seq + "封。");
    const reply = () => rooms.view(roomId).turns[seq * 2 - 1];
    for (let i = 0; i < 200 && reply()?.status !== "completed"; i++) await delay(10);
    assert.equal(reply()?.status, "completed");
  }
  assert.equal(requests.length, 3);
  for (const protocol of protocols) {
    const [, second, third] = requests.map(request => serializeModelRequest(protocol, "https://offline.invalid/v1", request));
    assertPrefix(second!, third!, "收到第1封", protocol);
    assert.equal(third!.split("寄出第3封。").length, 2);
    assert.doesNotMatch(third!, /接续原话·/);
  }
});

test("room_prompt_preserves_cache_breakpoint_limit", t => {
  for (const p of protocols) {
    const original = wire(p, input());
    const other = input(), newcomer = input(), updated = input();
    other.seat = { ...other.seat, ...cast[1]! };
    newcomer.history[0]!.witnesses = ["b"];
    updated.seat.summary = "冻存摘要乙";
    const variants = {
      target: wire(p, input(3)), append: wire(p, input(4, [line(4, "b", "车到了。")])),
      actor: wire(p, other), newcomer: wire(p, newcomer), summary: wire(p, updated),
      stage: wire(p, input(), { stage: "新阶段" }), tool: wire(p, input(), { tool: "recall" }),
      model: wire(p, input(), { model: "other" }),
    };
    const counts = [original, ...Object.values(variants)].map(body => body.match(/"cache_control"/g)?.length ?? 0);
    assert.ok(counts.every(n => n === (p === "anthropic-messages" ? 4 : 0)));
    assert.doesNotMatch(variants.newcomer, /蓝信封/);
    assertPrefix(original, variants.summary, "现场文风", p);
    t.diagnostic(JSON.stringify({ protocol: p, breakpoints: counts[0], prefixes: Object.fromEntries(
      Object.entries(variants).map(([key, value]) => [key, compareWirePrefixes(original, value).commonPrefixLength]),
    ) }));
  }
});

test("room_target_required_under_budget_pressure", () => {
  const data = input(1, Array.from({ length: 10 }, (_, i) => line(i + 4, "b", "无关近况".repeat(400))));
  for (const p of protocols) {
    const body = wire(p, data, { budget: 1800 });
    assert.match(body, /蓝信封放哪了/);
    assert.match(body, /接续第1棒/);
    assert.ok(body.length <= 1800);
  }
});

test("room_tail_does_not_duplicate_latest_user_turn", () => {
  for (const p of protocols) {
    const latest = line(4, null, "还需要我等吗？");
    const current = wire(p, input(4, [latest]));
    const previous = wire(p, input(1, [latest]));
    assertPrefix(current, previous, "本轮提示", p);
    for (const body of [current, previous]) {
      assert.equal(body.split("还需要我等吗？").length, 2);
      assert.ok(body.indexOf("还需要我等吗？") > body.indexOf("本轮提示"));
    }
  }
});

test("Gate 8 (P1-06)：成员离场超 80 轮私聊后重入场，存储层按共同见证补读并零泄漏私密历史", () => {
  const trioCast = [{ roleId: "a", name: "阿澄" }, { roleId: "b", name: "晓枫" }, { roleId: "c", name: "陆清" }];
  const store = new RoomStore(
    ":memory:",
    {
      roomId: "r-reentry", name: "码头候船室", createdAt: "2026-12-01T08:00:00Z",
      directorResourceId: null, directorModelName: null, metadataRevision: 1,
    },
    {
      version: 1, ready: true, pending: null, waitReason: null, used: 0, mediaVersion: 0, presented: null,
      seats: trioCast.map(item => ({ ...item, present: true, assetId: null })),
      background: null,
    },
  );
  try {
    // 第 1 棒：A、B、C 共同见证北码头船期
    store.insert({
      ...line(1, null, "北码头末班渡轮八点半发船。"),
      before: { cast: trioCast, background: null, present: ["a", "b", "c"] },
      witnesses: ["a", "b", "c"],
    });
    // 第 2..86 棒：C 离场后 A、B 产生 85 轮私密对话（超过 ROOM_STAGE_HISTORY_LIMIT = 80）
    for (let seq = 2; seq <= 86; seq++) {
      store.insert({
        ...line(seq, seq % 2 === 0 ? "a" : "b", `私密暗语第${seq}句`),
        before: { cast: trioCast, background: null, present: ["a", "b"] },
        witnesses: ["a", "b"],
      });
    }
    const seatA = {
      roleId: "a", name: "阿澄", present: true, assetId: null,
      summary: "阿澄与晓枫的私密摘要", summaryWitnessIds: ["a", "b"], summarizedThrough: 80,
    };
    const nextTurn: RoomTurn = {
      ...line(87, "a", ""),
      status: "generating",
      before: { cast: trioCast, background: null, present: ["a", "b", "c"] },
      witnesses: ["a", "b", "c"],
    };
    assert.equal(isRoomSummaryHiddenByWitness(seatA, nextTurn), true);
    const history = store.actorHistory(
      seatA.roleId,
      nextTurn.seq,
      ROOM_STAGE_HISTORY_LIMIT,
      [seatA.roleId, ...nextTurn.witnesses],
    );
    assert.deepEqual(history.map(t => t.seq), [1]);
    assert.equal(store.hasEarlierSpeech("a", nextTurn.witnesses, 87), false);
    assert.equal(store.hasEarlierSpeech("a", ["a", "b"], 87), true);
    const projected = projectRoomHistory({
      roomId: "r-reentry", name: "码头候船室", history, turn: nextTurn, seat: seatA,
      publication: { async publish() { throw new Error("UNEXPECTED"); } },
      signal: new AbortController().signal, releaseSlot() {}, async reclaimSlot() {},
    }, 80);
    const joined = projected.committed.map(m => m.content).join("\n");
    assert.match(joined, /北码头末班渡轮八点半发船/);
    assert.doesNotMatch(joined, /私密暗语/);
  } finally {
    store.db.close();
  }
});
