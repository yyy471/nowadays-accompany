import { sharedWith } from "../../domain/experience-visibility.js";
import type Database from "better-sqlite3";
import { extractRoomFacts, foldRoomFacts, type PersonalKnowledgeFrame, type RoomFactEvent } from "../../domain/room-knowledge.js";
import { observationHash, roomSourceHash } from "../../domain/room-observation.js";
import type { RoomTurn } from "../../domain/room-turn.js";

type Ref = Pick<RoomTurn, "turnId" | "revision">;

/** 事实表是可重建的来源索引。归并在按本人权限过滤之后进行，永不持久化一份全房间结论。 */
export class RoomKnowledgeStore {
  constructor(private readonly db: Database.Database, private readonly read: (ref: Ref) => RoomTurn | undefined) {}

  record(turn: RoomTurn) {
    const events = extractRoomFacts(turn);
    if (!events.length) return;
    const save = this.db.prepare("INSERT OR IGNORE INTO room_fact_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const link = this.db.prepare("INSERT OR IGNORE INTO room_fact_sources VALUES(?,?,?,?,?)");
    for (const event of events) {
      const source = event.sources[0]!;
      save.run(event.eventId, event.factKey, event.kind, event.operation, event.actorId, source.turnId,
        source.revision, source.ordinal, JSON.stringify(event.span), event.previousEventId ?? null,
        event.modality, event.operation, event.seq);
      for (const ref of event.sources) link.run(event.eventId, ref.turnId, ref.revision, ref.ordinal, ref.sourceHash);
    }
  }

  invalidate(turn: Ref) {
    this.db.prepare(`DELETE FROM room_fact_events WHERE event_id IN
      (SELECT event_id FROM room_fact_sources WHERE turn_id=? AND revision=?)`).run(turn.turnId, turn.revision);
  }

  /** 先用见证索引裁掉缺席发言，再从当前修订重算事件。索引中的状态或孤立来源不能独立作证。 */
  frame(roleId: string, before: number, history: readonly RoomTurn[], audience?: readonly string[]): PersonalKnowledgeFrame {
    const rows = this.db.prepare(`SELECT e.event_id AS eventId,s.turn_id AS turnId,s.revision,s.ordinal,s.source_hash AS hash
      FROM room_fact_events e JOIN room_fact_sources s ON s.event_id=e.event_id
      JOIN group_turns t ON t.turnId=s.turn_id AND t.seq=e.seq
      WHERE e.seq<? AND ? IN (SELECT value FROM json_each(t.data,'$.witnesses'))
      ORDER BY e.seq,e.source_ordinal`).all(before, roleId) as (Ref & { eventId: string; ordinal: number; hash: string })[];
    const sources = new Map<string, RoomTurn>();
    const events: RoomFactEvent[] = [];
    const authorized = new Map<string, Set<string>>();
    for (const row of rows) {
      let turn = sources.get(row.turnId);
      if (!turn) {
        turn = this.read(row);
        if (!turn || !turn.witnesses.includes(roleId) || (audience && (turn.audienceSnapshot?.playerWitnessed === false ||
            !sharedWith(turn.witnesses, audience)))) continue;
        sources.set(row.turnId, turn);
      }
      if (turn.revision !== row.revision || observationHash(turn) !== row.hash) continue;
      const ids = authorized.get(row.turnId) ?? new Set<string>();
      ids.add(row.eventId);
      authorized.set(row.turnId, ids);
    }
    for (const [id, turn] of sources) {
      for (const event of extractRoomFacts(turn)) if (authorized.get(id)?.has(event.eventId)) events.push(event);
    }
    return { kind: "personal", roleId, history, facts: foldRoomFacts(events, sources) };
  }

  revision(before: number) {
    return roomSourceHash(this.db.prepare(`SELECT e.event_id,s.turn_id,s.revision,s.ordinal,s.source_hash
      FROM room_fact_events e JOIN room_fact_sources s USING(event_id) WHERE e.seq<? ORDER BY e.seq,e.event_id,s.ordinal`).all(before));
  }
}
