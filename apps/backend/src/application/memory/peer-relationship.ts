import { sharedWith } from "../../domain/experience-visibility.js";
import { boundedDialogueExcerpt } from "../../domain/dialogue-excerpt.js";
import type { PeerMemoryStore, PeerSource } from "../../storage/memory/peer-memory-store.js";

export const dayMs = 86_400_000;
// 时间只影响一次重新联系的资格与上下文里的间隔，不写入好感、交恶或和好。
export const reconnectGapMs = 30 * dayMs;

/** 交谈时的分寸和后台能否联系使用同一份本人表态，仍须通过原件和版本核验。 */
export function latestStance(memory: PeerMemoryStore, peer: string) {
  // 最新表态可能来自这批听众无权看到的私下交谈。只投影分寸，不用可见的旧简记覆盖它。
  const decision = memory.contactDecision(peer);
  if (decision?.stance === "希望保持距离") return decision;
  const [latest] = memory.records([peer],1,"stance");
  // 解禁后仍可改变亲疏。不能因为新简记失效就退回到更早的拒绝。
  return decision && (!latest || latest.stance === "希望保持距离" || latest.occurredAt < decision.occurredAt) ? decision : latest;
}

export function prefersDistance(memory: PeerMemoryStore, other: string) {
  return latestStance(memory,other)?.stance === "希望保持距离";
}

export function recency(now: string, recent: PeerSource[], story: boolean) {
  if (story || !recent.length) return {};
  const latest = recent.reduce((a,b) => a.occurredAt > b.occurredAt ? a : b);
  if (latest.storyTime) return {};
  const gap = Date.parse(now) - Date.parse(latest.occurredAt);
  return gap >= dayMs ? { 距本范围最近往来的天数: Math.floor(gap / dayMs) } : {};
}

/** 三人均在同一房间发过言，且三人和本次听众都见证了这三段发言。只提供身份，不替他人判断亲疏。 */
export function sharedCircle(memory: PeerMemoryStore, owner: string, peers: readonly string[],
    audience: readonly string[], room: boolean, proof?: PeerSource[]) {
  if (room && peers.length < 2) return [];
  const groups = new Map<string, Map<string,PeerSource>>();
  for (const source of memory.circleSources(peers)) {
    if (source.scope.kind !== "room" || !sharedWith(source.witnessIds,audience) ||
        (room && source.actorId !== owner && !peers.includes(source.actorId))) continue;
    const group = groups.get(source.scope.roomId) ?? new Map<string,PeerSource>();
    group.set(source.actorId,source);
    groups.set(source.scope.roomId,group);
  }
  const result = new Map<string,string[]>();
  for (const group of groups.values()) {
    if (!group.has(owner) || group.size < 3) continue;
    for (const peer of peers) {
      if (!group.has(peer)) continue;
      for (const other of group.keys()) {
        if (other === owner || other === peer) continue;
        const three = [owner,peer,other];
        const key = [...three].sort().join("/");
        if (result.has(key)) continue;
        const evidence = three.map(id => group.get(id)!);
        if (!evidence.every(s => sharedWith(s.witnessIds,three))) continue;
        proof?.push(...evidence);
        result.set(key,evidence.slice(1).map(s => boundedDialogueExcerpt(s.name,72)));
        if (result.size === 3) return [...result.values()];
      }
    }
  }
  return [...result.values()];
}
