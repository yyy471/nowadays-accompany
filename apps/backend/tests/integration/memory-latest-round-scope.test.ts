import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type Database from "better-sqlite3";
import { registerMessageEvidence } from "../../src/storage/memory/evidence.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

interface Fixture {
  root: string;
  store: RoleStore;
  roleId: string;
  windowId: string;
}

interface SeededRound {
  executionId: string;
  messageIds: string[];
}

const NOW = "2026-11-03T10:00:00.000Z";

function createFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-dl204-memory-"));
  const store = new RoleStore(path.join(root, "business.sqlite"), {
    timeZone: "Asia/Shanghai",
  });
  const created = store.createRoleRecord({
    roleId: randomUUID(),
    displayName: "末轮整理范围角色",
    definitionText: "用于验证直接对话末轮暂缓记忆整理。",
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

function cleanup(fixture: Fixture): void {
  fixture.store.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

function nextSequence(db: Database.Database, windowId: string): number {
  return (
    db
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM messages WHERE window_id = ?",
      )
      .get(windowId) as { next: number }
  ).next;
}

function insertMessage(
  fixture: Fixture,
  input: {
    windowId?: string;
    sender: "user" | "assistant";
    content: string;
    executionId: string | null;
    processedBy?: string | null;
    claimedBy?: string | null;
    deletedAt?: string | null;
  },
): string {
  const db = fixture.store.db;
  const windowId = input.windowId ?? fixture.windowId;
  const messageId = randomUUID();
  db.prepare(
    `INSERT INTO messages
       (message_id, window_id, sender, content, source_platform, status, sequence,
        submission_id, submission_hash, created_at, updated_at, execution_id,
        claimed_by_execution_id, processed_by_execution_id, deleted_at)
     VALUES (?, ?, ?, ?, 'nowadays', ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
  ).run(
    messageId,
    windowId,
    input.sender,
    input.content,
    input.sender === "assistant" ? "completed" : "received",
    nextSequence(db, windowId),
    NOW,
    NOW,
    input.executionId,
    input.claimedBy ?? null,
    input.processedBy ?? null,
    input.deletedAt ?? null,
  );
  return messageId;
}

function createExecution(
  fixture: Fixture,
  windowId = fixture.windowId,
  triggerType: "user_message" | "tool_result" = "user_message",
): string {
  const execution = fixture.store.createExecution({
    roleId: fixture.roleId,
    windowId,
    triggerType,
  });
  fixture.store.db
    .prepare("UPDATE executions SET status = 'completed' WHERE execution_id = ?")
    .run(execution.executionId);
  return execution.executionId;
}

/** 建立一轮：用户消息先由执行处理，再落助手回复；无用户内容时即故事续写轮。 */
function seedRound(
  fixture: Fixture,
  input: {
    userContents?: readonly string[];
    reply?: string;
    windowId?: string;
    triggerType?: "user_message" | "tool_result";
  } = {},
): SeededRound {
  const windowId = input.windowId ?? fixture.windowId;
  const executionId = createExecution(
    fixture,
    windowId,
    input.userContents === undefined || input.userContents.length === 0
      ? (input.triggerType ?? "tool_result")
      : "user_message",
  );
  const messageIds: string[] = [];
  for (const content of input.userContents ?? []) {
    messageIds.push(
      insertMessage(fixture, {
        windowId,
        sender: "user",
        content,
        executionId,
        processedBy: executionId,
      }),
    );
  }
  if (input.reply !== undefined) {
    messageIds.push(
      insertMessage(fixture, {
        windowId,
        sender: "assistant",
        content: input.reply,
        executionId,
      }),
    );
  }
  registerMessageEvidence(fixture.store.db, {
    roleId: fixture.roleId,
    messageIds,
    executionId,
    timeZone: "Asia/Shanghai",
    now: NOW,
  });
  return { executionId, messageIds };
}

/** 进行中的一轮：连续输入已被同一执行领取，但助手回复尚未提交。 */
function seedInProgressRound(
  fixture: Fixture,
  contents: readonly string[],
  windowId = fixture.windowId,
): SeededRound {
  const execution = fixture.store.createExecution({
    roleId: fixture.roleId,
    windowId,
    triggerType: "user_message",
  });
  const messageIds = contents.map((content) =>
    insertMessage(fixture, {
      windowId,
      sender: "user",
      content,
      executionId: execution.executionId,
      claimedBy: execution.executionId,
    }),
  );
  registerMessageEvidence(fixture.store.db, {
    roleId: fixture.roleId,
    messageIds,
    executionId: execution.executionId,
    timeZone: "Asia/Shanghai",
    now: NOW,
  });
  return { executionId: execution.executionId, messageIds };
}

function evidenceIdsOf(
  fixture: Fixture,
  messageIds: readonly string[],
): string[] {
  if (messageIds.length === 0) {
    return [];
  }
  const placeholders = messageIds.map(() => "?").join(", ");
  return (
    fixture.store.db
      .prepare(
        `SELECT evidence_id FROM evidence_records
          WHERE role_id = ? AND source_kind = 'message'
            AND source_id IN (${placeholders})
          ORDER BY role_sequence ASC`,
      )
      .all(fixture.roleId, ...messageIds) as Array<{ evidence_id: string }>
  ).map((row) => row.evidence_id);
}

function startBatch(fixture: Fixture) {
  return new MemoryStore(fixture.store.db).startBatch({
    roleId: fixture.roleId,
    budgetChars: 100_000,
    outputReserveChars: 100,
    now: NOW,
  });
}

function finishBatch(
  fixture: Fixture,
  batchId: string,
  status: "completed" | "failed" = "completed",
): void {
  new MemoryStore(fixture.store.db).finishBatch({
    roleId: fixture.roleId,
    batchId,
    status,
    now: NOW,
  });
}

function selectEvidenceIds(fixture: Fixture): string[] {
  const started = startBatch(fixture);
  if (started === null) {
    return [];
  }
  const ids = started.evidence.map((item) => item.evidence.evidenceId);
  finishBatch(fixture, started.batch.batchId);
  return ids;
}

test("the latest direct-chat round is deferred, merged input stays one round and a newer round releases the old one", () => {
  const fixture = createFixture();
  try {
    const first = seedRound(fixture, {
      userContents: ["第一轮用户消息"],
      reply: "第一轮回复",
    });
    const second = seedRound(fixture, {
      userContents: ["第二轮连续输入一", "第二轮连续输入二"],
      reply: "第二轮回复",
    });

    // 候选计数与“待整理”查询同样屏蔽末轮证据。
    const memory = new MemoryStore(fixture.store.db);
    assert.deepEqual(
      memory.pendingMessageStats(fixture.roleId).map((stat) => stat.count),
      [2],
    );
    assert.equal(memory.getMemoryStatus(fixture.roleId).pendingEvidence, 2);

    // 只有最早的一轮被放行；最新轮及其合并的多条用户消息全部暂缓。
    assert.deepEqual(
      selectEvidenceIds(fixture),
      evidenceIdsOf(fixture, first.messageIds),
    );

    // 末轮证据仍处于待整理状态，未丢失也未提前整理。
    const statuses = fixture.store.db
      .prepare(
        `SELECT ep.status FROM evidence_processing ep
          JOIN evidence_records er ON er.evidence_id = ep.evidence_id
         WHERE er.source_id IN (?, ?, ?) ORDER BY er.role_sequence ASC`,
      )
      .all(...second.messageIds) as Array<{ status: string }>;
    assert.deepEqual(statuses.map((row) => row.status), [
      "pending",
      "pending",
      "pending",
    ]);

    // 连续输入进行中时仍视为同一轮：已领取但未提交的整轮证据继续暂缓，
    // 建立新一轮后上一轮（含其合并的多条输入）整体放行。
    const inProgress = seedInProgressRound(fixture, [
      "进行中连续输入一",
      "进行中连续输入二",
    ]);
    assert.deepEqual(
      selectEvidenceIds(fixture),
      evidenceIdsOf(fixture, second.messageIds),
    );
    const inProgressStatuses = fixture.store.db
      .prepare(
        `SELECT ep.status FROM evidence_processing ep
          JOIN evidence_records er ON er.evidence_id = ep.evidence_id
         WHERE er.source_id IN (?, ?) ORDER BY er.role_sequence ASC`,
      )
      .all(...inProgress.messageIds) as Array<{ status: string }>;
    assert.deepEqual(inProgressStatuses.map((row) => row.status), [
      "pending",
      "pending",
    ]);
  } finally {
    cleanup(fixture);
  }
});

test("story continuation without user messages is deferred like a normal round", () => {
  const fixture = createFixture();
  try {
    const story = seedRound(fixture, {
      reply: "故事自动推进的续写回复",
      triggerType: "tool_result",
    });
    assert.deepEqual(selectEvidenceIds(fixture), []);

    const next = seedRound(fixture, {
      userContents: ["故事里的用户输入"],
      reply: "故事新回复",
    });
    // 建立新一轮后，上一轮无用户的续写证据被放行，新轮继续暂缓。
    assert.deepEqual(
      selectEvidenceIds(fixture),
      evidenceIdsOf(fixture, story.messageIds),
    );
    assert.notDeepEqual(
      evidenceIdsOf(fixture, story.messageIds),
      evidenceIdsOf(fixture, next.messageIds),
    );
  } finally {
    cleanup(fixture);
  }
});

test("soft-deleted messages are shielded and deleting the whole latest round never reopens it", () => {
  const fixture = createFixture();
  try {
    const oldRound = seedRound(fixture, {
      userContents: ["旧轮用户消息"],
      reply: "旧轮回复",
    });
    const latest = seedRound(fixture, {
      userContents: ["末轮用户消息"],
      reply: "末轮回复",
    });

    // 删空末轮：末轮证据不再整理，已放行的旧轮照常整理。
    fixture.store.db
      .prepare("UPDATE messages SET deleted_at = ? WHERE message_id IN (?, ?)")
      .run(NOW, ...latest.messageIds);
    assert.deepEqual(
      selectEvidenceIds(fixture),
      evidenceIdsOf(fixture, oldRound.messageIds),
    );

    // 旧轮中软删的单条消息同样屏蔽，但不会连带删除同轮其余证据。
    fixture.store.db
      .prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?")
      .run(NOW, oldRound.messageIds[0]!);
    fixture.store.db
      .prepare(
        `UPDATE evidence_processing SET status = 'pending'
          WHERE evidence_id IN (?, ?)`,
      )
      .run(...evidenceIdsOf(fixture, oldRound.messageIds));
    assert.deepEqual(
      selectEvidenceIds(fixture),
      evidenceIdsOf(fixture, oldRound.messageIds.slice(1)),
    );
  } finally {
    cleanup(fixture);
  }
});

test("already processed evidence is protected and legacy evidence in the latest round is not rewritten", () => {
  const fixture = createFixture();
  try {
    const oldRound = seedRound(fixture, {
      userContents: ["存量已整理消息"],
      reply: "存量已整理回复",
    });
    fixture.store.db
      .prepare(
        `UPDATE evidence_processing SET status = 'processed'
          WHERE evidence_id IN (?, ?)`,
      )
      .run(...evidenceIdsOf(fixture, oldRound.messageIds));

    // 只有一轮时末轮全部暂缓；已整理证据不因屏蔽条件回退为待整理。
    assert.deepEqual(selectEvidenceIds(fixture), []);
    const processed = fixture.store.db
      .prepare(
        `SELECT ep.status FROM evidence_processing ep
          JOIN evidence_records er ON er.evidence_id = ep.evidence_id
         WHERE er.source_id IN (?, ?) ORDER BY er.role_sequence ASC`,
      )
      .all(...oldRound.messageIds) as Array<{ status: string }>;
    assert.deepEqual(processed.map((row) => row.status), [
      "processed",
      "processed",
    ]);

    // 接受新一轮后，旧轮仍保持已整理，新轮证据继续待整理。
    const latest = seedRound(fixture, {
      userContents: ["新一轮消息"],
      reply: "新一轮回复",
    });
    assert.deepEqual(selectEvidenceIds(fixture), []);
    const mixed = fixture.store.db
      .prepare(
        `SELECT ep.status FROM evidence_processing ep
          JOIN evidence_records er ON er.evidence_id = ep.evidence_id
         WHERE er.source_id IN (?, ?, ?, ?) ORDER BY er.role_sequence ASC`,
      )
      .all(...oldRound.messageIds, ...latest.messageIds) as Array<{
      status: string;
    }>;
    assert.deepEqual(mixed.map((row) => row.status), [
      "processed",
      "processed",
      "pending",
      "pending",
    ]);
    assert.equal(
      (
        fixture.store.db
          .prepare(
            "SELECT COUNT(*) AS count FROM memory_batches WHERE role_id = ?",
          )
          .get(fixture.roleId) as { count: number }
      ).count,
      0,
    );
  } finally {
    cleanup(fixture);
  }
});

test("autonomy windows and tool evidence keep the original organization scope", () => {
  const fixture = createFixture();
  try {
    const autonomyWindow = fixture.store.createWindow({
      roleId: fixture.roleId,
      kind: "custom",
      source: "nowadays-autonomy",
    });
    const autonomy = seedRound(fixture, {
      reply: "自主活动窗口里的主动分享",
      windowId: autonomyWindow.windowId,
      triggerType: "tool_result",
    });

    // 工具回执证据不属于对话轮次，仍按原规则整理。
    const toolEvidenceId = randomUUID();
    const roleSequence = (
      fixture.store.db
        .prepare(
          "SELECT COALESCE(MAX(role_sequence), 0) + 1 AS next FROM evidence_records WHERE role_id = ?",
        )
        .get(fixture.roleId) as { next: number }
    ).next;
    fixture.store.db
      .prepare(
        `INSERT INTO evidence_records
           (evidence_id, role_id, source_kind, source_id, window_id, task_id,
            execution_id, source_status, occurred_at, local_date, role_sequence, created_at)
         VALUES (?, ?, 'tool_result', ?, ?, NULL, NULL, 'success', ?, '2026-11-03', ?, ?)`,
      )
      .run(
        toolEvidenceId,
        fixture.roleId,
        randomUUID(),
        fixture.windowId,
        NOW,
        roleSequence,
        NOW,
      );
    fixture.store.db
      .prepare(
        "INSERT INTO evidence_processing (evidence_id, status, updated_at) VALUES (?, 'pending', ?)",
      )
      .run(toolEvidenceId, NOW);

    const selected = new Set<string>();
    for (let guard = 0; guard < 4; guard += 1) {
      const ids = selectEvidenceIds(fixture);
      if (ids.length === 0) {
        break;
      }
      for (const id of ids) {
        selected.add(id);
      }
    }
    const autonomyEvidence = evidenceIdsOf(fixture, autonomy.messageIds);
    assert.equal(autonomyEvidence.length, 1);
    assert.ok(selected.has(autonomyEvidence[0]!));
    assert.ok(selected.has(toolEvidenceId));
  } finally {
    cleanup(fixture);
  }
});
