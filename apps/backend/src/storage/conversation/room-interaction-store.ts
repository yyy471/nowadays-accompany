import { resolveInteractionParts, type InteractionPart } from "../../domain/room-exchange.js";
import { observationHash } from "../../domain/room-observation.js";
import type { RoomReplyWindow } from "../../domain/room-speaker.js";
import type Database from "better-sqlite3";
import { PLAYER_ID } from "../../domain/experience-reference.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import { ROOM_INTERACTION_WINDOW, speakerActivity, type OpenInteraction, type RoomInteractionSignals,
  type SpeakerActivity } from "../../domain/room-interaction.js";
import type { RoomTurn } from "../../domain/room-turn.js";

export class RoomInteractionStore {
  constructor(private readonly db: Database.Database, private readonly roomId: string,
    private readonly read?: (ref: Pick<RoomTurn, "turnId" | "revision">) => RoomTurn | undefined) {}

  openFor(audience: readonly string[], sequence: number, window?: RoomReplyWindow): OpenInteraction[] {
    if (!audience.length) return [];
    const rows = this.db.prepare(`SELECT interaction_id AS interactionId,source_turn_id AS sourceTurnId,
      source_revision AS sourceRevision,kind,initiator_id AS initiatorId,target_role_id AS targetId,
      created_sequence AS createdAtSequence,expires_after_sequence AS expiresAfterSequence,status,
      (SELECT json_group_array(witness_id) FROM room_interaction_witnesses w
        WHERE w.interaction_id=i.interaction_id) AS witnesses, json_extract(t.data,'$.witnesses') AS original,
        (SELECT source_hash FROM room_interaction_parts WHERE interaction_id=i.interaction_id) AS hash
      FROM room_open_interactions i JOIN group_turns t ON t.seq=i.created_sequence AND t.turnId=i.source_turn_id
      WHERE status='open' AND created_sequence<=?
        AND json_extract(t.data,'$.revision')=source_revision AND json_extract(t.data,'$.status') IN ('completed','interrupted')
        AND coalesce(json_extract(t.data,'$.deleted'),0)=0 ORDER BY created_sequence DESC,interaction_id`)
      .all(sequence) as (Omit<OpenInteraction, "roomId" | "witnessIds" | "targetIds"> &
        { targetId: string; witnesses: string; original: string; hash: string | null })[];
    return rows.flatMap(({ targetId, witnesses, original, hash, ...row }) => {
      if (window && window.byTurnId.get(row.sourceTurnId)?.revision !== row.sourceRevision) return [];
      const source = window?.byTurnId.get(row.sourceTurnId) ?? this.read?.({ turnId: row.sourceTurnId, revision: row.sourceRevision });
      if ((window || this.read) && (!source || source.audienceSnapshot?.playerWitnessed === false ||
          (hash && observationHash(source) !== hash))) return [];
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

  hasUnresolved(player: RoomTurn, target: string) {
    return !!this.db.prepare(`SELECT 1 FROM room_open_interactions WHERE source_turn_id=? AND source_revision=?
      AND target_role_id=? AND status IN ('open','expired')`).get(player.turnId, player.revision, target);
  }

  private resolve(turn: RoomTurn, now: string) {
    if (!turn.speakerRoleId || !turn.replyToTurnId || turn.status !== "completed") return;
    const source = this.db.prepare("SELECT data FROM group_turns WHERE turnId=?").pluck().get(turn.replyToTurnId);
    if (typeof source !== "string") return;
    const raw: RoomTurn = JSON.parse(source);
    const original = this.read ? this.read(raw) : raw;
    if (!original) return;
    if (original.deleted || original.revision !== (turn.replyToRevision ?? 1) || original.seq >= turn.seq ||
        (original.channel ?? "scene") !== (turn.channel ?? "scene")) return;
    const parts = this.db.prepare(`SELECT i.interaction_id AS id,i.kind,initiator_id AS initiatorId,
        target_role_id AS targetId,clause_ordinal AS clauseOrdinal,start_offset AS start,end_offset AS end,
        topic_key AS topicKey,answer_type AS expectedAnswerType,source_hash AS sourceHash
      FROM room_open_interactions i JOIN room_interaction_parts p USING(interaction_id)
      WHERE source_turn_id=? AND source_revision=? AND target_role_id=? AND status='open'`)
      .all(original.turnId, original.revision, turn.speakerRoleId) as (InteractionPart & { id: string; start: number; end: number })[];
    const hash = observationHash(original);
    const candidates = parts.filter(p => p.sourceHash === hash).map(p => ({
      ...p, sourceTurnId: original.turnId, sourceRevision: original.revision,
      sourceSpan: [p.start, p.end] as [number, number], witnessIds: original.witnesses,
    }));
    for (const result of resolveInteractionParts(candidates, turn, original)) {
      const id = candidates.find(p => p === result.part)!.id;
      this.db.prepare(`INSERT OR IGNORE INTO room_interaction_resolutions VALUES(?,?,?,?,?,?,?,?)`)
        .run(id, turn.turnId, turn.revision, result.ordinal, JSON.stringify(result.span), result.resolution,
          result.confidence, observationHash(turn));
      this.db.prepare(`UPDATE room_open_interactions SET status=?,resolved_turn_id=?,resolved_revision=?,updated_at=?
        WHERE interaction_id=? AND status='open'`).run(result.resolution, turn.turnId, turn.revision, now, id);
    }
  }

  record(turn: RoomTurn, signals: RoomInteractionSignals, history: readonly RoomTurn[], now: string) {
    if (turn.deleted || turn.mobile || turn.audienceSnapshot?.playerWitnessed === false) return;
    // 有效步数只计算当事人互见的同渠道发言，其他分区及心声不消耗催答窗口。
    this.db.prepare(`UPDATE room_open_interactions AS i SET status='expired',resolved_turn_id=?,resolved_revision=?,updated_at=?
      WHERE status='open' AND expires_after_sequence<? AND EXISTS (
        SELECT 1 FROM group_turns g JOIN group_turns src ON src.seq=i.created_sequence
        WHERE g.seq>i.created_sequence AND g.seq<=? AND json_extract(g.data,'$.mobile') IS NULL
          AND coalesce(json_extract(g.data,'$.deleted'),0)=0 AND json_extract(g.data,'$.content')<>''
          AND coalesce(json_extract(g.data,'$.audienceSnapshot.playerWitnessed'),1)=1
          AND json_extract(g.data,'$.status')='completed'
          AND coalesce(json_extract(g.data,'$.channel'),'scene')=coalesce(json_extract(src.data,'$.channel'),'scene')
          AND i.target_role_id IN (SELECT value FROM json_each(g.data,'$.witnesses'))
          AND (i.initiator_id=? OR i.initiator_id IN (SELECT value FROM json_each(g.data,'$.witnesses')))
          LIMIT 1 OFFSET ?
      )`).run(turn.turnId, turn.revision, now, turn.seq, turn.seq, PLAYER_ID, ROOM_INTERACTION_WINDOW);
    this.resolve(turn, now);
    const create = this.db.prepare(`INSERT INTO room_open_interactions(interaction_id,source_turn_id,source_revision,
      kind,initiator_id,target_role_id,target_ids_json,created_sequence,expires_after_sequence,status,updated_at)
      VALUES(?,?,?,?,?,?,json_array(?),?,?,'open',?) ON CONFLICT(interaction_id) DO NOTHING`);
    const witness = this.db.prepare("INSERT INTO room_interaction_witnesses VALUES(?,?)");
    for (const [ordinal, part] of signals.parts.entries()) {
      const { kind, targetId } = part;
      if (turn.kind === "narrator" || !turn.witnesses.includes(targetId) || targetId === turn.speakerRoleId) continue;
      const id = JSON.stringify([turn.turnId, turn.revision, targetId, ordinal]);
      if (create.run(id, turn.turnId, turn.revision, kind, turn.speakerRoleId ?? PLAYER_ID, targetId, targetId,
          turn.seq, turn.seq + ROOM_INTERACTION_WINDOW, now).changes) {
        this.db.prepare("INSERT INTO room_interaction_parts VALUES(?,?,?,?,?,?,?)")
          .run(id, part.clauseOrdinal, ...part.sourceSpan, part.topicKey, part.expectedAnswerType, part.sourceHash);
        for (const roleId of new Set(turn.witnesses)) witness.run(id, roleId);
      }
    }
    this.refreshActivity(history, now);
  }

  invalidate(turn: RoomTurn, previous: readonly RoomTurn[], now: string) {
    this.db.prepare("DELETE FROM room_interaction_resolutions WHERE turn_id=? AND revision=?").run(turn.turnId, turn.revision);
    this.db.prepare(`UPDATE room_open_interactions SET status='revoked',updated_at=?
      WHERE source_turn_id=? AND source_revision=?`).run(now, turn.turnId, turn.revision);
    this.db.prepare(`UPDATE room_open_interactions SET status='open',resolved_turn_id=NULL,resolved_revision=NULL,updated_at=?
      WHERE resolved_turn_id=? AND resolved_revision=? AND status IN ('answered','declined','expired')`)
      .run(now, turn.turnId, turn.revision);
    if (turn.status === "completed") this.refreshActivity(previous, now, turn);
  }
}
