import type Database from "better-sqlite3";
import { sharedWith } from "../../domain/experience-visibility.js";
import { relationPulse } from "../../domain/room-behavior.js";
import { continuityFacts, continuityPriority, foldContinuity } from "../../domain/room-continuity.js";
import { observationHash } from "../../domain/room-observation.js";
import type { RelationPulse, RoomTurn } from "../../domain/room-turn.js";

type Ref = Pick<RoomTurn,"turnId"|"revision">;
type Indexed = Ref & { hash:string; seq:number };
export class RoomContinuityStore {
  constructor(private readonly db: Database.Database, private readonly resolve: (ref:Ref) => RoomTurn | undefined) {}

  record(t: RoomTurn) {
    if (t.mobile || t.deleted) return;
    const hash = observationHash(t);
    const previous = this.db.prepare("SELECT turn_id turnId,revision,source_hash hash,seq FROM room_continuity_index WHERE seq=?")
      .get(t.seq) as Indexed | undefined;
    if (previous?.hash === hash) return;
    if (previous) this.invalidate(previous);
    const source = t.replyToTurnId ? this.resolve({turnId:t.replyToTurnId,revision:t.replyToRevision ?? 1}) : undefined;
    const interaction = Number(t.status === "completed" && t.kind !== "narrator" && t.witnesses.length > 0 && t.audienceSnapshot?.playerWitnessed !== false);
    if (!this.db.prepare("INSERT OR IGNORE INTO room_continuity_index(seq,turn_id,revision,source_hash,priority,interaction) VALUES(?,?,?,?,?,?)")
      .run(t.seq,t.turnId,t.revision,hash,continuityPriority(t.content),interaction).changes) return;
    // V10 的非空 JSON 槽保留空对象，不二次存储原话。读取仍按来源哈希与见证范围重算。
    const save = this.db.prepare("INSERT INTO room_continuity_facts VALUES(?,?,?,?,'{}')");
    for (const [i,fact] of continuityFacts(t).entries()) save.run(t.seq,i,fact.domain,fact.key);
    if (!interaction || !t.speakerRoleId) return;
    const count = this.db.prepare("SELECT count(*) FROM room_continuity_index WHERE interaction=1 AND seq<=?").pluck().get(t.seq) as number;
    const pulse = relationPulse(t,source,count);
    if (pulse) this.db.prepare("INSERT OR REPLACE INTO room_relation_pulses VALUES(?,?,?,?,?,?)")
      .run(t.turnId,t.revision,pulse.fromRoleId,pulse.toRoleId,t.seq,JSON.stringify(pulse));
  }

  invalidate(t: Ref & { seq:number }) {
    for (const table of ["room_relation_pulses","room_continuity_index"])
      this.db.prepare("DELETE FROM "+table+" WHERE turn_id=? AND revision=?").run(t.turnId,t.revision);
    this.db.prepare("DELETE FROM room_summary_checkpoints WHERE through_seq>=?").run(t.seq);
  }

  private valid(r: Indexed,audience: readonly string[]) {
    const t = this.resolve(r);
    return t && t.seq === r.seq && t.audienceSnapshot?.playerWitnessed !== false && sharedWith(t.witnesses,audience) &&
      observationHash(t) === r.hash ? t : undefined;
  }

  pulses(audience: readonly string[]) {
    const rows = this.db.prepare(`SELECT i.seq,i.turn_id turnId,i.revision,i.source_hash hash,p.payload FROM room_relation_pulses p JOIN
      (SELECT * FROM room_continuity_index WHERE interaction=1 ORDER BY seq DESC LIMIT 6) i
      ON p.seq=i.seq AND p.turn_id=i.turn_id AND p.revision=i.revision ORDER BY p.seq DESC`).all() as (Indexed & {payload:string})[];
    const result: RelationPulse[] = [];
    for (const row of rows) {
      const turn = this.valid(row,audience);
      if (!turn) continue;
      const target = turn.replyToTurnId ? this.resolve({turnId:turn.replyToTurnId,revision:turn.replyToRevision ?? 1}) : undefined;
      const count = this.db.prepare("SELECT count(*) FROM room_continuity_index WHERE interaction=1 AND seq<=?").pluck().get(row.seq) as number;
      const p = relationPulse(turn,target,count);
      // 只由同版原件重建。索引中的文案和见证名单不能扩大当前权限。
      if (!p || !sharedWith(p.witnessIds,audience) ||
          JSON.stringify(p.sourceRefs) !== JSON.stringify(JSON.parse(row.payload)?.sourceRefs)) continue;
      if (result.filter(r => r.fromRoleId === p.fromRoleId && r.toRoleId === p.toRoleId).length < 2) result.push(p);
    }
    return result;
  }

  facts(audience: readonly string[], before: number, today = "") {
    const rows = this.db.prepare(`SELECT i.turn_id turnId,i.revision,i.source_hash hash,i.seq
      FROM room_continuity_index i WHERE i.seq<? AND i.seq IN (
        SELECT seq FROM room_continuity_facts WHERE domain IN ('plan','item','journey')) ORDER BY i.seq`).iterate(before) as Iterable<Indexed>;
    const visible = (function* (store: RoomContinuityStore) {
      for (const row of rows) {
        const t = store.valid(row,audience);
        if (t) yield* continuityFacts(t);
      }
    })(this);
    return foldContinuity(visible,today);
  }

  bridge(audience: readonly string[], after: number, before: number, limit = 8) {
    const rows = this.db.prepare(`SELECT seq,turn_id turnId,revision,source_hash hash FROM room_continuity_index
      WHERE seq>? AND seq<? ORDER BY priority ASC,seq DESC`).iterate(after,before) as Iterable<Indexed>;
    const result: RoomTurn[] = [];
    for (const row of rows) {
      const turn = this.valid(row,audience);
      if (turn) result.push(turn);
      if (result.length >= limit) break;
    }
    return result.sort((a,b) => a.seq-b.seq);
  }
}
