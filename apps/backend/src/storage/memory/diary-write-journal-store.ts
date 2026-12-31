import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";

export interface PrepareDiaryWrite {
  operationId: string;
  diaryId: string;
  operationKind: "create" | "append" | "rewrite";
  relativePath: string;
  previousHash: string | null;
  targetHash: string;
  targetContent: string;
  eventIds: readonly string[];
  metadata: {
    occurredAt: string;
    experienceDate: string;
    snapshotHash?: string;
    requestHash?: string;
    /** 仅宿主在独处工具调用中登记，不从日记正文、操作号或导入数据推测作者。 */
    soloEntry?: { executionId: string; eventId?: string };
  };
  createdAt: string;
}

export interface DiaryWrite extends PrepareDiaryWrite {
  roleId: string;
  state: "prepared" | "file_committed" | "completed" | "conflict" | "failed";
  errorCode: string | null;
  updatedAt: string;
}

type JournalRow = Omit<DiaryWrite, "eventIds" | "metadata"> & { eventIdsJson: string; metadataJson: string };

/** 只按本角色访问日志。已完成、冲突和失败都是终态，迟到的写者不得重开原操作。 */
export class DiaryWriteJournalStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  prepare(input: PrepareDiaryWrite): DiaryWrite {
    if (!input.operationId.trim()) throw new AppError(400, "DIARY_OPERATION_ID_INVALID", "日记操作编号不能为空");
    // 只忽略同一操作的重放。另一操作占用同篇日记时仍由部分唯一索引拒绝。
    this.db.prepare(`INSERT INTO diary_write_journal
      (operation_id, role_id, diary_id, operation_kind, relative_path, previous_hash, target_hash,
       target_content, event_ids_json, metadata_json, state, created_at, updated_at)
      VALUES (@operationId, @roleId, @diaryId, @operationKind, @relativePath, @previousHash, @targetHash,
        @targetContent, @eventIdsJson, @metadataJson, 'prepared', @createdAt, @createdAt)
      ON CONFLICT(operation_id) DO NOTHING`).run({
        ...input, roleId: this.roleId, eventIdsJson: JSON.stringify(input.eventIds), metadataJson: JSON.stringify(input.metadata),
      });
    const row = this.getByOperationId(input.operationId);
    if (!row) throw new AppError(409, "DIARY_OPERATION_ID_CONFLICT", "日记操作编号已被占用");
    return row;
  }

  getByOperationId(operationId: string): DiaryWrite | null {
    const row = this.db.prepare(`SELECT operation_id AS operationId, role_id AS roleId, diary_id AS diaryId,
      operation_kind AS operationKind, relative_path AS relativePath, previous_hash AS previousHash,
      target_hash AS targetHash, target_content AS targetContent, event_ids_json AS eventIdsJson,
      metadata_json AS metadataJson, state, error_code AS errorCode, created_at AS createdAt, updated_at AS updatedAt
      FROM diary_write_journal WHERE role_id=? AND operation_id=?`).get(this.roleId, operationId) as JournalRow | undefined;
    if (!row) return null;
    const { eventIdsJson, metadataJson, ...record } = row;
    return { ...record, eventIds: JSON.parse(eventIdsJson), metadata: JSON.parse(metadataJson) };
  }

  // 扫描只取键，逐笔读取目标正文，避免启动时把所有待恢复文件载入内存。
  listPending(diaryId?: string): { operationId: string; diaryId: string }[] {
    return this.db.prepare(`SELECT operation_id AS operationId, diary_id AS diaryId FROM diary_write_journal
      WHERE role_id=? AND state IN ('prepared','file_committed') ${diaryId === undefined ? "" : "AND diary_id=?"}
      ORDER BY created_at, operation_id`).all(this.roleId, ...(diaryId === undefined ? [] : [diaryId])) as
      { operationId: string; diaryId: string }[];
  }

  markFileCommitted(operationId: string, now: string): void {
    this.transition(operationId, "file_committed", now);
  }

  markCompleted(operationId: string, now: string): void {
    const result = this.db.prepare(`UPDATE diary_write_journal
      SET state='completed', target_content='', event_ids_json='[]', updated_at=?
      WHERE role_id=? AND operation_id=? AND state='file_committed'`).run(now, this.roleId, operationId);
    if (!result.changes) throw new Error("DIARY_WRITE_STATE_CHANGED");
  }

  markConflict(operationId: string, now: string): void {
    this.transition(operationId, "conflict", now, "DIARY_WRITE_CONFLICT");
  }

  markFailed(operationId: string, now: string, code: string): void {
    this.transition(operationId, "failed", now, code);
  }

  private transition(operationId: string, state: "file_committed" | "conflict" | "failed", now: string, code: string | null = null): void {
    const result = this.db.prepare(`UPDATE diary_write_journal SET state=?, error_code=?, updated_at=?
      ${state === "failed" ? ", target_content=''" : ""}
      WHERE role_id=? AND operation_id=? AND state IN ('prepared','file_committed')`)
      .run(state, code, now, this.roleId, operationId);
    if (!result.changes) throw new Error("DIARY_WRITE_STATE_CHANGED");
  }
}
