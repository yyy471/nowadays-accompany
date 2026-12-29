import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { PLAYER_ID, type ExperienceReference, type ExperienceScope } from "../../domain/experience-reference.js";

/** 内部的记忆回执和反思不能再成为一条新的原始经历。 */
export function derivedTool(name: string): boolean {
  return /^(memory_|history_lookup|state_update|role_chat_reply)/u.test(name);
}

/** 原话读取同时检查末轮生命周期和当前登记锚。老库尚无证据的合法原消息仍可按窗口核对。 */
export const LIVE_MESSAGE_SQL = `m.deleted_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM evidence_records er JOIN experience_references xr USING(evidence_id)
  WHERE er.role_id=(SELECT w.role_id FROM windows w WHERE w.window_id=m.window_id)
    AND er.source_kind='message' AND er.source_id=m.message_id AND xr.status='revoked'
)`;

interface Evidence {
  evidence_id: string;
  role_id: string;
  source_kind: "message" | "group_turn" | "role_exchange" | "tool_result";
  source_id: string;
  source_status: string;
  occurred_at: string;
  execution_id: string | null;
  window_id: string | null;
  created_at: string;
}
export interface RoomWitnesses {
  playerWitnessed?: boolean;
  revision: number;
  channel?: "scene" | "phone";
  actorId?: string;
  recipientIds: readonly string[];
  witnessIds: readonly string[];
  storyTime?: string;
}

interface AnchorRow {
  evidence_id: string;
  role_id: string;
  scope_kind: ExperienceScope["kind"];
  scope_id: string;
  channel: "scene" | "phone";
  room_channel: "scene" | "phone" | null;
  source_id: string;
  source_revision: number;
  actor_id: string | null;
  occurred_at: string;
  story_time: string | null;
  content_hash: string;
  status: ExperienceReference["status"];
  witnesses: string;
  recipients: string;
}

function reference(row: AnchorRow): ExperienceReference {
  const id = row.scope_id;
  const scope: ExperienceScope = row.scope_kind === "direct" ? { kind: "direct", windowId: id, channel: row.channel }
    : row.scope_kind === "room" ? { kind: "room", roomId: id, revision: row.source_revision,
      ...(row.room_channel && { channel: row.room_channel }) }
    : row.scope_kind === "exchange" ? { kind: "exchange", sessionId: id } : { kind: "autonomy", wakeId: id };
  return {
    evidenceId: row.evidence_id, roleId: row.role_id, scope, sourceId: row.source_id, sourceRevision: row.source_revision,
    ...(row.actor_id && { actorId: row.actor_id }), occurredAt: row.occurred_at, ...(row.story_time !== null && { storyTime: row.story_time }),
    contentHash: row.content_hash, status: row.status, witnessIds: JSON.parse(row.witnesses), recipientIds: JSON.parse(row.recipients),
  };
}

const columns = `r.*,
  (SELECT json_group_array(participant_id) FROM experience_participants WHERE evidence_id=r.evidence_id AND relation='witness') witnesses,
  (SELECT json_group_array(participant_id) FROM experience_participants WHERE evidence_id=r.evidence_id AND relation='recipient') recipients`;

export class ExperienceReferenceStore {
  constructor(private readonly db: Database.Database) {}

