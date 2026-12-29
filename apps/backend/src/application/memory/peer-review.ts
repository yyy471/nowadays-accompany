import type Database from "better-sqlite3";
import type { MemoryFormationInput, PeerUpdate } from "../../domain/memory.js";
import { loadEvidenceContent } from "../../storage/memory/memory-store-types.js";
import { sha256 } from "../../storage/memory/evidence.js";
import type { NextSegment } from "../../storage/memory/memory-store.js";
import { PeerMemoryStore, stamp } from "../../storage/memory/peer-memory-store.js";
import { applyPeerUpdates } from "./peer-memory.js";

type History = MemoryFormationInput["peerHistory"];
type Range = { id:string; from:number; to:number; fingerprint:string; length:number; revision:number };
type Pending = { ranges: Range[]; updates: PeerUpdate[]; history?: History };

const social = (s: NextSegment) => s.evidence.sourceKind === "group_turn" || s.evidence.sourceKind === "role_exchange";

/** 请求之前冻结实际送出的码点区间，含群聊抬头或互聊封装的指纹，绝不保存原文副本。 */
export function peerRanges(db: Database.Database, owner:string, now:string, next:NextSegment[]) {
  const items = next.filter(social);
  if (!items.length) return [];
  const live = new PeerMemoryStore(db,owner,now).sources(items.map(s => s.evidence.evidenceId));
  return items.flatMap(({evidence,segment,content}):Range[] => {
    const id = evidence.evidenceId, source = live.get(id);
    if (!source) return [];
    const length = Array.from(content).length;
    if (segment.fromChar < 0 || segment.toChar > length || segment.fromChar >= segment.toChar) return [];
    return [{ id,from:segment.fromChar,to:segment.toChar,revision:source.sourceRevision,length,
      fingerprint:sha256(stamp([source])+":"+sha256(content)) }];
  });
}

/** 复用 V81 的待核单元及原件失效级联。只在片段已成功提交的同一事务中调用。 */
export function settlePeers(db:Database.Database,owner:string,now:string,batch:string,next:NextSegment[],
    requested:Range[],groups:PeerUpdate[][],deferred:Set<string>,history:History) {
  const socialItems = next.filter(social);
  if (!socialItems.length) return;
  const live = peerRanges(db,owner,now,socialItems);
  const accepted = requested.filter(r => !deferred.has(r.id) && live.some(l => l.id === r.id &&
    l.from === r.from && l.to === r.to && l.fingerprint === r.fingerprint));
  const complete = new Set(socialItems.filter(s => s.segmentCount === 1 &&
    accepted.some(r => r.id === s.evidence.evidenceId && !r.from && r.to === r.length)).map(s => s.evidence.evidenceId));
  const ownerSources = new PeerMemoryStore(db,owner,now).sources(accepted.map(r => r.id));
  const write = (domain:string,r:Range,key:string,ids:string[]) => {
    const id = sha256(JSON.stringify([owner,domain,r,key]));
    db.prepare(`INSERT OR IGNORE INTO memory_formation_units VALUES(?,?,?,?,?,?,?,?,?,0,NULL,?,NULL,?)`)
      .run(id,owner,r.id,r.revision,r.from,r.to,domain,key,domain === "peer_coverage" ? "already_covered" : "peer_review_pending",batch,now);
    for (const source of ids) db.prepare("INSERT OR IGNORE INTO experience_derivations VALUES (?,'formation_unit',?)").run(source,id);
  };
  for (const r of accepted) if (!complete.has(r.id)) write("peer_coverage",r,r.fingerprint,[r.id]);
  for (const updates of groups) {
    const ids = [...new Set(updates.flatMap(u => u.sourceEvidenceIds))];
    const ranges = accepted.filter(r => ids.includes(r.id));
    if (!ids.every(id => ranges.some(r => r.id === id))) continue;
    if (ids.every(id => complete.has(id))) {
      applyPeerUpdates(db,owner,now,updates,complete,history);
      continue;
    }
    // 不接受在另一片段才能找到的原话。最终仍由 applyPeerUpdates 验证说话人和原约。
    const candidates = updates.map(u => {
      const quote = u.preparationQuote;
      if (!quote || socialItems.some(s => u.sourceEvidenceIds.includes(s.evidence.evidenceId) &&
          ownerSources.get(s.evidence.evidenceId)?.actorId === owner &&
          Array.from(s.content).slice(s.segment.fromChar,s.segment.toChar).join("").includes(quote))) return u;
      const {preparationQuote,...rest} = u;
      return rest;
    });
    const pending: Pending = { ranges, updates:candidates, history };
    write("peer_review_pending",ranges.find(r => !complete.has(r.id))!,JSON.stringify(pending),ids);
  }
  if (!socialItems.some(s => s.segmentCount > 1)) return;
  const buffer = db.prepare(`SELECT DISTINCT u.unit_id id,u.clue_key payload FROM memory_formation_units u
    JOIN experience_derivations d ON d.target_kind='formation_unit' AND d.target_id=u.unit_id
    WHERE u.role_id=? AND u.status='peer_review_pending' AND u.domain='peer_review_pending'
      AND d.evidence_id IN (SELECT value FROM json_each(?))`).all(owner,JSON.stringify(accepted.map(r => r.id))) as {id:string;payload:string}[];
  const store = new PeerMemoryStore(db,owner,now);
  for (const row of buffer) {
    const { ranges,updates,history:prior } = JSON.parse(row.payload) as Pending;
    const ids = [...new Set(ranges.map(r => r.id))];
    const sources = store.sources(ids);
    if (!ids.every(id => {
      const ref = sources.get(id), expected = ranges.find(r => r.id === id)!;
      if (!ref || deferred.has(id) || ref.sourceRevision !== expected.revision) return false;
      const current = db.prepare(`SELECT source_kind,source_id,role_id,source_status FROM evidence_records
        WHERE evidence_id=? AND role_id=?`).get(id,owner) as Parameters<typeof loadEvidenceContent>[1];
      if (!current || sha256(stamp([ref])+":"+sha256(loadEvidenceContent(db,current))) !== expected.fingerprint) return false;
      const spans = db.prepare(`SELECT s.from_char a,s.to_char b,s.status,EXISTS(
        SELECT 1 FROM memory_formation_units u WHERE u.evidence_id=s.evidence_id AND u.role_id=?
        AND u.span_start=s.from_char AND u.span_end=s.to_char AND u.domain='peer_coverage'
        AND u.status='already_covered' AND u.clue_key=?) covered
        FROM memory_evidence_segments s WHERE s.evidence_id=? ORDER BY s.from_char`)
        .all(owner,expected.fingerprint,id) as {a:number;b:number;status:string;covered:number}[];
      let end = 0;
      for (const s of spans) {
        if (s.status !== "processed" || s.a !== end || s.b <= s.a || spans.length > 1 && !s.covered) return false;
        end = s.b;
      }
      return end === expected.length && ranges.filter(r => r.id === id).every(r =>
        r.fingerprint === expected.fingerprint && spans.some(s => s.a === r.from && s.b === r.to));
    })) continue;
    applyPeerUpdates(db,owner,now,updates,new Set(ids),prior);
    db.prepare("UPDATE memory_formation_units SET status='already_covered',clue_key=unit_id,updated_at=? WHERE unit_id=?")
      .run(now,row.id);
  }
}
