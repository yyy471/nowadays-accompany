import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import type { MobileGrant, MobileReference } from "../../domain/mobile.js";
type DirectGrant = Extract<MobileGrant, { kind: "direct" }>;

export interface Burst {
  burstId: string; burstOrdinal: number; burstVersion: 1; scopeVersion: number;
}

export function policyKey(g: DirectGrant) {
  return JSON.stringify([g.peer.roleId, g.windowId, g.fromSequence, g.fromOrdinal, !!g.canImage,
    g.cognition?.grantId, g.cognition?.version]);
}

const conflict = () => new AppError(409, "MOBILE_BURST_CLOSED", "这组短信已经结束，请确认后单独发送");

// 在写正式消息的同一事务中判断。过期或不再连续时绝不以新批次补发。
export function collectBurst(db: Database.Database, grant: DirectGrant, input: {
  hostId: string; deviceId: string; text: string; replyTo?: MobileReference | undefined;
}, burst: Burst, now: number) {
  const batch = createHash("sha256").update(JSON.stringify(["burst",input.hostId,input.deviceId,
    grant.chatId,burst.burstId])).digest("base64url");
  const old = db.prepare("SELECT * FROM mobile_bursts WHERE batch_id=?").get(batch) as undefined | {
    phase: string; due_at: number; scope_version: number; policy_key: string; input_count: number;
    characters: number; started_at: number;
  };
  const count = (old?.input_count ?? 0) + 1;
  const chars = (old?.characters ?? 0) + input.text.length;
  if (count !== burst.burstOrdinal || count > 6 || chars > 4000) throw conflict();
  const full = count === 6 || chars === 4000;
  const due = full ? now : Math.min((old?.started_at ?? now) + 3000, now + 800);
  if (!old) {
    db.prepare("INSERT INTO mobile_reply_batches(batch_id,chat_id,state,state_version,updated_at) VALUES(?,?,'queued',1,?)")
      .run(batch, grant.chatId, now);
    db.prepare("INSERT INTO mobile_bursts VALUES(?,?,?,?,?,?,?,'collecting')")
      .run(batch, burst.scopeVersion, policyKey(grant), now, due, 1, chars);
  } else {
    if (old.phase !== "collecting" || old.due_at <= now || old.scope_version !== burst.scopeVersion ||
        old.policy_key !== policyKey(grant)) throw conflict();
    // 对原始窗口取末条，不能先过滤桌面、撤回行或已领取行。
    const tail = db.prepare(`SELECT count(*) FROM mobile_reply_batch_inputs i JOIN messages m USING(message_id)
      JOIN mobile_submissions s USING(message_id) JOIN mobile_message_versions v USING(message_id)
      WHERE i.batch_id=? AND i.revision=v.revision AND m.window_id=? AND m.channel='phone'
        AND m.source_platform='nowadays' AND m.sender='user' AND m.status='received' AND m.deleted_at IS NULL
        AND m.claimed_by_execution_id IS NULL AND m.processed_by_execution_id IS NULL AND m.execution_id IS NULL
        AND s.host_id=? AND s.device_id=? AND s.chat_id=? AND s.attachment_id IS NULL
        AND s.reply_message_id IS ? AND s.reply_revision IS ?
        AND m.sequence > (SELECT max(sequence) FROM messages WHERE window_id=?) - ?`).pluck()
      .get(batch,grant.windowId,input.hostId,input.deviceId,grant.chatId,input.replyTo?.messageId ?? null,
        input.replyTo?.revision ?? null,grant.windowId,old.input_count);
    if (tail !== old.input_count) throw conflict();
    db.prepare("UPDATE mobile_bursts SET input_count=?,characters=?,due_at=?,phase=? WHERE batch_id=?")
      .run(count,chars,due,full ? "frozen" : "collecting",batch);
  }
  return batch;
}

// 每次出站及提交前重验完整领取快照。数量不符时整批失败，不能拿剩余正文收费。
export function verifyBurst(db: Database.Database, execution: string, first: string, size: number) {
  const burst = db.prepare(`SELECT b.batch_id,b.input_count,b.phase FROM mobile_bursts b
    JOIN mobile_reply_batch_inputs i USING(batch_id) WHERE i.message_id=?`).get(first) as
    { batch_id:string; input_count:number; phase:string } | undefined;
  if (!burst) return size === 1;
  if (burst.input_count !== size || !["claimed","dispatched"].includes(burst.phase)) return false;
  return db.prepare(`SELECT count(*) FROM mobile_execution_inputs e JOIN mobile_reply_batch_inputs i USING(message_id)
    JOIN mobile_message_versions v USING(message_id) JOIN mobile_submissions s USING(message_id)
    JOIN messages m USING(message_id) JOIN messages h ON h.message_id=?
    JOIN mobile_submissions a ON a.message_id=h.message_id
    WHERE e.execution_id=? AND i.batch_id=? AND e.revision=i.revision AND e.revision=v.revision
      AND m.claimed_by_execution_id=e.execution_id AND m.deleted_at IS NULL AND m.status='received'
      AND m.sender='user' AND m.channel='phone' AND m.source_platform='nowadays' AND m.processed_by_execution_id IS NULL
      AND s.submission_id=i.submission_id AND m.sequence>=s.from_sequence AND v.ordinal>=s.from_ordinal
      AND m.window_id=h.window_id AND m.sequence BETWEEN h.sequence AND h.sequence+?-1
      AND s.host_id=a.host_id AND s.device_id=a.device_id AND s.chat_id=a.chat_id
      AND s.from_sequence=a.from_sequence AND s.from_ordinal=a.from_ordinal AND s.image_scope=a.image_scope
      AND s.attachment_id IS NULL AND s.reply_message_id IS a.reply_message_id AND s.reply_revision IS a.reply_revision`)
    .pluck().get(first, execution, burst.batch_id, size) === size;
}
