import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { BUSINESS_V79_SQL, BUSINESS_V81_TABLES_SQL, EXTRACTION_STRATEGY_COLUMN } from "../../src/storage/core/schema-business-base.js";
import { BUSINESS_SCHEMA_V75_SQL, openBusinessDatabase } from "../../src/storage/core/schema-business-migrations-v2.js";
import { MOBILE_MESSAGE_SCHEMA } from "../../src/storage/core/schema-mobile.js";
import { MOBILE_SYNC_SCHEMA } from "../../src/storage/core/schema-mobile-sync.js";
import { MOBILE_MEDIA_SCHEMA, MOBILE_MEDIA_TRIGGERS } from "../../src/storage/core/schema-mobile-media.js";
import { BUSINESS_V80_SQL } from "../../src/storage/core/schema-mobile-cognition.js";
import { interactionMessage, teaEvidence } from "../fixtures/interaction-evidence.js";
import { createFixture, withStorage, setFaceToFace } from "../fixtures/conversation-fixture.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { LearnedPreferenceService } from "../../src/application/memory/learned-preference-service.js";
import { LifeProjectService } from "../../src/application/memory/life-project-service.js";
import { RelationshipEvolutionService } from "../../src/application/memory/relationship-evolution-service.js";
import { relationshipGuidance } from "../../src/application/memory/relationship-projection.js";
import { MemoryInvalidationService } from "../../src/application/memory/memory-invalidation-service.js";
import { CharacterThreadService } from "../../src/application/memory/character-thread-service.js";
import { ThreadFeedbackService } from "../../src/application/memory/thread-feedback-service.js";
import { ThreadObservationStore } from "../../src/storage/memory/thread-observation-store.js";
import { CharacterThreadStore } from "../../src/storage/memory/character-thread-store.js";
import { ReflectionOpportunityStore } from "../../src/storage/conversation/reflection-opportunity-store.js";
import { WorldbookActivationStore } from "../../src/storage/role/worldbook-activation-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { AutonomyRecordStore } from "../../src/storage/conversation/autonomy-record-store.js";
import { registerWebReadingEvidence, sha256, upsertEvidence } from "../../src/storage/memory/evidence.js";
import { buildReflectionProjection } from "../../src/application/conversation/autonomy-reflection.js";
import { rerankMemories } from "../../src/application/memory/memory-salience-reranker.js";

const now = "2026-11-04T02:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(now) + minutes * 60_000).toISOString();
function setup(t: TestContext) {
  const business = new RoleStore(":memory:");
  t.after(() => business.close());
  const roleId = randomUUID();
  const { window: { windowId } } = business.createRoleRecord({ roleId, displayName: "阿澄", definitionText: "爱好：版画、木雕、书法、园艺", definitionPayload: {}, initialState: {} });
  const db = business.db;
  function execution() {
    const { executionId } = business.createExecution({ roleId, windowId, triggerType: "autonomous" });
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    return executionId;
  }
  function pair(user: string, reply: string, time: string, target = windowId) {
    const { executionId: id } = business.createExecution({ roleId, windowId: target, triggerType: "user_message" });
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(id);
    const first = interactionMessage(business, roleId, target, user, time);
    db.prepare(`UPDATE messages SET processed_by_execution_id=? WHERE message_id=(SELECT source_id FROM evidence_records WHERE evidence_id=?)`).run(id, first);
    const m = new ConversationStore(db, roleId).appendProactiveMessage({ windowId: target, content: reply, executionId: id, now: time });
    const second = db.prepare("SELECT evidence_id FROM evidence_records WHERE source_id=?").pluck().get(m.messageId) as string;
    return [first, second];
  }
  return { business, db, roleId, windowId, execution, pair, audience: directAudience(roleId, windowId, "scene") };
}

