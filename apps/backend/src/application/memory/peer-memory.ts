import type Database from "better-sqlite3";
import { boundedDialogueExcerpt, selectDialogueSpans } from "../../domain/dialogue-excerpt.js";
import { groundImpression, reopensContact } from "../../domain/peer-impression.js";
import { PLAYER_ID, roomExperienceLabel } from "../../domain/experience-reference.js";
import { experiencePermission, sharedWith, type ExperienceAudience } from "../../domain/experience-visibility.js";
import type { MemoryFormationInput, PeerUpdate } from "../../domain/memory.js";
import { sha256 } from "../../storage/memory/evidence.js";
import { PeerMemoryStore, type PeerRecord, type PeerSource } from "../../storage/memory/peer-memory-store.js";
import { PeerOutreachStore } from "../../storage/memory/peer-outreach-store.js";
import { latestStance, recency, sharedCircle } from "./peer-relationship.js";

const labels = { impression: "我的印象", proposed: "提议，答复待核对", agreed: "已说定，履行情况待核对",
  declined: "已谢绝", fulfilled: "已兑现", cancelled: "已取消" };
type Peer = { roleId: string; name: string };
const unique = (ids: string[]) => [...new Set(ids)].sort();
const chronological = (a: PeerSource,b: PeerSource) => a.occurredAt.localeCompare(b.occurredAt) || a.sequence - b.sequence;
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

function describe(records: PeerRecord[], owner: string, peers: readonly Peer[], audience?: ExperienceAudience) {
  const impressions = new Set<string>();
  return records.flatMap(record => {
    if (record.kind === "impression") {
      const peer = record.participants.find(id => id !== owner)!;
      if (impressions.has(peer)) return [];
      impressions.add(peer);
    }
    // 只在原听众可见时补上双方当时的说法。换房可以带上简记，不转贴旧房的原话。
    const lines = record.kind === "impression" && (record.previousId || record.understanding) ?
      record.participants.flatMap(id => record.sources.filter(s => s.actorId === id).slice(-1)).sort(chronological) : [];
    const quotes = lines.length && lines.every(s => !audience || experiencePermission(s,audience).disclosure === "verbatim") &&
      lines.map(s => ({谁:s.actorId === owner ? "本人" : speaker(s),时间:s.storyTime ?? s.occurredAt,
        摘录:selectDialogueSpans(s.text,96,"compaction").display}));
    const change = record.understanding && {uncertain:"我尚存疑问",clarified:"我已弄清原委",reconciled:"我愿意和解"}[record.understanding];
    return [{ 涉及: participantNames(record,owner,peers), 状态: labels[record.kind], 内容: record.description,
      ...(change && {我当时的理解:change}), ...(quotes && {当时的发言:quotes}) }];
  }).slice(0,5);
}

