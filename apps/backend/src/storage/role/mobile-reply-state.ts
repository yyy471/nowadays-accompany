import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { MOBILE_SUBMISSION_PREFIX, type MobileBinding, type MobileMessage, type MobileReference } from "../../domain/mobile.js";
import type { DirectGrant } from "./mobile-history.js";
import { mobileSummary, visibleIndex } from "./mobile-sync.js";

interface ReplyAttempt {
  executionId: string | null;
  claimed: string | null;
  processed: string | null;
  status: string | null;
  interrupted: number;
  hasReply: number;
  hasImage: number;
  hasQuote: number;
}

// 可见的末条也可能来自电脑。只有本机提交、单独领取且原文版本仍匹配时才读取执行状态。
export function replyAttempt(db: Database.Database, binding: MobileBinding, grant: DirectGrant, last: MobileMessage) {
  if (last.sender !== "user") return;
  const row = db.prepare(`SELECT m.execution_id AS executionId, m.claimed_by_execution_id AS claimed,
      m.processed_by_execution_id AS processed, e.status, s.attachment_id IS NOT NULL AS hasImage,
      s.reply_message_id IS NOT NULL AS hasQuote,
      EXISTS(SELECT 1 FROM messages a WHERE a.execution_id=e.execution_id AND a.sender='assistant') AS hasReply,
      EXISTS(SELECT 1 FROM execution_stream_events f WHERE f.execution_id=e.execution_id
        AND f.event_type='execution_failed' AND json_extract(f.payload_json,'$.errorCode')='PROCESS_INTERRUPTED') AS interrupted
    FROM messages m JOIN mobile_submissions s USING(message_id)
    LEFT JOIN executions e ON e.execution_id=m.execution_id AND e.role_id=? AND e.window_id=m.window_id
      AND e.trigger_type='user_message' AND e.trigger_message_id=m.message_id
    WHERE m.message_id=? AND m.window_id=? AND m.submission_id GLOB ?
      AND s.host_id=? AND s.device_id=? AND s.chat_id=?
      AND (m.execution_id IS NULL OR (
        EXISTS(SELECT 1 FROM mobile_execution_inputs i WHERE i.execution_id=e.execution_id
          AND i.message_id=m.message_id AND i.revision=?)
        AND NOT EXISTS(SELECT 1 FROM mobile_execution_inputs i WHERE i.execution_id=e.execution_id AND i.message_id<>m.message_id)
        AND NOT EXISTS(SELECT 1 FROM execution_tasks t WHERE t.execution_id=e.execution_id)
      ))`).get(grant.peer.roleId, last.messageId, grant.windowId, MOBILE_SUBMISSION_PREFIX + "*",
        binding.hostId, binding.deviceId, grant.chatId, last.revision) as ReplyAttempt | undefined;
  if (!row) return;
  const { executionId, claimed, processed, status } = row;
  // 重试或未派发即停机后，原执行仍保留，只有领取和处理标记能区分是否已重新入队。
  if (!claimed && !processed) return { state: "queued" as const };
  if (!executionId) return;
  if (status === "running" && claimed === executionId && !processed) return { state: "running" as const };
  if (claimed || processed !== executionId || (status !== "failed" && status !== "paused") || row.hasReply) return;
  const state = status === "paused" || row.interrupted ? "interrupted" as const : "failed" as const;
  if ((row.hasImage && !last.image) || (row.hasQuote && !last.replyTo)) return { state };
  // 一次失败只发一个稳定标记。新执行再次失败时旧请求仍然失效，手机无需获得内部执行编号。
  const retryToken = createHash("sha256").update(JSON.stringify([
    binding.hostId, binding.deviceId, binding.scopeVersion, grant.chatId, last.messageId, last.revision, executionId,
  ])).digest("base64url");
  return { state, retryToken, executionId };
}

export function mobileReplySummary(db: Database.Database, binding: MobileBinding, grant: DirectGrant, ready: () => boolean) {
  const summary = mobileSummary(db, binding, grant);
  const { last } = summary;
  const attempt = last && replyAttempt(db, binding, grant, last);
  if (!last || !attempt) return summary;
  const retryToken = attempt.retryToken && ready() ? attempt.retryToken : undefined;
  return { ...summary, reply: { messageId: last.messageId, state: attempt.state,
    canRetry: !!retryToken, ...(retryToken && { retryToken }) } };
}