test("V81 独立旧库无损升至 V82，保留选择、单次提取索引、偏好及原始修订，两次打开一致", t => {
  const folder = mkdtempDisposableSync(join(tmpdir(), "nowadays-v82-"));
  t.after(() => folder.remove());
  const file = join(folder.path, "business.sqlite");
  const old = new Database(file);
  old.exec(BUSINESS_SCHEMA_V75_SQL + MOBILE_MESSAGE_SCHEMA + MOBILE_SYNC_SCHEMA + MOBILE_MEDIA_SCHEMA + MOBILE_MEDIA_TRIGGERS +
    BUSINESS_V79_SQL + BUSINESS_V80_SQL + "ALTER TABLE scene_extraction_jobs ADD COLUMN strategy " + EXTRACTION_STRATEGY_COLUMN + ";" + BUSINESS_V81_TABLES_SQL);
  old.exec(`INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
    VALUES ('r','原名','保留','{}',2,'{}',4,'old','old');
    INSERT INTO windows(window_id,role_id,kind,source,created_at,updated_at) VALUES('w','r','main','nowadays','old','old');
    INSERT INTO executions(execution_id,role_id,window_id,trigger_type,status,created_at,updated_at)
      VALUES('x','r','w','user_message','completed','old','old');
    INSERT INTO messages(message_id,window_id,sender,content,source_platform,status,sequence,execution_id,created_at,updated_at)
      VALUES('m','w','assistant','一起去车站吗？','nowadays','completed',1,'x','old','old');
    INSERT INTO story_player_choices VALUES('choice','r','w','m',1,'一起去车站吗？','open',NULL,NULL,'old');
    INSERT INTO scene_extraction_jobs(message_id,execution_id,role_id,window_id,sequence,dialogue_mode,binding_key,
      source_key,reply_key,stage_entry_id,definition_revision,preset_version,version,expected_version,reset_scene,
      protect_place,created_at,updated_at,strategy) VALUES('m','x','r','w',1,'story',lower(hex(zeroblob(16))),
      lower(hex(zeroblob(32))),lower(hex(zeroblob(32))),'initial',2,1,1,1,0,0,'old','old','assisted_once');
    INSERT INTO learned_preferences VALUES('p','r','player','饮品:咖啡','喜欢咖啡','direct',0.8,'locked',5,'old','old');
    INSERT INTO character_threads(thread_id,role_id,kind,scope_key,subject_ids_json,description,status,salience,occurred_at,revision,created_at,updated_at)
      VALUES ('t','r','promise','direct','["player"]','带着谱子','active',0.8,'old',7,'old','old');
    PRAGMA user_version=81;`);
  old.close();
  for (let i = 0; i < 2; i++) {
    const { db, schemaVersion } = openBusinessDatabase(file, { create: false });
    try {
      assert.equal(schemaVersion, 84);
      assert.deepEqual(db.pragma("foreign_key_check"), []);
      assert.deepEqual(db.prepare("SELECT description,revision,time_domain FROM character_threads").get(),
        { description: "带着谱子", revision: 7, time_domain: "real_utc" });
      assert.deepEqual(db.prepare("SELECT revision,status,value_key FROM learned_preference_versions").all(),
        [{ revision: 5, status: "locked", value_key: "prefer" }]);
      assert.deepEqual(db.prepare("SELECT question,status FROM story_player_choices WHERE choice_id='choice'").get(),
        { question: "一起去车站吗？", status: "open" });
      assert.deepEqual(db.prepare("SELECT strategy,status FROM scene_extraction_jobs WHERE message_id='m'").get(),
        { strategy: "assisted_once", status: "pending" });
      assert.equal(db.prepare("SELECT count(*) FROM sqlite_master WHERE name IN ('story_player_choices','idx_scene_once_open','idx_story_choices_window','idx_reflection_evening')").pluck().get(), 4);
      assert.equal(db.prepare("SELECT dflt_value FROM pragma_table_info('scene_extraction_jobs') WHERE name='strategy'").pluck().get(), "'deferred'");
    } finally { db.close(); }
  }
});

test("角色卡最多播种三项，独处选择一项，时间不会凭空生成读过或产出的步骤", t => {
  const { db, roleId } = setup(t);
  const projects = new LifeProjectService(db, roleId);
  projects.fromCard(now); projects.fromCard(at(30));
  assert.equal(db.prepare("SELECT count(*) FROM life_projects").pluck().get(), 3);
  assert.match(projects.project(at(60 * 24 * 90))!, /未证实行动/);
  assert.equal(projects.project(now, "晚餐吃什么"), undefined);
  assert.match(projects.project(now, "木雕准备怎么做")!, /木雕/);
  assert.equal(db.prepare("SELECT count(*) FROM life_project_steps").pluck().get(), 0);
});

test("回顾双版本都只采用当天共同见证、同修订封存原话，每房两项、总共四项，撤回立即失效", t => {
  const { db, roleId } = setup(t);
  function mirror(room: string, seq: number, playerWitnessed: boolean, status = "completed") {
    const sourceId = randomUUID(), content = room + "原话" + seq, occurredAt = at(seq);
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)").run(sourceId, room, "茶馆", 1, seq, "other", "同伴", content, occurredAt);
    upsertEvidence(db, {
      roleId, sourceKind: "group_turn", sourceId, windowId: null, taskId: null, executionId: null,
      sourceStatus: status, occurredAt, localDate: "2026-11-04", room: {
        actorId: "other", witnessIds: [roleId, "other"],
        playerWitnessed, recipientIds: [], revision: 1
      }
    }, occurredAt);
    return sourceId;
  }
  for (let i = 0; i < 4; i++) mirror("甲", i, true);
  mirror("乙", 4, true); const key = mirror("丙", 5, true);
  mirror("私密", 6, false); mirror("中断", 7, true, "interrupted");
  const project = () => buildReflectionProjection(db, { roleId, roleName: "阿澄", timeZone: "UTC", nowIso: at(20) });
  for (const text of [project().full, project().compact]) {
    assert.match(text, /丙原话5/);
    assert.equal(text.match(/[甲乙丙]原话/gu)?.length, 4);
    assert.doesNotMatch(text, /私密原话|中断原话|甲原话[01]/);
  }
  db.prepare("UPDATE group_turn_mirrors SET revision=2 WHERE turnId=?").run(key);
  assert.doesNotMatch(project().full, /丙原话/);
});