/** 新听众只能让本人认出对方。只有整条证据链都由当前听众见证，才可带上整理过的细节。 */
export function peerContext(db: Database.Database, owner: string, audience: ExperienceAudience, now: string,
    focus: { cast: readonly Peer[]; canUsePlan?: (sourceId: string) => boolean; retainProof?: (check: () => boolean) => void } | { userLine: string }) {
  const room = "cast" in focus;
  if (audience.actorId !== owner || audience.scope.kind !== (room ? "room" : "direct") ||
      !audience.presentIds.includes(owner) || !audience.presentIds.includes(PLAYER_ID) ||
      (!room && (!focus.userLine.trim() || [...audience.presentIds,...audience.recipientIds].some(id => id !== owner && id !== PLAYER_ID)))) return;
  const store = new PeerMemoryStore(db,owner,now,audience.storyTime);
  let peers = acquaintances(store,owner,room ? focus.cast.filter(p => audience.presentIds.includes(p.roleId)) : undefined);
  if (!room) peers = mentionedPeers(peers,focus.userLine);
  if (!peers.length) return;
  const ids = peers.map(p => p.roleId);

  // 同一批当事人可以有多件事。仅按亲历事实链中的原件阻止失效约定回流，不能连带抹掉别的约定。
  const visible = (r: PeerRecord) => (!room || !focus.canUsePlan || (r.kind !== "agreed" && r.kind !== "proposed") ||
      r.sources.every(s => focus.canUsePlan!(s.sourceId))) &&
    r.participants.every(id => id === owner || id === PLAYER_ID || ids.includes(id)) &&
    r.sources.every(s => s.scope.kind === "room" && sharedWith(s.witnessIds,audience.presentIds,audience.recipientIds));
  // 同一位同伴的多条旧印象不占用其他关系的展示名额。
  const impressions = new Set<string>();
  const rows = store.recordsForAudience(ids,r => {
    if (!visible(r)) return false;
    if (r.kind !== "impression") return true;
    const peer = r.participants.find(id => id !== owner);
    if (!peer || impressions.has(peer)) return false;
    impressions.add(peer);
    return true;
  });
  const seen = rows.flatMap(row => row.sources);
  const versions = [...rows];
  const listeners = [...new Set([...audience.presentIds,...audience.recipientIds])];
  const circles = sharedCircle(store,owner,ids,listeners,room,seen);
  // 只有作者在原约定的当事人面前可重新使用自己的成果。私约、私人收件内容和剧情时钟均不接受此投影。
  const outreach = new PeerOutreachStore(db,owner);
  const preparations = !room || audience.storyTime !== undefined ? [] : store.recordsForAudience(ids,r =>
    !!r.preparationQuote && sharedWith(r.participants,listeners) && visible(r) &&
      !!outreach.preparations(r.id,store).length,2,"agreed").flatMap(r => {
      const work = outreach.preparations(r.id,store)[0];
      versions.push(r); seen.push(...r.sources);
      if (!work) return [];
      seen.push(work.source);
      return [{共同约定:r.description,本人准备的材料:work.text}];
    });
  const stances = new Map<string,string | undefined>();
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
    const impression = latestStance(store,p.roleId);
    stances.set(p.roleId,impression?.id);
    if (impression?.stance) seen.push(...impression.sources);
    return {
      同伴: p.name, 有记录的往来: channels,
      ...(sharedWith(p.last.witnessIds,listeners) && recency(now,[p.last],audience.storyTime !== undefined)),
      ...(impression?.stance && { 本人的相处分寸:impression.stance }),
      ...(!room && p.last.witnessIds.includes(PLAYER_ID) && { 最近见闻: boundedDialogueExcerpt(p.last.text,120) }),
    };
  });
  if (room && focus.retainProof) {
    // 独立印象也能改变相处分寸。只看旧链有没有后继，既会漏掉新表态，也会误伤仍有效的旧界限。
    const proof = store.proof(seen,versions);
    focus.retainProof(() => proof() && [...stances].every(([peer,id]) => latestStance(store,peer)?.id === id));
  }
  return JSON.stringify({ 相识: contacts, 来往: describe(rows,owner,peers,audience),
    ...(circles.length && {曾与我共同交流:circles}), ...(preparations.length && {我的筹备:preparations}) });
}

/** 仅用于已匹配的筹备会话。简记可能省掉日期或条件，只补本次约定中共同见证的原话。 */
export function planDetails(store: PeerMemoryStore, plan: PeerRecord, owner: string) {
  const lines = store.agreementSources(plan).filter(s => s.scope.kind === "room" &&
    plan.participants.includes(s.actorId) && sharedWith(s.witnessIds,plan.participants)).slice(-12);
  return {共同计划:plan.description,当事人:participantNames(plan,owner),商定于:plan.occurredAt,
    ...(plan.preparationQuote && {本人明确认领:plan.preparationQuote}),
    ...(lines.length && {当时的共同见闻:lines.map(s => ({
      谁:s.actorId === owner ? "本人" : s.actorId === PLAYER_ID ? "玩家" : speaker(s),
      来源:roomExperienceLabel(s.scope.kind === "room" ? s.scope.channel : undefined),
      摘录:boundedDialogueExcerpt(s.text,96),
    }))})};
}