// 旧短信首次查询对外使用的批次号必须稳定，否则手机会把新状态当成另一条请求。
export const legacyBatchId = (messageId: string) => createHash("sha256").update(messageId).digest("base64url");
// 无批次时只读推断进度，保留旧客户端已经见过的中断、已回复版本。
const legacyVersions = {
  queued: 11, generating: 12, publishing: 13, failed: 15, cancelled: 15, unconfirmed: 15, interrupted: 18, replied: 19,
};
export type MobileReplyState = keyof typeof legacyVersions;
export const legacyReplyVersion = (state: MobileReplyState) => legacyVersions[state];

export function retryMobileReply(db: Database.Database, binding: MobileBinding, grant: DirectGrant,
  input: MobileReference & { retryToken: string; captionOnly?: boolean | undefined }, ready: () => boolean) {
  const changed = () => new AppError(409, "MOBILE_REPLY_CHANGED", "回复状态已变更，请刷新会话");
  return db.transaction(() => {
    const last = visibleIndex(db, binding, grant).entries.at(-1);
    if (!last || last.messageId !== input.messageId || last.revision !== input.revision) throw changed();
    const attempt = replyAttempt(db, binding, grant, last);
    if (!attempt?.executionId || attempt.retryToken !== input.retryToken) throw changed();
    // V80 之前的提交没有回复批次。只在验证原始重试令牌后补建，沿用手机已见的合成版本。
    if (!db.prepare("SELECT 1 FROM mobile_reply_batch_inputs WHERE message_id=?").get(input.messageId)) {
      const id = legacyBatchId(input.messageId);
      db.prepare(`INSERT INTO mobile_reply_batches(batch_id,chat_id,state,state_version,updated_at)
        VALUES(?,?,?,?,?)`).run(id, grant.chatId, attempt.state, legacyReplyVersion(attempt.state), Date.now());
      db.prepare(`INSERT INTO mobile_reply_batch_inputs SELECT message_id,?,submission_id,? FROM mobile_submissions
        WHERE message_id=? AND chat_id=?`).run(id, input.revision, input.messageId, grant.chatId);
    }
    const batch = db.prepare(`SELECT b.batch_id,b.reason_code,b.caption_only FROM mobile_reply_batch_inputs i
      JOIN mobile_reply_batches b USING(batch_id) WHERE i.message_id=?`).get(input.messageId) as
      { batch_id: string; reason_code: string | null; caption_only: number } | undefined;
    if (!batch || !batch.caption_only && (batch.reason_code === "MOBILE_IMAGE_REJECTED") !== !!input.captionOnly) throw changed();
    const consumed = db.prepare("UPDATE mobile_reply_attempts SET token_consumed=1 WHERE attempt_id=? AND token_consumed=0")
      .run(attempt.executionId);
    if (!consumed.changes && db.prepare("SELECT 1 FROM mobile_reply_attempts WHERE attempt_id=?").get(attempt.executionId)) throw changed();
    db.prepare(`UPDATE mobile_reply_batches SET state='queued',state_version=state_version+1,
      caption_only=max(caption_only,?),reason_code=NULL,updated_at=? WHERE batch_id=? AND state<>'replied'`)
      .run(Number(!!input.captionOnly), Date.now(), batch.batch_id);
    // 只允许经过上述单输入快照和一次性令牌核验的用户手动重试，不能拆散合批。
    db.prepare(`UPDATE mobile_bursts SET phase='frozen' WHERE batch_id=? AND input_count=1
      AND phase IN ('failed','interrupted','unconfirmed')`).run(batch.batch_id);
    if (!ready()) throw new AppError(409, "MOBILE_ROLE_STOPPED", "请先在电脑恢复角色活动");
    // 只释放该条短信。保留原提交、执行与计量记录，交给手机专用调度重新鉴权并独立领取。
    const updated = db.prepare(`UPDATE messages SET processed_by_execution_id=NULL, updated_at=?
      WHERE message_id=? AND window_id=? AND processed_by_execution_id=? AND claimed_by_execution_id IS NULL`)
      .run(new Date().toISOString(), last.messageId, grant.windowId, attempt.executionId);
    if (!updated.changes) throw changed();
    return { ok: true };
  })();
}
