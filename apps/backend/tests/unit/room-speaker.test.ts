import assert from "node:assert/strict";
import test from "node:test";
import { recentPartners } from "../../src/application/conversation/room-actions.js";
import { directPeerRequest, roomInteractionSignals } from "../../src/application/conversation/room-interactions.js";
import { recentPeerReplies, roomProposalView, roomStoryBeat, roomStoryDirection, roomStoryProgress } from "../../src/application/conversation/room-story.js";
import { fastDecision, speakerEligibility } from "../../src/application/conversation/room-speaker-funnel.js";
import { speakerActivity, type OpenInteraction } from "../../src/domain/room-interaction.js";
import { projectRoomHistory } from "../../src/application/conversation/room-actor.js";
import { localDecision, rankSpeakers } from "../../src/domain/room-speaker.js";
import type { RoomSeat, RoomState, RoomTurn } from "../../src/domain/room-turn.js";

const cast = ["阿澄", "晓枫", "青山", "远海"].map((name, index) => ({ name, roleId: String(index) }));
const ids = cast.map(seat => seat.roleId);
const seats: RoomSeat[] = cast.map(seat => ({ ...seat, present: true, assetId: null }));
const state: RoomState = { seats, used: 0, pending: null, presented: null, ready: true, version: 1, waitReason: null };

function turn(seq: number, content: string, speakerRoleId: string | null = null): RoomTurn {
  return { seq, content, speakerRoleId, turnId: String(seq), revision: 1, kind: speakerRoleId ? "role" : "user",
    name: "发言人", trigger: speakerRoleId ? "director" : "user", status: "completed", witnesses: ids, sealed: false,
    deleted: false, before: { cast, present: ids, background: null }, deliveryPending: false, assetId: null,
    segments: [{ segmentId: "s", text: content, kind: "speech" }], createdAt: "2026-12-17" };
}

test("只有本人明确把一句问话或交接转给在场同伴，才修正导演预定的受话人", () => {
  const say = (text: string) => ({ ...turn(4, text, "0"), addressedTo: ["player"] });
  const direct = say("“晓枫，晚点咖啡还是喝茶？”");
  assert.equal(directPeerRequest(direct), "1");
  assert.equal(directPeerRequest(say("晓枫，麻烦你帮我选一个。")), "1");
  for (const text of ["晓枫，今天的花好看。", "我刚问了她“晓枫，你选什么？”",
    "晓枫，你呢？青山呢？", "阿澄，你呢？", "晓枫和青山，你们选吧。", "那你想听什么？"]) {
    assert.equal(directPeerRequest(say(text)), undefined, text);
  }
  assert.equal(directPeerRequest({ ...direct, addressedTo: ["player", "2"] }), undefined);
  assert.equal(directPeerRequest({ ...direct, witnesses: ["0", "2"] }), undefined);
  assert.equal(directPeerRequest({ ...direct, segments: [{ segmentId: "x", text: "晓枫，你呢？", otherSpeaker: "客人" }] }), undefined);
});

test("把话说给同伴听不会自动等对方回答，明确请人接手时才派给受话人", () => {
  const line = { ...turn(4, "好，我也画一张。", "0"), addressedTo: ["1"], explicitHandoff: false };
  assert.deepEqual(roomInteractionSignals(line).requests, []);
  assert.equal(rankSpeakers(["1"], ids, [line], [], new Map())[0]!.addressed, false);
  const request = { ...turn(5, "麻烦你帮我选个颜色。", "0"), addressedTo: ["1"] };
  assert.deepEqual(roomInteractionSignals(request).requests, [{ kind: "handoff", targetId: "1" }]);
  const question = { ...turn(6, "画雨好吗？", "1"), addressedTo: ["0"] };
  const progress = roomStoryProgress("r", [line, request, question], 1);
  assert.deepEqual(progress.pendingPlayerChoices, []);
  assert.match(progress.recentChanges.join("\n"), /对晓枫.*选个颜色/);
  assert.match(progress.recentChanges.join("\n"), /对阿澄.*画雨好吗/);
});