  get(roleId: string, evidenceId: string): ExperienceReference | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM experience_references r WHERE role_id=? AND evidence_id=?`)
      .get(roleId, evidenceId) as AnchorRow | undefined;
    return row && reference(row);
  }

  many(roleId: string, evidenceIds: readonly string[]) {
    const rows = this.db.prepare(`SELECT ${columns} FROM experience_references r
      WHERE role_id=? AND evidence_id IN (SELECT value FROM json_each(?))`)
      .all(roleId, JSON.stringify(evidenceIds)) as AnchorRow[];
    return new Map(rows.map(row => [row.evidence_id, reference(row)]));
  }

  /** 只核对已经获准的消息来源。平台取自原消息，不用当前窗口或正文里的转发标记推测。 */
  messagePlatforms(roleId: string, ids: readonly string[]) {
    if (!ids.length) return new Map<string, string>();
    const rows = this.db.prepare(`SELECT m.message_id, m.source_platform FROM messages m
      JOIN windows w USING(window_id) WHERE w.role_id=? AND m.deleted_at IS NULL
      AND m.message_id IN (SELECT value FROM json_each(?))`).all(roleId, JSON.stringify(ids)) as
      { message_id: string; source_platform: string }[];
    return new Map(rows.map(row => [row.message_id, row.source_platform]));
  }

  /** 一次读取一组目标的全部依据，不能在联表时提前删掉不获准的来源。 */
  links(roleId: string, targets: readonly { type: string; id: string }[]) {
    const rows = this.db.prepare(`SELECT d.target_kind,d.target_id,${columns}
      FROM json_each(?) j JOIN experience_derivations d ON d.target_kind=json_extract(j.value,'$.type')
        AND d.target_id=json_extract(j.value,'$.id')
      JOIN experience_references r ON r.evidence_id=d.evidence_id WHERE r.role_id=?`)
      .all(JSON.stringify(targets.map(({ type, id }) => ({ type, id }))), roleId) as
      (AnchorRow & {target_kind: string; target_id: string})[];
    const result = new Map<string, ExperienceReference[]>();
    for (const row of rows) {
      const key = row.target_kind + ":" + row.target_id;
      const refs = result.get(key) ?? [];
      refs.push(reference(row));
      result.set(key, refs);
    }
    return result;
  }

  revoke(roleId: string, evidenceId: string, reason: string, now: string): boolean {
    return this.db.prepare(`UPDATE experience_references SET status='revoked',revoked_reason=?,updated_at=?
      WHERE role_id=? AND evidence_id=? AND status<>'revoked'`).run(reason, now, roleId, evidenceId).changes > 0;
  }

  register(evidenceId: string, room?: RoomWitnesses, revision = 1): void {
    const er = this.db.prepare("SELECT * FROM evidence_records WHERE evidence_id=?").get(evidenceId) as Evidence | undefined;
    if (!er) return;
    const { role_id: roleId, source_id: sourceId } = er;
    let scopeId: string;
    let kind: ExperienceScope["kind"];
    let actor: string | undefined;
    let channel: "scene" | "phone" | null = null;
    let storyTime: string | undefined;
    let content: string;
    let witnesses: readonly string[] = [roleId];
    let recipients: readonly string[] = [];
    let revoked = false;
    if (er.source_kind === "group_turn") {
      const turn = this.db.prepare("SELECT roomId,revision,speakerRoleId,content FROM group_turn_mirrors WHERE turnId=?")
        .get(sourceId) as {roomId: string; revision: number; speakerRoleId: string | null; content: string} | undefined;
      if (!turn || room && (turn.revision !== room.revision || !room.witnessIds.includes(roleId))) return;
      kind = "room";
      scopeId = turn.roomId;
      revision = turn.revision;
      actor = room?.actorId ?? turn.speakerRoleId ?? undefined;
      content = turn.content;
      // 旧镜像仅证明这一份分库的本人见证过。新棒同时保存玩家和实际角色。
      if (room) witnesses = room.playerWitnessed === false ? room.witnessIds.filter(id => id !== PLAYER_ID)
        : [...room.witnessIds, PLAYER_ID];
      recipients = room?.playerWitnessed === false ? room.recipientIds.filter(id => id !== PLAYER_ID) : room?.recipientIds ?? [];
      storyTime = room?.storyTime;
    } else if (er.source_kind === "role_exchange") {
      const turn = this.db.prepare(`SELECT sessionId,speakerRoleId,initiatorRoleId,targetRoleId,content
        FROM role_exchange_turns JOIN role_exchange_sessions USING(sessionId) WHERE exchangeId=?`).get(sourceId) as
        {sessionId: string; speakerRoleId: string; initiatorRoleId: string; targetRoleId: string; content: string} | undefined;
      if (!turn) return;
      witnesses = [turn.initiatorRoleId, turn.targetRoleId];
      if (!witnesses.includes(roleId) || !witnesses.includes(turn.speakerRoleId)) return;
      kind = "exchange";
      scopeId = turn.sessionId;
      actor = turn.speakerRoleId;
      recipients = witnesses.filter(id => id !== actor);
      content = turn.content;
    } else {
      const wake = this.db.prepare("SELECT wake_id FROM autonomy_activities WHERE execution_id=? AND role_id=?")
        .pluck().get(er.execution_id, roleId) as string | undefined;
      kind = "autonomy";
      scopeId = wake ?? er.execution_id ?? sourceId;
      actor = roleId;
      if (er.source_kind === "message") {
        const m = this.db.prepare(`SELECT m.window_id,m.channel,m.sender,m.status,m.deleted_at,m.content,w.source,
            CASE WHEN m.channel='phone' THEN NULL
              WHEN json_extract(s.snapshot_json,'$.timeAndScene.clockMode')='story'
                THEN coalesce(json_extract(s.snapshot_json,'$.timeAndScene.storyTime'),'')
              WHEN s.message_id IS NULL AND x.dialogue_mode='story' THEN '' END story_time
          FROM messages m JOIN windows w USING(window_id)
          LEFT JOIN executions x ON x.execution_id=coalesce(m.processed_by_execution_id,m.execution_id,m.claimed_by_execution_id)
          LEFT JOIN message_scene_snapshots s ON s.message_id=coalesce(
            (SELECT ms.message_id FROM message_scene_snapshots ms WHERE ms.message_id=m.message_id),
            (SELECT reply.message_id FROM messages reply JOIN message_scene_snapshots snap ON snap.message_id=reply.message_id
              WHERE m.sender='user' AND reply.execution_id=x.execution_id AND reply.sender='assistant'
                AND reply.window_id=m.window_id AND reply.channel='scene' ORDER BY reply.sequence LIMIT 1))
          WHERE m.message_id=? AND w.role_id=?`).get(sourceId, roleId) as
          {window_id: string; channel: "scene" | "phone"; sender: string; status: string; deleted_at: string | null;
           content: string; source: string; story_time: string | null} | undefined;
        if (!m || m.status === "generating") return;
        content = m.content;
        revoked = m.deleted_at !== null || m.sender === "assistant" && !["completed","interrupted"].includes(m.status);
        storyTime = m.story_time ?? undefined;
        if (m.source !== "nowadays-autonomy") {
          kind = "direct";
          scopeId = m.window_id;
          channel = m.channel;
          actor = m.sender === "user" ? PLAYER_ID : roleId;
          witnesses = [roleId, PLAYER_ID];
          recipients = [actor === PLAYER_ID ? roleId : PLAYER_ID];
        }
      } else {
        // 查询记忆、日记写入和反思回执只是投影，不得再作为独立的工具事实。
        const result = this.db.prepare(`SELECT tc.tool_name name,coalesce(tr.raw_response_json,tr.adapted_result_json,tr.error_json,'') body
          FROM tool_results tr JOIN tool_calls tc USING(tool_call_id) JOIN tasks t USING(task_id)
          WHERE tr.tool_call_id=? AND t.role_id=?`).get(sourceId, roleId) as {name: string; body: string} | undefined;
        if (result && derivedTool(result.name)) return;
        if (!result && !sourceId.startsWith("web-reading:")) return;
        if (result) content = result.body;
        else {
          const [model, tool] = JSON.parse(sourceId.slice("web-reading:".length));
          const fragments = this.db.prepare(`SELECT original_text FROM web_reading_deliveries
            WHERE role_id=? AND model_call_id=? AND tool_call_id=? ORDER BY url,page_version,start_offset`).pluck().all(roleId, model, tool);
          if (!fragments.length) return;
          content = JSON.stringify(fragments);
        }
        // 直聊窗口中替用户执行的工具结果属于直聊经历，与用户共享见证权限；自主活动窗口则保持 autonomy 范围。
        if (!wake && er.window_id) {
          const win = this.db.prepare(`SELECT w.source, coalesce((SELECT m.channel FROM messages m
              WHERE m.window_id=w.window_id AND m.execution_id=? ORDER BY m.sequence DESC LIMIT 1), 'scene') channel
            FROM windows w WHERE w.window_id=? AND w.role_id=?`).get(er.execution_id, er.window_id, roleId) as
            { source: string; channel: "scene" | "phone" } | undefined;
          if (win && win.source !== "nowadays-autonomy") {
            kind = "direct";
            scopeId = er.window_id;
            channel = win.channel === "phone" ? "phone" : "scene";
            witnesses = [roleId, PLAYER_ID];
            recipients = [PLAYER_ID];
          }
        }
      }
    }
    const status = revoked ? "revoked" : er.source_status === "interrupted" ? "interrupted" : "completed";
    const saved = this.db.prepare(`INSERT INTO experience_references
      (evidence_id,role_id,scope_kind,scope_id,channel,source_id,source_revision,actor_id,occurred_at,story_time,content_hash,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(evidence_id) DO NOTHING`).run(evidenceId, roleId, kind, scopeId, channel,
        sourceId, revision, actor ?? null, er.occurred_at, storyTime ?? null, createHash("sha256").update(content).digest("hex"),
        status, er.created_at, er.created_at);
    if (!saved.changes) return;
    // V63 旧库原件回填也走本入口，当时尚无此列。仅为新封存的本次修订记录渠道。
    if (kind === "room" && room?.channel) {
      this.db.prepare("UPDATE experience_references SET room_channel=? WHERE evidence_id=?").run(room.channel, evidenceId);
    }
    const participant = this.db.prepare("INSERT OR IGNORE INTO experience_participants VALUES(?,?,?)");
    if (actor) participant.run(evidenceId, actor, "actor");
    for (const id of witnesses) participant.run(evidenceId, id, "witness");
    for (const id of recipients) participant.run(evidenceId, id, "recipient");
  }
}

export function backfillExperienceReferences(db: Database.Database): void {
  const store = new ExperienceReferenceStore(db);
  const ids = db.prepare(`SELECT evidence_id FROM evidence_records LEFT JOIN experience_references r USING(evidence_id)
    WHERE r.evidence_id IS NULL`).pluck().all() as string[];
  for (const id of ids) store.register(id);
  db.exec(`INSERT OR IGNORE INTO experience_derivations
      SELECT evidence_id,'event',event_id FROM memory_event_sources JOIN experience_references USING(evidence_id);
    INSERT OR IGNORE INTO experience_derivations
      SELECT evidence_id,'daily_summary',refined_summary_id FROM experience_derivations d JOIN memory_events e ON e.event_id=d.target_id
      WHERE target_kind='event' AND refined_summary_id IS NOT NULL;
    INSERT OR IGNORE INTO experience_derivations
      SELECT r.evidence_id,'stage',c.anchor_message_id FROM stage_verification_candidates c
        JOIN experience_references r ON r.role_id=c.role_id AND r.scope_id=c.window_id AND r.source_id=c.anchor_message_id
        WHERE r.scope_kind='direct' AND r.status<>'revoked';
    INSERT OR IGNORE INTO experience_derivations
      SELECT evidence_id,'diary',diary_id FROM experience_derivations d JOIN diary_events de ON de.event_id=d.target_id
      WHERE target_kind='event';`);
}