test("共同仪式需两个独立本地日，旧版不随新版本撤销而复活", t => {
  const { db, roleId, pair, audience } = setup(t);
  const service = new RelationshipEvolutionService(db, roleId);
  const a = pair("晚安", "晚安。", now), b = pair("晚安", "晚安，明天见。", at(1440));
  assert.equal(service.propose(audience, "shared_ritual", "晚安", [a[1]!, b[1]!], now), undefined);
  assert.equal(service.propose(audience, "shared_ritual", "晚安", a, now)?.status, "candidate");
  assert.equal(service.propose(audience, "shared_ritual", "晚安", b, at(1440))?.status, "active");
  const hints = (story?: string) => relationshipGuidance(db, roleId, { ...audience, ...(story !== undefined && { storyTime: story }) }, "以前", at(1500));
  assert.equal(hints().length, 1);
  assert.equal(hints("").length, 0);
  const invalid = new MemoryInvalidationService(db, roleId);
  invalid.revoke(b[0]!, "withdrawn", at(1450));
  assert.deepEqual(hints(), []);
  invalid.drain(at(1451));
  assert.deepEqual(db.prepare("SELECT status FROM relationship_episode_versions ORDER BY revision").pluck().all(), ["superseded", "revoked"]);
});

test("明确改口立即下线，重新积累三条独立证据；旧原件迟到或撤回不伤新版本", t => {
  const { roleId, business, windowId, db } = setup(t);
  const p = teaEvidence(business, roleId, windowId);
  const service = new LearnedPreferenceService(db, roleId);
  const first = service.propose(p, now)!;
  for (let i = 0; i < 3; i++) {
    const time = at(1440 * (i + 1));
    const source = interactionMessage(business, roleId, windowId, "我不再喜欢红茶。", time);
    const changed = service.propose({ ...p, description: "不喜欢红茶", sourceEvidenceIds: [source] }, time)!;
    assert.equal(changed.preferenceId, first.preferenceId);
    assert.equal(changed.sourceEvidenceIds.length, i + 1);
    assert.equal(service.list().length, Number(i === 2));
  }
  assert.equal(service.propose(p, at(5000))?.description, "不喜欢红茶");
  const invalid = new MemoryInvalidationService(db, roleId);
  invalid.revoke(p.sourceEvidenceIds[0]!, "withdrawn", at(5001)); invalid.drain(at(5001));
  assert.equal(service.list()[0]?.description, "不喜欢红茶");
  assert.equal(db.prepare("SELECT count(*) FROM learned_preference_versions WHERE effective_to IS NULL").pluck().get(), 1);
});

test("真实发送后在冷却期内仍可结算回应，窗口外沉默不算忽略，旧观察不能二次结算", t => {
  const { db, roleId, business, windowId, execution, pair } = setup(t);
  const threads = new CharacterThreadService(db, roleId);
  const store = new CharacterThreadStore(db, roleId);
  const feedback = new ThreadFeedbackService(db, roleId);
  const observations = new ThreadObservationStore(db, roleId);
  const raise = (text: string) => {
    const id = interactionMessage(business, roleId, windowId, text, now);
    const thread = threads.propose({ kind: "concern", subjectIds: ["player"], description: text, sourceEvidenceIds: [id], salience: 1 }, now)!;
    const sent = new ConversationStore(db, roleId).appendProactiveMessage({ windowId, executionId: execution(), content: text + "好些了吗？", now: at(1) });
    const raised = threads.shared(thread, at(1));
    feedback.delivered(raised, sent.messageId, windowId, at(1));
    return observations.pending()[0]!;
  };
  const first = raise("头疼");
  assert.equal(feedback.settleDeliveryFeedback(first, "engaged", at(5)), false);
  const reply = interactionMessage(business, roleId, windowId, "头疼好些了", at(4));
  db.prepare("UPDATE messages SET processed_by_execution_id=? WHERE message_id=(SELECT source_id FROM evidence_records WHERE evidence_id=?)")
    .run(execution(), reply);
  assert.ok(feedback.settleDeliveryFeedback(first, "engaged", at(5), [reply]));
  assert.ok(!feedback.settleDeliveryFeedback(first, "unanswered", at(200)));
  const second = raise("胃疼");
  const late = [...pair("周末要出去走走", "好呀", at(130)), ...pair("晚上去听音乐会", "听起来不错", at(131))];
  assert.ok(observations.responses(second, at(150)).every(r => !late.includes(r.id)));
  assert.equal(feedback.settleDeliveryFeedback(second, "unanswered", at(150), [late[0]!, late[2]!]), false);
  feedback.reconcile(at(150));
  assert.equal(store.get(second.threadId)?.ignoredCount, 0);
  assert.equal(db.prepare("SELECT status FROM thread_delivery_observations WHERE observation_id=?").pluck().get(second.id), "unobserved");
  const third = raise("感冒");
  for (const [i, text] of ["我们听首歌", "再聊聊故事"].entries()) {
    const id = interactionMessage(business, roleId, windowId, text, at(5 + i));
    db.prepare("UPDATE messages SET processed_by_execution_id=? WHERE message_id=(SELECT source_id FROM evidence_records WHERE evidence_id=?)")
      .run(execution(), id);
  }
  feedback.reconcile(at(15)); assert.equal(observations.pending().length, 1);
  feedback.reconcile(at(150)); assert.equal(store.get(third.threadId)?.ignoredCount, 1);
  const again = threads.shared(store.get(third.threadId)!, at(760));
  const sent = new ConversationStore(db, roleId).appendProactiveMessage({ windowId, executionId: execution(), content: "感冒好些了吗？", now: at(760) });
  feedback.delivered(again, sent.messageId, windowId, at(760));
  for (const [i, text] of ["散步去吧", "下雨了"].entries()) {
    const id = interactionMessage(business, roleId, windowId, text, at(770 + i));
    db.prepare("UPDATE messages SET processed_by_execution_id=? WHERE message_id=(SELECT source_id FROM evidence_records WHERE evidence_id=?)").run(execution(), id);
  }
  feedback.reconcile(at(910));
  assert.equal(store.get(third.threadId)?.status, "cooled_off");
});