test("提议只展示可核对的本人原件和直接答复，撤回答复重现提议，不替同伴认领完成", () => {
  const source = { ...turn(4, "晓枫，要给他留个位子吗？", "0"), addressedTo: ["1"] };
  const answer = { ...turn(5, "先留着，但我还不确定他来不来。", "1"), name: "晓枫",
    addressedTo: ["0"], replyToTurnId: source.turnId, replyToRevision: 1 };
  const goals = [{ title: "留座", status: "active" as const, progress: "提出留座",
    lastStep: { step: "proposal" as const, source: "self" as const, sequence: source.seq } }];
  const view = (...history: RoomTurn[]) => roomProposalView(goals, "0", history);
  const shown = view(source, answer);
  assert.deepEqual(shown.goals, []);
  assert.match(shown.responses[0]!.response, /晓枫.*还不确定/);
  assert.doesNotMatch(JSON.stringify(shown), /已完成|已做|已应允/);
  assert.deepEqual(view(answer), { goals: [], responses: [] });
  for (const history of [[source], [source, { ...answer, replyToRevision: 2 }],
    [source, { ...answer, addressedTo: ["2"] }], [source, { ...answer, speakerRoleId: "2" }]]) {
    assert.deepEqual(view(...history), { goals, responses: [] });
  }
  assert.equal(goals[0]!.lastStep.step, "proposal");
});

test("群问分开接话，等候与自由推进只采信本人可见的当前渠道", () => {
  const question = { ...turn(1, "你们到家了吗？有人拿着明信片吗？"), channel: "phone" as const };
  const reply = { ...turn(2, "我到家了。", "0"), channel: "phone" as const, addressedTo: ["player"] };
  const start = roomStoryBeat({ channel: "phone" }, [question]);
  const following = roomStoryBeat({ channel: "phone" }, [question, reply]);
  assert.match(roomStoryDirection(start), /玩家问了几件事/);
  assert.match(roomStoryDirection(following), /还没人接住/);
  const returning = roomStoryBeat({ channel: "scene" }, [question, reply, turn(3, "我在门口。")]);
  assert.ok(returning.returningFromPhone && !returning.multipleQuestions);
  assert.equal(roomStoryBeat({}, [question, reply, turn(3, "我在门口。"), turn(4, "到了。", "1")]).returningFromPhone, false);
});

test("群问按受话人区分单人多问和逐人作答，引用里的提问不派活", () => {
  const question = (text: string) => roomStoryBeat({}, [{ ...turn(1, text), addressedTo: ["1"] }]);
  const detail = question("@晓枫 入口在哪儿，门上写的什么？");
  assert.ok(detail.oneRespondent && detail.multipleQuestions);
  assert.match(roomStoryDirection(detail), /简短答全/u);
  assert.equal(question("她问我“几点下船，几点接我？”你怎么办？").multipleQuestions, false);
  const following = roomStoryBeat({}, [turn(1, "你们各自在哪？"), turn(2, "我还在家。", "0")]);
  assert.ok(following.askingEach);
  assert.match(roomStoryDirection(following), /逐个问到/u);
});

test("问到一人后再请旁人接话，只提醒当前原问题的受话人答全细节", () => {
  const ask = { ...turn(1, "@晓枫 你住在哪儿，什么时候过来？"), addressedTo: ["1"] };
  const answer = turn(2, "我在南岸，等天亮再走。", "1");
  const current = { roleId: "1", activePlayerTurnId: ask.turnId };
  assert.match(roomStoryDirection(roomStoryBeat({}, [ask], current)), /只点了你一个人/u);
  for (const actor of [{ ...current, roleId: "2" }, { ...current, activePlayerTurnId: undefined }]) {
    const beat = roomStoryBeat({}, [ask, answer], actor);
    assert.equal(beat.multipleQuestions, false);
    assert.doesNotMatch(roomStoryDirection(beat), /只点了你|答全/u);
  }
});

