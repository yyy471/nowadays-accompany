import type { RoomStore } from "../../storage/conversation/room-store.js";
import type { RoomTurn } from "../../domain/room-turn.js";
import { excerptWithStance } from "../../domain/story-progress.js";
import { continuityPriority } from "../../domain/room-continuity.js";
import { continuityLabel } from "./room-outing.js";
export type { SummaryCoverage, PlanFact, ItemFact, JourneyFact } from "../../domain/room-continuity.js";

export const summaryReadiness = (count: number) => count >= 60 ? "idle" : count >= 48 ? "eligible" : "cold";

/** 同一听众下的局部桥接。永远不据此推进游标，也不把本人独见的真实去向填入公开提示。 */
export function continuityContext(room:RoomStore, turn:RoomTurn, through:number, recentStart:number,
    canUsePlan: (id:string) => boolean = () => true) {
  const ids = turn.witnesses;
  const name = (id:string) => id === "player" ? "玩家" : turn.before?.cast?.find(s => s.roleId === id)?.name ?? "当时的同伴";
  const gap = recentStart > through + 1 ? room.continuity.bridge(ids,through,recentStart) : [];
  const lines = gap.filter(t => canUsePlan(t.turnId) || continuityPriority(t.content) === 0).map(t => "第" + t.seq + "棒·" + (t.channel === "phone" ? "短信" : "现场") +
    "·" + (t.kind === "user" ? "玩家" : t.name) + "（历史原话）" + excerptWithStance(t.content,110).text);
  const clock = turn.before?.ledger?.timeAndScene;
  const today = clock?.clockMode === "story" ? "" : turn.createdAt;
  const facts = room.continuity.facts(ids,turn.seq,today).filter(f =>
    f.validity === "terminal" || f.domain === "item" || f.seq < recentStart &&
    (f.domain !== "plan" || canUsePlan(f.ref.turnId)));
  // 同棒不同提议按原件内序号稳定排列，不合并为一条约定。
  const state = facts.sort((a,b) => continuityPriority(a.excerpt)-continuityPriority(b.excerpt) || b.seq-a.seq || a.ref.ordinal-b.ref.ordinal)
    .slice(0,6).map(f => name(f.actor)+" · "+continuityLabel(f)+" · "+f.excerpt);
  const pulses = room.pulses(ids).filter(p => p.toRoleId === turn.speakerRoleId || p.fromRoleId === turn.speakerRoleId)
    .slice(0,3).map(p => name(p.fromRoleId)+" 对 "+name(p.toRoleId)+" · "+p.kind);
  if (!lines.length && !state.length && !pulses.length) return "";
  return JSON.stringify({ 早前节选:lines, 最后共同所见:state, 近期互动:pulses });
}
