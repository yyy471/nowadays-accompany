import type Database from "better-sqlite3";
import { PLAYER_ID } from "../../domain/experience-reference.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import { ROOM_INTERACTION_WINDOW, speakerActivity, type OpenInteraction, type RoomInteractionSignals,
  type SpeakerActivity } from "../../domain/room-interaction.js";
import type { RoomTurn } from "../../domain/room-turn.js";

export class RoomInteractionStore {
  constructor(private readonly db: Database.Database, private readonly roomId: string) {}

  openFor(audience: readonly string[], sequence: number): OpenInteraction[] {
    if (!audience.length) return [];
    const rows = this.db.prepare(`SELECT interaction_id AS interactionId,source_turn_id AS sourceTurnId,
      source_revision AS sourceRevision,kind,initiator_id AS initiatorId,target_role_id AS targetId,
      created_sequence AS createdAtSequence,expires_after_sequence AS expiresAfterSequence,status,
      (SELECT json_group_array(witness_id) FROM room_interaction_witnesses w
        WHERE w.interaction_id=i.interaction_id) AS witnesses, json_extract(t.data,'$.witnesses') AS original
      FROM room_open_interactions i JOIN group_turns t ON t.seq=i.created_sequence AND t.turnId=i.source_turn_id
      WHERE status='open' AND created_sequence<=? AND expires_after_sequence>=?
        AND json_extract(t.data,'$.revision')=source_revision AND json_extract(t.data,'$.status')='completed'
        AND coalesce(json_extract(t.data,'$.deleted'),0)=0 ORDER BY created_sequence DESC,interaction_id`)
      .all(sequence, sequence) as (Omit<OpenInteraction, "roomId" | "witnessIds" | "targetIds"> &
        { targetId: string; witnesses: string; original: string })[];
    return rows.flatMap(({ targetId, witnesses, original, ...row }) => {
      const witnessIds: string[] = JSON.parse(witnesses);
      if (!audience.includes(targetId) || !sharedWith(witnessIds, audience) || !sharedWith(JSON.parse(original), audience)) return [];
      return [{ ...row, roomId: this.roomId, targetIds: [targetId], witnessIds }];
    });
  }

  activity(roleIds: readonly string[]): Map<string, SpeakerActivity> {
    const rows = this.db.prepare(`SELECT role_id AS roleId,last_spoke_sequence AS lastSpokeSequence,
      consecutive_turns AS consecutiveTurns,recent_turns_count AS recentTurnsCount,activity_band AS activityBand
      FROM room_speaker_activity WHERE role_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(roleIds)) as (SpeakerActivity & { lastSpokeSequence: number | null })[];
    return new Map(rows.map(({ lastSpokeSequence, ...row }) => [row.roleId,
      { ...row, ...(lastSpokeSequence && { lastSpokeSequence }) }]));
  }

  refreshActivity(history: readonly RoomTurn[], now: string, invalidated?: RoomTurn) {
    const ids = [...new Set([...history.flatMap(turn => turn.witnesses), ...(invalidated?.witnesses ?? [])])];
    const previous = this.activity(ids);
    const save = this.db.prepare(`INSERT INTO room_speaker_activity
      (role_id,last_spoke_sequence,consecutive_turns,recent_turns_count,activity_band,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(role_id) DO UPDATE SET last_spoke_sequence=excluded.last_spoke_sequence,
      consecutive_turns=excluded.consecutive_turns,recent_turns_count=excluded.recent_turns_count,
      activity_band=excluded.activity_band,updated_at=excluded.updated_at`);
    for (const id of ids) {
      let last = previous.get(id)?.lastSpokeSequence;
      if (invalidated && last === invalidated.seq) {
        last = this.db.prepare(`SELECT seq FROM group_turns WHERE seq<? AND json_extract(data,'$.speakerRoleId')=?
          AND json_extract(data,'$.status')='completed' AND coalesce(json_extract(data,'$.deleted'),0)=0
          ORDER BY seq DESC LIMIT 1`).pluck().get(invalidated.seq, id) as number | undefined;
      }
      const value = speakerActivity(id, history, last);
      save.run(id, value.lastSpokeSequence ?? null, value.consecutiveTurns, value.recentTurnsCount, value.activityBand, now);
    }
  }

  record(turn: RoomTurn, signals: RoomInteractionSignals, history: readonly RoomTurn[], now: string) {
    if (turn.status !== "completed" || turn.deleted) return;
    this.db.prepare(`UPDATE room_open_interactions SET status='expired',resolved_turn_id=?,resolved_revision=?,updated_at=?
      WHERE status='open' AND expires_after_sequence<?`).run(turn.turnId, turn.revision, now, turn.seq);
    if (turn.speakerRoleId && turn.replyToTurnId && turn.replyToRevision &&
        turn.segments.some(segment => segment.kind !== "narration" && !segment.otherSpeaker && segment.text.trim())) {
      this.db.prepare(`UPDATE room_open_interactions AS i SET status=?,resolved_turn_id=?,resolved_revision=?,updated_at=?
        WHERE source_turn_id=? AND source_revision=? AND target_role_id=? AND status='open'
        AND NOT EXISTS (SELECT value FROM json_each(?) EXCEPT SELECT witness_id FROM room_interaction_witnesses w
          WHERE w.interaction_id=i.interaction_id)`).run(signals.declined ? "declined" : "answered", turn.turnId,
          turn.revision, now, turn.replyToTurnId, turn.replyToRevision, turn.speakerRoleId, JSON.stringify(turn.witnesses));
    }
    const create = this.db.prepare(`INSERT INTO room_open_interactions(interaction_id,source_turn_id,source_revision,
      kind,initiator_id,target_role_id,target_ids_json,created_sequence,expires_after_sequence,status,updated_at)
      VALUES(?,?,?,?,?,?,json_array(?),?,?,'open',?) ON CONFLICT(interaction_id) DO NOTHING`);
    const witness = this.db.prepare("INSERT INTO room_interaction_witnesses VALUES(?,?)");
    for (const [ordinal, { kind, targetId }] of signals.requests.entries()) {
      if (turn.kind === "narrator" || !turn.witnesses.includes(targetId) || targetId === turn.speakerRoleId) continue;
      const id = JSON.stringify([turn.turnId, turn.revision, targetId, ordinal]);
      if (create.run(id, turn.turnId, turn.revision, kind, turn.speakerRoleId ?? PLAYER_ID, targetId, targetId,
          turn.seq, turn.seq + ROOM_INTERACTION_WINDOW, now).changes) {
        for (const roleId of new Set(turn.witnesses)) witness.run(id, roleId);
      }
    }
    this.refreshActivity(history, now);
  }

  invalidate(turn: RoomTurn, previous: readonly RoomTurn[], now: string) {
    this.db.prepare(`UPDATE room_open_interactions SET status='revoked',updated_at=?
      WHERE source_turn_id=? AND source_revision=?`).run(now, turn.turnId, turn.revision);
    this.db.prepare(`UPDATE room_open_interactions SET status='open',resolved_turn_id=NULL,resolved_revision=NULL,updated_at=?
      WHERE resolved_turn_id=? AND resolved_revision=? AND status IN ('answered','declined','expired')`)
      .run(now, turn.turnId, turn.revision);
    if (turn.status === "completed") this.refreshActivity(previous, now, turn);
  }
}