test("同伴当面点名并提问才直接接话，玩家同轮也提问时仍可由导演指定原问题", () => {
  const named = { ...turn(12, "晓枫，你选哪一条？", "0"), addressedTo: ["1"], explicitHandoff: false };
  const interaction: OpenInteraction = { interactionId: "question", roomId: "r", kind: "question",
    sourceTurnId: named.turnId, sourceRevision: 1, createdAtSequence: 12, expiresAfterSequence: 20,
    initiatorId: "0", targetIds: ["1"], witnessIds: ids, status: "open" };
  const choose = (last: RoomTurn, player = turn(11, "你们自己商量。"), source = interaction) =>
    fastDecision(undefined, player, rankSpeakers(["1", "2"], ids, [last], [source], new Map()), last, 1);
  assert.deepEqual(choose(named), { kind: "speak", roleId: "1", replyToTurnId: "12" });
  assert.equal(choose(named, turn(11, "你们要走哪一条路？")), undefined);
  assert.equal(choose(named, undefined, { ...interaction, sourceRevision: 2 }), undefined);
  assert.equal(choose({ ...named, addressedTo: ["player"] }), undefined);
  assert.equal(choose({ ...named, segments: [{ text: "晓枫，你选哪一条？", segmentId: "n", otherSpeaker: "游客" }] }), undefined);
});

test("玩家歇息时同伴直接聊天，防复读只取本次共同见证的发言", () => {
  const rest = turn(1, "（我拉开椅子）“你们先聊，我歇会儿。”");
  const a = turn(2, "我想换条船。", "0"), b = turn(3, "我可以先问问。", "1");
  const next = turn(4, "轮到我了。", "2");
  const beat = roomStoryBeat({}, [rest, a]);
  assert.ok(beat.quiet && beat.invitePeer && beat.peersTalking);
  assert.equal(roomStoryBeat({}, [turn(1, "她说过“你们先聊，我歇会儿。”"), a]).quiet, false);
  assert.deepEqual(recentPeerReplies(next, [turn(0, "旧话", "0"), rest, a, b]), [a.content, b.content]);
  assert.deepEqual(recentPeerReplies({ ...next, advance: { kind: "continue", afterSequence: 2 } }, [a, b]), [b.content]);
  assert.deepEqual(recentPeerReplies({ ...next, channel: "phone" }, [a, b]), []);
  b.segments.push({ segmentId: "other", kind: "speech", text: "代演的台词", otherSpeaker: "路人" });
  assert.deepEqual(recentPeerReplies(next, [a, b]), [a.content, b.content]);
});

test("玩家没回答邀请就让故事继续，换人接话要区分受话人，同伴原本的问题仍交给本人", () => {
  const advance = { kind: "continue" as const, afterSequence: 3 };
  const invite = { ...turn(3, "你想和我一组吗？", "0"), addressedTo: ["player"] };
  const hint = (history: RoomTurn[], channel: "scene" | "phone" = "scene") =>
    roomStoryDirection(roomStoryBeat({ advance, channel }, history));
  assert.match(hint([invite]), /留给玩家答.*叫谁/u);
  assert.match(hint([{ ...invite, channel: "phone" }], "phone"), /留给玩家答/u);
  assert.doesNotMatch(hint([invite], "phone"), /留给玩家答/u);
  assert.doesNotMatch(hint([invite, turn(4, "那我数一下人数。", "1")]), /留给玩家答/u);
  assert.doesNotMatch(hint([{ ...invite, addressedTo: ["2"] }]), /留给玩家答/u);
  assert.doesNotMatch(hint([{ ...invite, seq: 2 }]), /留给玩家答/u);
  assert.doesNotMatch(roomStoryDirection(roomStoryBeat({}, [invite])), /留给玩家答/u);
});

test("不凭情绪词选择性格或剧情，尊重玩家明确的换题和停顿", () => {
  for (const channel of ["phone", "scene"] as const) {
    const first = (content: string) => ({ ...turn(1, content), channel });
    const response = { ...turn(2, "我在呢。", "0"), channel, addressedTo: ["player"], replyToTurnId: "1" };
    const advance = { kind: "continue" as const, afterSequence: 2 };
    for (const line of ["我难过，换个话题吧。", "我一直没敢说。咱们聊点别的吧。", "我不想再聊这件事了。"]) {
      const user = first(line);
      assert.ok(roomStoryBeat({ channel }, [user]).changeSubject);
      const next = roomStoryDirection(roomStoryBeat({ channel, advance }, [user, response]));
      assert.match(next, /先放下之前的事/u);
      assert.doesNotMatch(next, /沿玩家最近的兴趣|接着群里的话题/u);
    }
    for (const line of ["我不想换个话题。", "我很难过。她说要聊点别的。", "我怕给大家添麻烦。"]) {
      const beat = roomStoryBeat({ channel }, [first(line)]);
      assert.equal(beat.changeSubject, false);
      assert.equal(roomStoryDirection(beat), "");
    }
    assert.ok(roomStoryBeat({ channel }, [first("我只想听一会儿。")]).quiet);
  }
});

