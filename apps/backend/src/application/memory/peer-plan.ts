import type Database from "better-sqlite3";
import { sharedWith } from "../../domain/experience-visibility.js";
import { PLAYER_ID } from "../../domain/experience-reference.js";
import { sha256 } from "../../storage/memory/evidence.js";
import { PeerMemoryStore, type PeerRecord, type PeerSource } from "../../storage/memory/peer-memory-store.js";
import { PeerOutreachStore } from "../../storage/memory/peer-outreach-store.js";
import { planDetails } from "./peer-memory.js";
import { reconnectGapMs } from "./peer-relationship.js";

function sourceKey(s: PeerSource) {
  return JSON.stringify([s.scope,s.sourceId,s.sourceRevision,s.actorId,s.contentHash]);
}

// 双方都要引用每一位当事人的同一条确认。初次达成时，允许各自多引本人认领分工的原话。
// 只在另一方也持有有效原件时接受差异。改约仍核对完整版本链，旧确认不能套用到新分工。
function sameAgreement(a: PeerRecord, mine: PeerMemoryStore, b: PeerRecord, theirs: PeerMemoryStore) {
  if (a.participants.length !== b.participants.length || !sharedWith(a.participants,b.participants)) return false;
  const left = new Set(a.sources.map(sourceKey)), right = new Set(b.sources.map(sourceKey));
  const common = new Set(a.sources.filter(s => right.has(sourceKey(s))).map(s => s.actorId));
  if (!a.participants.every(id => common.has(id))) return false;
  function compatible(record: PeerRecord, keys: Set<string>, other: PeerMemoryStore) {
    const extra = record.sources.filter(s => !keys.has(sourceKey(s)));
    if (!extra.length) return true;
    if (a.previousId || b.previousId || extra.length !== 1) return false;
    const s = extra[0]!;
    if (!record.preparationQuote || s.actorId !== s.roleId || !s.text.includes(record.preparationQuote)) return false;
    const copy = other.witnessed(s);
    return !!copy && !copy.storyTime && sharedWith(copy.witnessIds,record.participants) && sourceKey(s) === sourceKey(copy);
  }
  return compatible(a,right,theirs) && compatible(b,left,mine);
}

function activePlan(plan: PeerRecord) {
  return plan.kind === "agreed" && plan.sources.length && plan.sources.every(s =>
    !s.storyTime && sharedWith(s.witnessIds,plan.participants) &&
    (s.scope.kind === "room" || s.scope.kind === "exchange" && plan.participants.length === 2));
}

/** 本人的已确认分工。普通约见、过期版本、剧情时钟下的活动不生成现实时间的联系机会。 */
export function ownPlans(memory: PeerMemoryStore, owner: string, peers: string[]) {
  return memory.recordsForAudience(peers,r => !!activePlan(r) && !!r.preparationQuote &&
    r.sources.some(s => s.actorId === owner && s.text.includes(r.preparationQuote!)),2,"agreed");
}

export function matchingPlan(other: PeerMemoryStore, owner: string, plan: PeerRecord, mine: PeerMemoryStore) {
  return other.recordsForAudience([owner],record => !!activePlan(record) && sameAgreement(plan,mine,record,other),1,"agreed")[0];
}

export function planContext(db: Database.Database, owner: string, peerId: string, now: string, plan: PeerRecord) {
  const memory = new PeerMemoryStore(db,owner,now);
  const peer = plan.sources.find(s => s.actorId === peerId);
  if (!peer || !plan.participants.includes(owner) || peerId === PLAYER_ID || !plan.participants.includes(peerId)) return;
  const work = new PeerOutreachStore(db,owner).preparations(plan.id,memory);
  // 此轮可能生成可供原当事人使用的材料。模型只读原约定和本人作品，不读两人以往的私信和私下印象。
  return {
    peerName: peer.name.slice(0,72),
    shared: JSON.stringify({...planDetails(memory,plan,owner),
      ...(work.length && {本人已准备:work.map(item => item.text)})}),
  };
}

/** 长期未联系的两位熟人可以试着重拾联系。来自同一次共同经历的机会不能因这场私聊反复触发。 */
export function reunionBasis(memory: PeerMemoryStore, owner: string, peer: string, now: string) {
  const room = [memory.recent(owner,peer,"room",1)[0],memory.recent(peer,owner,"room",1)[0]];
  if (!room[0] || !room[1] || room.some(s => s?.storyTime)) return;
  const a = memory.recent(owner,peer,"exchange",1)[0];
  const b = memory.recent(peer,owner,"exchange",1)[0];
  if (a?.scope.kind !== "exchange" || b?.scope.kind !== "exchange" || a.scope.sessionId !== b.scope.sessionId) return;
  const last = [room[0],room[1],a,b].reduce((at,s) => Math.max(at,Date.parse(s.occurredAt)),0);
  if (Date.parse(now)-last < reconnectGapMs) return;
  return sha256(JSON.stringify(room.map(s => [s!.sourceId,s!.sourceRevision,s!.contentHash]).sort()));
}

/** 已由计划或重联触发的会话即使整理出了新想法，也不能自动串起下一次筹备。 */
export function isFollowUp(outreach: PeerOutreachStore, sources: PeerSource[]) {
  return sources.some(s => s.scope.kind === "exchange" && outreach.usedSession(s.scope.sessionId));
}