/** 只给这一对角色。双方互见的群聊片段保留来源；互聊内容不借用户单聊、第三方互聊或转述补齐。 */
export function peerConversationContext(db: Database.Database, owner: string, peer: string, now: string, ongoing?: PeerRecord) {
  if (owner === peer || peer === PLAYER_ID) return;
  const store = new PeerMemoryStore(db,owner,now);
  const together = store.recent(peer,owner,"room",3);
  if (!together.length) return;
  const prior = [owner,peer].flatMap(actor => store.recent(actor,actor === owner ? peer : owner,"exchange",3))
    .filter(s => samePair(s,owner,peer));
  const records = store.recordsForAudience([peer], r => r.id !== ongoing?.id && r.participants.every(id => id === owner || id === peer) &&
    r.sources.every(s => s.scope.kind === "room" ? sharedWith(s.witnessIds,[owner,peer]) : samePair(s,owner,peer)));
  const lines = [...together,...store.recent(owner,peer,"room",3),...prior].sort(chronological);
  const circles = sharedCircle(store,owner,[peer],[owner,peer],false);
  const shared = JSON.stringify({ 来往: describe(records,owner,[]), ...recency(now,lines,false),
    ...(ongoing && {本次共同筹备:planDetails(store,ongoing,owner)}),
    ...(circles.length && {曾与我共同交流:circles}), 共同见闻: lines.map(s => ({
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
  return store.recordsForAudience(peers, r => ["impression","agreed","proposed"].includes(r.kind) &&
    current.some(s => permittedScope(s,r.participants,r.sources[0]?.scope.kind === "exchange") &&
      r.sources.every(old => sharedWith(old.witnessIds,s.witnessIds))))
    .map(r => ({ id:r.id, kind:r.kind, participants:participantNames(r,owner), description:r.description,
      ...(r.understanding && {understanding:r.understanding}) }));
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
  // 一批可能横跨多次交谈。局部编号只指向本次已经核验并写入的更新，不能用它任意回查旧记录。
  const local = new Map<string,string>();
  for (const update of updates) {
    const { kind,description,localKey } = update;
    const ref = update.previousId;
    const previousId = ref && (history?.some(t => t.id === ref) ? ref : local.get(ref));
    if (ref && !previousId) continue;
    const ids = unique(update.sourceEvidenceIds);
    const incoming = ids.flatMap(id => available.get(id) ?? []).sort(chronological);
    if (!ids.length || incoming.length !== ids.length || /[\p{Cc}<>\[\]{}]/u.test(description)) continue;
    const speakers = unique(incoming.map(s => s.actorId));
    const peers = unique(incoming.flatMap(s => s.witnessIds)).filter(id => id !== owner && id !== PLAYER_ID);
    const before = previousId ? store.current(peers,previousId) : undefined;
    if (previousId && (!before || before.occurredAt > incoming[0]!.occurredAt ||
        incoming.some(s => before.sources.some(old => old.evidenceId === s.evidenceId)))) continue;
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
    // 分工只取自己在本轮约定中确实说过的完整片段。改约不能把旧任务自动接过来。
    const part = update.preparationQuote;
    const offered = before?.kind === "proposed" ? sources : incoming;
    const preparationQuote = kind === "agreed" && part && offered.some(s => s.actorId === owner && s.text.includes(part))
      ? part : undefined;
    // 澄清或和解须接续旧看法，有双方后来各自的新话。不能重放同一段争议来证明关系已经改变。
    const change = kind === "impression" && update.understanding;
    const resolved = change && change !== "uncertain";
    if (resolved && (!before || !participants.every(p => speakers.includes(p)))) continue;
    let impression: ReturnType<typeof groundImpression>;
    if (kind === "impression") {
      const peer = participants.find(id => id !== owner)!;
      const current = update.stance || before?.stance ? latestStance(store,peer) : undefined;
      const prior = before && before.id === current?.id ? current.stance ?? null : null;
      let stance = speakers.includes(owner) && update.stance ? update.stance : prior;
      // 允许记录新的相处经历。既不以它解除别处的拒绝，也不把私下的界限复制到新链上。
      if (current?.stance === "希望保持距离" && stance && stance !== current.stance &&
          !reopensContact(owner,peer,incoming,current.sources.at(-1))) stance = null;
      impression = groundImpression(owner,peer,{description,stance,understanding:update.understanding ?? null},incoming,prior);
      if (!impression) continue;
    }
    const saved = store.append({ id,kind,description,participants,sources,...(impression || {}),
      ...(preparationQuote && {preparationQuote}),
      ...(previousId && { previousId }),occurredAt: incoming.at(-1)!.occurredAt });
    if (saved && localKey && updates.filter(t => t.localKey === localKey).length === 1) local.set(localKey,id);
  }
}