test("两人接连回答玩家时鼓励同伴互相照应，分别提问、换人接话和未决问句不改派", () => {
  const user = turn(1, "咱们坐一排吧。");
  const a = { ...turn(2, "好呀。", "0"), addressedTo: ["player"] };
  const b = { ...turn(3, "我也来。", "1"), addressedTo: ["player"] };
  assert.match(roomStoryDirection(roomStoryBeat({}, [user, a, b])), /直接找那位同伴/u);
  const phone = roomStoryDirection(roomStoryBeat({ channel: "phone" },
    [user, a, b].map(t => ({ ...t, channel: "phone" }))));
  assert.match(phone, /直接找那位同伴/u);
  assert.doesNotMatch(phone, /位置/u);
  for (const history of [[turn(1, "你们分别说一下？"), a, b], [user, a, { ...b, addressedTo: ["0"] }],
    [user, a, { ...b, seq: 4 }], [user, a, { ...turn(3, "你呢？", "1"), addressedTo: ["player"] }]]) {
    assert.equal(roomStoryBeat({}, history).parallelReplies, false);
  }
});

test("同一次自由推进分开起头和回应，旁白之后留给角色当下的反应", () => {
  const advance = { kind: "continue" as const, afterSequence: 2 };
  const atStart = [turn(1, "好，试试吧。"), turn(2, "我来。", "0")];
  const next = turn(3, "其实只要转半圈。", "1");
  const response = roomStoryDirection(roomStoryBeat({ advance }, [...atStart, next]));
  assert.match(roomStoryDirection(roomStoryBeat({ advance }, atStart)), /动手后/u);
  assert.match(response, /回应对方/u);
  assert.doesNotMatch(response, /动手后/u);
  const cue = { ...turn(3, "窗外的雨突然停了。"), kind: "narrator" as const };
  assert.match(roomStoryDirection(roomStoryBeat({ advance }, [...atStart, cue])), /留在这一步.*当场办好.*别替其他人决定/u);
  const phone = roomStoryDirection(roomStoryBeat({ advance, channel: "phone" }, [{ ...next, channel: "phone" }]));
  assert.match(phone, /直接回群里/u);
  assert.doesNotMatch(phone, /动手|眼前/u);
});

test("面向大家的邀请只在玩家这次开口时提醒接话，转述、自问和要求安静均可停下", () => {
  const invite = turn(1, "（我走到桌边。）“还早。谁要是想再来一局，我陪。”");
  assert.equal(roomStoryBeat({}, [invite]).openInvitation, true);
  assert.equal(roomStoryBeat({ channel: "phone" },
    [{ ...turn(1, "有谁愿意和我一起去看海吗？"), channel: "phone" }]).openInvitation, true);
  assert.ok(!roomStoryBeat({}, [invite, turn(2, "改天吧。", "0")]).openInvitation);
  assert.ok(!roomStoryBeat({ advance: { kind: "continue", afterSequence: 1 } }, [invite]).openInvitation);
  for (const text of ["我记得上次有人问谁想一起去。", "谁想一起去？先别回答。", "大家都别说话。谁想一起去？",
    "“谁想一起去？”这是广告词。", "谁知道什么时候开门？", "谁愿意一直等下去？", "谁想起来我放在哪儿了？"]) {
    assert.ok(!roomStoryBeat({}, [turn(1, text)]).openInvitation, text);
  }
});

