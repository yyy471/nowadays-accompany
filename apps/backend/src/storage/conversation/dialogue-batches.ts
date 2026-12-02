import type Database from "better-sqlite3";

export interface DialogueBatch {
  batchId: string;
  roleId: string;
  windowId: string;
  afterSeq: number;
  upToSeq: number;
  messageCount: number;
  completedAt: string;
}

export const DEFERRED_DIALOGUE_BATCH_DUE_AT = "9999-12-31T23:59:59.999Z";

// 调用方已在回复提交事务内。只把本轮实际领取的来信及其回复登记到批次。
// 故事自动续写没有用户消息：此时 firstSeq 取真实助手回复序号，成员只含该回复。
export function observeDialogue(db: Database.Database, input: {
  roleId: string; windowId: string; executionId: string; replyId: string; replySeq: number;
  firstSeq: number; userCount: number; now: string; delayMs: number | null;
}): void {
  const {roleId, windowId, executionId, replySeq, firstSeq, now} = input;
  const open = db.prepare(`SELECT batch_id FROM observed_dialogue_batches
    WHERE role_id = ? AND window_id = ? AND delivered_at IS NULL AND due_at > ?
    ORDER BY completed_at DESC, rowid DESC LIMIT 1`).get(roleId, windowId, now) as {batch_id: string} | undefined;
  const batchId = open?.batch_id ?? `dialogue-${executionId}`;
  const dueAt = input.delayMs === null
    ? DEFERRED_DIALOGUE_BATCH_DUE_AT
    : new Date(Date.parse(now) + input.delayMs).toISOString();
  db.prepare(`INSERT INTO observed_dialogue_batches
    (batch_id, role_id, window_id, after_seq, up_to_seq, message_count, completed_at, due_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(batch_id) DO UPDATE SET
    after_seq = MIN(after_seq, excluded.after_seq), up_to_seq = MAX(up_to_seq, excluded.up_to_seq),
    message_count = message_count + excluded.message_count, completed_at = excluded.completed_at,
    due_at = excluded.due_at`).run(batchId, roleId, windowId, firstSeq - 1, replySeq, input.userCount + 1, now, dueAt);
  db.prepare(`INSERT INTO observed_dialogue_members (message_id, batch_id)
    SELECT message_id, ? FROM messages WHERE window_id = ? AND
    ((sender = 'user' AND processed_by_execution_id = ?) OR message_id = ?)`).run(batchId, windowId, executionId, input.replyId);
}

/**
 * DL-223：记忆整理批次完成后，把该窗口序号 <= maxMessageSeq 的未投递观察记录释放为立即可投递；
 * 仍留在 60 条保留窗内的高序号消息若处于同一待投递批次中，则拆出留在原滞留批次等待后续整理。
 */