test("显著度只重排已召回的同类条目，匹配的约定优于近邻，零重合无加成", t => {
  const { db, roleId } = setup(t);
  const items = ["普通咖啡", "约好带咖啡", "更正：头疼"].map((body, i) => ({ id: String(i), body, title: "", type: "event", rrfScore: 1 - i * 0.01 }));
  assert.deepEqual(rerankMemories(db, roleId, items, "咖啡", 3).map(r => r.id), ["1", "0", "2"]);
});

test("同一逻辑独处的多个工具轮与重启只计一次，不借直聊的 sticky", t => {
  const { db, roleId, execution } = setup(t);
  const store = (logicalTurnId: string) => new WorldbookActivationStore(db, roleId, { kind: "autonomy", id: "solo", logicalTurnId }, 1);
  const one = execution();
  const state = { lastMatchedTurn: 1, lastInjectedTurn: 1, stickyUntilTurn: 3, cooldownUntilTurn: 4, delayUntilTurn: null, activatedCount: 1 };
  store("a").commit(one, new Map([["k", state]]), now);
  store("a").commit(execution(), new Map([["k", { ...state, activatedCount: 2 }]]), at(1));
  const next = store("b").prepare(execution());
  assert.equal(next.turn, 2); assert.equal(next.states.get("k")?.activatedCount, 1);
  assert.equal(new WorldbookActivationStore(db, roleId, { kind: "direct", id: "solo" }, 1).prepare(one).states.size, 0);
});

test("失败重试不越晚间窗口，忙碌不耗次数，记忆后重试按 5/20/60 分钟退避", t => {
  const { db, roleId } = setup(t);
  const store = new ReflectionOpportunityStore(db, roleId);
  const plan = (kind: "evening" | "post_memory") => {
    const id = "reflection:" + kind;
    assert.ok(store.plan({
      roleId, opportunityId: id, idempotencyKey: id, kind, localDate: now.slice(0, 10),
      eligibleAt: now, sourceRevision: 1, ...(kind === "evening" && { expiresAt: at(20) })
    }, now));
    return id;
  };
  const eve = plan("evening");
  assert.ok(store.claim(eve, now)); store.finish(eve, now, true, "MODEL_FAILED");
  assert.equal(store.retry(eve)?.retryAt, at(5));
  assert.ok(store.claim(eve, at(5), "w2")); store.finish("w2", at(5), true, "MODEL_FAILED");
  assert.equal(store.retry(eve), undefined);
  const post = plan("post_memory");
  assert.ok(store.claim(post, now)); store.finish(post, now, true, "MODEL_MAINTENANCE");
  assert.equal(store.retry(post)?.attempts, 0);
  for (const [i, from, to] of [[1, 1, 6], [2, 6, 26], [3, 26, 86]] as const) {
    assert.ok(store.claim(post, at(from), "wake" + i));
    store.finish("wake" + i, at(from), true, "MODEL_FAILED");
    assert.equal(store.retry(post)?.retryAt, at(to));
  }
});

