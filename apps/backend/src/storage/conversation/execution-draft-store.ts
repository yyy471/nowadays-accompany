import type Database from "better-sqlite3";
import type { ExecutionDraft } from "../../domain/execution-output.js";

export class ExecutionDraftStore {
  constructor(private readonly db: Database.Database, private readonly roleId: string) {}

  saveDraft(input: ExecutionDraft): "saved" | "stale" {
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw new Error("DRAFT_REVISION_INVALID");
    // 位置按 JS 的 UTF-16 单元计算。SQLite 的 length(text) 按码点计，不能用于这个条件。
    const result = this.db.prepare(`INSERT INTO execution_drafts (execution_id, output_epoch, revision, clean_text, updated_at)
      SELECT o.execution_id, o.output_epoch, @revision, @cleanText, @updatedAt
        FROM execution_outputs o JOIN executions e USING(execution_id, role_id, window_id)
       WHERE o.role_id=@roleId AND o.window_id=@windowId AND o.channel=@channel
         AND o.execution_id=@executionId AND o.output_epoch=@outputEpoch AND o.parser_version=@parserVersion
         AND o.state='open' AND e.status='running' AND o.published_end=@publishedEnd AND o.published_text=@prefix
      ON CONFLICT(execution_id, output_epoch) DO UPDATE SET
        revision=excluded.revision, clean_text=excluded.clean_text, updated_at=excluded.updated_at
      WHERE excluded.revision > execution_drafts.revision`).run({
        ...input, roleId: this.roleId, prefix: input.cleanText.slice(0, input.publishedEnd),
      });
    return result.changes === 1 ? "saved" : "stale";
  }

  readDraft(executionId: string, outputEpoch: number): ExecutionDraft | null {
    const row = this.db.prepare(`SELECT d.execution_id AS executionId, d.output_epoch AS outputEpoch,
        o.message_id AS messageId, o.window_id AS windowId, o.channel, o.parser_version AS parserVersion,
        o.published_end AS publishedEnd, d.revision, d.clean_text AS cleanText, d.updated_at AS updatedAt
      FROM execution_drafts d JOIN execution_outputs o USING(execution_id, output_epoch)
      WHERE o.role_id=? AND d.execution_id=? AND d.output_epoch=? AND o.state='open'`)
      .get(this.roleId, executionId, outputEpoch) as ExecutionDraft | undefined;
    return row ?? null;
  }

  clear(executionId: string, outputEpoch: number): void {
    this.db.prepare(`DELETE FROM execution_drafts WHERE execution_id=? AND output_epoch=?
      AND EXISTS (SELECT 1 FROM execution_outputs o WHERE o.execution_id=execution_drafts.execution_id
        AND o.output_epoch=execution_drafts.output_epoch AND o.role_id=? AND o.state<>'open')`)
      .run(executionId, outputEpoch, this.roleId);
  }
}
