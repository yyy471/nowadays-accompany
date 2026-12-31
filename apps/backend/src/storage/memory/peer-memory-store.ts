import type Database from "better-sqlite3";
import { atOrBeforeStory } from "../../domain/experience-clock.js";
import { groundImpression, reopensContact } from "../../domain/peer-impression.js";
import type { PeerUpdate } from "../../domain/memory.js";
import type { ExperienceReference } from "../../domain/experience-reference.js";
import { ExperienceReferenceStore } from "./experience-reference-store.js";
import { sha256 } from "./evidence.js";

export type PeerSource = ExperienceReference & { actorId: string; name: string; text: string; sequence: number };
export interface PeerRecord {
  id: string;
  kind: PeerUpdate["kind"];
  stance?: PeerUpdate["stance"] | null;
  preparationQuote?: string | null;
  understanding?: PeerUpdate["understanding"] | null;
  description: string;
  participants: string[];
  sources: PeerSource[];
  previousId?: string | null;
  occurredAt: string;
}

type Snapshot = { id: string; name: string; content: string; seq:number };
type Row = Omit<PeerRecord, "participants" | "sources"> & { participants: string; sources: string; fingerprint: string;
  priorCount:number | null; priorStance:NonNullable<PeerUpdate["stance"]> | null };

// 每次使用都核对修订、见证和持有者。只留下支撑整段变化的原件编号和指纹，后来的改约不能脱离原约单独生效。
export function stamp(sources: PeerSource[]) {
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
      ) SELECT c.id, g.speakerName AS name,g.content,g.seq FROM selected c CROSS JOIN group_turn_mirrors g ON g.turnId=c.source_id
        WHERE c.scope_kind='room' AND g.roomId=c.scope_id AND g.revision=c.source_revision AND g.occurredAt=c.occurred_at
        AND coalesce(g.speakerRoleId,'player')=c.actor_id
      UNION ALL SELECT c.id,t.speakerName,t.content,t.turnIndex FROM selected c CROSS JOIN role_exchange_turns t ON t.exchangeId=c.source_id
        JOIN role_exchange_sessions s ON s.sessionId=t.sessionId
        WHERE c.scope_kind='exchange' AND t.sessionId=c.scope_id AND t.speakerRoleId=c.actor_id AND t.createdAt=c.occurred_at
          AND s.status='completed' AND s.mirrorPending=0 AND ? IN (s.initiatorRoleId,s.targetRoleId)
          AND t.speakerRoleId IN (s.initiatorRoleId,s.targetRoleId)`).all(JSON.stringify(ids),this.roleId,this.roleId) as Snapshot[];
    for (const row of snapshots) {
      const ref = refs.get(row.id);
      if (!ref?.actorId || !ref.witnessIds.includes(this.roleId) || !ref.witnessIds.includes(ref.actorId) ||
          !(Date.parse(ref.occurredAt) <= Date.parse(this.now)) || !row.content.trim() || sha256(row.content) !== ref.contentHash) continue;
      if (!atOrBeforeStory(ref.storyTime,this.storyTime)) continue;
      const name = ref.scope.kind === "room" ? row.name.split(" 对 ")[0]! : row.name;
      found.set(row.id, { ...ref, actorId: ref.actorId, name, text: row.content, sequence: row.seq });
    }
    return found;
  }

  /** 用本库原件复核对方单独引用的分工，撤回或改版后不能凭另一方的副本继续筹备。 */
  witnessed(source: PeerSource) {
    const id = this.db.prepare("SELECT evidence_id FROM evidence_records WHERE role_id=? AND source_kind=? AND source_id=?")
      .pluck().get(this.roleId,source.scope.kind === "room" ? "group_turn" : "role_exchange",source.sourceId) as string | undefined;
    return id ? this.sources([id]).get(id) : undefined;
  }

  /** 旧约是版本校验的依据，改约后不能再把旧条件当作当前安排。 */
  agreementSources(plan: PeerRecord) {
    if (!plan.previousId) return plan.sources;
    const previous = this.db.prepare("SELECT kind,sources FROM peer_memories WHERE role_id=? AND id=?")
      .get(this.roleId,plan.previousId) as { kind:string; sources:string } | undefined;
    if (!previous) return [];
    if (previous.kind === "proposed") return plan.sources;
    const superseded = new Set<string>(JSON.parse(previous.sources));
    return plan.sources.filter(s => !superseded.has(s.evidenceId));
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

  /** 按目标角色的近期发言定位房间，每个房间分别取各发言人的样本，别群刷屏不会挤掉共同经历。 */
  circleSources(peers: readonly string[]) {
    const recent = this.db.prepare(`SELECT scope_id FROM experience_references WHERE role_id=? AND scope_kind='room'
      AND actor_id=? AND status='completed' AND occurred_at<=? ORDER BY occurred_at DESC,rowid DESC LIMIT 12`).pluck();
    const rooms = new Set(peers.slice(0,12).flatMap(id => recent.all(this.roleId,id,this.now) as string[]));
    if (!rooms.size) return [];
    // SQLite 的单个 max 聚合取同一行的 evidence_id，正文和见证仍由 sources 逐条核验。
    const ids = this.db.prepare(`SELECT evidence_id,max(occurred_at) AS latest FROM experience_references
      WHERE role_id=? AND scope_kind='room' AND scope_id IN (SELECT value FROM json_each(?))
        AND actor_id IS NOT NULL AND actor_id<>'player' AND status='completed' AND occurred_at<=?
      GROUP BY scope_id,actor_id ORDER BY latest DESC LIMIT 96`).pluck().all(this.roleId,JSON.stringify([...rooms]),this.now) as string[];
    const sources = this.sources(ids);
    return ids.flatMap(id => sources.get(id) ?? []);
  }

  /** 只核对已展示的依据，不因模型等待时出现新的无关往来中断发言。 */
  proof(sources: PeerSource[], records: PeerRecord[]) {
    const original = [...new Map(sources.map(s => [s.evidenceId,s])).values()];
    const ids = original.map(s => s.evidenceId);
    const expected = stamp(original);
    const versions = [...new Set(records.map(r => r.id))];
    return () => {
      // 改约和取消只追加新版本，不会撤回原发言。旧版本在生成期间失效时也要停止发布。
      if (versions.length && this.db.prepare(`SELECT count(*) FROM peer_memories m
        WHERE m.role_id=? AND m.id IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM peer_memories n WHERE n.previous_id=m.id)`)
        .pluck().get(this.roleId,JSON.stringify(versions)) !== versions.length) return false;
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

  records(peers: string[], limit: number, filter?: "agreed" | "stance") {
    return this.recordsForAudience(peers, () => true, limit, filter);
  }

  /** 联系界限属于这一对同伴。独立印象、接续旧事及旧库中未经核实的亲近判断都不能跳过它。 */
  contactDecision(peer: string) {
    const [distance] = this.readRecords([peer],row => row.stance === "希望保持距离",1,"distance");
    if (!distance) return;
    const [release] = this.readRecords([peer],(row,incoming) => !!row.stance && row.stance !== "希望保持距离" &&
      reopensContact(this.roleId,peer,incoming,distance.sources.at(-1)),1,{since:distance.occurredAt});
    return release ?? distance;
  }

  /** 先定位版本链末端，再分批查验全部原件。不可见的改约也会使旧版失效。 */
  recordsForAudience(peers: string[], visible: (record: PeerRecord) => boolean, limit = 5,
      filter?: "agreed" | "stance", exactId?: string) {
    return this.readRecords(peers,visible,limit,filter,exactId);
  }

  private readRecords(peers: string[], visible: (record: PeerRecord, incoming: PeerSource[]) => boolean, limit: number,
      filter?: "agreed" | "stance" | "distance" | {since:string}, exactId?: string): PeerRecord[] {
    if (!peers.length || limit < 1) return [];
    // 只有界限核验需要回查历史版本。若解除联系限制的原件撤回，先前仍有效的拒绝继续生效。
    const condition = filter === "distance" ? "AND stance='希望保持距离'" :
      typeof filter === "object" ? "AND stance<>'希望保持距离' AND occurred_at>=?" :
      "AND NOT EXISTS (SELECT 1 FROM peer_memories n WHERE n.previous_id=m.id)" +
        (filter === "stance" ? " AND stance IS NOT NULL" : filter === "agreed" ? " AND kind='agreed'" : "");
    const query = this.db.prepare(`SELECT id,kind,stance,previous_id previousId,preparation_quote preparationQuote,understanding,
      description,participants,sources,fingerprint,occurred_at occurredAt,
      (SELECT json_array_length(p.sources) FROM peer_memories p WHERE p.id=m.previous_id AND p.role_id=m.role_id) priorCount,
      (SELECT p.stance FROM peer_memories p WHERE p.id=m.previous_id AND p.role_id=m.role_id) priorStance
      FROM peer_memories m
      WHERE role_id=? AND occurred_at<=?
        ${condition} ${exactId ? "AND m.id=?" : ""}
        AND EXISTS (SELECT 1 FROM json_each(m.participants) WHERE value IN (SELECT value FROM json_each(?)))
      ORDER BY occurred_at DESC,rowid DESC LIMIT 32 OFFSET ?`);
    const missing = new Set(peers), reserved: PeerRecord[] = [], rest: PeerRecord[] = [];
    for (let offset=0; ; offset+=32) {
      const rows = query.all(this.roleId,this.now,...(typeof filter === "object" ? [filter.since] : []),
        ...(exactId ? [exactId] : []),JSON.stringify(peers),offset) as Row[];
      const records = rows.map(r => ({ ...r, sources: JSON.parse(r.sources) as string[], participants: JSON.parse(r.participants) as string[] }));
      const refs = this.sources([...new Set(records.flatMap(r => r.sources))]);
      for (const { fingerprint, priorCount, priorStance, ...r } of records) {
        const sources = r.sources.flatMap(id => refs.get(id) ?? []);
        if (!sources.length || sources.length !== r.sources.length || stamp(sources) !== fingerprint) continue;
        const row = { ...r,sources };
        const incoming = sources.slice(priorCount ?? 0);
        if (row.kind === "impression") {
          // 旧库的双方发言只证明同场，重新核对本版的表态，不能用上次的释怀替本次作答。
          const peer = row.participants.find(id => id !== this.roleId);
          if (!peer) continue;
          const grounded = groundImpression(this.roleId,peer,{ description:r.description,
            stance:r.stance ?? null, understanding:r.understanding ?? null },incoming,priorStance);
          if (!grounded && (filter === "distance" || typeof filter === "object")) continue;
          Object.assign(row,grounded ?? {description:"当时的交谈",understanding:null,stance:priorStance});
          if (filter === "stance" && !row.stance) continue;
        }
        if (!visible(row,incoming)) continue;
        if (row.participants.some(id => missing.has(id))) {
          reserved.push(row);
          for (const id of row.participants) missing.delete(id);
        } else if (rest.length < limit) rest.push(row);
      }
      if (rows.length < 32 || reserved.length >= limit || !missing.size && reserved.length + rest.length >= limit) break;
    }
    return [...reserved,...rest].slice(0,limit);
  }

  current(peers: string[], id: string) {
    return this.recordsForAudience(peers, r => r.id === id, 1, undefined, id)[0];
  }

  append(record: PeerRecord) {
    const { id, kind, description, participants, sources, previousId, occurredAt } = record;
    return this.db.prepare(`INSERT INTO peer_memories(id,role_id,kind,stance,description,participants,sources,fingerprint,previous_id,occurred_at,
      preparation_quote,understanding) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(id,this.roleId,kind,record.stance ?? null,description,JSON.stringify(participants),
        JSON.stringify(sources.map(s => s.evidenceId)),stamp(sources),previousId ?? null,occurredAt,
        record.preparationQuote ?? null,record.understanding ?? null).changes > 0;
  }
}