test("玩家在一旁说话后，保留刚在配合的同伴，换场、旁白、隔棒和旧版本接话不沿用", () => {
  const a: RoomTurn = { ...turn(1, "给你。", "0"), addressedTo: ["1"],
    segments: [{ segmentId: "move", kind: "narration", text: "递过花剪" }] };
  const b = { ...turn(2, "先剪这枝。", "1"), addressedTo: ["0"], replyToTurnId: a.turnId };
  const user = turn(3, "青山，我们去那边坐坐。");
  const c = turn(4, "那边凉快。", "2");
  assert.ok(recentPartners([a, b, user]));
  assert.ok(recentPartners([a, b, user, c]));
  assert.ok(!recentPartners([a, b, user, c, turn(5, "好呀。", "3")]));
  assert.ok(!recentPartners([a, b, user, { ...c, seq: 5 }]));
  assert.ok(!recentPartners([a, b, user, { ...c, kind: "narrator" }]));
  assert.ok(!recentPartners([a, b, user, { ...c, channel: "phone" }]));
  assert.ok(!recentPartners([a, b, { ...user, boundary: {
    sourceTurnId: user.turnId, sourceRevision: 1, generation: 1, reason: "explicit_later_scene",
  } }]));
  assert.ok(!recentPartners([{ ...a, revision: 2 }, b, user]));
  assert.ok(!recentPartners([{ ...a, segments: [] }, b, user]));
  assert.ok(!recentPartners([a, { ...b, addressedTo: ["player"] }, user]));
});

test("玩家让同伴互相照应时，允许再接一棒，明确转向玩家、引用和否定都能收住", () => {
  const a = turn(2, "这张就留给你了。", "0");
  const offer = turn(1, "“你们给彼此挑，别只顾着我。”");
  assert.ok(roomStoryBeat({}, [offer, a]).invitePeer);
  assert.ok(roomStoryBeat({}, [turn(1, "（我靠在栏杆上）“你们商量着挑一家吧。”"), a]).invitePeer);
  assert.equal(roomStoryBeat({}, [offer, a, turn(3, "谢谢。", "1")]).invitePeer, false);
  const ask = { ...turn(2, "你来决定好吗？", "0"), addressedTo: ["player"] };
  assert.equal(roomStoryBeat({}, [offer, ask]).invitePeer, false);
  for (const text of ["先别让你们互相挑。", "他写了“你们聊吧”。", "大家到了。", "你们商量过了吗？", "（我读出纸条）“你们商量一下。”"]) {
    assert.equal(roomStoryBeat({}, [turn(1, text), a]).invitePeer, false);
  }
  const tired = turn(4, "我想慢一点，你们先聊会儿吧。");
  assert.ok(roomStoryBeat({}, [tired]).quiet && roomStoryBeat({}, [tired]).stay);
  assert.equal(roomStoryBeat({ channel: "phone" }, [tired, a]).quiet, false);
  assert.equal(roomStoryBeat({}, [turn(1, "我不想休息。")]).quiet, false);
});

test("交还话头靠当前直接请求，措辞、活动和渠道不改变接话机会", () => {
  for (const channel of ["phone", "scene"] as const) {
    const ask = (content: string) => ({ ...turn(1, content), channel });
    const answer = { ...turn(2, "我的想法有点不同。", "0"), channel };
    for (const line of ["你们帮忙商量一下吧。", "你们帮忙商量商量吧。", "大家一起讨论一下。", "大家一块儿讨论吧。"]) {
      const user = ask(line);
      const beat = roomStoryBeat({ channel }, [user, answer]);
      assert.ok(beat.peersTalking && beat.invitePeer);
      assert.equal(roomStoryBeat({ channel }, [{ ...user, addressedTo: ["1"] }, answer]).invitePeer, false);
      assert.equal(roomStoryBeat({ channel, advance: { kind: "continue", afterSequence: 2 } },
        [user, answer]).peersTalking, false);
    }
    for (const line of ["你们讨论过了吗？", "你们先别商量。", "他说过“大家讨论吧。”", "大家想一起去吗？"]) {
      assert.equal(roomStoryBeat({ channel }, [ask(line), answer]).invitePeer, false, line);
    }
  }
});

test("普通日常活动不指定后续情节，改换地点和物件不改变控制权", () => {
  for (const text of ["（我推开门）", "（我打开窗）", "（我拿着一张纸）", "（我给自己买了票）",
    "你们自己挑两张吧。", "我够不着。", "你们最近过得怎么样？", "你那边听得清吗？"]) {
    const beat = roomStoryBeat({}, [turn(1, text)]);
    assert.equal(roomStoryDirection(beat), "", text);
    assert.ok(!beat.invitePeer && !beat.openInvitation);
  }
});

