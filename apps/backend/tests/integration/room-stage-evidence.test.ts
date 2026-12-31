import { scriptedProof } from "../fixtures/stage-proof.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import type { StageEvidencePolicy } from "../../src/domain/stage-evidence-scope.js";
import { MemoryInvalidationService } from "../../src/application/memory/memory-invalidation-service.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import { deferred } from "../fixtures/conversation-fixture.js";
import { api, start } from "../fixtures/fixture-http.js";

async function until(check: () => boolean, label: string) {
  for (let n = 0; n < 400; n++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(label);
}

function setup(t: TestContext, policy: StageEvidencePolicy, options: {
  gate?: ReturnType<typeof deferred<void>>; deny?: boolean; other?: boolean; trigger?: string; reply?: string;
  namesake?: boolean;
  limits?: { minimumDistinctEvents?: number; evidenceMode?: "progressive" | "event"; actorScope?: "mutual" };
} = {}) {
  const reviews: string[] = [], direct: string[] = [];
  const f = createRoomFixture({ async *stream(req) {
    let text = options.reply ?? "“我听见了。”";
    if (req.system.includes("独立复核群聊证据")) {
      const body = String(req.messages[0]!.content);
      reviews.push(body);
      if (options.gate) await options.gate.promise;
      const batch = JSON.parse(body);
      text = JSON.stringify(options.deny ? { approved: false }
        : scriptedProof(body, batch.evidence.map((x: { sequence: number }) => x.sequence)));
    } else if (req.system.includes("严格复核器")) {
      if (req.system.includes("群聊阶段")) {
        const source = JSON.parse(String(req.messages[0]!.content)).evidence;
        text = JSON.stringify(scriptedProof(String(req.messages[0]!.content), [source[0].sequence]));
      } else {
        const line = /^#(\d+) 用户：/mu.exec(String(req.messages[0]!.content));
        text = JSON.stringify(scriptedProof(String(req.messages[0]!.content), [Number(line?.[1])]));
      }
    } else if (req.system.includes("你是群聊导演")) text = "{}";
    else direct.push(JSON.stringify([req.system, req.turnContext, req.messages]));
    yield { type: "text_delta", text };
    yield { type: "completed", stopReason: "stop" };
  } });
  const { roleId, windowId, app, secondId } = f;
  const { rooms, roles } = app.services;
  const trigger = options.trigger ?? "玩家当面向角色表白";
  const configure = (id: string) => {
    roles.updateDefinition(id, { definition: { text: "旅伴", payload: { stageCardSet: {
      spec: "nowadays.stage-card-bundle/v1", name: "旅伴", defaultStageId: "first",
      stages: [
        { stageId: "first", title: "相识", order: 1, profile: "普通朋友", transitions: [{ toStageId: "main", trigger, ...options.limits }] },
        { stageId: "main", title: "相恋", order: 2, profile: "主线恋人设定" },
        { stageId: "seat", title: "同游", order: 3, profile: "同行者", transitions: [{ toStageId: "seatOnly", trigger }] },
        { stageId: "seatOnly", title: "房内结伴", order: 4, profile: "仅房内结伴" },
      ],
    } } } });
    app.conversation.setWindowStage(id, roles.getRole(id).defaultWindowId, { stageId: "seat" });
  };
  configure(roleId);
  if (options.other) configure(secondId);
  if (options.namesake) roles.updateDefinition(secondId, { displayName: "阿澄" });
  const { roomId } = rooms.create("候车室", options.other ? [roleId, secondId] : [roleId], null, policy);
  // 刻意让席位出边与主线完全不同。
  for (const id of options.other ? [roleId, secondId] : [roleId])
    app.conversation.setWindowStage(id, roles.getRole(id).defaultWindowId, { stageId: "first" });
  const roomDb = new Database(join(app.config.dataRoot, "rooms", roomId, "room.sqlite"));
  t.after(async () => { options.gate?.resolve(); roomDb.close(); await f.close(); });
  const db = <T>(run: (db: Database.Database) => T, id = roleId) =>
    app.roleAccess.withStore(id, storage => run(storage.business.db));
  const count = (table: string, id = roleId) => db(d => d.prepare("SELECT count(*) FROM " + table).pluck().get() as number, id);
  const status = () => db(d => d.prepare("SELECT status FROM main_stage_evidence_candidates ORDER BY rowid DESC LIMIT 1").pluck().get());
  const stage = () => app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId;
  const seat = () => JSON.parse(roomDb.prepare("SELECT data FROM room_scheduler_state").pluck().get() as string).seats[0].stageId;
  const line = "阿澄，我当面向你表白。";
  const say = async (text = line) => {
    const turn = rooms.submit(roomId, randomUUID(), text).turns.reverse().find(x => x.kind === "user")!;
    await until(() => rooms.view(roomId).turns.some(x => x.seq > turn.seq && x.status === "completed"), "演员应完成下一棒");
    return turn;
  };
  const drained = () => until(() => !roomDb.prepare("SELECT 1 FROM room_stage_evidence_outbox WHERE status='pending'").get(), "投递未确认");
  const message = async (content: string) => {
    app.conversation.submitMessage(roleId, windowId, { content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForQuiescent(roleId);
  };
  return { ...f, roomId, rooms, roomDb, reviews, direct, db, count, status, stage, seat, say, drained, message, line };
}

test("isolated 保留亲历与独立席位，升档不追溯，直聊新表白独立复核", async t => {
  const f = setup(t, "isolated");
  await f.say();
  f.rooms.end(f.roomId, randomUUID());
  assert.equal(f.seat(), "seatOnly");
  assert.equal(f.stage(), "first");
  assert.equal(f.count("group_turn_mirrors"), 2);
  assert.equal(f.count("experience_references"), 2);
  f.rooms.setStagePolicy(f.roomId, "allow_main_auto_apply", 1);
  f.rooms.recover();
  assert.equal(f.roomDb.prepare("SELECT count(*) FROM room_stage_evidence_outbox").pluck().get(), 0);
  assert.equal(f.count("main_stage_evidence_candidates"), 0);
  assert.equal(f.reviews.length, 0);
  await f.message("我现在当面向你表白。");
  assert.equal(f.stage(), "main");
});

for (const limits of [{ minimumDistinctEvents: 2 }, { evidenceMode: "progressive", minimumDistinctEvents: 1 }] as const) {
  test("群聊需要跨轮累计时保存专用拒绝原因，重投不重审 " + JSON.stringify(limits), async t => {
    const f = setup(t, "allow_main_auto_apply", { limits });
    await f.say();
    await f.drained();
    f.rooms.recover();
    await f.drained();
    assert.equal(f.status(), "rejected");
    assert.equal(f.db(db => db.prepare("SELECT reason FROM main_stage_evidence_candidates").pluck().get()),
      "ROOM_ACCUMULATION_UNSUPPORTED");
    assert.equal(f.count("main_stage_evidence_candidates"), 1);
    assert.equal(f.reviews.length, 0);
    assert.equal(f.stage(), "first");
  });
}

test("两人共同的单轮工作要等本人回复封存，主线只消费一次双方引文", async t => {
  const f = setup(t, "allow_main_auto_apply", { trigger: "两人共同签收画册", reply: "“我也签好了。”" });
  await f.say("阿澄，我签收了画册。");
  await f.drained();
  assert.equal(f.reviews.length, 0);
  f.rooms.end(f.roomId, randomUUID());
  await f.drained();
  assert.equal(f.reviews.length, 1);
  assert.equal(f.stage(), "main");
  assert.equal(f.count("main_stage_candidate_sources"), 2);
  assert.equal(f.count("stage_evidence_consumptions"), 1);
});

test("自动档只以主线出边提交，独立复核不见席位私有状态，首次直聊承接群聊原话", async t => {
  const f = setup(t, "allow_main_auto_apply");
  await f.say();
  await f.drained();
  assert.equal(f.stage(), "main");
  assert.equal(f.status(), "applied");
  assert.equal(f.seat(), "seatOnly");
  assert.equal(f.reviews.length, 1);
  assert.doesNotMatch(f.reviews[0]!, /seatOnly|房内结伴|privateScene|beatIntent/u);
  assert.equal(f.count("stage_evidence_consumptions"), 1);
  assert.equal(f.count("group_turn_mirrors"), 1);
  await f.message("那我们现在是什么关系？");
  assert.match(f.direct.at(-1)!, /主线恋人设定/u);
  assert.match(f.direct.at(-1)!, /群聊中亲历的玩家原话/u);
  assert.ok(f.direct.at(-1)!.includes(f.line));
  await f.message("去哪里？");
  assert.doesNotMatch(f.direct.at(-1)!, /群聊中亲历的玩家原话/u);
});

test("群内获准的关系已生效，回到主窗只能引述当前剧情时刻之前的发言", async t => {
  for (const [storyTime, place, visible] of [["第二天上午", "琴房", false], ["第二天晚上", "花店", true]] as const) {
    const f = setup(t, "allow_main_auto_apply");
    const chat = f.app.conversation;
    const { state, version } = chat.getWindowSceneState(f.roleId, f.windowId);
    chat.updateWindowSceneState(f.roleId, f.windowId, { expectedVersion: version,
      state: { ...state, timeAndScene: { ...state.timeAndScene, clockMode: "story", storyTime } } });
    await f.say("【场景：第二天下午 " + place + "】");
    f.rooms.end(f.roomId, randomUUID());
    await f.drained();
    const detail = "阿澄，我在" + place + "当面向你表白。";
    const source = await f.say(detail);
    await f.drained();
    assert.equal(f.status(), "applied");
    assert.equal(f.stage(), "main");
    assert.equal(f.db(db => db.prepare("SELECT story_time FROM experience_references WHERE source_id=?").pluck().get(source.turnId)),
      "第二天下午");
    await f.message(visible ? "要去看夜景吗？" : "今早吃过饭了？");
    const prompt = f.direct.at(-1)!;
    assert.match(prompt, /主线恋人设定/u);
    assert.equal(prompt.includes(detail), visible);
    assert.equal(prompt.includes("群聊中亲历的玩家原话"), visible);
  }
});

test("HTTP 策略校验、版本冲突、建议核对、拒绝与新证据批准，拒绝跨角色或重复审批", async t => {
  const f = setup(t, "allow_main_review");
  const base = await start(f);
  const room = "/v1/rooms/" + f.roomId + "/stage-evidence";
  const path = "/v1/roles/" + f.roleId + "/stage-candidates";
  const create = { name: "新房间", roleIds: [f.roleId] };
  assert.equal((await api(base, "POST", "/v1/rooms", { ...create, stageEvidencePolicy: "bad" })).status, 400);
  assert.equal((await api(base, "POST", "/v1/rooms", create)).body.stageEvidencePolicy, "isolated");
  assert.equal((await api(base, "POST", "/v1/rooms", { ...create, stageEvidencePolicy: "allow_main_review" })).body.stageEvidencePolicy, "allow_main_review");
  assert.equal((await api(base, "GET", room)).body.policyRevision, 1);
  for (const patch of [{ stageEvidencePolicy: "bad", expectedRevision: 1 }, { stageEvidencePolicy: "isolated" }])
    assert.equal((await api(base, "PUT", room, patch)).status, 400);
  const edit = { stageEvidencePolicy: "allow_main_review", expectedRevision: 1 };
  assert.equal((await api(base, "PUT", room, edit)).body.policyRevision, 2);
  assert.equal((await api(base, "PUT", room, edit)).status, 409);
  for (const action of ["reject","approve"]) {
    const turn = await f.say();
    await f.drained();
    assert.equal(f.stage(), "first");
    assert.equal(f.status(), "review_required");
    const result = await api(base, "GET", path);
    assert.equal(result.status, 200);
    assert.doesNotMatch(result.raw, /subtext|privateScene|definition|ledgerVersion|evidenceFingerprint/);
    const [candidate] = f.rooms.stageCandidates(f.roleId);
    assert.ok(candidate);
    assert.deepEqual(result.body.items, [candidate]);
    assert.equal(candidate.currentStageTitle, "相识");
    assert.equal(candidate.proposedStageTitle, "相恋");
    assert.equal(candidate.sources[0]!.turnId, turn.turnId);
    assert.equal(candidate.sources[0]!.summary, f.line);
    const route = path + "/" + candidate.candidateId + "/" + action;
    assert.equal((await api(base, "POST", route.replace(f.roleId, f.secondId))).status, 404);
    assert.equal((await api(base, "POST", route)).status, 200);
    assert.equal((await api(base, "POST", route)).status, 409);
    assert.deepEqual(f.rooms.stageCandidates(f.roleId), []);
    assert.equal(f.stage(), action === "approve" ? "main" : "first");
  }
  assert.equal(f.count("stage_evidence_consumptions"), 2);
});

for (const policy of ["isolated","allow_main_review"] as const) {
  test("复核在途降档至 " + policy + "，即使再升档也不静默推进", async t => {
    const gate = deferred<void>();
    const f = setup(t, "allow_main_auto_apply", { gate });
    await f.say();
    assert.equal(f.status(), "pending");
    f.rooms.setStagePolicy(f.roomId, policy, 1);
    f.rooms.setStagePolicy(f.roomId, "allow_main_auto_apply", 2);
    gate.resolve();
    await f.drained();
    assert.equal(f.stage(), "first");
    assert.equal(f.status(), policy === "isolated" ? "stale" : "review_required");
    if (policy === "allow_main_review") {
      const [c] = f.rooms.stageCandidates(f.roleId);
      assert.equal(c?.policyRevision, 3);
      f.rooms.decideStageCandidate(f.roleId, c!.candidateId, "approve");
      assert.equal(f.stage(), "main");
    }
  });
}

for (const change of ["lock","manual","reenter","revoke","correction","definition"] as const) {
  test("迟到复核不能覆盖 " + change, async t => {
    const gate = deferred<void>();
    const f = setup(t, "allow_main_auto_apply", { gate });
    await f.say();
    assert.equal(f.status(), "pending");
    if (change === "revoke") {
      f.db(db => new MemoryInvalidationService(db, f.roleId).invalidateRoom(f.roomId, 1, 1, new Date().toISOString()));
      assert.equal(f.status(), "stale");
    } else if (change === "correction") {
      f.rooms.submit(f.roomId, randomUUID(), "刚刚只是开玩笑，当我没说。");
    } else if (change === "definition") {
      f.app.services.roles.updateDefinition(f.roleId, { definition: { text: "修订后", payload: {} } });
    } else {
      f.app.conversation.setWindowStage(f.roleId, f.windowId, { stageId: change === "manual" ? "seat" : "first", stageLocked: change === "lock" });
      assert.equal(f.status(), "stale");
    }
    gate.resolve();
    await f.drained();
    assert.equal(f.status(), "stale");
    assert.notEqual(f.stage(), "main");
    if (change === "manual") assert.equal(f.stage(), "seat");
  });
}

test("角色事务已提交而房间确认丢失，恢复或重投不会再判，拒绝后不复活", async t => {
  const f = setup(t, "allow_main_review");
  await f.say();
  await f.drained();
  const [c] = f.rooms.stageCandidates(f.roleId);
  assert.ok(c);
  for (let i = 0; i < 2; i++) {
    f.roomDb.exec("UPDATE room_stage_evidence_outbox SET status='pending'");
    f.rooms.recover();
    await f.drained();
    assert.equal(f.reviews.length, 1);
    assert.equal(f.count("main_stage_candidate_sources"), 1);
    assert.equal(f.count("stage_evidence_consumptions"), 1);
    if (!i) f.rooms.decideStageCandidate(f.roleId, c.candidateId, "reject");
  }
  assert.equal(f.status(), "rejected");
});

test("复核在途停用角色，恢复后只续投未决来源，原回包无权提交", async t => {
  const gate = deferred<void>();
  const f = setup(t, "allow_main_auto_apply", { gate });
  await f.say();
  await until(() => f.reviews.length === 1, "应已开始复核");
  const activity = f.app.services.activity;
  activity.requestStop(f.roleId);
  gate.resolve();
  await until(() => activity.view(f.roleId).state === "stopped", "待复核退出再确认停止");
  assert.equal(f.status(), "pending");
  assert.equal(f.stage(), "first");
  assert.equal(f.count("stage_evidence_consumptions"), 0);
  f.rooms.setStagePolicy(f.roomId, "allow_main_review", 1);
  activity.resume(f.roleId);
  await f.drained();
  assert.equal(f.status(), "review_required");
  assert.equal(f.count("main_stage_evidence_candidates"), 1);
  assert.equal(f.count("stage_evidence_consumptions"), 1);
});

for (const accept of [true, false]) {
  test("双向条件等待直接答复封存，并核对角色是否明确接受 " + accept, async t => {
    const f = setup(t, "allow_main_auto_apply", {
      trigger: "玩家当面向角色表白，角色明确接受", reply: accept ? "“我愿意。”" : "“我听见了。”",
    });
    await f.say();
    await f.drained();
    assert.equal(f.stage(), "first");
    assert.equal(f.reviews.length, 0);
    f.rooms.end(f.roomId, randomUUID());
    await f.drained();
    assert.equal(f.stage(), accept ? "main" : "first");
    assert.equal(f.count("main_stage_candidate_sources"), accept ? 2 : 0);
    assert.equal(f.reviews.length, accept ? 1 : 0);
  });
}

for (const change of ["delete","revision"] as const) {
  test("原棒撤回或重生成补偿立即使未提交建议失效 " + change, async t => {
    const f = setup(t, "allow_main_review");
    const turn = await f.say();
    await f.drained();
    const [candidate] = f.rooms.stageCandidates(f.roleId);
    assert.ok(candidate);
    // 正常房间只允许修改未封存的末棒。这里模拟跨库撤回或换版到达角色镜像的真实写入。
    f.db(db => db.prepare(change === "delete" ? "DELETE FROM group_turn_mirrors WHERE turnId=?" :
      "UPDATE group_turn_mirrors SET revision=revision+1 WHERE turnId=?").run(turn.turnId));
    assert.equal(f.status(), "stale");
    assert.throws(() => f.rooms.decideStageCandidate(f.roleId, candidate.candidateId, "approve"), { code: "STAGE_CANDIDATE_STALE" });
    assert.equal(f.stage(), "first");
  });
}

test("未见证者不接收镜像，公开场合不能满足独处，席位和经历照常运作", async t => {
  const f = setup(t, "allow_main_auto_apply", { other: true, trigger: "玩家和角色独处时当面表白" });
  await f.say();
  await f.drained();
  assert.equal(f.reviews.length, 0);
  assert.equal(f.count("group_turn_mirrors", f.secondId), 1);
  f.rooms.presence(f.roomId, randomUUID(), f.secondId, false);
  const turn = await f.say();
  await f.drained();
  assert.equal(f.stage(), "main");
  assert.equal(f.count("main_stage_evidence_candidates", f.secondId), 0);
  assert.ok(!f.db(db => db.prepare("SELECT 1 FROM group_turn_mirrors WHERE turnId=?").get(turn.turnId), f.secondId));
});

test("自动档仍须主线独立通过，席位复核通过和玩家转述不足以授权", async t => {
  const f = setup(t, "allow_main_auto_apply", { deny: true });
  await f.say("阿澄，我听说他向你表白了。");
  await f.drained();
  assert.equal(f.reviews.length, 0);
  await f.say();
  await f.drained();
  assert.equal(f.reviews.length, 1);
  assert.equal(f.status(), "rejected");
  assert.equal(f.stage(), "first");
});

test("同名点名不能猜测实际对象，两位见证者都保留经历", async t => {
  const f = setup(t, "allow_main_auto_apply", { other: true, namesake: true });
  const turn = await f.say();
  await f.drained();
  assert.equal(f.reviews.length, 0);
  for (const id of [f.roleId, f.secondId]) {
    assert.equal(f.count("main_stage_evidence_candidates", id), 0);
    assert.ok(f.db(db => db.prepare("SELECT 1 FROM group_turn_mirrors WHERE turnId=?").get(turn.turnId), id));
  }
});

test("锁定期间不创建主线投递，解锁后仅受理新证据", async t => {
  const f = setup(t, "allow_main_auto_apply");
  const lock = (stageLocked: boolean) => f.app.conversation.setWindowStage(f.roleId, f.windowId, { stageId: "first", stageLocked });
  lock(true);
  await f.say();
  assert.equal(f.seat(), "seatOnly");
  assert.equal(f.count("group_turn_mirrors"), 1);
  assert.equal(f.roomDb.prepare("SELECT count(*) FROM room_stage_evidence_outbox").pluck().get(), 0);
  lock(false);
  f.rooms.recover();
  assert.equal(f.reviews.length, 0);
  await f.say();
  await f.drained();
  assert.equal(f.stage(), "main");
});

test("实际重演、撤回未封存答复，两个修订都不能补足双向证据", async t => {
  const f = setup(t, "allow_main_review", { trigger: "玩家向角色表白，角色接受", reply: "“我愿意。”" });
  await f.say();
  const reply = f.rooms.view(f.roomId).turns.at(-1)!;
  assert.equal(reply.kind, "role");
  f.rooms.revise(f.roomId, randomUUID(), reply.turnId, 1, "regenerate");
  await until(() => f.rooms.view(f.roomId).turns.some(x =>
    x.turnId === reply.turnId && x.revision === 2 && x.status === "completed"), "重演应完成");
  f.rooms.revise(f.roomId, randomUUID(), reply.turnId, 2, "retract");
  f.rooms.end(f.roomId, randomUUID());
  await f.drained();
  assert.equal(f.count("main_stage_evidence_candidates"), 0);
  assert.equal(f.reviews.length, 0);
  assert.equal(f.stage(), "first");
});

test("双方表白允许自然措辞和附带问句，审核保留呼语与双方原话", async t => {
  const f = setup(t, "allow_main_review", { trigger: "双方表白，确定恋爱关系。", reply: "“我也喜欢你。我愿意。”" });
  const text = "阿澄，我喜欢你，愿意和我交往吗？";
  await f.say(text);
  f.rooms.end(f.roomId, randomUUID());
  await f.drained();
  const [c] = f.rooms.stageCandidates(f.roleId);
  assert.deepEqual(c?.sources.map(s => s.summary), [text, "“我也喜欢你。我愿意。”"]);
  assert.equal(f.stage(), "first");
});
