import type Database from "better-sqlite3";
import type { ProactiveShareCandidate, ShareContext } from "../../domain/proactive-share.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../role/mobile-history.js";
import { LIVE_MESSAGE_SQL } from "../memory/experience-reference-store.js";
import { contactSources } from "./share-contact-store.js";

const columns = `candidate_id AS candidateId,role_id AS roleId,execution_id AS executionId,
  source_evidence_ids_json AS ids,thread_id AS threadId,preferred_channel AS preferredChannel,
  content,topic_key AS topicKey,created_at AS createdAt,expires_at AS expiresAt,
  clock_fingerprint AS clockFingerprint,schedule_id AS scheduleId,schedule_revision AS scheduleRevision,
  (SELECT coalesce((SELECT m.created_at FROM messages m WHERE m.message_id=s.source_message_id),
    (SELECT min(w.created_at) FROM autonomy_wakes w WHERE w.schedule_id=s.schedule_id AND w.schedule_revision=s.revision))
    FROM autonomy_schedules s WHERE s.schedule_id=proactive_share_candidates.schedule_id
      AND s.revision=proactive_share_candidates.schedule_revision) AS delegatedAt,
  conversation_revision AS conversationRevision,status,delivered_message_id AS deliveredMessageId,resolved_reason AS resolvedReason`;

export class ProactiveShareStore {
  constructor(private readonly db:Database.Database,private readonly roleId:string) {}

  get(id:string): ProactiveShareCandidate | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM proactive_share_candidates WHERE role_id=? AND candidate_id=?`)
      .get(this.roleId,id) as (Omit<ProactiveShareCandidate,"sourceEvidenceIds"> & {ids:string}) | undefined;
    if (!row) return;
    const {ids,threadId,expiresAt,deliveredMessageId,resolvedReason,...base} = row;
    return {...base,sourceEvidenceIds:JSON.parse(ids),...(threadId && {threadId}),...(expiresAt && {expiresAt}),
      ...(deliveredMessageId && {deliveredMessageId}),...(resolvedReason && {resolvedReason})};
  }

  pending() {
    return this.db.prepare(`SELECT candidate_id FROM proactive_share_candidates
      WHERE role_id=? AND status='pending' ORDER BY created_at,rowid`).pluck().all(this.roleId) as string[];
  }

  revision(windowId:string) {
    return Number(this.db.prepare("SELECT coalesce(max(sequence),0) FROM messages WHERE window_id=?").pluck().get(windowId));
  }

  insert(c:ProactiveShareCandidate) {
    this.db.prepare(`INSERT INTO proactive_share_candidates
      (candidate_id,role_id,execution_id,source_evidence_ids_json,thread_id,preferred_channel,content,topic_key,
       created_at,expires_at,conversation_revision,status,updated_at,schedule_id,schedule_revision,proof_version,clock_fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,1,?)`)
      .run(c.candidateId,this.roleId,c.executionId,JSON.stringify(c.sourceEvidenceIds),c.threadId ?? null,c.preferredChannel,
        c.content,c.topicKey,c.createdAt,c.expiresAt ?? null,c.conversationRevision,c.createdAt,c.scheduleId ?? null,c.scheduleRevision ?? null,c.clockFingerprint ?? null);
    const link=this.db.prepare("INSERT OR IGNORE INTO experience_derivations SELECT evidence_id,'share_candidate',? FROM experience_references WHERE role_id=? AND evidence_id=?");
    for (const id of c.sourceEvidenceIds) link.run(c.candidateId,this.roleId,id);
  }

  context(c:ProactiveShareCandidate, windowId:string, now:string, typing:boolean, timeZone?:string):ShareContext {
    const recent = this.db.prepare(`SELECT m.sender,m.content,m.created_at AS createdAt,
      CASE WHEN m.sender='user' AND m.source_platform='nowadays' AND m.status='received'
        AND m.submission_id IS NOT NULL THEN m.channel END AS inputChannel FROM messages m
      WHERE m.window_id=? AND ${LIVE_MESSAGE_SQL} AND ${DESKTOP_MODEL_MESSAGE_SQL} AND m.is_opening=0
      AND m.status IN ('received','completed','interrupted')
      ${c.scheduleId ? `AND m.created_at>=? AND (m.sender<>'user' OR (m.source_platform='nowadays' AND m.submission_id IS NOT NULL
        AND m.processed_by_execution_id IS NOT NULL AND EXISTS (SELECT 1 FROM experience_references x
          WHERE x.source_id=m.message_id AND x.role_id=? AND x.scope_kind='direct' AND x.story_time IS NULL
            AND x.actor_id='player' AND x.status='completed')))`:""}
      ORDER BY sequence DESC ${c.scheduleId?"":"LIMIT 24"}`)
      .all(windowId,...(c.scheduleId?[c.delegatedAt ?? now,this.roleId]:[])) as ShareContext["recent"];
    const pendingUser = !!this.db.prepare(`SELECT 1 FROM messages m JOIN windows w USING(window_id)
      WHERE w.role_id=? AND w.source<>'nowadays-autonomy' AND m.sender='user' AND m.deleted_at IS NULL
        AND m.processed_by_execution_id IS NULL AND m.status<>'transfer_interrupted' LIMIT 1`).get(this.roleId);
    const edited = !!this.db.prepare(`SELECT 1 FROM messages WHERE window_id=? AND sequence<=? AND updated_at>? LIMIT 1`)
      .get(windowId,c.conversationRevision,c.createdAt);
    const contacts = contactSources(this.db,this.roleId,windowId,c.scheduleId ? c.delegatedAt ?? now : undefined);
    return {now,revision:this.revision(windowId),pendingUser,edited,typing,recent,contacts,...(timeZone && {timeZone})};
  }

  resolve(id:string,status:Exclude<ProactiveShareCandidate["status"],"pending">,reason:string,now:string,messageId?:string) {
    if (!this.db.prepare(`UPDATE proactive_share_candidates
      SET status=?,resolved_reason=?,updated_at=?,delivered_message_id=?
      WHERE role_id=? AND candidate_id=? AND status='pending'`)
      .run(status,reason,now,messageId ?? null,this.roleId,id).changes) throw Error("SHARE_CANDIDATE_STALE");
  }
}