test("两个人来回时给旁听的同伴留出机会，仍尊重眼前的直接邀请", () => {
  const recent = [turn(1, "我来写。", "0"), turn(2, "我来念。", "1"), turn(3, "写好啦。", "0")];
  const rank = () => rankSpeakers(["1", "2"], ids, recent, [], new Map());
  assert.equal(rank()[0]?.roleId, "2");
  assert.equal(localDecision(rank(), true).kind, "yield");
  recent[2]!.addressedTo = ["1"];
  assert.equal(rank()[0]?.roleId, "1");
});

test("同一玩家棒分句识别四类短期关系，拒绝不变成新问题，转述与旁白不派单", () => {
  const source = turn(1, "阿澄，几点结束？晓枫，要不要一起去？青山，我不同意。远海，你先说。");
  assert.deepEqual(roomInteractionSignals(source).requests, [
    { kind: "question", targetId: "0" }, { kind: "invitation", targetId: "1" },
    { kind: "disagreement", targetId: "2" }, { kind: "handoff", targetId: "3" },
  ]);
  const actor = turn(2, "我不想回答。", "0");
  actor.segments.push({ segmentId: "npc", text: "晓枫，你呢？", otherSpeaker: "路人" },
    { segmentId: "stage", kind: "narration", text: "青山，你呢？" });
  assert.deepEqual(roomInteractionSignals(actor), { requests: [], declined: true });
  assert.deepEqual(roomInteractionSignals(turn(3, "她说过“晓枫，你呢？”")).requests, []);
  assert.deepEqual(roomInteractionSignals({ ...source, status: "interrupted" }).requests, []);
  assert.deepEqual(roomInteractionSignals({ ...source, witnesses: ["1"] }).requests, [{ kind: "invitation", targetId: "1" }]);
});

test("L0 过滤静默、排除与维护席位；L1 点名和指定顺序优先，单候选开放交接仍可交给导演", () => {
  const player = turn(1, "阿澄别发言。除了晓枫以外，大家说说？");
  const select = (source: RoomTurn, used = 0) => speakerEligibility({ ...state, used }, source, source, null, seats, id => id !== "3");
  assert.deepEqual(select(player).candidates.map(seat => seat.roleId), ["2"]);
  const reply = turn(2, "回复晓枫：你觉得呢？");
  assert.equal(select(reply).manual, true);
  assert.deepEqual(fastDecision(select(reply).requested, reply, [], reply, 0),
    { kind: "speak", roleId: "1", replyToTurnId: "2", addressedTo: ["player"] });
  const order = turn(3, "晓枫先说，阿澄接着说。");
  assert.equal(select(order).requested, "1");
  assert.equal(select(order, 1).requested, "0");
  assert.deepEqual(select(order, 2).candidates, []);
  const actor = turn(4, "到你了。", "0");
  const ranked = () => rankSpeakers(["1"], ids, [actor], [], new Map());
  assert.equal(fastDecision(undefined, undefined, ranked(), actor, 1), undefined);
  actor.addressedTo = ["1"];
  assert.deepEqual(fastDecision(undefined, undefined, ranked(), actor, 1), { kind: "speak", roleId: "1" });
});

test("L2 只计共同见证、来源修订吻合的本人责任，明确交棒胜过活跃度和连发惩罚", () => {
  const history = [turn(1, "一", "0"), turn(2, "二", "1"), turn(3, "三", "1"), turn(4, "四", "1")];
  const active = speakerActivity("1", history);
  assert.deepEqual(active, { roleId: "1", activityBand: "active", lastSpokeSequence: 4, recentTurnsCount: 3, consecutiveTurns: 3 });
  assert.equal(speakerActivity("2", history).activityBand, "quiet");
  const activity = new Map([["1", active]]);
  history.push(turn(5, "晓枫，你来答。", "0"));
  const interaction: OpenInteraction = { interactionId: "one", roomId: "r", sourceTurnId: "5", sourceRevision: 1,
    createdAtSequence: 5, expiresAfterSequence: 13, initiatorId: "0", targetIds: ["1"], witnessIds: ids, kind: "handoff", status: "open" };
  const ranked = rankSpeakers(["2", "3", "1"], ids, history, [interaction, { ...interaction, sourceRevision: 2 },
    { ...interaction, witnessIds: ["1", "0"] }, { ...interaction, status: "expired" }], activity);
  assert.equal(ranked[0]?.roleId, "1");
  assert.equal(ranked[0]?.recentSpeakingShare, 3 / 5);
  assert.equal(ranked[0]?.openInteractionCount, 1);
  assert.equal(ranked[0]?.handoff, true);
  assert.deepEqual(localDecision(ranked, true), { kind: "speak", roleId: "1", replyToTurnId: "5" });
  const hidden = history.map(item => ({ ...item, witnesses: ["0", "1"] }));
  assert.deepEqual(rankSpeakers(ids, ids, hidden, [interaction], activity), rankSpeakers(ids, ids, [], [], new Map()));
});