test("正式分享在创建、复查、午夜静默与渠道变化时执行同一门禁", async t => {
  let clock = now;
  const f = createFixture([], { now: () => new Date(clock), timeZone: "Asia/Shanghai" });
  t.after(() => f.close());
  const { app, roleId, windowId } = f, service = app.services.autonomy;
  const executionId = withStorage(f, ({ business }) => {
    const x = business.createExecution({ roleId, windowId, triggerType: "autonomous" });
    business.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(x.executionId);
    return x.executionId;
  });
  setFaceToFace(f);
  let busy = true;
  service.setShareTypingProbe(() => busy);
  const input = { executionId, content: "*递给你一张纸* 有空看看。" };
  assert.equal(service.shareMessage(roleId, input).status, "scheduled");
  clock = "2026-11-04T16:05:00.000Z"; busy = false;
  assert.equal(service.shareMessage(roleId, { executionId, content: "喝水吗？" }).status, "cancelled");
  service.flushShares(roleId);
  withStorage(f, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT count(*) FROM proactive_share_candidates WHERE status='pending'").pluck().get(), 1);
    assert.equal(db.prepare("SELECT defer_until FROM proactive_share_candidates WHERE status='pending'").pluck().get(), "2026-11-04T23:00:00.000Z");
    db.prepare("UPDATE window_scene_states SET state_json=json_set(state_json,'$.contactPresence','apart') WHERE window_id=?").run(windowId);
  });
  clock = "2026-11-05T02:00:00.000Z";
  service.flushShares(roleId);
  assert.equal(service.shareMessage(roleId, input).status, "cancelled");
  assert.equal(app.services.messages.list(roleId, windowId, 0, 50).items.length, 0);
});