export function releaseObservedDialogueBatchesForWindow(
  db: Database.Database,
  input: {
    roleId: string;
    windowId: string;
    maxMessageSeq: number;
    now: string;
  },
): number {
  return db.transaction(() => {
    const candidates = db
      .prepare(
        `SELECT batch_id, after_seq, up_to_seq, message_count, completed_at, due_at
           FROM observed_dialogue_batches
          WHERE role_id = ? AND window_id = ? AND delivered_at IS NULL AND due_at > ?
          ORDER BY completed_at ASC, rowid ASC`,
      )
      .all(input.roleId, input.windowId, input.now) as Array<{
        batch_id: string;
        after_seq: number;
        up_to_seq: number;
        message_count: number;
        completed_at: string;
        due_at: string;
      }>;
    let released = 0;
    for (const batch of candidates) {
      const members = db
        .prepare(
          `SELECT om.message_id, m.sequence
             FROM observed_dialogue_members om
             JOIN messages m ON m.message_id = om.message_id
            WHERE om.batch_id = ?
            ORDER BY m.sequence ASC`,
        )
        .all(batch.batch_id) as Array<{ message_id: string; sequence: number }>;
      if (members.length === 0) {
        if (batch.up_to_seq <= input.maxMessageSeq) {
          db.prepare("UPDATE observed_dialogue_batches SET due_at = ? WHERE batch_id = ?")
            .run(input.now, batch.batch_id);
          released += 1;
        }
        continue;
      }
      const ready = members.filter((m) => m.sequence <= input.maxMessageSeq);
      if (ready.length === 0) {
        continue;
      }
      const remaining = members.filter((m) => m.sequence > input.maxMessageSeq);
      if (remaining.length === 0) {
        db.prepare("UPDATE observed_dialogue_batches SET due_at = ? WHERE batch_id = ?")
          .run(input.now, batch.batch_id);
        released += 1;
        continue;
      }
      const readyMaxSeq = ready[ready.length - 1]!.sequence;
      let readyBatchId = `${batch.batch_id}-m${readyMaxSeq}`;
      let suffix = 1;
      while (db.prepare("SELECT 1 FROM observed_dialogue_batches WHERE batch_id = ?").get(readyBatchId)) {
        readyBatchId = `${batch.batch_id}-m${readyMaxSeq}-${suffix}`;
        suffix += 1;
      }
      db.prepare(
        `INSERT INTO observed_dialogue_batches
           (batch_id, role_id, window_id, after_seq, up_to_seq, message_count, completed_at, due_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        readyBatchId,
        input.roleId,
        input.windowId,
        ready[0]!.sequence - 1,
        readyMaxSeq,
        ready.length,
        batch.completed_at,
        input.now,
      );
      const placeholders = ready.map(() => "?").join(", ");
      db.prepare(
        `UPDATE observed_dialogue_members SET batch_id = ? WHERE message_id IN (${placeholders})`,
      ).run(readyBatchId, ...ready.map((m) => m.message_id));
      db.prepare(
        `UPDATE observed_dialogue_batches
            SET after_seq = ?, up_to_seq = ?, message_count = ?
          WHERE batch_id = ?`,
      ).run(
        remaining[0]!.sequence - 1,
        remaining[remaining.length - 1]!.sequence,
        remaining.length,
        batch.batch_id,
      );
      released += 1;
    }
    return released;
  })();
}

export function pendingDialogueBatches(db: Database.Database, roleId: string, now: string): DialogueBatch[] {
  return db.prepare(`SELECT batch_id AS batchId, role_id AS roleId, window_id AS windowId,
    after_seq AS afterSeq, up_to_seq AS upToSeq, message_count AS messageCount, completed_at AS completedAt
    FROM observed_dialogue_batches WHERE role_id = ? AND delivered_at IS NULL AND due_at <= ?
    ORDER BY due_at, rowid`).all(roleId, now) as DialogueBatch[];
}

/**
 * DL-204：轮次删改前清理尚未投递的观察批次。
 *
 * 只删除仍 `delivered_at IS NULL` 的延迟批次及其成员；已经投递给主角色的批次
 * 保留为原始证据，不因后续编辑/删除而改写。批次未投递说明记忆尚未消费，
 * 丢弃不会丢失已交付事实。
 */
export function discardUndeliveredDialogueBatchesForMessages(
  db: Database.Database,
  roleId: string,
  messageIds: readonly string[],
): number {
  const ids = [...new Set(messageIds)].filter((id) => id.length > 0);
  if (ids.length === 0) {
    return 0;
  }
  return db.transaction(() => {
    const placeholders = ids.map(() => "?").join(", ");
    const batches = db
      .prepare(
        `SELECT DISTINCT b.batch_id AS batch_id
           FROM observed_dialogue_batches b
           JOIN observed_dialogue_members m ON m.batch_id = b.batch_id
          WHERE b.role_id = ? AND b.delivered_at IS NULL
            AND m.message_id IN (${placeholders})`,
      )
      .all(roleId, ...ids) as Array<{ batch_id: string }>;
    if (batches.length === 0) {
      return 0;
    }
    const batchIds = batches.map((row) => row.batch_id);
    const batchPlaceholders = batchIds.map(() => "?").join(", ");
    db.prepare(
      `DELETE FROM observed_dialogue_members WHERE batch_id IN (${batchPlaceholders})`,
    ).run(...batchIds);
    const result = db
      .prepare(
        `DELETE FROM observed_dialogue_batches
          WHERE batch_id IN (${batchPlaceholders}) AND delivered_at IS NULL`,
      )
      .run(...batchIds);
    return result.changes;
  })();
}