test("同话题的公开往来可影响排序，不能抢走点名、打破沉默或通过旁白与缺席内容加权", () => {
  const prior = { ...turn(1, "“我会修那座灯塔。”", "2"), addressedTo: ["0"] };
  const other = turn(2, "“我去买船票。”", "1");
  other.segments.push({ segmentId: "npc", text: "先去看看灯塔。", otherSpeaker: "船长" });
  const latest = turn(3, "“灯塔的事有进展吗？”", "0");
  const rank = (first = prior, last = latest) => rankSpeakers(["1", "2"], ids, [first, other, last], [], new Map());
  assert.equal(rank()[0]?.roleId, "2");
  assert.equal(rank()[0]?.topicLink, "exchanged");
  assert.equal(rank()[1]?.topicLink, undefined);
  assert.equal(rank({ ...prior, addressedTo: [] })[0]?.topicLink, "spoke");
  assert.equal(localDecision(rank(), true).kind, "yield");
  assert.equal(rank(prior, { ...latest, addressedTo: ["1"] })[0]?.roleId, "1");
  for (const first of [{ ...prior, witnesses: ["0", "2"] }, { ...prior, deleted: true },
    { ...prior, segments: [{ segmentId: "n", text: prior.content, kind: "narration" as const }] }]) {
    assert.ok(rank(first).every(seat => !seat.topicLink));
  }
  assert.ok(rank(prior, turn(4, "“现在几点了？”", "0")).every(seat => !seat.topicLink));
});

test("P1-5 群聊成员重入场导致摘要隐藏时，回填全体共同见证的合法历史而非清空", () => {
  const mkTurn = (seq: number, witnesses: string[], content: string): RoomTurn => ({
    ...turn(seq, content, seq % 2 === 1 ? undefined : "A"),
    witnesses,
    before: { background: null, present: witnesses, cast: witnesses.map(id => ({ roleId: id, name: id })) },
  });
  const history = [
    ...Array.from({ length: 5 }, (_, i) => mkTurn(i + 1, ["A", "B", "C"], `共同经历${i + 1}`)),
    ...Array.from({ length: 5 }, (_, i) => mkTurn(i + 6, ["A", "B"], `私密经历${i + 6}`)),
  ];
  const currentTurn: RoomTurn = {
    ...mkTurn(11, ["A", "B", "C"], ""),
    kind: "role", speakerRoleId: "A", status: "generating",
  };
  const projected = projectRoomHistory({
    roomId: "r1", name: "测试房",
    seat: {
      roleId: "A", name: "甲", present: true, assetId: null,
      summary: "仅A和B在场时的摘要", summarizedThrough: 8, summaryWitnessIds: ["A", "B"],
    },
    turn: currentTurn, history, signal: new AbortController().signal,
    publication: { onDelta() {}, onSegment() {}, onDirective() {} } as never,
    releaseSlot() {}, async reclaimSlot() {},
  }, 20);
  // 摘要对 C 不可见时，应回填 A/B/C 共同见证的 1..5 棒，同时依然隔离 6..10 棒私密历史。
  assert.equal(projected.committed.length, 5);
  assert.ok(projected.committed.every(m => typeof m.content === "string" && m.content.includes("共同经历")));
  assert.ok(projected.committed.every(m => typeof m.content === "string" && !m.content.includes("私密经历")));
});