test("跨日招呼只在有关时回看，隔天同刻谈到个人口味的改口立即生效", async t => {
  let clock = now;
  const prompts: string[] = [];
  const f = createFixture(["早安，楼下雾大。", "早安，窗子亮堂多了。", "嗯，那我自己泡。", "是有这么回事。"].map(text => request => {
    prompts.push(request.turnContext ?? "");
    return [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];
  }), { now: () => new Date(clock), timeZone: "Asia/Shanghai", autonomyReflection: { idleBaseMs: 7 * 86_400_000 } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  withStorage(f, ({ business }) => {
    const prefs = new LearnedPreferenceService(business.db, roleId);
    assert.equal(prefs.propose(teaEvidence(business, roleId, windowId), now)?.status, "active");
  });
  for (const [i, content] of ["早安，刚拉开窗帘。", "早安，太阳总算出来了。", "我现在不喜欢红茶了。", "我们之间有过什么默契？"].entries()) {
    clock = at(1440 * i);
    app.conversation.submitMessage(roleId, windowId, { content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID() });
    await app.conversation.waitForQuiescent(roleId);
  }
  assert.equal(prompts.length, 4);
  assert.doesNotMatch(prompts[1]!, /几次对话中都提过/);
  assert.doesNotMatch(prompts[2]!, /沿用熟悉的问候|几次对话中都提过|见面时偏爱红茶/);
  assert.match(prompts[3]!, /几次对话中都提过“早安”/);
  withStorage(f, ({ business: { db } }) => {
    assert.deepEqual(new LearnedPreferenceService(db, roleId).list(), []);
    assert.equal(db.prepare("SELECT status FROM learned_preferences").pluck().get(), "candidate");
    assert.equal(db.prepare("SELECT count(*) FROM learned_preference_sources").pluck().get(), 1);
  });
});

test("群聊共同仪式受当时见证、同一房间和撤回限制，不能跨到单聊", t => {
  const { db, roleId, audience } = setup(t);
  const roomId = randomUUID();
  const service = new RelationshipEvolutionService(db, roleId);
  const a = {
    actorId: roleId, presentIds: [roleId, "player"], recipientIds: [],
    scope: { kind: "room" as const, roomId, revision: 1 }
  };
  const hint = () => relationshipGuidance(db, roleId, a, "晚安", at(5000));
  for (let i = 0; i < 6; i++) {
    const time = at(Math.floor(i / 2) * 1440 + i), sourceId = randomUUID(), actorId = i % 2 ? roleId : "player";
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)")
      .run(sourceId, roomId, "茶馆", 1, i + 1, i % 2 ? roleId : null, "说话者", "晚安", time);
    upsertEvidence(db, {
      roleId, sourceKind: "group_turn", sourceId, windowId: null, taskId: null, executionId: null,
      sourceStatus: "completed", occurredAt: time, localDate: time.slice(0, 10), room: {
        actorId, witnessIds: [roleId],
        playerWitnessed: i !== 1, recipientIds: [], revision: 1
      }
    }, time);
    service.captureRoom(roomId, sourceId, time);
    if (i < 5) assert.equal(hint().length, 0);
  }
  assert.equal(hint().length, 1);
  assert.deepEqual(relationshipGuidance(db, roleId, audience, "晚安", at(5000)), []);
  assert.deepEqual(relationshipGuidance(db, roleId, { ...a, presentIds: [roleId, "player", "visitor"] }, "晚安", at(5000)), []);
  db.prepare("DELETE FROM group_turn_mirrors WHERE roomId=? AND seq=6").run(roomId);
  new MemoryInvalidationService(db, roleId).drain(at(5000));
  assert.deepEqual(hint(), []);
});

test("每次重试使用独立唤醒，已经投递后收尾失败不能再领下一次", t => {
  const { business, db, roleId, windowId } = setup(t);
  const solo = business.createWindow({ roleId, kind: "custom", source: "nowadays-autonomy" });
  const store = new AutonomyStore(db, roleId, "UTC");
  const opportunities = new ReflectionOpportunityStore(db, roleId);
  const wakeId = "reflection:memory:example:1";
  opportunities.mark("batch-1", now, true, []);
  assert.ok(opportunities.plan({
    opportunityId: wakeId, roleId, kind: "post_memory", localDate: now.slice(0, 10),
    eligibleAt: now, sourceRevision: 1, idempotencyKey: wakeId
  }, now));
  const claim = (time: string) => store.beginDueWake({ windowId: solo.windowId, now: time, coplay: { wakeId, intent: "回想一下" } });
  const first = claim(now)!;
  db.prepare("UPDATE executions SET status='failed' WHERE execution_id=?").run(first.execution.executionId);
  store.completeWake({ wakeId: first.wake.wakeId, errorCode: "MODEL_FAILED", now: at(1) });
  assert.equal(claim(at(2)), null);
  const second = claim(at(6))!;
  assert.notEqual(first.wake.wakeId, second.wake.wakeId);
  assert.equal(second.wake.reflectionOpportunityId, wakeId);
  const executionId = second.execution.executionId;
  const message = new ConversationStore(db, roleId).appendProactiveMessage({
    windowId, executionId, source: "autonomy_share", content: "明天见。", now: at(7)
  });
  store.linkShare(second.activity.activityId, message.messageId, at(7));
  db.prepare("UPDATE executions SET status='failed' WHERE execution_id=?").run(executionId);
  store.completeWake({ wakeId: second.wake.wakeId, errorCode: "FINISH_FAILED", now: at(8) });
  assert.equal(opportunities.retry(wakeId), undefined);
  assert.equal(claim(at(90)), null);
  assert.equal(db.prepare("SELECT status FROM reflection_opportunities WHERE opportunity_id=?").pluck().get(wakeId), "completed");
  assert.equal(db.prepare("SELECT count(*) FROM messages WHERE content='明天见。'").pluck().get(), 1);
});

test("拒绝和重提通过真实原件结算，承诺不进入未回应观察", t => {
  const { business, db, roleId, windowId, execution, pair } = setup(t);
  const threads = new CharacterThreadService(db, roleId);
  const observations = new ThreadObservationStore(db, roleId);
  const feedback = new ThreadFeedbackService(db, roleId);
  const source = interactionMessage(business, roleId, windowId, "我今天头痛。", now);
  const t1 = threads.propose({ kind: "concern", description: "头疼", subjectIds: ["player"], salience: 1, sourceEvidenceIds: [source] }, now)!;
  const t2 = threads.propose({
    kind: "promise", description: "合唱谱", subjectIds: [roleId], salience: 1,
    sourceEvidenceIds: [interactionMessage(business, roleId, windowId, "我们约好带合唱谱", now)]
  }, now)!;
  const sent = new ConversationStore(db, roleId).appendProactiveMessage({ windowId, executionId: execution(), content: "头还疼吗？", now: at(1) });
  feedback.delivered(threads.shared(t1, at(1)), sent.messageId, windowId, at(1));
  feedback.delivered(threads.shared(t2, at(1)), sent.messageId, windowId, at(1));
  assert.equal(observations.pending().length, 1);
  pair("别再问头疼了", "好。", at(5));
  feedback.reconcile(at(5));
  const store = new CharacterThreadStore(db, roleId);
  assert.equal(store.get(t1.threadId)?.status, "cooled_off");
  assert.equal(store.get(t2.threadId)?.status, "active");
  assert.equal(db.prepare("SELECT status FROM thread_delivery_observations").pluck().get(), "declined");
  const [id] = pair("我想聊聊头疼的事", "我听着。", at(8));
  const round = db.prepare("SELECT processed_by_execution_id FROM messages WHERE message_id=(SELECT source_id FROM evidence_records WHERE evidence_id=?)")
    .pluck().get(id) as string;
  feedback.resume(windowId, round, at(8));
  assert.equal(store.get(t1.threadId)?.status, "active");
  assert.equal(store.get(t1.threadId)?.ignoredCount, 0);
});

test("长消息中无关寒暄问句不误杀关系节奏沉淀，但条件假设句仍被拦截", t => {
  const { db, roleId, pair, audience } = setup(t);
  const service = new RelationshipEvolutionService(db, roleId);
  const d1 = pair("刚回来冷不冷？今晚先安静缓一缓，别急着问我。", "桌上有温水。你先安静缓一缓，我等你歇好。", now);
  const d2 = pair("外头还在下雨吗？回来后还是想先安静缓一缓。", "没关系，先安静缓一缓再慢慢聊。", at(1440));
  assert.equal(service.propose(audience, "communication_pattern", "先安静缓一缓", d1, now)?.status, "candidate");
  assert.equal(service.propose(audience, "communication_pattern", "先安静缓一缓", d2, at(1440))?.status, "active");
  assert.equal(relationshipGuidance(db, roleId, audience, "以前", at(1500)).length, 1);
  // 条件句仍须拦截
  const hyp = pair("如果哪天累了就先安静缓一缓吧。", "假如那样的话我也陪你缓一缓。", at(2880));
  assert.equal(service.propose(audience, "communication_pattern", "条件假定", hyp, at(2880)), undefined);
});

test("要是、除非等条件不能确认仪式，无关否定不影响本句晚安", t => {
  const { db, roleId, pair, audience } = setup(t);
  const service = new RelationshipEvolutionService(db, roleId);
  for (const text of ["要是你说晚安", "说晚安的话", "除非互道晚安", "倘若互道晚安", "万一他说晚安", "不再说晚安", "不要再说。晚安。"]) {
    assert.equal(service.propose(audience, "shared_ritual", "晚安", pair(text, "晚安。", now), now), undefined, text);
  }
  assert.equal(service.propose(audience, "shared_ritual", "晚安", pair("不要辣吗？晚安。", "晚安。", now), now)?.status, "candidate");
});

test("现实直聊跨窗口逐条复核共同仪式，剧情窗口不能继承", t => {
  const { business, db, roleId, pair, audience } = setup(t);
  const other = business.createWindow({ roleId, kind: "custom", source: "nowadays" }).windowId;
  const b = directAudience(roleId, other, "scene");
  const service = new RelationshipEvolutionService(db, roleId);
  assert.equal(service.propose(audience, "shared_ritual", "晚安", pair("晚安", "晚安", now), now)?.status, "candidate");
  assert.equal(service.propose(b, "shared_ritual", "晚安", pair("晚安", "晚安", at(1440), other), at(1440))?.status, "active");
  for (const a of [audience, b]) {
    assert.equal(relationshipGuidance(db, roleId, a, "以前", at(1500)).length, 1);
    assert.deepEqual(relationshipGuidance(db, roleId, { ...a, storyTime: "第三幕" }, "以前", at(1500)), []);
  }
});

test("同一消息对红茶和咖啡态度相反时按主题句延续红茶偏好", t => {
  const { roleId, business, windowId, db } = setup(t);
  const p = teaEvidence(business, roleId, windowId);
  const service = new LearnedPreferenceService(db, roleId);
  const first = service.propose(p, now)!;
  const id = interactionMessage(business, roleId, windowId, "我喜欢红茶。我不喜欢咖啡。", at(5));
  const next = service.propose({ ...p, sourceEvidenceIds: [id] }, at(5))!;
  assert.equal(next.preferenceId, first.preferenceId);
  assert.equal(next.status, "active");
  assert.equal(next.sourceEvidenceIds.length, 4);
  assert.equal(service.list()[0]?.description, first.description);
});

test("木雕行动句与同批阅读回执都要命中项目，天气或否定不能记为进展", t => {
  const { business, db, roleId } = setup(t);
  const { windowId } = business.createWindow({ roleId, kind: "custom", source: "nowadays-autonomy" });
  const projects = new LifeProjectService(db, roleId);
  projects.seed("木雕", "爱好", "学哪一刀？", now);
  const store = new AutonomyStore(db, roleId, "UTC");
  function read(digest: string, text: string) {
    const wake = store.createWake({ kind: "scheduled", scheduledAt: now, intent: "阅读", now });
    const begun = store.beginDueWake({ windowId, selectedWakeId: wake.wakeId, now })!;
    const { taskId, execution: { executionId } } = begun;
    const tool = randomUUID(), model = randomUUID(), url = "https://example.test/one";
    db.prepare(`INSERT INTO tool_calls (tool_call_id,task_id,execution_id,step_key,tool_name,args_json,status,created_at)
      VALUES (?,?,?,'read','web_read','{}','success',?)`).run(tool, taskId, executionId, now);
    db.prepare(`INSERT INTO model_calls (model_call_id,role_id,execution_id,purpose,model_name,protocol,status,started_at)
      VALUES (?,?,?,'autonomous','test','openai-chat','succeeded',?)`).run(model, roleId, executionId, now);
    db.prepare("INSERT INTO web_reading_deliveries VALUES (?,?, 'v1',0,?,?,?,?,?,?,?,?)")
      .run(roleId, url, text.length, text, tool, model, windowId, taskId, executionId, now);
    const page = sha256(JSON.stringify([url, "v1"]));
    registerWebReadingEvidence(db, { roleId, executionId, windowId, taskId, now,
      sourceId: "web-reading:" + JSON.stringify([model, tool, [[page, 0, text.length]]]) });
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    store.updateActivity({ activityId: begun.activity.activityId, status: "completed", summary: digest, now });
    store.completeWake({ wakeId: wake.wakeId, now });
    new AutonomyRecordStore(db, roleId).record(executionId, digest, now);
    return projects.record(executionId, now);
  }
  for (const s of ["还没开始", "未开始", "没动", "还没看完"]) {
    assert.equal(read("今天看了天气。木雕" + s + "。", "今天的天气预报"), undefined);
  }
  assert.equal(read("今天看了木雕技法。", "今天的天气预报"), undefined);
  assert.equal(read("今天没看木雕技法。", "木雕教程"), undefined);
  assert.equal(read("我尚未阅读木雕教程。", "木雕教程"), undefined);
  assert.equal(read("我从未阅读木雕教程。", "木雕教程"), undefined);
  assert.equal(read("今天看了天气。读了木雕技法。", "木雕教程")?.description, "读了木雕技法。");
  assert.match(projects.project(now, "木雕")!, /实际读过/);
  assert.equal(db.prepare("SELECT count(*) FROM life_project_steps").pluck().get(), 1);
});

test("反思额度耗尽只续原机会，重启清除旧双路径，午夜不可领且次日继承退避", async t => {
  const zone = "Asia/Shanghai";
  const f = createFixture([], { now: () => new Date(now), timeZone: zone });
  t.after(() => f.close());
  const { roleId, app } = f;
  withStorage(f, ({ business }) => {
    const { db } = business;
    const { windowId } = business.createWindow({ roleId, kind: "custom", source: "nowadays-autonomy" });
    const store = new AutonomyStore(db, roleId, zone);
    const opportunities = new ReflectionOpportunityStore(db, roleId, zone);
    const wakeId = "reflection:memory:budget:1";
    opportunities.mark("budget-test", now, true, []);
    assert.ok(opportunities.plan({ opportunityId: wakeId, roleId, kind: "post_memory", localDate: now.slice(0, 10),
      eligibleAt: now, sourceRevision: 1, idempotencyKey: wakeId }, now));
    const claim = (time: string) => store.beginDueWake({ windowId, now: time, coplay: { wakeId, intent: "回想" } });
    const first = claim(now)!;
    db.prepare("UPDATE executions SET status='paused' WHERE execution_id=?").run(first.execution.executionId);
    app.services.autonomy.pauseForBudget(roleId, { taskId: first.taskId, activityId: first.activity.activityId, wakeId });
    const midnight = "2026-11-04T16:00:00.000Z", morning = "2026-11-04T23:00:00.000Z";
    assert.equal(store.findPendingBudgetResume(first.taskId), null);
    assert.deepEqual(opportunities.retry(wakeId), { retryAt: morning, attempts: 1 });
    const old = store.createWake({ kind: "budget_resume", scheduledAt: midnight, taskId: first.taskId, intent: "旧版恢复", now });
    db.prepare("UPDATE reflection_opportunities SET next_retry_at=? WHERE opportunity_id=?").run(at(5), wakeId);
    new ReflectionOpportunityStore(db, roleId, zone).reconcile(midnight);
    assert.equal(store.getWake(old.wakeId).status, "cancelled");
    assert.equal(claim(midnight), null);
    assert.equal(claim("2026-11-04T22:59:59.999Z"), null);
    const retry = claim(morning)!;
    assert.equal(retry.wake.reflectionOpportunityId, wakeId);
    store.completeWake({ wakeId: retry.wake.wakeId, errorCode: "MODEL_FAILED", now: morning });
    assert.deepEqual(opportunities.retry(wakeId), { retryAt: "2026-11-04T23:20:00.000Z", attempts: 2 });
  });
});

test("额度恢复晚于晚间反思截止时间时不得新建补偿机会", t => {
  const { db, roleId } = setup(t);
  const store = new ReflectionOpportunityStore(db, roleId, "Asia/Shanghai");
  const id = "reflection:evening:budget";
  assert.ok(store.plan({ roleId, opportunityId: id, idempotencyKey: id, kind: "evening", localDate: now.slice(0, 10),
    eligibleAt: now, sourceRevision: 1, expiresAt: at(30) }, now));
  assert.ok(store.claim(id, now));
  store.finish(id, now, true, "AUTONOMY_BUDGET_EXHAUSTED");
  assert.equal(store.retry(id), undefined);
  assert.equal(store.claim(id, at(1440)), false);
});

test("若/否定/第三人称转述不能激活关系演变，逗号并列红茶咖啡不误撤红茶偏好", t => {
  const { db, roleId, business, windowId, pair, audience } = setup(t);
  const rel = new RelationshipEvolutionService(db, roleId);
  const badCases: [Parameters<typeof rel.propose>[1], string, string][] = [
    ["communication_pattern", "若条件", "若累了就先安静缓一缓。"],
    ["trust_change", "否定信任", "我不愿意相信你。"],
    ["shared_ritual", "转述晚安", "他跟我说了晚安。"],
    ["shared_ritual", "从未晚安", "我从未说过晚安。"],
  ];
  for (const [i, [kind, theme, line]] of badCases.entries()) {
    const d1 = pair(line, line, at(i * 5000));
    const d2 = pair(line, line, at(i * 5000 + 1440));
    assert.equal(rel.propose(audience, kind, theme, d1, at(i * 5000)), undefined, theme);
    assert.equal(rel.propose(audience, kind, theme, d2, at(i * 5000 + 1440)), undefined, theme);
  }
  const prefs = new LearnedPreferenceService(db, roleId);
  const tea = teaEvidence(business, roleId, windowId);
  assert.equal(prefs.propose(tea, now)?.status, "active");
  const comma = interactionMessage(business, roleId, windowId, "我喜欢红茶，但我不喜欢咖啡。", at(60));
  prefs.propose({ ...tea, sourceEvidenceIds: [comma] }, at(60));
  assert.equal(prefs.list().length, 1);
});
