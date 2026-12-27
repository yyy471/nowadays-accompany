import type Database from "better-sqlite3";
import { compareFactTime } from "../../domain/memory-fact.js";
import type { PeerUpdate } from "../../domain/memory.js";
import type { ExperienceReference } from "../../domain/experience-reference.js";
import { ExperienceReferenceStore } from "./experience-reference-store.js";
import { sha256 } from "./evidence.js";

export type PeerSource = ExperienceReference & { actorId: string; name: string; text: string };
export interface PeerRecord {
  id: string;
  kind: PeerUpdate["kind"];
  stance?: PeerUpdate["stance"] | null;
  description: string;
  participants: string[];
  sources: PeerSource[];
  previousId?: string;
  occurredAt: string;
}

type Snapshot = { id: string; name: string; content: string };
type Row = Omit<PeerRecord, "participants" | "sources"> & { participants: string; sources: string; fingerprint: string };

// 每次使用都核对修订、见证和持有者。只留下支撑整段变化的原件编号和指纹，后来的改约不能脱离原约单独生效。
function stamp(sources: PeerSource[]) {
  return sha256(JSON.stringify(sources.map(s => [s.evidenceId, s.contentHash, s.sourceRevision, s.scope, s.actorId,
    s.occurredAt, s.storyTime, [...s.witnessIds].sort(), [...s.recipientIds].sort()])));
}

export class PeerMemoryStore {
  private readonly refs: ExperienceReferenceStore;
  constructor(private readonly db: Database.Database, private readonly roleId: string,
      private readonly now: string, private readonly storyTime?: string) {
    this.refs = new ExperienceReferenceStore(db);
  }

  // 名单/同名/旁白都不证明相识。旧记录仍按当时席位归属，只有本人确实见过对方发言才可读取。
  sources(ids: string[]): Map<string, PeerSource> {
    const found = new Map<string, PeerSource>();
    if (!ids.length) return found;
    const refs = this.refs.many(this.roleId, ids);
    const snapshots = this.db.prepare(`WITH selected AS MATERIALIZED (
        SELECT r.evidence_id id,r.source_id,r.scope_kind,r.scope_id,r.source_revision,r.actor_id,r.occurred_at
        FROM experience_references r JOIN evidence_records e USING(evidence_id)
        WHERE r.evidence_id IN (SELECT value FROM json_each(?)) AND r.role_id=? AND e.role_id=r.role_id
          AND r.status='completed' AND e.source_status='completed' AND r.source_id=e.source_id AND r.occurred_at=e.occurred_at
          AND ((e.source_kind='group_turn' AND r.scope_kind='room') OR (e.source_kind='role_exchange' AND r.scope_kind='exchange'))
          AND EXISTS (SELECT 1 FROM experience_participants p WHERE p.evidence_id=r.evidence_id
            AND p.relation='actor' AND p.participant_id=r.actor_id)
      ) SELECT c.id, g.speakerName AS name,g.content FROM selected c CROSS JOIN group_turn_mirrors g ON g.turnId=c.source_id
        WHERE c.scope_kind='room' AND g.roomId=c.scope_id AND g.revision=c.source_revision AND g.occurredAt=c.occurred_at
        AND coalesce(g.speakerRoleId,'player')=c.actor_id
      UNION ALL SELECT c.id,t.speakerName,t.content FROM selected c CROSS JOIN role_exchange_turns t ON t.exchangeId=c.source_id
        JOIN role_exchange_sessions s ON s.sessionId=t.sessionId
        WHERE c.scope_kind='exchange' AND t.sessionId=c.scope_id AND t.speakerRoleId=c.actor_id AND t.createdAt=c.occurred_at
          AND s.status='completed' AND s.mirrorPending=0 AND ? IN (s.initiatorRoleId,s.targetRoleId)
          AND t.speakerRoleId IN (s.initiatorRoleId,s.targetRoleId)`).all(JSON.stringify(ids),this.roleId,this.roleId) as Snapshot[];
    for (const row of snapshots) {
      const ref = refs.get(row.id);
      if (!ref?.actorId || !ref.witnessIds.includes(this.roleId) || !ref.witnessIds.includes(ref.actorId) ||
          !(Date.parse(ref.occurredAt) <= Date.parse(this.now)) || !row.content.trim() || sha256(row.content) !== ref.contentHash) continue;
      if (ref.storyTime && this.storyTime !== undefined) {
        const order = compareFactTime("story",ref.storyTime,this.storyTime);
        if (order === null || order > 0) continue;
      }
      const name = ref.scope.kind === "room" ? row.name.split(" 对 ")[0]! : row.name;
      found.set(row.id, { ...ref, actorId: ref.actorId, name, text: row.content });
    }
    return found;
  }

