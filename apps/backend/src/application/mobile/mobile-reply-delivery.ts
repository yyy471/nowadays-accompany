import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { MobileBinding } from "../../domain/mobile.js";
import type { DirectGrant } from "../../storage/role/mobile-history.js";
import { legacyBatchId, legacyReplyVersion, replyAttempt, type MobileReplyState as State } from "../../storage/role/mobile-reply-state.js";
import { visibleIndex } from "../../storage/role/mobile-sync.js";

export const replyQuery = z.strictObject({
  scopeVersion: z.number().int().positive(),
  submissionIds: z.array(z.string().uuid()).min(1).max(50),
});
const hash = (id: string) => createHash("sha256").update(id).digest("base64url");
export function advanceReply(db: Database.Database, executionId: string, state: State, reason?: string) {
  const batch = db.prepare(`SELECT b.batch_id,b.state FROM mobile_reply_batches b
    JOIN mobile_reply_batch_inputs i USING(batch_id) JOIN mobile_execution_inputs e USING(message_id)
    JOIN messages m ON m.message_id=i.message_id WHERE e.execution_id=? AND m.execution_id=?`)
    .get(executionId, executionId) as { batch_id: string; state: State } | undefined;
  if (!batch || batch.state === "replied" || batch.state === state ||
      state === "generating" && batch.state !== "queued" || state === "queued" ||
      ["cancelled","failed","interrupted"].includes(batch.state) && state !== "replied" ||
      state === "publishing" && batch.state !== "generating") return;
  db.transaction(() => {
    db.prepare(`INSERT INTO mobile_reply_attempts(attempt_id,batch_id,state,created_at) VALUES(?,?,?,?)
      ON CONFLICT(attempt_id) DO UPDATE SET state=excluded.state WHERE state<>'replied'`)
      .run(executionId, batch.batch_id, state, Date.now());
    db.prepare(`UPDATE mobile_reply_batches SET state=?,state_version=state_version+1,reason_code=?,updated_at=?
      WHERE batch_id=? AND state<>'replied'`).run(state, reason ?? null, Date.now(), batch.batch_id);
  })();
}

/** 原始提交号只在已签名设备的当前可见集合内查询。内部执行号不出站。 */
export function replyStatus(db: Database.Database, binding: MobileBinding, grant: DirectGrant,
    ids: readonly string[] | undefined, ready: () => boolean) {
  const { entries } = visibleIndex(db, binding, grant);
  const visible = new Map(entries.map(m => [m.messageId, m]));
  const inputs = db.prepare(`SELECT s.message_id,s.submission_id,m.execution_id,i.batch_id,b.state,b.state_version,b.reason_code,b.caption_only
    FROM mobile_submissions s JOIN messages m USING(message_id)
    LEFT JOIN mobile_reply_batch_inputs i USING(message_id) LEFT JOIN mobile_reply_batches b USING(batch_id)
    WHERE s.host_id=? AND s.device_id=? AND s.chat_id=? AND m.window_id=?
    AND (? IS NULL OR s.submission_id IN (SELECT value FROM json_each(?))) ORDER BY m.sequence DESC LIMIT ?`)
    .all(binding.hostId,binding.deviceId,grant.chatId,grant.windowId,ids ? 1 : null,JSON.stringify(ids ?? []),ids ? 50 : 3) as {
      message_id: string; submission_id: string; execution_id: string | null; batch_id: string | null;
      state: State | null; state_version: number | null; reason_code: string | null; caption_only: number | null }[];
  const replyUpdates = inputs.flatMap(row => {
    const input = visible.get(row.message_id);
    if (!input || input.sender !== "user") return [];
    const attempt = replyAttempt(db, binding, grant, input);
    const replyRefs = entries.filter(m => m.sender === "role" && m.replyTo?.messageId === row.message_id &&
      m.replyTo.revision === input.revision).map(({ messageId, revision }) => ({ messageId, revision }));
    const state: State = replyRefs.length || row.state === "replied" ? "replied" :
      attempt?.state === "running" ? row.state === "publishing" ? "publishing" : "generating" :
        attempt?.state ?? (row.state === "cancelled" ? "cancelled" : "unconfirmed");
    const retryToken = state !== "replied" && attempt?.retryToken && entries.at(-1) === input && ready() ? attempt.retryToken : null;
    const legacy = legacyBatchId(row.message_id);
    // 新版批次保留原有线上编码，旧版补建的批次从最后合成值逐次加一。
    const stateVersion = row.state_version === null ? legacyReplyVersion(state) :
      row.batch_id === legacy ? row.state_version : row.state_version * 10 + (state === "replied" ? 9 : state === "interrupted" ? 8 : 0);
    return [{ chatId: grant.chatId, messageId: input.messageId, revision: input.revision, submissionId: row.submission_id,
      batchId: row.batch_id ?? legacy, attemptId: row.execution_id && hash(row.execution_id),
      state, stateVersion, ...(row.caption_only && { captionOnly: true }),
      replyRefs, canRetry: !!retryToken, retryToken, reasonCode: row.reason_code }];
  });
  return { replyUpdates, replyStateCursor: hash(JSON.stringify(replyUpdates)) };
}
