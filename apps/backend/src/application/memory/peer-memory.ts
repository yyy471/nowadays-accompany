import type Database from "better-sqlite3";
import { boundedDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import { PLAYER_ID, roomExperienceLabel } from "../../domain/experience-reference.js";
import { sharedWith, type ExperienceAudience } from "../../domain/experience-visibility.js";
import type { MemoryFormationInput, PeerUpdate } from "../../domain/memory.js";
import { sha256 } from "../../storage/memory/evidence.js";
import { PeerMemoryStore, type PeerRecord, type PeerSource } from "../../storage/memory/peer-memory-store.js";

const labels = { impression: "我的印象", proposed: "提议，答复待核对", agreed: "已说定，履行情况待核对",
  declined: "已谢绝", fulfilled: "已兑现", cancelled: "已取消" };
type Peer = { roleId: string; name: string };
const unique = (ids: string[]) => [...new Set(ids)].sort();
const chronological = (a: PeerSource,b: PeerSource) => a.occurredAt.localeCompare(b.occurredAt);
const speaker = (source: PeerSource) => boundedDialogueExcerpt(source.name,72);
const samePair = (source: PeerSource, a: string,b: string) =>
  source.witnessIds.length === 2 && sharedWith(source.witnessIds,[a,b]);

function acquaintances(store: PeerMemoryStore, owner: string, cast?: readonly Peer[]) {
  return (cast ?? store.actors().map(roleId => ({ roleId, name: "" }))).flatMap(peer => {
    if (peer.roleId === owner || peer.roleId === PLAYER_ID) return [];
    const [last] = store.recent(peer.roleId,owner,"room",1);
    if (!last || last.scope.kind !== "room") return [];
    return [{ roleId: peer.roleId, name: peer.name || speaker(last), last }];
  });
}

export function knownPeers(db: Database.Database, roleId: string, now: string): Peer[] {
  return acquaintances(new PeerMemoryStore(db,roleId,now),roleId).map(({ roleId,name }) => ({ roleId,name }));
}

/** 单聊没有席位编号。完整姓名优先，同名的整段也要跳过，不能再用其中的短名认成别人。 */
function mentionedPeers<T extends Peer>(peers: T[], line: string) {
  const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();
  const query = normalize(line);
  const byName = new Map<string, T | null>();
  for (const peer of peers) {
    const name = normalize(peer.name);
    if (name && query.includes(name)) byName.set(name, byName.has(name) ? null : peer);
  }
  const names = [...byName.keys()].sort((a,b) => b.length - a.length);
  const found = new Set<T>();
  for (let i = 0; names.length && i < query.length; i++) {
    const name = names.find(key => query.startsWith(key,i));
    if (!name) continue;
    const peer = byName.get(name);
    const insideWord = /\w/u.test(query[i-1] ?? "") && /^\w/u.test(name) ||
      /\w$/u.test(name) && /\w/u.test(query[i+name.length] ?? "");
    if (peer && !insideWord) found.add(peer);
    i += name.length - 1;
  }
  return [...found];
}

function participantNames(record: PeerRecord, owner: string, peers: readonly Peer[] = []) {
  return record.participants.map(id => {
    if (id === owner) return "本人";
    if (id === PLAYER_ID) return "玩家";
    const snapshot = record.sources.find(s => s.actorId === id);
    return peers.find(p => p.roleId === id)?.name ?? (snapshot && speaker(snapshot)) ?? "对方";
  });
}

function describe(records: PeerRecord[], owner: string, peers: readonly Peer[]) {
  const impressions = new Set<string>();
  return records.flatMap(record => {
    if (record.kind === "impression") {
      const peer = record.participants.find(id => id !== owner)!;
      if (impressions.has(peer)) return [];
      impressions.add(peer);
    }
    return [{ 涉及: participantNames(record,owner,peers), 状态: labels[record.kind], 内容: record.description }];
  }).slice(0,5);
}

/** 新听众只能让本人认出对方。只有整条证据链都由当前听众见证，才可带上整理过的细节。 */
export function peerContext(db: Database.Database, owner: string, audience: ExperienceAudience, now: string,
    focus: { cast: readonly Peer[]; retainProof?: (check: () => boolean) => void } | { userLine: string }) {
  const room = "cast" in focus;
  if (audience.actorId !== owner || audience.scope.kind !== (room ? "room" : "direct") ||
      !audience.presentIds.includes(owner) || !audience.presentIds.includes(PLAYER_ID) ||
      (!room && (!focus.userLine.trim() || [...audience.presentIds,...audience.recipientIds].some(id => id !== owner && id !== PLAYER_ID)))) return;
  const store = new PeerMemoryStore(db,owner,now,audience.storyTime);
  let peers = acquaintances(store,owner,room ? focus.cast.filter(p => audience.presentIds.includes(p.roleId)) : undefined);
  if (!room) peers = mentionedPeers(peers,focus.userLine);
  if (!peers.length) return;
  const ids = peers.map(p => p.roleId);
  const records = store.records(ids,24);
  const rows = records.filter(r => r.participants.every(id => id === owner || id === PLAYER_ID || ids.includes(id)) &&
    r.sources.every(s => s.scope.kind === "room" && sharedWith(s.witnessIds,audience.presentIds,audience.recipientIds)));
  const seen = rows.flatMap(row => row.sources);
  const contacts = peers.slice(0,12).map(p => {
    const lastChannel = p.last.scope.kind === "room" ? p.last.scope.channel : undefined;
    const channels = [roomExperienceLabel(lastChannel)];
    const other = lastChannel === "phone" ? "scene" : "phone";
    seen.push(p.last);
    const [second] = store.recent(p.roleId,owner,"room",1,other);
    if (second) {
      channels.push(roomExperienceLabel(other));
      seen.push(second);
    }
    const impression = records.find(r => r.kind === "impression" && r.participants.includes(p.roleId));
    if (impression?.stance) seen.push(...impression.sources);
    return {
      同伴: p.name, 有记录的往来: channels,
      ...(impression?.stance && { 本人的相处分寸:impression.stance }),
      ...(!room && p.last.witnessIds.includes(PLAYER_ID) && { 最近见闻: boundedDialogueExcerpt(p.last.text,120) }),
    };
  });
  if (room) focus.retainProof?.(store.proof(seen));
  return JSON.stringify({ 相识: contacts, 来往: describe(rows,owner,peers) });
}

/** 只给这一对角色。双方互见的群聊片段保留来源；互聊内容不借用户单聊、第三方互聊或转述补齐。 */
export function peerConversationContext(db: Database.Database, owner: string, peer: string, now: string) {
  if (owner === peer || peer === PLAYER_ID) return;
  const store = new PeerMemoryStore(db,owner,now);
  const together = store.recent(peer,owner,"room",3);
  if (!together.length) return;
  const prior = [owner,peer].flatMap(actor => store.recent(actor,actor === owner ? peer : owner,"exchange",3))
    .filter(s => samePair(s,owner,peer));
  const records = store.records([peer],24).filter(r => r.participants.every(id => id === owner || id === peer) &&
    r.sources.every(s => s.scope.kind === "room" ? sharedWith(s.witnessIds,[owner,peer]) : samePair(s,owner,peer)));
  const lines = [...together,...store.recent(owner,peer,"room",3),...prior].sort(chronological);
  const shared = JSON.stringify({ 来往: describe(records,owner,[]), 共同见闻: lines.map(s => ({
    来源: s.scope.kind === "room" ? roomExperienceLabel(s.scope.channel) : "双方此前的私聊",
    谁: s.actorId === owner ? "本人" : "对方", 时间: s.storyTime ?? s.occurredAt, 摘录: boundedDialogueExcerpt(s.text,140),
  })) });
  return { peerName: speaker(together[0]!), shared };
}

function permittedScope(s: PeerSource, ids: string[], privatePair: boolean) {
  return s.scope.kind === "room" ? !privatePair && sharedWith(s.witnessIds,ids) :
    privatePair && s.scope.kind === "exchange" && ids.length === 2 && samePair(s,ids[0]!,ids[1]!);
}

/** 整理旧约仅看本次确有交集的当事人。私聊和群聊分开接续，不让私约变成公开承诺。 */
export function peerHistory(db: Database.Database, owner: string, now: string, ids: string[]): MemoryFormationInput["peerHistory"] {
  if (!ids.length) return;
  const store = new PeerMemoryStore(db,owner,now);
  const current = [...store.sources(ids).values()];
  const peers = unique(current.flatMap(s => s.witnessIds)).filter(id => id !== owner && id !== PLAYER_ID);
  return store.records(peers,20).filter(r => ["impression","agreed","proposed"].includes(r.kind) &&
    current.some(s => permittedScope(s,r.participants,r.sources[0]?.scope.kind === "exchange") &&
      r.sources.every(old => sharedWith(old.witnessIds,s.witnessIds)))).slice(0,5)
    .map(r => ({ id:r.id, kind:r.kind, participants:participantNames(r,owner), description:r.description }));
}

// 单方邀约不算达成。改约也需要各方重新表态，拒绝、取消和完成必须能追到对应的提议或约定。
function validTransition(kind: PeerUpdate["kind"], before: PeerRecord | undefined, speakers: string[], participants: string[]) {
  if (kind === "impression") return !before || before.kind === "impression";
  if (kind === "proposed") return !before;
  if (kind === "declined") return before?.kind === "proposed" && speakers.some(id => id !== before.sources[0]?.actorId);
  if (kind === "agreed") return (!before || before.kind === "proposed" || before.kind === "agreed") &&
    participants.every(id => speakers.includes(id) || (before?.kind === "proposed" && before.sources[0]?.actorId === id));
  return before?.kind === "agreed";
}

export function applyPeerUpdates(db: Database.Database, owner: string, now: string, updates: PeerUpdate[],
    submitted: Set<string>, history: MemoryFormationInput["peerHistory"]) {
  if (!updates.length) return;
  const store = new PeerMemoryStore(db,owner,now);
  const available = store.sources([...submitted]);
  for (const update of updates) {
    const { kind,description,previousId } = update;
    const ids = unique(update.sourceEvidenceIds);
    const incoming = ids.flatMap(id => available.get(id) ?? []).sort(chronological);
    if (incoming.length !== ids.length || /[\p{Cc}<>\[\]{}]/u.test(description)) continue;
    const speakers = unique(incoming.map(s => s.actorId));
    const peers = unique(incoming.flatMap(s => s.witnessIds)).filter(id => id !== owner && id !== PLAYER_ID);
    const before = previousId && history?.some(t => t.id === previousId)
      ? store.records(peers,20).find(r => r.id === previousId) : undefined;
    if (previousId && (!before || before.occurredAt > incoming[0]!.occurredAt)) continue;
    const privatePair = incoming[0]!.scope.kind === "exchange";
    const participants = before?.participants ?? (kind === "proposed"
      ? unique([...speakers,...incoming[0]!.recipientIds]) : unique([owner,...speakers]));
    if (!participants.includes(owner)) continue;
    if (!participants.some(id => id !== owner && id !== PLAYER_ID) || speakers.some(id => !participants.includes(id))) continue;
    if (kind === "impression") {
      if (participants.length !== 2 || !speakers.some(id => id !== owner)) continue;
    } else if (kind === "proposed") {
      if (speakers.length !== 1 || !incoming[0]!.recipientIds.length) continue;
    } else if (!before && !speakers.includes(owner)) continue;
    if (!validTransition(kind,before,speakers,participants)) continue;
    const sources = [...(before?.sources ?? []), ...incoming];
    if (sources.some(s => !permittedScope(s,participants,privatePair))) continue;
    // 一批可以有多段经历。不同房间、不同互聊不能靠拼合两句各自无关的发言算一次同意。
    if (new Set(incoming.map(({scope}) => scope.kind === "room" ? scope.roomId :
        scope.kind === "exchange" ? scope.sessionId : null)).size !== 1) continue;
    const id = sha256(JSON.stringify([owner,kind,ids,previousId]));
    store.append({ id,kind,description,participants,sources,...(kind === "impression" && speakers.includes(owner) && {stance:update.stance}),
      ...(previousId && { previousId }),occurredAt: incoming.at(-1)!.occurredAt });
  }
}
