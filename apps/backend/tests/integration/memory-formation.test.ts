import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import { rebuildTransferMemorySearch } from "../../src/application/transfer/role-transfer-data.js";
import { localDateFromIso, registerMessageEvidence, registerToolResultEvidence } from "../../src/storage/memory/evidence.js";
import { MemoryFactStore } from "../../src/storage/memory/memory-fact-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";
import { BUSINESS_SCHEMA_VERSION, BUSINESS_SCHEMA_V1_SQL } from "../../src/storage/core/schema.js";
import { ScriptedMemoryModel } from "../../src/model/offline-memory.js";
import type { MemoryFormationInput } from "../../src/domain/memory.js";

interface RoleFixture {
  root: string;
  store: RoleStore;
  roleId: string;
  windowId: string;
}

function createRole(): RoleFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-p2-02-"));
  const store = new RoleStore(path.join(root, "business.sqlite"), {
    timeZone: "Asia/Shanghai",
  });
  const created = store.createRoleRecord({
    roleId: randomUUID(),
    displayName: "记忆验证角色",
    definitionText: "一个会记录经历的角色。",
    definitionPayload: {},
    initialState: {},
  });
  return {
    root,
    store,
    roleId: created.role.roleId,
    windowId: created.window.windowId,
  };
}

function addMessage(
  fixture: RoleFixture,
  content: string,
  createdAt: string,
  windowId = fixture.windowId,
): string {
  const result = fixture.store.submitMessage(
    fixture.roleId,
    windowId,
    {
      content,
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    },
  );
  fixture.store.db
    .prepare("UPDATE messages SET created_at = ?, updated_at = ? WHERE message_id = ?")
    .run(createdAt, createdAt, result.message.messageId);
  return result.message.messageId;
}

function registerMessages(
  fixture: RoleFixture,
  messageIds: readonly string[],
): void {
  registerMessageEvidence(fixture.store.db, {
    roleId: fixture.roleId,
    messageIds,
    executionId: null,
    timeZone: "Asia/Shanghai",
  });
}

function createService(
  fixture: RoleFixture,
  scripts: unknown[],
  options: {
    now?: () => Date;
    budgetChars?: number;
    retryDelaysMs?: readonly number[];
  } = {},
): { service: MemoryService; model: ScriptedMemoryModel; memory: MemoryStore } {
  const memory = new MemoryStore(fixture.store.db);
  const model = new ScriptedMemoryModel(scripts);
  const service = new MemoryService(memory, model, {
    timeZone: "Asia/Shanghai",
    budgetChars: options.budgetChars ?? 1000,
    outputReserveChars: 100,
    retryDelaysMs: options.retryDelaysMs ?? [1000],
    now: options.now ?? (() => new Date("2026-11-03T10:00:00.000Z")),
  });
  return { service, model, memory };
}

function createEventFromInput(input: MemoryFormationInput): unknown {
  const item = input.evidence[0];
  if (!item) {
    throw new Error("NO_EVIDENCE");
  }
  return {
    operations: [
      {
        op: "create_event",
        localKey: `event-${item.evidenceId.slice(0, 8)}`,
        title: `事件 ${item.evidenceId.slice(0, 8)}`,
        summary: `记录内容 ${item.evidenceId.slice(0, 8)}`,
        occurredAtStart: item.occurredAt,
        experienceDate: item.localDate,
        evidenceIds: [item.evidenceId],
      },
    ],
  };
}