  actors() {
    // 以索引跳到下一位发言人，避免每次打开私聊都为去重读完全部历史。
    return this.db.prepare(`WITH RECURSIVE speakers(id) AS (
      SELECT min(actor_id) FROM experience_references WHERE role_id=@owner AND scope_kind='room'
      UNION ALL
      SELECT (SELECT min(actor_id) FROM experience_references
        WHERE role_id=@owner AND scope_kind='room' AND actor_id>speakers.id)
      FROM speakers WHERE id IS NOT NULL
    ) SELECT id FROM speakers WHERE id NOT IN (@owner,'player')`).pluck().all({owner:this.roleId}) as string[];
  }

  /** 只核对已展示的依据，不因模型等待时出现新的无关往来中断发言。 */
  proof(sources: PeerSource[]) {
    const original = [...new Map(sources.map(s => [s.evidenceId,s])).values()];
    const ids = original.map(s => s.evidenceId);
    const expected = stamp(original);
    return () => {
      const live = this.sources(ids);
      return live.size === ids.length && stamp(ids.map(id => live.get(id)!)) === expected;
    };
  }

  /** 按作者找最近真实交集。不能由同群名单、被提及或别人替对方说话建立身份。 */
  recent(actor: string, witness: string, kind: "room" | "exchange", limit: number, channel?: "phone" | "scene") {
    const query = this.db.prepare(`SELECT r.evidence_id FROM experience_references r
      WHERE r.role_id=? AND r.scope_kind=? AND r.actor_id=? AND r.status='completed' AND r.occurred_at<=?
        ${channel ? "AND r.room_channel=?" : ""}
        AND EXISTS (SELECT 1 FROM experience_participants p WHERE p.evidence_id=r.evidence_id AND p.relation='witness' AND p.participant_id=?)
      ORDER BY r.occurred_at DESC,r.rowid DESC LIMIT ? OFFSET ?`);
    const result: PeerSource[] = [];
    // 有剧情时钟、旧锚或失效原件时翻页，不能由最近一条无效记录遮住历史上的有效相识。
    for (let offset=0; result.length < limit;) {
      const ids = query.pluck().all(this.roleId,kind,actor,this.now,...(channel ? [channel] : []),witness,Math.max(limit,4),offset) as string[];
      if (!ids.length) break;
      const valid = this.sources(ids);
      for (const id of ids) {
        const source = valid.get(id);
        if (source) result.push(source);
      }
      if (ids.length < Math.max(limit,4)) break;
      offset += ids.length;
    }
    return result.slice(0,limit);
  }

  records(peers: string[], limit: number) {
    if (!peers.length) return [];
    const rows = this.db.prepare(`SELECT id,kind,stance,description,participants,sources,fingerprint,occurred_at occurredAt FROM peer_memories m
      WHERE role_id=? AND occurred_at<=? AND NOT EXISTS (SELECT 1 FROM peer_memories n WHERE n.previous_id=m.id)
        AND EXISTS (SELECT 1 FROM json_each(m.participants) WHERE value IN (SELECT value FROM json_each(?)))
      ORDER BY occurred_at DESC,rowid DESC LIMIT ?`).all(this.roleId,this.now,JSON.stringify(peers),limit) as Row[];
    const records = rows.map(r => ({ ...r, sources: JSON.parse(r.sources) as string[], participants: JSON.parse(r.participants) as string[] }));
    const refs = this.sources([...new Set(records.flatMap(r => r.sources))]);
    return records.flatMap(({ fingerprint, ...r }): PeerRecord[] => {
      const sources = r.sources.flatMap(id => refs.get(id) ?? []);
      return sources.length === r.sources.length && stamp(sources) === fingerprint ? [{ ...r, sources }] : [];
    });
  }

  append(record: PeerRecord) {
    const { id, kind, description, participants, sources, previousId, occurredAt } = record;
    return this.db.prepare(`INSERT INTO peer_memories(id,role_id,kind,stance,description,participants,sources,fingerprint,previous_id,occurred_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(id,this.roleId,kind,record.stance ?? null,description,JSON.stringify(participants),
        JSON.stringify(sources.map(s => s.evidenceId)),stamp(sources),previousId ?? null,occurredAt).changes > 0;
  }
}