test("v1 business database migrates to the current schema and backfills evidence", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-p2-02-migrate-"));
  const dbPath = path.join(root, "business.sqlite");
  const roleId = randomUUID();
  const windowId = randomUUID();
  const userMessageId = randomUUID();
  const assistantMessageId = randomUUID();
  const db = new Database(dbPath);
  db.exec(BUSINESS_SCHEMA_V1_SQL);
  db.pragma("user_version = 1");
  const now = "2026-10-28T01:10:00.000Z";
  db.prepare(
    `INSERT INTO roles
     (role_id, display_name, definition_text, definition_payload_json,
      definition_revision, state_json, state_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, '{}', 1, ?, ?)`,
  ).run(roleId, "旧角色", "旧设定", "{}", now, now);
  db.prepare(
    `INSERT INTO windows (window_id, role_id, kind, source, created_at, updated_at)
     VALUES (?, ?, 'main', 'nowadays', ?, ?)`,
  ).run(windowId, roleId, now, now);
  db.prepare(
    `INSERT INTO messages
     (message_id, window_id, sender, content, source_platform, status, sequence,
      submission_id, submission_hash, created_at, updated_at)
     VALUES (?, ?, 'user', ?, 'nowadays', 'received', 1, ?, 'hash-user', ?, ?)`,
  ).run(userMessageId, windowId, "上周六去了杭州旧书店。", randomUUID(), now, now);
  db.prepare(
    `INSERT INTO messages
     (message_id, window_id, sender, content, source_platform, status, sequence,
      submission_id, submission_hash, created_at, updated_at)
     VALUES (?, ?, 'assistant', ?, 'nowadays', 'completed', 2, NULL, NULL, ?, ?)`,
  ).run(assistantMessageId, windowId, "你买到了那本植物书。", now, now);
  db.close();

  const store = new RoleStore(dbPath, {
    create: false,
    timeZone: "Asia/Shanghai",
  });
  try {
    assert.equal(store.schemaVersion, BUSINESS_SCHEMA_VERSION);
    const autonomyTables = store.db
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND name IN
            ('autonomy_budget', 'autonomy_wakes', 'autonomy_activities',
             'autonomy_tool_reservations')
          ORDER BY name ASC`,
      )
      .all() as Array<{ name: string }>;
    assert.deepEqual(autonomyTables.map((row) => row.name), [
      "autonomy_activities",
      "autonomy_budget",
      "autonomy_tool_reservations",
      "autonomy_wakes",
    ]);
    const evidence = store.db
      .prepare(
        "SELECT source_id, source_status, local_date, role_sequence FROM evidence_records WHERE role_id = ? ORDER BY role_sequence ASC",
      )
      .all(roleId) as Array<{
      source_id: string;
      source_status: string;
      local_date: string;
      role_sequence: number;
    }>;
    assert.equal(evidence.length, 2);
    assert.deepEqual(
      evidence.map((row) => row.source_id),
      [userMessageId, assistantMessageId],
    );
    assert.deepEqual(
      evidence.map((row) => row.source_status),
      ["received", "completed"],
    );
    assert.deepEqual(
      evidence.map((row) => row.role_sequence),
      [1, 2],
    );
    assert.equal(evidence[0]?.local_date, "2026-10-28");
    const processing = store.db
      .prepare("SELECT status FROM evidence_processing ORDER BY evidence_id")
      .all() as Array<{ status: string }>;
    assert.deepEqual(processing.map((row) => row.status), ["pending", "pending"]);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("按每条事实和观察自己引用的工具回执检查操作、对象与状态，不借用同批其他成功回执", async () => {
  const f = createRole();
  try {
    const at = "2026-11-03T08:00:00.000Z";
    const { db } = f.store;
    const task = randomUUID(), execution = randomUUID();
    db.prepare("INSERT INTO tasks (task_id,role_id,goal,status,created_at,updated_at) VALUES (?,?,'处理清单','active',?,?)")
      .run(task, f.roleId, at, at);
    db.prepare(`INSERT INTO executions (execution_id,role_id,window_id,trigger_type,status,created_at,updated_at)
      VALUES (?,?,?,'user_message','running',?,?)`).run(execution, f.roleId, f.windowId, at, at);
    const entries = [
      ["success", "已发送清单文件。", "已完成发送文件", true],
      ["failed", "清单文件发送失败。", "已完成发送文件", false],
      ["failed", "清单文件发送失败。", "发送文件失败", true],
      ["unknown", "发送文件结果未知。", "已完成发送文件", false],
      ["success", "已发送清单文件。", "已完成发送邮件", false],
      ["success", "已读取清单文件。", "已完成发送文件", false],
    ] as const;
    const store = new MemoryStore(db);
    const cases = entries.map(([status, content, summary, accepted], index) => {
      const toolCallId = randomUUID();
      db.prepare(`INSERT INTO tool_calls (tool_call_id,task_id,execution_id,step_key,tool_name,args_json,status,created_at)
        VALUES (?,?,?,?,'work_item','{}',?,?)`).run(toolCallId, task, execution, String(index), status, at);
      db.prepare("INSERT INTO tool_results (tool_call_id,status,raw_response_json,saved_at) VALUES (?,?,?,?)")
        .run(toolCallId, status, JSON.stringify({ content }), at);
      assert.equal(registerToolResultEvidence(db, { roleId: f.roleId, toolCallId, now: at }), true);
      const evidenceId = store.listEvidence(f.roleId).find(row => row.sourceId === toolCallId)!.evidenceId;
      return { key: "办理" + index, summary, accepted, evidenceId };
    });
    const { service } = createService(f, [{
      decisions: cases.map(({ key, summary, evidenceId }) => ({ kind: "add", candidate: {
        subjectId: f.roleId, predicate: key, value: summary, modality: "fact", scopeKey: "direct", cardinality: "single",
        timeDomain: "real_utc", validFrom: at, confidence: 1, sourceEvidenceIds: [evidenceId],
      } })),
      operations: cases.map(({ key, summary, evidenceId }) => ({
        op: "create_event", localKey: key, title: key, summary, occurredAtStart: at, experienceDate: "2026-11-03",
        evidenceIds: [evidenceId], claims: [{ kind: "observation", text: summary, evidenceId }],
      })),
    }], { budgetChars: 10_000 });
    assert.equal((await service.runBatch(f.roleId)).status, "completed");
    const facts = new MemoryFactStore(db, f.roleId).current({ timeDomain: "real_utc", at });
    for (const { key, summary, accepted } of cases) {
      const event = store.listEvents(f.roleId).find(row => row.title === key)!;
      assert.equal(facts.some(fact => fact.predicate === key), accepted, key);
      assert.equal(event.summary === summary, accepted, key);
      assert.equal(store.listEventClaims(f.roleId, event.eventId).some(c => c.text === summary), accepted, key);
    }
  } finally {
    f.store.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("记忆整理的事实、经历标题、摘要和检索共用结果依据，仍保留提议、承诺与实际的戏内动作", async () => {
  const at = "2026-11-03T08:00:00.000Z";
  for (const [body, sender, subject, topic, summary, modality, accept] of [
    ["“我完成了发送邮件。”", "assistant", "self", "发送邮件", "已完成发送邮件", "fact", false],
    ["你可以发送邮件了。", "user", "self", "发送邮件", "已完成发送邮件", "fact", false],
    ["*她点了点头。*“我完成了整理相册。”", "assistant", "self", "整理相册", "已完成整理相册", "fact", false],
    ["“我答应整理相册。”", "assistant", "self", "整理相册", "已完成整理相册", "fact", false],
    ["“你完成了整理相册。”", "assistant", "player", "整理相册", "用户已完成整理相册", "fact", false],
    ["“我打算发送邮件。”", "assistant", "self", "发送邮件", "打算发送邮件", "plan", true],
    ["*她完成了整理相册。*", "assistant", "self", "整理相册", "已完成整理相册", "fact", true],
    ["我完成了整理相册。", "user", "player", "整理相册", "用户已完成整理相册", "fact", true],
    ["“发送文件失败了。”", "assistant", "self", "发送文件", "发送文件失败", "fact", true],
  ] as const) {
    const f = createRole();
    try {
      const message = addMessage(f, body, at);
      if (sender === "assistant") f.store.db.prepare("UPDATE messages SET sender='assistant',status='completed' WHERE message_id=?").run(message);
      registerMessages(f, [message]);
      const evidenceId = new MemoryStore(f.store.db).listEvidence(f.roleId)[0]!.evidenceId;
      const { service, memory } = createService(f, [{
        decisions: [{ kind: "add", candidate: {
          subjectId: subject === "player" ? "player" : f.roleId, predicate: topic, value: summary, modality,
          scopeKey: "direct", cardinality: "single", timeDomain: "real_utc", validFrom: at, confidence: 0.98, sourceEvidenceIds: [evidenceId],
        } }],
        operations: [{ op: "create_event", localKey: "event", title: summary, summary, subjectiveExperience: summary,
          occurredAtStart: at, experienceDate: "2026-11-03", evidenceIds: [evidenceId],
          claims: [{ kind: "observation", text: summary, evidenceId }] }],
      }]);
      assert.equal((await service.runBatch(f.roleId)).status, "completed", body);
      const facts = new MemoryFactStore(f.store.db, f.roleId).current({ timeDomain: "real_utc", at });
      assert.equal(facts.some(fact => fact.value === summary), accept, body);
      const event = memory.listEvents(f.roleId)[0]!;
      const doc = memory.getSearchDocument(f.roleId, "event", event.eventId)!;
      assert.equal(event.summary.includes(summary), accept, body);
      assert.equal((doc.title + doc.body).includes(summary), accept, body);
      assert.equal(memory.getEvidenceDetail(f.roleId, evidenceId).content, body, body);
    } finally {
      f.store.close();
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("更新经历时没有新增回执不能把承诺改成已履行，也不覆盖原来的摘要", async () => {
  const f = createRole();
  try {
    const at = "2026-11-03T08:00:00.000Z";
    const id = addMessage(f, "请替我发送文件。", at);
    registerMessages(f, [id]);
    const memory = new MemoryStore(f.store.db);
    const evidenceId = memory.listEvidence(f.roleId)[0]!.evidenceId;
    const event = memory.createEvent({ roleId: f.roleId, title: "清单", summary: "请求发送文件", subjectiveExperience: "",
      occurredAtStart: at, occurredAtEnd: null, experienceDate: "2026-11-03", tags: {}, evidenceIds: [evidenceId], currentRound: 1, now: at });
    const { service } = createService(f, [{ operations: [{
      op: "update_event", eventId: event.eventId, expectedVersion: event.version, patch: { summary: "已完成发送文件", title: "清单交接" },
    }] }]);
    assert.equal((await service.runBatch(f.roleId)).status, "completed");
    const updated = memory.getEvent(f.roleId, event.eventId);
    assert.equal(updated.title, "清单交接");
    assert.equal(updated.summary, event.summary);
  } finally {
    f.store.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("从原件发送人核对付款经手人，报价、代付意向与实际收支分开", async t => {
  const f = createRole();
  t.after(() => { f.store.close(); fs.rmSync(f.root, { recursive: true, force: true }); });
  const at = "2026-11-03T08:00:00.000Z";
  const first = addMessage(f, "我付给小何四十元。小何准备退还四十元。", at);
  registerMessages(f, [first]);
  const store = new MemoryStore(f.store.db);
  const evidenceId = store.listEvidence(f.roleId).find(e => e.sourceId === first)!.evidenceId;
  const summaries = ["角色已付给小何四十元。", "用户付给小何40元。", "小何已退还四十元。", "用户付给小柳四十元。"];
  const events = summaries.map((_, i) => store.createEvent({
    roleId: f.roleId, title: "费用" + i, summary: "原记录", subjectiveExperience: "", occurredAtStart: at,
    occurredAtEnd: null, experienceDate: "2026-11-03", tags: {}, evidenceIds: [evidenceId], currentRound: 1, now: at,
  }));
  const { service } = createService(f, [{ operations: events.map(({ eventId, version }, i) => ({
    op: "update_event", eventId, expectedVersion: version, patch: { summary: summaries[i], title: "费用核对" },
  })) }]);
  const batch = await service.runBatch(f.roleId);
  assert.equal(batch.status, "completed", batch.errorCode ?? "");
  assert.deepEqual(events.map(e => store.getEvent(f.roleId, e.eventId).summary), ["原记录", summaries[1], "原记录", "原记录"]);
});

test("记忆修订只用本事件引用的原件核对计量与明确否定，不借同批次的数字", async t => {
  const f = createRole();
  t.after(() => { f.store.close(); fs.rmSync(f.root, { recursive: true, force: true }); });
  const at = "2026-11-03T08:00:00.000Z";
  const first = addMessage(f, "包裹重两公斤，没有签收。", at);
  const other = addMessage(f, "我昨天买了一袋十公斤的米。", "2026-11-03T08:01:00.000Z");
  registerMessages(f, [first, other]);
  const store = new MemoryStore(f.store.db);
  const evidenceId = store.listEvidence(f.roleId).find(e => e.sourceId === first)!.evidenceId;
  const events = ["包裹重量", "包裹去向", "快递记录", "分开查证"].map(title => store.createEvent({
    roleId: f.roleId, title, summary: "包裹待取", subjectiveExperience: "", occurredAtStart: at,
    occurredAtEnd: null, experienceDate: "2026-11-03", tags: {}, evidenceIds: [evidenceId], currentRound: 1, now: at,
  }));
  const { service } = createService(f, [{ operations: events.map(({ eventId, version }, i) => ({
    op: "update_event", eventId, expectedVersion: version,
    patch: { summary: ["包裹重十公斤。", "用户已经签收。", "包裹重2千克，尚未签收。", "包裹重十公斤。尚未签收。"][i], title: "物流进度" },
  })) }]);
  const batch = await service.runBatch(f.roleId);
  assert.equal(batch.status, "completed", batch.errorCode ?? "");
  const updated = events.map(e => store.getEvent(f.roleId, e.eventId));
  assert.deepEqual(updated.map(e => e.summary), ["包裹待取", "包裹待取", "包裹重2千克，尚未签收。", "尚未签收。"]);
  assert.ok(updated.every(e => e.title === "物流进度"));
});

test("migration rolls back when the search index cannot be validated", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-p2-02-fail-"));
  const dbPath = path.join(root, "business.sqlite");
  const db = new Database(dbPath);
  db.exec(BUSINESS_SCHEMA_V1_SQL);
  db.pragma("user_version = 1");
  db.exec("CREATE TABLE memory_search_fts (value TEXT)");
  db.close();

  assert.throws(
    () => new RoleStore(dbPath, { create: false, timeZone: "Asia/Shanghai" }),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "SCHEMA_MIGRATION_FAILED" &&
      /SCHEMA_TABLE_INVALID:memory_search_fts/.test(error.message),
  );
  const reopened = new Database(dbPath);
  try {
    assert.equal(reopened.pragma("user_version", { simple: true }), 1);
    const eventTable = reopened
      .prepare(
        "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'memory_events'",
      )
      .get();
    assert.equal(eventTable, undefined);
  } finally {
    reopened.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("memory batch creates an event from actual messages and indexes it", async () => {
  const fixture = createRole();
  try {
    const first = addMessage(fixture, "上周六我和小林去了杭州旧书店。", "2026-10-28T01:10:00.000Z");
    const second = addMessage(fixture, "店主说下个月会进一批旧地图。", "2026-10-28T01:12:00.000Z");
    registerMessages(fixture, [first, second]);
    const evidence = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId);
    assert.equal(evidence.length, 2);
    const evidenceIds = evidence.map((item) => item.evidenceId);
    const { service, model } = createService(fixture, [
      {
        operations: [
          {
            op: "create_event",
            localKey: "event-1",
            title: "杭州旧书店",
            summary: "角色和小林去了杭州旧书店，店主说下个月进旧地图。",
            subjectiveExperience: "角色觉得那天很安静。",
            occurredAtStart: "2026-10-28T01:10:00.000Z",
            occurredAtEnd: "2026-10-28T01:12:00.000Z",
            experienceDate: "2026-10-28",
            tags: {
              person: ["小林"],
              place: ["杭州"],
              topic: ["旧书店", "旧地图"],
            },
            evidenceIds,
          },
        ],
      },
    ]);
    const result = await service.runBatch(fixture.roleId);
    assert.equal(result.status, "completed", result.errorCode ?? "");
    assert.equal(result.operations, 1);
    assert.equal(model.requests.length, 1);
    const modelEvidence = model.requests[0]?.evidence ?? [];
    assert.equal(modelEvidence.length, 2);
    assert.deepEqual(
      modelEvidence.map((item) => item.segmentIndex),
      [0, 0],
    );
    assert.deepEqual(
      modelEvidence.map((item) => item.segmentCount),
      [1, 1],
    );

    const memory = new MemoryStore(fixture.store.db);
    const events = memory.listEvents(fixture.roleId);
    assert.equal(events.length, 1);
    const event = events[0];
    assert.ok(event);
    assert.equal(event.title, "杭州旧书店");
    assert.equal(event.version, 1);
    const tags = memory.getTags(event.eventId);
    assert.deepEqual(tags.person, ["小林"]);
    assert.deepEqual(tags.place, ["杭州"]);
    const search = memory.getSearchDocument(fixture.roleId, "event", event.eventId);
    assert.ok(search);
    assert.match(search.body, /旧地图/);
    const processed = memory
      .listEvidence(fixture.roleId)
      .every((item) => item.processingStatus === "processed");
    assert.equal(processed, true);
    const sourceCount = (
      fixture.store.db
        .prepare("SELECT COUNT(*) AS count FROM memory_event_sources WHERE event_id = ?")
        .get(event.eventId) as { count: number }
    ).count;
    assert.equal(sourceCount, 2);
    const revisionCount = (
      fixture.store.db
        .prepare("SELECT COUNT(*) AS count FROM memory_revisions WHERE target_id = ?")
        .get(event.eventId) as { count: number }
    ).count;
    assert.equal(revisionCount, 1);
    const modelCalls = fixture.store.db
      .prepare("SELECT status, purpose, batch_id FROM model_calls")
      .all() as Array<{ status: string; purpose: string; batch_id: string }>;
    assert.equal(modelCalls.length, 1);
    assert.equal(modelCalls[0]?.status, "succeeded");
    assert.equal(modelCalls[0]?.purpose, "memory_maintenance");
    const metering = fixture.store.db
      .prepare("SELECT counted, purpose FROM call_metering")
      .all() as Array<{ counted: number; purpose: string }>;
    assert.deepEqual(metering, [{ counted: 0, purpose: "memory_maintenance" }]);
    const fts = fixture.store.db
      .prepare(
        `SELECT d.record_id FROM memory_search_fts f
         JOIN memory_search_documents d ON d.document_id = f.rowid
         WHERE memory_search_fts MATCH ? AND d.role_id = ?`,
      )
      .all("旧书店", fixture.roleId) as Array<{ record_id: string }>;
    assert.deepEqual(fts.map((row) => row.record_id), [event.eventId]);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a later batch supplements the same event with a new version", async () => {
  const fixture = createRole();
  try {
    const first = addMessage(fixture, "上周六去了杭州旧书店。", "2026-10-28T01:10:00.000Z");
    registerMessages(fixture, [first]);
    const firstEvidence = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId)[0];
    assert.ok(firstEvidence);
    const firstRun = createService(fixture, [
      {
        operations: [
          {
            op: "create_event",
            localKey: "event-1",
            title: "杭州旧书店",
            summary: "角色去了杭州旧书店。",
            occurredAtStart: "2026-10-28T01:10:00.000Z",
            experienceDate: "2026-10-28",
            tags: { place: ["杭州"] },
            evidenceIds: [firstEvidence.evidenceId],
          },
        ],
      },
    ]);
    assert.equal((await firstRun.service.runBatch(fixture.roleId)).status, "completed");
    const event = firstRun.memory.listEvents(fixture.roleId)[0];
    assert.ok(event);

    const second = addMessage(fixture, "补充：隔壁还有一家卖旧地图的小店。", "2026-10-29T12:05:00.000Z");
    registerMessages(fixture, [second]);
    const secondEvidence = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId)[1];
    assert.ok(secondEvidence);
    const secondRun = createService(fixture, [
      {
        operations: [
          {
            op: "update_event",
            eventId: event.eventId,
            expectedVersion: 1,
            patch: {
              summary: "角色去了杭州旧书店，隔壁还有卖旧地图的小店。",
              tags: { topic: ["旧地图"] },
            },
            addEvidenceIds: [secondEvidence.evidenceId],
            reason: "后续记录补充同一经历",
          },
        ],
      },
    ]);
    const result = await secondRun.service.runBatch(fixture.roleId);
    assert.equal(result.status, "completed");
    const updated = secondRun.memory.listEvents(fixture.roleId)[0];
    assert.ok(updated);
    assert.equal(updated.version, 2);
    assert.match(updated.summary, /旧地图/);
    assert.deepEqual(secondRun.memory.getTags(updated.eventId).topic, ["旧地图"]);
    const sources = (
      fixture.store.db
        .prepare("SELECT COUNT(*) AS count FROM memory_event_sources WHERE event_id = ?")
        .get(updated.eventId) as { count: number }
    ).count;
    assert.equal(sources, 2);
    const revisions = (
      fixture.store.db
        .prepare("SELECT COUNT(*) AS count FROM memory_revisions WHERE target_id = ?")
        .get(updated.eventId) as { count: number }
    ).count;
    assert.equal(revisions, 2);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("invalid model output keeps evidence failed and retries without duplicates", async () => {
  const fixture = createRole();
  try {
    const messageId = addMessage(fixture, "今天整理了一份旧地图。", "2026-10-30T02:00:00.000Z");
    registerMessages(fixture, [messageId]);
    let now = new Date("2026-11-03T10:00:00.000Z");
    const evidence = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId)[0];
    assert.ok(evidence);
    const failedRun = createService(fixture, [{ unexpected: true }], {
      now: () => now,
    });
    const failed = await failedRun.service.runBatch(fixture.roleId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.errorCode, "MEMORY_OPERATION_INVALID");
    let processing = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId)[0];
    assert.equal(processing?.processingStatus, "failed");
    const failedBatch = fixture.store.db
      .prepare("SELECT status, last_error_code FROM memory_batches ORDER BY created_at DESC LIMIT 1")
      .get() as { status: string; last_error_code: string };
    assert.equal(failedBatch.status, "failed");
    assert.equal(failedBatch.last_error_code, "MEMORY_OPERATION_INVALID");

    now = new Date("2026-11-03T10:00:02.000Z");
    const retryRun = createService(fixture, [
      {
        operations: [
          {
            op: "create_event",
            localKey: "retry-event",
            title: "整理旧地图",
            summary: "角色整理了一份旧地图。",
            occurredAtStart: "2026-10-30T02:00:00.000Z",
            experienceDate: "2026-10-30",
            evidenceIds: [evidence.evidenceId],
          },
        ],
      },
    ], { now: () => now });
    const retried = await retryRun.service.runBatch(fixture.roleId);
    assert.equal(retried.status, "completed");
    const memory = new MemoryStore(fixture.store.db);
    assert.equal(memory.listEvents(fixture.roleId).length, 1);
    processing = memory.listEvidence(fixture.roleId)[0];
    assert.equal(processing?.processingStatus, "processed");
    assert.equal(memory.listEvidence(fixture.roleId).length, 1);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("long evidence is segmented and processed in order", async () => {
  const fixture = createRole();
  try {
    const content = "一".repeat(25);
    const messageId = addMessage(fixture, content, "2026-10-31T02:00:00.000Z");
    registerMessages(fixture, [messageId]);
    const { service, model } = createService(
      fixture,
      [{ operations: [] }, { operations: [] }, { operations: [] }],
      { budgetChars: 10 },
    );
    const result = await service.runBatch(fixture.roleId);
    assert.equal(result.status, "completed");
    assert.deepEqual(
      model.requests.map((request) => request.evidence[0]?.segmentIndex),
      [0, 1, 2],
    );
    assert.deepEqual(
      model.requests.map((request) => request.evidence[0]?.content.length),
      [10, 10, 5],
    );
    const memory = new MemoryStore(fixture.store.db);
    assert.equal(
      memory.listEvidence(fixture.roleId)[0]?.processingStatus,
      "processed",
    );
    const segmentCount = (
      fixture.store.db
        .prepare("SELECT COUNT(*) AS count FROM memory_evidence_segments")
        .get() as { count: number }
    ).count;
    assert.equal(segmentCount, 3);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("batches keep raw history from different windows separate", async () => {
  const fixture = createRole();
  try {
    const mainMessage = addMessage(
      fixture,
      "主窗口：周末去了杭州旧书店。",
      "2026-10-28T01:10:00.000Z",
    );
    const travelWindow = fixture.store.createWindow({
      roleId: fixture.roleId,
      kind: "custom",
      source: "nowadays",
    });
    const travelMessage = addMessage(
      fixture,
      "旅行窗口：旧地图到货了。",
      "2026-10-29T02:00:00.000Z",
      travelWindow.windowId,
    );
    registerMessages(fixture, [mainMessage, travelMessage]);
    const evidence = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId);
    const mainEvidence = evidence.find((item) => item.sourceId === mainMessage);
    const travelEvidence = evidence.find((item) => item.sourceId === travelMessage);
    assert.ok(mainEvidence);
    assert.ok(travelEvidence);
    const { service, model } = createService(fixture, [
      createEventFromInput,
      createEventFromInput,
    ]);
    const result = await service.runPending(fixture.roleId);
    assert.equal(result.status, "completed");
    assert.equal(result.batches.length, 2);
    assert.deepEqual(
      model.requests.map((request) =>
        request.evidence.map((item) => item.evidenceId),
      ),
      [[mainEvidence.evidenceId], [travelEvidence.evidenceId]],
    );
    assert.deepEqual(
      model.requests.map((request) => request.evidence[0]?.windowId),
      [fixture.windowId, travelWindow.windowId],
    );
    assert.equal(
      new MemoryStore(fixture.store.db).listEvents(fixture.roleId).length,
      2,
    );
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("batch input capacity splits evidence into consecutive batches", async () => {
  const fixture = createRole();
  try {
    const first = addMessage(fixture, "一".repeat(6), "2026-10-31T01:00:00.000Z");
    const second = addMessage(fixture, "二".repeat(6), "2026-10-31T02:00:00.000Z");
    registerMessages(fixture, [first, second]);
    const evidence = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId);
    const { service, model } = createService(
      fixture,
      [{ operations: [] }, { operations: [] }],
      { budgetChars: 10 },
    );
    const result = await service.runPending(fixture.roleId);
    assert.equal(result.status, "completed");
    assert.equal(result.batches.length, 2);
    assert.deepEqual(
      model.requests.map((request) => request.evidence.length),
      [1, 1],
    );
    assert.deepEqual(
      model.requests.map((request) => request.evidence[0]?.evidenceId),
      evidence.map((item) => item.evidenceId),
    );
    const processing = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId);
    assert.deepEqual(
      processing.map((item) => item.processingStatus),
      ["processed", "processed"],
    );
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("evidence registered during a running batch waits for the next batch", async () => {
  const fixture = createRole();
  try {
    const first = addMessage(fixture, "先保存的消息", "2026-10-31T01:00:00.000Z");
    registerMessages(fixture, [first]);
    let lateMessageId = "";
    const firstScript = (): unknown => {
      lateMessageId = addMessage(
        fixture,
        "整理期间新保存的消息",
        "2026-10-31T03:00:00.000Z",
      );
      registerMessages(fixture, [lateMessageId]);
      return { operations: [] };
    };
    const { service, model } = createService(fixture, [
      firstScript,
      { operations: [] },
    ]);
    const result = await service.runPending(fixture.roleId);
    assert.equal(result.status, "completed");
    assert.equal(result.batches.length, 2);
    assert.equal(
      model.requests.map((request) =>
        request.evidence.map((item) => item.evidenceId),
      ).length,
      2,
    );
    const evidence = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId);
    const firstEvidence = evidence.find((item) => item.sourceId === first);
    const lateEvidence = evidence.find((item) => item.sourceId === lateMessageId);
    assert.ok(firstEvidence);
    assert.ok(lateEvidence);
    assert.deepEqual(model.requests[0]?.evidence.map((item) => item.evidenceId), [
      firstEvidence.evidenceId,
    ]);
    assert.deepEqual(model.requests[1]?.evidence.map((item) => item.evidenceId), [
      lateEvidence.evidenceId,
    ]);
    assert.equal(firstEvidence.processingStatus, "processed");
    assert.equal(lateEvidence.processingStatus, "processed");
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("failed batches retry after 30 seconds, 2 minutes, 10 minutes and then hourly", async () => {
  const fixture = createRole();
  try {
    const messageId = addMessage(
      fixture,
      "用于重试退避的消息",
      "2026-10-30T02:00:00.000Z",
    );
    registerMessages(fixture, [messageId]);
    let now = new Date("2026-11-03T10:00:00.000Z");
    const memory = new MemoryStore(fixture.store.db);
    const model = new ScriptedMemoryModel([
      { invalid: 1 },
      { invalid: 2 },
      { invalid: 3 },
      { invalid: 4 },
      { invalid: 5 },
    ]);
    const service = new MemoryService(memory, model, {
      timeZone: "Asia/Shanghai",
      now: () => now,
    });
    const delays = [30_000, 120_000, 600_000, 3_600_000, 3_600_000];
    for (const [index, delay] of delays.entries()) {
      const result = await service.runBatch(fixture.roleId);
      assert.equal(result.status, "failed");
      assert.equal(result.errorCode, "MEMORY_OPERATION_INVALID");
      const row = fixture.store.db
        .prepare(
          "SELECT next_retry_at, attempt_count FROM evidence_processing",
        )
        .get() as { next_retry_at: string; attempt_count: number };
      assert.equal(
        row.next_retry_at,
        new Date(now.getTime() + delay).toISOString(),
      );
      assert.equal(row.attempt_count, index + 1);
      now = new Date(now.getTime() + delay - 1000);
      const early = await service.runBatch(fixture.roleId);
      assert.equal(early.status, "none");
      now = new Date(now.getTime() + 1000);
    }
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("stale update version rejects the whole sub-batch without partial writes", async () => {
  const fixture = createRole();
  try {
    let now = new Date("2026-11-03T10:00:00.000Z");
    const first = addMessage(
      fixture,
      "上周六去了杭州旧书店。",
      "2026-10-28T01:10:00.000Z",
    );
    registerMessages(fixture, [first]);
    const firstEvidence = new MemoryStore(fixture.store.db).listEvidence(
      fixture.roleId,
    )[0];
    assert.ok(firstEvidence);
    const firstRun = createService(fixture, [
      {
        operations: [
          {
            op: "create_event",
            localKey: "event-1",
            title: "杭州旧书店",
            summary: "角色去了杭州旧书店。",
            occurredAtStart: "2026-10-28T01:10:00.000Z",
            experienceDate: "2026-10-28",
            evidenceIds: [firstEvidence.evidenceId],
          },
        ],
      },
    ], { now: () => now });
    assert.equal((await firstRun.service.runBatch(fixture.roleId)).status, "completed");
    const event = firstRun.memory.listEvents(fixture.roleId)[0];
    assert.ok(event);

    const second = addMessage(
      fixture,
      "补充：隔壁还有一家卖旧地图的小店。",
      "2026-10-29T12:05:00.000Z",
    );
    registerMessages(fixture, [second]);
    const secondEvidence = new MemoryStore(fixture.store.db)
      .listEvidence(fixture.roleId)
      .find((item) => item.sourceId === second);
    assert.ok(secondEvidence);
    const conflicting = createService(
      fixture,
      [
        {
          operations: [
            {
              op: "create_event",
              localKey: "should-roll-back",
              title: "不应保存的事件",
              summary: "这个事件应随子批一起回滚。",
              occurredAtStart: "2026-10-29T12:05:00.000Z",
              experienceDate: "2026-10-29",
              evidenceIds: [secondEvidence.evidenceId],
            },
            {
              op: "update_event",
              eventId: event.eventId,
              expectedVersion: event.version + 5,
              patch: { summary: "过期版本不应写入。" },
            },
          ],
        },
      ],
      { now: () => now },
    );
    const failed = await conflicting.service.runBatch(fixture.roleId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.errorCode, "MEMORY_OPERATION_INVALID");
    const afterFailure = conflicting.memory.listEvents(fixture.roleId);
    assert.equal(afterFailure.length, 1);
    assert.equal(afterFailure[0]?.version, 1);
    const processing = new MemoryStore(fixture.store.db)
      .listEvidence(fixture.roleId)
      .find((item) => item.sourceId === second);
    assert.equal(processing?.processingStatus, "failed");

    now = new Date(now.getTime() + 2000);
    const retry = createService(
      fixture,
      [
        {
          operations: [
            {
              op: "update_event",
              eventId: event.eventId,
              expectedVersion: 1,
              patch: { summary: "角色去了杭州旧书店，隔壁还有卖旧地图的小店。" },
              addEvidenceIds: [secondEvidence.evidenceId],
            },
          ],
        },
      ],
      { now: () => now },
    );
    const retried = await retry.service.runBatch(fixture.roleId);
    assert.equal(retried.status, "completed");
    assert.equal(retry.memory.listEvents(fixture.roleId)[0]?.version, 2);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("saved tool results form events from their original evidence", async () => {
  const fixture = createRole();
  try {
    const task = fixture.store.createTask({
      roleId: fixture.roleId,
      goal: "整理旧地图目录",
    });
    const execution = fixture.store.createExecution({
      roleId: fixture.roleId,
      windowId: fixture.windowId,
      triggerType: "user_message",
    });
    fixture.store.linkExecutionTask({
      roleId: fixture.roleId,
      executionId: execution.executionId,
      taskId: task.taskId,
      relation: "initiates",
    });
    const call = fixture.store.beginToolCall({
      roleId: fixture.roleId,
      taskId: task.taskId,
      executionId: execution.executionId,
      stepKey: "tool-result-memory",
      toolName: "local_note_write",
      args: { path: "maps.md" },
    });
    fixture.store.saveToolResult({
      roleId: fixture.roleId,
      toolCallId: call.toolCall.toolCallId,
      status: "success",
      rawResponse: { saved: true, summary: "旧地图目录已整理" },
    });
    const toolEvidence = new MemoryStore(fixture.store.db)
      .listEvidence(fixture.roleId)
      .find((item) => item.sourceKind === "tool_result");
    assert.ok(toolEvidence);
    const { service, model } = createService(fixture, [
      (input: MemoryFormationInput) => {
        const item = input.evidence[0];
        assert.ok(item);
        assert.equal(item.sourceKind, "tool_result");
        return {
          operations: [
            {
              op: "create_event",
              localKey: "tool-event",
              title: "整理旧地图目录",
              summary: "工具结果记录了旧地图目录已整理。",
              occurredAtStart: item.occurredAt,
              experienceDate: item.localDate,
              evidenceIds: [item.evidenceId],
            },
          ],
        };
      },
    ]);
    const result = await service.runBatch(fixture.roleId);
    assert.equal(result.status, "completed");
    const memory = new MemoryStore(fixture.store.db);
    const events = memory.listEvents(fixture.roleId);
    assert.equal(events.length, 1);
    const event = events[0];
    assert.ok(event);
    const sources = fixture.store.db
      .prepare(
        "SELECT evidence_id FROM memory_event_sources WHERE event_id = ?",
      )
      .all(event.eventId) as Array<{ evidence_id: string }>;
    assert.deepEqual(sources.map((row) => row.evidence_id), [
      toolEvidence.evidenceId,
    ]);
    assert.equal(model.requests[0]?.evidence[0]?.sourceKind, "tool_result");
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("延后整理不会把另一个窗口已经存在的消息当成新进展，真正的新证据能重新唤起", async () => {
  const fixture = createRole();
  try {
    const other = fixture.store.getOrCreateWindow({roleId:fixture.roleId,kind:"custom",source:"nowadays"});
    const first = addMessage(fixture,"还要等回复","2026-11-01T10:00:00.000Z");
    registerMessages(fixture,[first]);
    registerMessages(fixture,[addMessage(fixture,"另一窗口的记录","2026-11-01T10:01:00.000Z",other.windowId)]);
    const defer = (input: MemoryFormationInput) => ({
      operations:[{op:"defer",evidenceIds:[input.evidence[0]!.evidenceId],reason:"等待进展"}],
    });
    const {service,model,memory} = createService(fixture,[defer, createEventFromInput, createEventFromInput]);
    const firstEvidence = memory.listEvidence(fixture.roleId).find(item=>item.sourceId===first)!;
    assert.equal((await service.runBatch(fixture.roleId)).status,"completed");
    assert.equal((await service.runBatch(fixture.roleId)).status,"completed");
    assert.equal(model.requests[1]!.evidence[0]!.windowId,other.windowId);
    assert.equal((await service.runBatch(fixture.roleId)).status,"none");
    registerMessages(fixture,[addMessage(fixture,"已经有回复了","2026-11-02T10:01:00.000Z")]);
    assert.equal((await service.runBatch(fixture.roleId)).status,"completed");
    assert.equal(model.requests[2]!.evidence[0]!.evidenceId,firstEvidence.evidenceId);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root,{recursive:true,force:true});
  }
});

test("deferred evidence waits for newer records and then joins the next batch", async () => {
  const fixture = createRole();
  try {
    const first = addMessage(
      fixture,
      "信息还不完整的记录",
      "2026-10-31T01:00:00.000Z",
    );
    const second = addMessage(
      fixture,
      "同一批里的完整记录",
      "2026-10-31T01:05:00.000Z",
    );
    registerMessages(fixture, [first, second]);
    const evidence = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId);
    const firstEvidence = evidence.find((item) => item.sourceId === first);
    const secondEvidence = evidence.find((item) => item.sourceId === second);
    assert.ok(firstEvidence);
    assert.ok(secondEvidence);
    const firstRun = createService(fixture, [
      {
        operations: [
          {
            op: "defer",
            evidenceIds: [firstEvidence.evidenceId],
            reason: "等信息补充",
          },
        ],
      },
    ]);
    assert.equal((await firstRun.service.runBatch(fixture.roleId)).status, "completed");
    const afterDefer = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId);
    assert.equal(
      afterDefer.find((item) => item.evidenceId === firstEvidence.evidenceId)
        ?.processingStatus,
      "deferred",
    );
    assert.equal(
      afterDefer.find((item) => item.evidenceId === secondEvidence.evidenceId)
        ?.processingStatus,
      "processed",
    );
    const idle = await firstRun.service.runBatch(fixture.roleId);
    assert.equal(idle.status, "none");

    const third = addMessage(
      fixture,
      "补充的后续记录",
      "2026-10-31T02:00:00.000Z",
    );
    registerMessages(fixture, [third]);
    const secondRun = createService(fixture, [createEventFromInput]);
    const result = await secondRun.service.runBatch(fixture.roleId);
    assert.equal(result.status, "completed");
    const finalEvidence = new MemoryStore(fixture.store.db).listEvidence(
      fixture.roleId,
    );
    assert.deepEqual(
      finalEvidence.map((item) => item.processingStatus),
      ["processed", "processed", "processed"],
    );
    const event = secondRun.memory.listEvents(fixture.roleId)[0];
    assert.ok(event);
    const sources = fixture.store.db
      .prepare(
        "SELECT evidence_id FROM memory_event_sources WHERE event_id = ?",
      )
      .all(event.eventId) as Array<{ evidence_id: string }>;
    assert.deepEqual(sources.map((row) => row.evidence_id), [
      firstEvidence.evidenceId,
    ]);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("tool result evidence updates its source status when unknown is reconciled", () => {
  const fixture = createRole();
  try {
    const task = fixture.store.createTask({
      roleId: fixture.roleId,
      goal: "补录工具状态",
    });
    const execution = fixture.store.createExecution({
      roleId: fixture.roleId,
      windowId: fixture.windowId,
      triggerType: "user_message",
    });
    fixture.store.linkExecutionTask({
      roleId: fixture.roleId,
      executionId: execution.executionId,
      taskId: task.taskId,
      relation: "initiates",
    });
    const call = fixture.store.beginToolCall({
      roleId: fixture.roleId,
      taskId: task.taskId,
      executionId: execution.executionId,
      stepKey: "unknown-reconcile",
      toolName: "local_note_write",
      args: { path: "note.md" },
    });
    fixture.store.saveToolResult({
      roleId: fixture.roleId,
      toolCallId: call.toolCall.toolCallId,
      status: "unknown",
    });
    let evidence = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId);
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0]?.sourceStatus, "unknown");
    fixture.store.saveToolResult({
      roleId: fixture.roleId,
      toolCallId: call.toolCall.toolCallId,
      status: "success",
      rawResponse: { saved: true },
    });
    evidence = new MemoryStore(fixture.store.db).listEvidence(fixture.roleId);
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0]?.sourceStatus, "success");
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a role only allows one running memory batch", async () => {
  const fixture = createRole();
  try {
    const messageId = addMessage(
      fixture,
      "并发批次消息",
      "2026-10-31T01:00:00.000Z",
    );
    registerMessages(fixture, [messageId]);
    const memory = new MemoryStore(fixture.store.db);
    const started = memory.startBatch({
      roleId: fixture.roleId,
      budgetChars: 1000,
      outputReserveChars: 100,
    });
    assert.ok(started);
    assert.throws(
      () =>
        memory.startBatch({
          roleId: fixture.roleId,
          budgetChars: 1000,
          outputReserveChars: 100,
        }),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === "MEMORY_BATCH_CONFLICT",
    );
    const { service } = createService(fixture, []);
    const conflict = await service.runBatch(fixture.roleId);
    assert.equal(conflict.status, "none");
    assert.equal(conflict.errorCode, "MEMORY_BATCH_CONFLICT");
    memory.finishBatch({
      roleId: fixture.roleId,
      batchId: started.batch.batchId,
      status: "completed",
    });
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("message thresholds stay at 80 and idle stays at 24 hours", () => {
  const first = createRole();
  const second = createRole();
  try {
    const thresholdTime = "2026-11-03T09:00:00.000Z";
    const seventyNine = Array.from({ length: 79 }, (_, index) =>
      addMessage(first, `阈值消息 ${index + 1}`, thresholdTime),
    );
    registerMessages(first, seventyNine);
    const firstService = createService(first, [], {
      now: () => new Date("2026-11-03T09:00:59.000Z"),
    });
    firstService.service.onEvidenceRegistered(first.roleId);
    assert.equal(
      secondServiceCount(first),
      0,
    );

    const eightieth = addMessage(
      first,
      "阈值消息 80",
      "2026-11-03T09:00:59.000Z",
    );
    registerMessages(first, [eightieth]);
    firstService.service.onEvidenceRegistered(first.roleId);
    const triggers = firstService.memory.listPendingTriggers(first.roleId);
    assert.deepEqual(
      triggers.map((trigger) => trigger.kind),
      ["message_threshold"],
    );

    const singleMessage = [addMessage(second, "空闲消息 1", thresholdTime)];
    registerMessages(second, singleMessage);
    const secondService = createService(second, [], {
      now: () => new Date("2026-11-04T08:59:59.000Z"),
    });
    secondService.service.checkIdle(second.roleId);
    assert.equal(secondServiceCount(second), 0);
    secondService.service.checkIdle(
      second.roleId,
      new Date("2026-11-04T09:00:00.000Z"),
    );
    assert.deepEqual(
      secondService.memory
        .listPendingTriggers(second.roleId)
        .map((trigger) => trigger.kind),
      ["idle"],
    );
  } finally {
    first.store.close();
    second.store.close();
    fs.rmSync(first.root, { recursive: true, force: true });
    fs.rmSync(second.root, { recursive: true, force: true });
  }

  function secondServiceCount(fixture: RoleFixture): number {
    return new MemoryStore(fixture.store.db).listPendingTriggers(fixture.roleId)
      .length;
  }
});

test("message thresholds (80), 24h idle trigger and task-end trigger are registered", () => {
  const fixture = createRole();
  try {
    const messageIds = Array.from({ length: 80 }, (_, index) =>
      addMessage(
        fixture,
        `第 ${index + 1} 条待整理消息`,
        "2026-11-02T09:00:00.000Z",
      ),
    );
    registerMessages(fixture, messageIds);
    const { service, memory } = createService(fixture, [], {
      now: () => new Date("2026-11-03T09:00:00.000Z"),
    });
    service.onEvidenceRegistered(fixture.roleId);
    const triggers = memory.listPendingTriggers(fixture.roleId);
    assert.ok(triggers.some((trigger) => trigger.kind === "message_threshold"));
    assert.ok(triggers.some((trigger) => trigger.kind === "idle"));

    const task = fixture.store.createTask({ roleId: fixture.roleId, goal: "整理工具结果" });
    const execution = fixture.store.createExecution({
      roleId: fixture.roleId,
      windowId: fixture.windowId,
      triggerType: "user_message",
    });
    fixture.store.linkExecutionTask({
      roleId: fixture.roleId,
      executionId: execution.executionId,
      taskId: task.taskId,
      relation: "initiates",
    });
    const call = fixture.store.beginToolCall({
      roleId: fixture.roleId,
      taskId: task.taskId,
      executionId: execution.executionId,
      stepKey: "task-end-step",
      toolName: "local_note_write",
      args: { path: "note.md" },
    });
    fixture.store.saveToolResult({
      roleId: fixture.roleId,
      toolCallId: call.toolCall.toolCallId,
      status: "success",
      rawResponse: { saved: true },
    });
    fixture.store.finishTask({
      roleId: fixture.roleId,
      taskId: task.taskId,
      status: "completed",
      endReason: "完成",
    });
    service.onTaskFinished(fixture.roleId, task.taskId);
    const afterTask = memory.listPendingTriggers(fixture.roleId);
    assert.ok(afterTask.some((trigger) => trigger.kind === "task_end"));
    const toolEvidence = memory
      .listEvidence(fixture.roleId)
      .find((item) => item.sourceKind === "tool_result");
    assert.ok(toolEvidence);
    assert.equal(toolEvidence.taskId, task.taskId);
    assert.equal(toolEvidence.executionId, execution.executionId);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("no threshold trigger below the 80-message / 24h-idle boundaries", () => {
  const fixture = createRole();
  try {
    const messageIds = Array.from({ length: 79 }, (_, index) =>
      addMessage(fixture, `边界消息 ${index + 1}`, "2026-11-03T09:30:00.000Z"),
    );
    registerMessages(fixture, messageIds);
    const { service, memory } = createService(fixture, [], {
      now: () => new Date("2026-11-03T10:00:00.000Z"),
    });
    service.onEvidenceRegistered(fixture.roleId);
    const triggers = memory.listPendingTriggers(fixture.roleId);
    assert.equal(
      triggers.some((trigger) => trigger.kind === "message_threshold"),
      false,
    );
    assert.equal(triggers.some((trigger) => trigger.kind === "idle"), false);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("claims preserve the speaker, partial knowledge and a cherished one-time detail across revisions", async () => {
  const fixture = createRole();
  const at = "2026-10-28T01:10:00.000Z";
  try {
    const quote = "那年是我姐姐喜欢栀子花。";
    registerMessages(fixture, [addMessage(fixture, quote, at)]);
    const memory = new MemoryStore(fixture.store.db);
    const evidenceId = memory.listEvidence(fixture.roleId)[0]!.evidenceId;
    const common = {
      op: "create_event", localKey: "flower", title: "栀子花", summary: "说起那年的花",
      occurredAtStart: at, experienceDate: "2026-10-28", evidenceIds: [evidenceId],
    };
    const claims = [
      { kind: "user_quote", text: "喜欢栀子花", evidenceId },
      { kind: "cherished_detail", text: "栀子花与姐姐的联结", evidenceId },
      { kind: "unknown", text: "姐姐今天是否仍然喜欢", evidenceId },
    ];
    const first = createService(fixture, [{ operations: [{ ...common, claims }] }]);
    assert.equal((await first.service.runBatch(fixture.roleId)).status, "completed");
    assert.equal(first.model.requests[0]?.evidence[0]?.sender, "user");
    const event = memory.listEvents(fixture.roleId)[0]!;
    assert.equal(memory.getEvidenceDetail(fixture.roleId, evidenceId).sender, "user");
    assert.deepEqual(memory.listEventClaims(fixture.roleId, event.eventId).map(c => c.learnedAt), [at, at, null]);
    assert.equal(memory.listEventClaims(fixture.roleId, event.eventId)[0]?.quoteContext, quote);
    assert.deepEqual(memory.listRefineCandidates(fixture.roleId, 500).map(item => item.eventId), [event.eventId]);
    assert.match(memory.getSearchDocument(fixture.roleId, "event", event.eventId)!.body, /姐姐的联结/);

    const later = "2026-11-01T08:00:00.000Z";
    const reply = addMessage(fixture, "我还记得你说起的栀子花。", later);
    fixture.store.db.prepare("UPDATE messages SET sender = 'assistant', status = 'completed' WHERE message_id = ?").run(reply);
    registerMessages(fixture, [reply]);
    const secondId = memory.listEvidence(fixture.roleId).find(item => item.sourceId === reply)!.evidenceId;
    const second = createService(fixture, [{ operations: [{
      op: "update_event", eventId: event.eventId, expectedVersion: 1, patch: {}, addEvidenceIds: [secondId],
      claims: [
        { kind: "shared_detail", text: "我还记得你说起的栀子花。", evidenceId: secondId },
        { kind: "reflection", text: "如今懂得这是姐姐的回忆", evidenceId: secondId },
      ],
    }] }]);
    assert.equal((await second.service.runBatch(fixture.roleId)).status, "completed");
    const saved = memory.listEventClaims(fixture.roleId, event.eventId);
    assert.equal(saved.length, 5);
    assert.equal(saved[4]?.sourceAt, later);
    assert.equal(saved[4]?.learnedAt, later);
    assert.equal(saved[4]?.recordedAt, "2026-11-03T10:00:00.000Z");
    assert.equal(saved[0]?.sourceSender, "user");
    assert.equal(saved[4]?.sourceSender, "assistant");
    assert.match(memory.getSearchDocument(fixture.roleId, "event", event.eventId)!.body, /据角色当时的发言） 如今懂得/);
    assert.deepEqual(memory.listEventSources(fixture.roleId, event.eventId).map(item => item.sender), ["user", "assistant"]);
    const refined = memory.refineEvent({roleId:fixture.roleId,events:[{eventId:event.eventId,expectedVersion:2}],
      summary:"谈到一种花和家人的联结。",now:"2026-12-01T12:00:00.000Z"});
    for (const rebuild of [false,true]) {
      if (rebuild) {
        fixture.store.db.exec("DELETE FROM memory_search_documents");
        rebuildTransferMemorySearch(fixture.store.db);
      }
      const doc = memory.getSearchDocument(fixture.roleId,"event",event.eventId)!;
      assert.match(doc.body,/栀子花与姐姐的联结/);
      assert.doesNotMatch(doc.body,/如今懂得|说起那年的花|姐姐今天是否仍然喜欢/);
      assert.ok(memory.getSearchDocument(fixture.roleId,"daily_summary",refined.summary.summaryId));
      assert.equal(memory.getEvidenceDetail(fixture.roleId,evidenceId).content,quote);
      assert.equal(memory.listEventClaims(fixture.roleId,event.eventId).length,5);
    }
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("formation rejects invented quotations and misattributed assistant quotes atomically", async () => {
  for (const sender of ["user", "assistant"]) {
    const fixture = createRole();
    try {
      const at = "2026-10-28T01:10:00.000Z";
      const id = addMessage(fixture, "那年是我姐姐喜欢栀子花。", at);
      // 模拟已发布的角色消息，不能把待处理的用户输入仅改发送者后当作角色原话。
      if (sender === "assistant") {
        fixture.store.db.prepare("UPDATE messages SET sender = 'assistant', status = 'completed' WHERE message_id = ?").run(id);
      }
      registerMessages(fixture, [id]);
      const memory = new MemoryStore(fixture.store.db);
      const evidenceId = memory.listEvidence(fixture.roleId)[0]!.evidenceId;
      const { service } = createService(fixture, [{ operations: [{
        op: "create_event", localKey: "flower", title: "栀子花", summary: "回忆",
        occurredAtStart: at, experienceDate: "2026-10-28", evidenceIds: [evidenceId],
        claims: [{ kind: "user_quote", text: sender === "user" ? "我一直喜欢栀子花。" : "那年是我姐姐喜欢栀子花。", evidenceId }],
      }] }]);
      assert.equal((await service.runBatch(fixture.roleId)).status, "failed");
      assert.deepEqual(memory.listEvents(fixture.roleId), []);
    } finally {
      fixture.store.close();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("old growth episodes return by topic and later evidence revises a scoped practice", async () => {
  const fixture = createRole();
  try {
    const at = "2026-10-28T01:10:00.000Z";
    const later = "2026-11-02T08:00:00.000Z";
    registerMessages(fixture, [addMessage(fixture, "旧书估价看版次，核对后查出了误差。", at)]);
    const memory = new MemoryStore(fixture.store.db);
    const evidenceId = memory.listEvidence(fixture.roleId)[0]!.evidenceId;
    const first = createService(fixture, [{ operations: [{
      op: "create_event", localKey: "pricing", title: "辨别版本", summary: "一次估价经历",
      tags: { topic: ["旧书估价"] }, occurredAtStart: at, experienceDate: "2026-10-28",
      evidenceIds: [evidenceId], claims: [{
        kind: "practice", text: "先看版次", practice: { key: "版本核对", scope: "旧书估价", outcome: "解释了价差" }, evidenceId,
      }, { kind: "interest", text: "好奇扉页落款是谁", evidenceId }],
    }] }]);
    assert.equal((await first.service.runBatch(fixture.roleId)).status, "completed");
    const eventId = memory.listEvents(fixture.roleId)[0]!.eventId;
    for (let i = 0; i < 21; i++) {
      memory.createEvent({
        roleId: fixture.roleId, title: "散步" + i, summary: "沿河岸散步", subjectiveExperience: "",
        occurredAtStart: later, occurredAtEnd: null, experienceDate: "2026-11-02", tags: {},
        evidenceIds: [], currentRound: 2, now: "2026-11-05T00:00:00.000Z",
      });
    }
    assert.ok(!memory.listRecentEvents(fixture.roleId).some(item => item.eventId === eventId));
    const source = addMessage(fixture, "旧书估价时，补拍版权页才分清印次。", later);
    registerMessages(fixture, [source]);
    const nextId = memory.listEvidence(fixture.roleId).find(item => item.sourceId === source)!.evidenceId;
    const second = createService(fixture, [{ operations: [{
      op: "update_event", eventId, expectedVersion: 1, patch: {}, addEvidenceIds: [nextId],
      claims: [{ kind: "practice", text: "先核对版权页", practice: {
        key: "版本核对", scope: "版权页不清时请补拍", outcome: "分清了印次",
      }, evidenceId: nextId }],
    }, {
      op: "create_event", localKey: "new-interest", title: "查扉页的落款", summary: "重拾旧书上的疑问",
      occurredAtStart: later, experienceDate: "2026-11-02", evidenceIds: [nextId],
      claims: [{ kind: "reflection", text: "从估价经历追溯疑问的起点", relatedEventId: eventId, evidenceId: nextId }],
    }] }]);
    assert.equal((await second.service.runBatch(fixture.roleId)).status, "completed");
    assert.deepEqual(second.model.requests[0]?.relatedEvents[0]?.practiceKeys, ["版本核对"]);
    const searchBody = memory.getSearchDocument(fixture.roleId, "event", eventId)!.body;
    assert.match(searchBody, /版权页不清时请补拍/);
    assert.doesNotMatch(searchBody, /先看版次/);
    const history = memory.listEventClaims(fixture.roleId, eventId);
    assert.deepEqual(history.filter(claim => claim.practice).map(claim => claim.sourceAt), [at, later]);
    const linked = memory.listEvents(fixture.roleId).find(event => event.title === "查扉页的落款")!;
    assert.equal(memory.listEventClaims(fixture.roleId, linked.eventId)[0]!.relatedEventId, eventId);
    assert.deepEqual(memory.listRelatedGrowthEvents(fixture.roleId, eventId), [linked.eventId]);
    assert.deepEqual(memory.listRelatedGrowthEvents(fixture.roleId, linked.eventId), [eventId]);
    // 迟到的旧证据仍写入历史，不能倒置今天实际采用的方法。
    const oldAt = "2026-10-25T08:00:00.000Z";
    const delayed = addMessage(fixture, "旧书估价，曾按封面辨别。", oldAt);
    registerMessages(fixture, [delayed]);
    const oldId = memory.listEvidence(fixture.roleId).find(item => item.sourceId === delayed)!.evidenceId;
    const third = createService(fixture, [{ operations: [{
      op: "update_event", eventId, expectedVersion: 2, patch: {}, addEvidenceIds: [oldId],
      claims: [{ kind: "practice", text: "比较封面",
        practice: { key: "版本核对", scope: "封面齐全时", outcome: "只辨认出书系" }, evidenceId: oldId }],
    }] }]);
    assert.equal((await third.service.runBatch(fixture.roleId)).status, "completed");
    const current = memory.getSearchDocument(fixture.roleId, "event", eventId)!.body;
    assert.match(current, /先核对版权页/);
    assert.doesNotMatch(current, /比较封面/);
    assert.ok(memory.listEventClaims(fixture.roleId, eventId).some(claim => claim.text === "比较封面"));
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("引用角色的旧承诺不属于用户本次原话，同一消息中的真实答复仍可验证", async () => {
  for (const quoted of [true, false]) {
    const fixture = createRole();
    try {
      const at = "2026-11-03T08:00:00.000Z";
      const text = "我答应帮忙搬家。";
      const old = addMessage(fixture, text, at);
      fixture.store.db.prepare("UPDATE messages SET sender='assistant',status='completed' WHERE message_id=?").run(old);
      const reply = "🕰️我只答应去借车。";
      const { message } = fixture.store.submitMessage(fixture.roleId, fixture.windowId, {
        content: reply, submissionId: randomUUID(), sourcePlatform: "nowadays",
        references: [{ targetKind: "message", messageId: old, excerpt: text }],
      });
      registerMessages(fixture, [message.messageId]);
      const { service, memory, model } = createService(fixture, [(input: MemoryFormationInput) => {
        const evidenceId = input.evidence[0]!.evidenceId;
        return { operations: [{
          op: "create_event", localKey: "move", title: "分工", summary: "讨论搬家",
          occurredAtStart: at, experienceDate: "2026-11-03", evidenceIds: [evidenceId],
          claims: [{ kind: "user_quote", text: quoted ? text : "答应去借车", evidenceId }],
        }] };
      }]);
      const result = await service.runBatch(fixture.roleId);
      assert.ok(model.requests[0]!.evidence[0]!.content.includes(text));
      assert.equal(result.status, quoted ? "failed" : "completed");
      const events = memory.listEvents(fixture.roleId);
      if (quoted) {
        assert.equal(result.errorCode, "MEMORY_OPERATION_INVALID");
        assert.equal(events.length, 0);
      } else {
        assert.equal(memory.listEventClaims(fixture.roleId, events[0]!.eventId)[0]?.quoteContext, reply);
      }
    } finally {
      fixture.store.close();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("整理和增补均按证据归属区别角色承诺、本人请求与用户的有条件答复", async () => {
  const fixture = createRole();
  try {
    const at = "2026-11-03T08:00:00.000Z";
    const roleText = "如果雨停了，我答应去取车。你明天能帮我搬行李吗？";
    const sent = addMessage(fixture, roleText, at);
    fixture.store.db.prepare("UPDATE messages SET sender='assistant',status='completed' WHERE message_id=?").run(sent);
    registerMessages(fixture, [sent]);
    const memory = new MemoryStore(fixture.store.db);
    const evidenceId = memory.listEvidence(fixture.roleId)[0]!.evidenceId;
    const first = createService(fixture, [{ operations: [{
      op: "create_event", localKey: "trip", title: "出行", summary: "讨论出门的安排",
      occurredAtStart: at, experienceDate: "2026-11-03", evidenceIds: [evidenceId],
      claims: [
        { kind: "commitment", text: "我答应去取车", evidenceId },
        { kind: "observation", text: "用户已搬好行李", evidenceId },
        { kind: "commitment", text: "用户已同意搬行李", evidenceId },
      ],
    }] }]);
    assert.equal((await first.service.runBatch(fixture.roleId)).status, "completed");
    const event = memory.listEvents(fixture.roleId)[0]!;
    const claims = memory.listEventClaims(fixture.roleId, event.eventId);
    assert.deepEqual(claims.filter(c => c.kind === "commitment").map(c => c.quoteContext), ["如果雨停了，我答应去取车。"]);
    assert.equal(claims.some(c => c.kind === "observation"), false);
    const doc = memory.getSearchDocument(fixture.roleId, "event", event.eventId)!;
    assert.match(doc.body, /角色承诺.*如果雨停了，我答应去取车。/u);
    assert.doesNotMatch(doc.body, /用户已同意|用户已搬好/u);

    const answer = "时间能错开的话，我答应帮你搬行李，其他的暂时不行。";
    const reply = addMessage(fixture, answer, at);
    registerMessages(fixture, [reply]);
    const nextId = memory.listEvidence(fixture.roleId).find(item => item.sourceId === reply)!.evidenceId;
    const second = createService(fixture, [{ operations: [{
      op: "update_event", eventId: event.eventId, expectedVersion: 1, patch: {}, addEvidenceIds: [nextId],
      claims: [{ kind: "commitment", text: "答应帮你搬行李", evidenceId: nextId }],
    }] }]);
    assert.equal((await second.service.runBatch(fixture.roleId)).status, "completed");
    const userClaim = memory.listEventClaims(fixture.roleId, event.eventId).find(c => c.evidenceId === nextId)!;
    assert.equal(userClaim.kind, "user_quote");
    assert.equal(userClaim.quoteContext, answer);
    const refreshed = memory.getSearchDocument(fixture.roleId, "event", event.eventId)!;
    assert.match(refreshed.body, /用户原话.*时间能错开的话，我答应帮你搬行李，其他的暂时不行。/u);
    assert.doesNotMatch(refreshed.body, /角色承诺.*搬行李/u);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("角色已讲原话的短引保留否定和先决条件，不能把有条件的打算检索成承诺", async () => {
  const fixture = createRole();
  try {
    const at = "2026-11-03T08:00:00.000Z";
    const id = addMessage(fixture, "我有个想法。除非先排练，不然我不会同意合唱。下一首稍后再说。", at);
    fixture.store.db.prepare("UPDATE messages SET sender='assistant', status='completed' WHERE message_id=?").run(id);
    registerMessages(fixture, [id]);
    const memory = new MemoryStore(fixture.store.db);
    const evidenceId = memory.listEvidence(fixture.roleId)[0]!.evidenceId;
    const { service } = createService(fixture, [{ operations: [{
      op: "create_event", localKey: "choir", title: "合唱", summary: "讨论演出",
      occurredAtStart: at, experienceDate: "2026-11-03", evidenceIds: [evidenceId],
      claims: [{ kind: "shared_detail", text: "同意合唱", evidenceId }],
    }] }]);
    assert.equal((await service.runBatch(fixture.roleId)).status, "completed");
    const event = memory.listEvents(fixture.roleId)[0]!;
    assert.equal(memory.listEventClaims(fixture.roleId, event.eventId)[0]?.quoteContext, "除非先排练，不然我不会同意合唱。");
    const doc = memory.getSearchDocument(fixture.roleId, "event", event.eventId)!;
    assert.match(doc.body, /据角色当时的发言） 除非先排练，不然我不会同意合唱/u);
    assert.doesNotMatch(doc.body, /下一首|有个想法/u);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("shared details only record the delivered part of replies in user-visible windows", async () => {
  for (const [source, status, quote, allowed] of [
    ["nowadays", "interrupted", "我只讲到这里", true],
    ["nowadays", "interrupted", "尚未输出的下一句", false],
    ["nowadays-autonomy", "completed", "我只讲到这里", false],
    ["nowadays-autonomy", "interrupted", "我只讲到这里", false],
  ] as const) {
    const fixture = createRole();
    try {
      const window = fixture.store.getOrCreateWindow({ roleId: fixture.roleId, kind: "custom", source });
      const at = "2026-11-03T08:00:00.000Z";
      const id = addMessage(fixture, "我只讲到这里", at, window.windowId);
      fixture.store.db.prepare("UPDATE messages SET sender='assistant', status=? WHERE message_id=?").run(status, id);
      registerMessages(fixture, [id]);
      const memory = new MemoryStore(fixture.store.db);
      const evidenceId = memory.listEvidence(fixture.roleId)[0]!.evidenceId;
      const { service, model } = createService(fixture, [{ operations: [{
        op: "create_event", localKey: "shared", title: "已讲部分", summary: "当日对话",
        occurredAtStart: at, experienceDate: "2026-11-03", evidenceIds: [evidenceId],
        claims: [{ kind: "shared_detail", text: quote, evidenceId }],
      }] }]);
      assert.equal((await service.runBatch(fixture.roleId)).status, allowed ? "completed" : "failed");
      assert.equal(model.requests[0]?.evidence[0]?.publishedReply, source === "nowadays");
      assert.equal(model.requests[0]?.roleName, "记忆验证角色");
      assert.equal(memory.listEvents(fixture.roleId).length, allowed ? 1 : 0);
    } finally {
      fixture.store.close();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("DL-223 retainWindowBaseMessages=60 holds back newest 60 on threshold and releases remaining on 24h idle", async () => {
  const fixture = createRole();
  try {
    const startMs = Date.parse("2026-11-03T08:00:00.000Z");
    const ids = Array.from({ length: 80 }, (_, index) =>
      addMessage(
        fixture,
        `长聊记录 ${index + 1}`,
        new Date(startMs + index * 1000).toISOString(),
      ),
    );
    registerMessages(fixture, ids);

    let clockMs = startMs + 80 * 1000;
    const formedInputs: MemoryFormationInput[] = [];
    const memory = new MemoryStore(fixture.store.db);
    const service = new MemoryService(
      memory,
      {
        async form(input) {
          formedInputs.push(input);
          const first = input.evidence[0]!;
          return {
            operations: [
              {
                op: "create_event",
                localKey: `ev-${formedInputs.length}`,
                title: `阶段记录 ${formedInputs.length}`,
                summary: `整理 ${input.evidence.length} 条记录`,
                occurredAtStart: first.occurredAt,
                experienceDate: first.localDate,
                evidenceIds: input.evidence.map((item) => item.evidenceId),
              },
            ],
          };
        },
      },
      {
        retainWindowBaseMessages: 60,
        windowBaseMessages: 60,
        triggerStepMessages: 20,
        now: () => new Date(clockMs),
      },
    );

    service.onEvidenceRegistered(fixture.roleId);
    const firstDrain = await service.runPending(fixture.roleId);
    assert.equal(firstDrain.status, "completed");
    // 80 条消息仅整理最早溢出的 20 条，最新 60 条保留待整理状态。
    assert.equal(formedInputs.length, 1);
    assert.equal(formedInputs[0]!.evidence.length, 20);
    assert.equal(
      formedInputs[0]!.evidence[0]!.content,
      "长聊记录 1",
    );
    assert.equal(
      formedInputs[0]!.evidence[19]!.content,
      "长聊记录 20",
    );
    const pendingAfterThreshold = memory
      .listEvidence(fixture.roleId)
      .filter((item) => item.processingStatus === "pending");
    assert.equal(pendingAfterThreshold.length, 60);

    // 跨日 24 小时无新消息触发 idle 兜底，清空剩余 60 条待整理证据并保留窗口原始消息。
    clockMs = Date.parse(new Date(startMs + 79 * 1000).toISOString()) + 86_400_000;
    service.checkIdle(fixture.roleId);
    assert.deepEqual(
      memory.listPendingTriggers(fixture.roleId).map((t) => t.kind),
      ["idle"],
    );
    const secondDrain = await service.runPending(fixture.roleId);
    assert.equal(secondDrain.status, "completed");
    assert.equal(
      memory.listEvidence(fixture.roleId).filter((i) => i.processingStatus === "pending").length,
      0,
    );
    const msgCount = (
      fixture.store.db.prepare("SELECT COUNT(*) AS count FROM messages WHERE window_id = ?").get(fixture.windowId) as { count: number }
    ).count;
    assert.equal(msgCount, 80);
  } finally {
    fixture.store.close();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("阶段三 #12：冷启动 16 条首轮轻整理 + 4 条留存、空结果不死循环，高价值线索 8 条快速通道", async () => {
  // 1) 普通冷启动：15 条不触发，16 条触发并整理最早 12 条、留存最新 4 条，完成后切回 80 条稳态
  const cold = createRole();
  try {
    const startMs = Date.parse("2026-11-05T08:00:00.000Z");
    const ids15 = Array.from({ length: 15 }, (_, i) =>
      addMessage(cold, `日常寒暄第 ${i + 1} 句`, new Date(startMs + i * 1000).toISOString()),
    );
    registerMessages(cold, ids15);
    const formedInputs: MemoryFormationInput[] = [];
    const memory = new MemoryStore(cold.store.db);
    let returnEmpty = false;
    const service = new MemoryService(
      memory,
      {
        async form(input) {
          formedInputs.push(input);
          if (returnEmpty) return { operations: [] };
          const first = input.evidence[0]!;
          return {
            operations: [{
              op: "create_event",
              localKey: `cold-${formedInputs.length}`,
              title: "冷启动首忆",
              summary: `整理 ${input.evidence.length} 条`,
              occurredAtStart: first.occurredAt,
              experienceDate: first.localDate,
              evidenceIds: input.evidence.map(e => e.evidenceId),
            }],
          };
        },
      },
      {
        windowBaseMessages: 60,
        triggerStepMessages: 20,
        retainWindowBaseMessages: 60,
        coldStartMessages: 16,
        coldStartRetainMessages: 4,
        now: () => new Date(startMs + 30_000),
      },
    );

    service.onEvidenceRegistered(cold.roleId);
    assert.equal(memory.listPendingTriggers(cold.roleId).length, 0);

    const sixteenth = addMessage(cold, "日常寒暄第 16 句", new Date(startMs + 16_000).toISOString());
    registerMessages(cold, [sixteenth]);
    service.onEvidenceRegistered(cold.roleId);
    assert.deepEqual(memory.listPendingTriggers(cold.roleId).map(t => t.kind), ["message_threshold"]);

    // 即使首轮返回空 operations，完成后也应结束冷启动、切回稳态阈值，防止死循环
    returnEmpty = true;
    const drain = await service.runPending(cold.roleId);
    assert.equal(drain.status, "completed");
    assert.equal(formedInputs.length, 1);
    assert.equal(formedInputs[0]!.evidence.length, 12);
    assert.equal(memory.listEvidence(cold.roleId).filter(e => e.processingStatus === "pending").length, 4);

    const next20 = Array.from({ length: 20 }, (_, i) =>
      addMessage(cold, `稳态消息 ${i + 1}`, new Date(startMs + (20 + i) * 1000).toISOString()),
    );
    registerMessages(cold, next20);
    service.onEvidenceRegistered(cold.roleId);
    assert.equal(memory.listPendingTriggers(cold.roleId).length, 0, "冷启动完成后 24 条待整理消息不得再次触发冷启动");
  } finally {
    cold.store.close();
    fs.rmSync(cold.root, { recursive: true, force: true });
  }

  // 2) 高价值线索快速通道：线索落在可入批前缀时 8 条即触发；若仅落在最新 4 条留存区则先不空跑
  const fast = createRole();
  try {
    const startMs = Date.parse("2026-11-05T09:00:00.000Z");
    const memory = new MemoryStore(fast.store.db);
    const service = new MemoryService(memory, new ScriptedMemoryModel([]), {
      windowBaseMessages: 60,
      triggerStepMessages: 20,
      retainWindowBaseMessages: 60,
      coldStartMessages: 16,
      coldStartFastTrackMessages: 8,
      coldStartRetainMessages: 4,
      now: () => new Date(startMs + 30_000),
    });

    const inRetainedTail = Array.from({ length: 8 }, (_, i) =>
      addMessage(
        fast,
        i === 6 ? "记住我对花生过敏。" : `普通闲聊 ${i + 1}`,
        new Date(startMs + i * 1000).toISOString(),
      ),
    );
    registerMessages(fast, inRetainedTail);
    service.onEvidenceRegistered(fast.roleId);
    assert.equal(memory.listPendingTriggers(fast.roleId).length, 0, "高价值线索尚在留存尾窗时不提前空跑");

    // 再来 3 条普通消息把“花生过敏”推入可入批前缀，立即触发快速通道
    const pushMore = Array.from({ length: 3 }, (_, i) =>
      addMessage(fast, `继续聊 ${i + 1}`, new Date(startMs + (10 + i) * 1000).toISOString()),
    );
    registerMessages(fast, pushMore);
    service.onEvidenceRegistered(fast.roleId);
    assert.deepEqual(memory.listPendingTriggers(fast.roleId).map(t => t.kind), ["message_threshold"]);
  } finally {
    fast.store.close();
    fs.rmSync(fast.root, { recursive: true, force: true });
  }

  // 3) Codex M12-1：多窗口并存时高价值触发窗口优先领取，真正拆分为 >=2 预算批且中断重启后仍恢复冷启动消化花生过敏
  const multi = createRole();
  try {
    const startMs = Date.parse("2026-11-05T10:00:00.000Z");
    const winB = multi.store.createWindow({ roleId: multi.roleId, kind: "custom", source: "nowadays" }).windowId;
    // 窗口 A 先产生 5 条普通消息
    const winAIds = Array.from({ length: 5 }, (_, i) =>
      addMessage(multi, `窗口A闲聊 ${i + 1}`, new Date(startMs + i * 1000).toISOString(), multi.windowId),
    );
    // 窗口 B 随后产生 8 条消息：第 1 条 > 1000 字强制拆批，第 2 条含高价值“记住我对花生过敏”
    const winBIds = Array.from({ length: 8 }, (_, i) =>
      addMessage(
        multi,
        i === 0 ? "长铺垫".repeat(340) : i === 1 ? "记住我对花生过敏。" : `窗口B后续 ${i + 1}`,
        new Date(startMs + (10 + i) * 1000).toISOString(),
        winB,
      ),
    );
    registerMessages(multi, [...winAIds, ...winBIds]);

    const memory = new MemoryStore(multi.store.db);
    const seenContents: string[] = [];
    const makeSvc = () => new MemoryService(
      memory,
      {
        async form(input) {
          for (const ev of input.evidence) seenContents.push(ev.content);
          return { operations: [] };
        },
      },
      {
        budgetChars: 1000,
        outputReserveChars: 100,
        windowBaseMessages: 60,
        triggerStepMessages: 20,
        retainWindowBaseMessages: 60,
        coldStartMessages: 16,
        coldStartFastTrackMessages: 8,
        coldStartRetainMessages: 4,
        now: () => new Date(startMs + 60_000),
      },
    );

    const svc1 = makeSvc();
    svc1.onEvidenceRegistered(multi.roleId);
    // 模拟首批（第 1 条 1020 字）完成后发生进程中断（直接调用单批 runBatch，不跑完 runPending），
    // 验证未消费触发保留且重启后新实例的 runPending 仍恢复冷启动完成第 2 批消化“花生过敏”
    const firstBatch = await svc1.runBatch(multi.roleId, {
      preferredWindowIds: [winB],
      coldStartWindowIds: [winB],
      fromRunPending: true,
    });
    assert.equal(firstBatch.status, "completed");
    assert.equal(firstBatch.evidenceProcessed, 1, "第 1 条超 1000 字必须真实拆分为独立首批");
    assert.equal(memory.hasCompletedEvidenceBatch(multi.roleId), true);
    assert.equal(memory.listPendingTriggers(multi.roleId).length, 1, "拆批未耗尽目标窗口时不得提前消费冷启动触发");

    // 模拟进程重启后的全新 MemoryService 实例
    const svc2 = makeSvc();
    svc2.onEvidenceRegistered(multi.roleId);
    const drain = await svc2.runPending(multi.roleId);
    assert.equal(drain.status, "completed");
    assert.ok(drain.batches.length >= 1);
    assert.ok(seenContents.some(c => c.includes("记住我对花生过敏")), "拆批中断重启后仍须恢复冷启动整理花生过敏信息");
    assert.ok(!seenContents.some(c => c.includes("窗口A闲聊")), "未触发的窗口 A 不得抢占或被顺带冷启动整理");
    assert.equal(memory.listPendingTriggers(multi.roleId).length, 0, "耗尽目标窗口可入批消息后应消费触发");
  } finally {
    multi.store.close();
    fs.rmSync(multi.root, { recursive: true, force: true });
  }

  // 4) Codex M12-1 反例 A：新角色仅有窗口 B 的 task_end 触发时，绝不得放低无关窗口 A 的 60 条留存线
  const taskOnly = createRole();
  try {
    const startMs = Date.parse("2026-11-05T11:00:00.000Z");
    const winB = taskOnly.store.createWindow({ roleId: taskOnly.roleId, kind: "custom", source: "nowadays" }).windowId;
    const winAIds = Array.from({ length: 5 }, (_, i) =>
      addMessage(taskOnly, `无关窗口A消息 ${i + 1}`, new Date(startMs + i * 1000).toISOString(), taskOnly.windowId),
    );
    registerMessages(taskOnly, winAIds);
    const task = taskOnly.store.createTask({
      roleId: taskOnly.roleId,
      goal: "检查任务笔记",
    });
    const execution = taskOnly.store.createExecution({
      roleId: taskOnly.roleId,
      windowId: winB,
      triggerType: "user_message",
    });
    taskOnly.store.linkExecutionTask({
      roleId: taskOnly.roleId,
      executionId: execution.executionId,
      taskId: task.taskId,
      relation: "initiates",
    });
    const call = taskOnly.store.beginToolCall({
      roleId: taskOnly.roleId,
      taskId: task.taskId,
      executionId: execution.executionId,
      stepKey: "task-only-step",
      toolName: "local_note_write",
      args: { path: "task.md" },
    });
    taskOnly.store.saveToolResult({
      roleId: taskOnly.roleId,
      toolCallId: call.toolCall.toolCallId,
      status: "success",
      rawResponse: { saved: true, note: "任务工具结果" },
    });

    const memory = new MemoryStore(taskOnly.store.db);
    const seenContents: string[] = [];
    const svc = new MemoryService(
      memory,
      {
        async form(input) {
          for (const ev of input.evidence) seenContents.push(ev.content);
          return { operations: [] };
        },
      },
      {
        budgetChars: 2000,
        outputReserveChars: 100,
        windowBaseMessages: 60,
        triggerStepMessages: 20,
        retainWindowBaseMessages: 60,
        coldStartMessages: 16,
        coldStartFastTrackMessages: 8,
        coldStartRetainMessages: 4,
        now: () => new Date(startMs + 60_000),
      },
    );
    svc.onTaskFinished(taskOnly.roleId, task.taskId);
    const drain = await svc.runPending(taskOnly.roleId);
    assert.equal(drain.status, "completed");
    assert.ok(seenContents.some(c => c.includes("任务工具结果")));
    assert.ok(!seenContents.some(c => c.includes("无关窗口A消息")), "仅 task_end 触发时不得顺带按冷启动留存整理无关窗口 A");
  } finally {
    taskOnly.store.close();
    fs.rmSync(taskOnly.root, { recursive: true, force: true });
  }

  // 5) Codex R3 M12-1：双窗口同时高价值冷启动在 A 首批后中断重启 + includeRefinement:true，B 绝不丢失冷启动资格；且 61 条首批后剩 60 条重启仍完成冷启动
  const dualCold = createRole();
  try {
    const startMs = Date.parse("2026-11-05T12:00:00.000Z");
    const winB = dualCold.store.createWindow({ roleId: dualCold.roleId, kind: "custom", source: "nowadays" }).windowId;
    const winAIds = Array.from({ length: 8 }, (_, i) =>
      addMessage(
        dualCold,
        i === 0 ? "甲铺垫".repeat(340) : i === 1 ? "记住窗口A对花生过敏。" : `窗口A后续 ${i + 1}`,
        new Date(startMs + i * 1000).toISOString(),
        dualCold.windowId,
      ),
    );
    const winBIds = Array.from({ length: 8 }, (_, i) =>
      addMessage(
        dualCold,
        i === 0 ? "乙铺垫".repeat(340) : i === 1 ? "记住窗口B对芒果过敏。" : `窗口B后续 ${i + 1}`,
        new Date(startMs + (20 + i) * 1000).toISOString(),
        winB,
      ),
    );
    registerMessages(dualCold, [...winAIds, ...winBIds]);

    const memory = new MemoryStore(dualCold.store.db);
    const seenContents: string[] = [];
    const makeSvc = () => new MemoryService(
      memory,
      {
        async form(input) {
          for (const ev of input.evidence) seenContents.push(ev.content);
          return { operations: [] };
        },
      },
      {
        budgetChars: 1000,
        outputReserveChars: 100,
        windowBaseMessages: 60,
        triggerStepMessages: 20,
        retainWindowBaseMessages: 60,
        coldStartMessages: 16,
        coldStartFastTrackMessages: 8,
        coldStartRetainMessages: 4,
        now: () => new Date(startMs + 60_000),
      },
    );
    const svc1 = makeSvc();
    svc1.onEvidenceRegistered(dualCold.roleId);
    assert.equal(memory.listPendingTriggers(dualCold.roleId).length, 2);
    // A 完成首批后中断
    const batchA1 = await svc1.runBatch(dualCold.roleId, {
      preferredWindowIds: [dualCold.windowId],
      coldStartWindowIds: [dualCold.windowId],
      fromRunPending: true,
    });
    assert.equal(batchA1.status, "completed");
    assert.equal(batchA1.evidenceProcessed, 1);

    // 模拟进程重启并以生产参数 includeRefinement: true 恢复
    const svc2 = makeSvc();
    const drain = await svc2.runPending(dualCold.roleId, { includeRefinement: true });
    assert.equal(drain.status, "completed");
    assert.ok(seenContents.some(c => c.includes("记住窗口A对花生过敏")), "重启后窗口 A 须消化剩余冷启动高价值消息");
    assert.ok(seenContents.some(c => c.includes("记住窗口B对芒果过敏")), "重启后未开跑的窗口 B 仍须保留冷启动资格并消化高价值消息");
    assert.equal(memory.listPendingTriggers(dualCold.roleId).length, 0);
  } finally {
    dualCold.store.close();
    fs.rmSync(dualCold.root, { recursive: true, force: true });
  }

  // 6) Codex R3 M12-1 反例 B：新角色一次登记 61 条消息，首批消耗 1 条后恰好剩 60 条，重启后仍按冷启动整理至留存 4 条
  const boundary61 = createRole();
  try {
    const startMs = Date.parse("2026-11-05T13:00:00.000Z");
    const ids = Array.from({ length: 61 }, (_, i) =>
      addMessage(
        boundary61,
        i === 0 ? "长开场".repeat(340) : `冷启动消息 ${i + 1}`,
        new Date(startMs + i * 1000).toISOString(),
      ),
    );
    registerMessages(boundary61, ids);
    const memory = new MemoryStore(boundary61.store.db);
    const makeSvc = () => new MemoryService(
      memory,
      { async form() { return { operations: [] }; } },
      {
        budgetChars: 1000,
        outputReserveChars: 100,
        windowBaseMessages: 60,
        triggerStepMessages: 20,
        retainWindowBaseMessages: 60,
        coldStartMessages: 16,
        coldStartFastTrackMessages: 8,
        coldStartRetainMessages: 4,
        now: () => new Date(startMs + 60_000),
      },
    );
    const svc1 = makeSvc();
    svc1.onEvidenceRegistered(boundary61.roleId);
    const first = await svc1.runBatch(boundary61.roleId, {
      preferredWindowIds: [boundary61.windowId],
      coldStartWindowIds: [boundary61.windowId],
      fromRunPending: true,
    });
    assert.equal(first.evidenceProcessed, 1);
    assert.equal(memory.pendingMessageStats(boundary61.roleId)[0]?.count, 60);

    const svc2 = makeSvc();
    const drain = await svc2.runPending(boundary61.roleId, { includeRefinement: true });
    assert.equal(drain.status, "completed");
    assert.equal(memory.pendingMessageStats(boundary61.roleId)[0]?.count, 4, "冷启动首批后恰好剩 60 条重启仍应完成至留存 4 条");
    assert.equal(memory.listPendingTriggers(boundary61.roleId).length, 0);
  } finally {
    boundary61.store.close();
    fs.rmSync(boundary61.root, { recursive: true, force: true });
  }
});
