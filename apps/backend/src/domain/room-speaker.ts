import { repeatedBehavior } from "./room-behavior.js";
import { observationHash, publishedForHistory, roomSourceHash } from "./room-observation.js";
import { sharedWith } from "./experience-visibility.js";
import { adjacentTopicAnchors } from "./memory-query-tokens.js";
import { ROOM_INTERACTION_WINDOW, roomOwnSpeech, speakerActivity, type OpenInteraction, type SpeakerActivity } from "./room-interaction.js";
import type { DirectorDecision, RoomTurn } from "./room-turn.js";

export interface RoomReplyWindow {
  rawTail: readonly RoomTurn[];
  sharedTail: RoomTurn[];
  replyable: RoomTurn[];
  byTurnId: ReadonlyMap<string, RoomTurn>;
  latestPhysical: RoomTurn | undefined;
  windowKey: string;
}

/** 导演只接收已裁剪的共同原件，不持有未授权的原始尾窗。 */
export type PublicReplyWindow = Pick<RoomReplyWindow, "sharedTail" | "replyable" | "byTurnId" | "latestPhysical">;
export function discloseReplyWindow(window: RoomReplyWindow, project: (turn: RoomTurn) => RoomTurn): PublicReplyWindow {
  const sharedTail = window.sharedTail.map(project);
  const replyable = sharedTail.filter(t => window.byTurnId.get(t.turnId)?.revision === t.revision);
  const byTurnId = new Map(replyable.map(t => [t.turnId, t]));
  const latestPhysical = window.latestPhysical && byTurnId.get(window.latestPhysical.turnId);
  return { sharedTail, replyable, byTurnId, latestPhysical };
}

export function latestShared(window: RoomReplyWindow) {
  const latest = window.replyable.at(-1);
  return latest === window.rawTail.at(-1) ? latest : undefined;
}

/** 同一授权域先取十六棒，再按全体听众过滤。隐藏的棒次不能挤掉导演已经选中的合法原件。 */
export function buildReplyWindow(history: readonly RoomTurn[], audience: readonly string[], audienceEpoch = 0,
    channel: RoomTurn["channel"] = "scene"): RoomReplyWindow {
  const rawTail = history.filter(publishedForHistory).slice(-2 * ROOM_INTERACTION_WINDOW);
  const sharedTail = rawTail.filter(t => t.audienceSnapshot?.playerWitnessed !== false && sharedWith(t.witnesses, audience));
  const replyable = sharedTail.slice(-ROOM_INTERACTION_WINDOW);
  const byTurnId = new Map(replyable.map(t => [t.turnId, t]));
  const windowKey = roomSourceHash([1, channel, audienceEpoch, [...audience].sort(), rawTail.map(observationHash)]);
  return { rawTail, sharedTail, replyable, byTurnId, windowKey, latestPhysical: replyable.slice().reverse().find(t => t.channel !== "phone") };
}

export interface SpeakerCandidate extends Omit<SpeakerActivity, "recentTurnsCount"> {
  addressed: boolean;
  handoff: boolean;
  openInteractionCount: number;
  recentSpeakingShare: number;
  score: number;
  topicLink?: "spoke" | "exchanged";
  replyToTurnId?: string;
}

/** 只从共同听到的近期台词判断话题延续。每人最多加一次，不把话量当兴趣或亲疏。 */
function topicLinks(shared: readonly RoomTurn[], latest?: RoomTurn) {
  const links = new Map<string, NonNullable<SpeakerCandidate["topicLink"]>>();
  if (!latest || latest.kind === "narrator" || shared.length < 2) return links;
  const cast = new Set(latest.before?.cast?.map(member => member.name.normalize("NFKC").toLowerCase()));
  const speech = latest.kind === "role" ? roomOwnSpeech(latest) : latest.content;
  const terms = [...adjacentTopicAnchors(speech.slice(-600))].filter(word => !cast.has(word));
  if (!terms.length) return links;
  const from = latest.speakerRoleId ?? "player";
  for (const turn of shared.slice(-ROOM_INTERACTION_WINDOW - 1, -1)) {
    const id = turn.speakerRoleId;
    if (!id || id === from || links.get(id) === "exchanged") continue;
    const prior = adjacentTopicAnchors(roomOwnSpeech(turn).slice(-600));
    if (!terms.some(word => prior.has(word))) continue;
    links.set(id, turn.addressedTo?.includes(from) ? "exchanged" : "spoke");
  }
  return links;
}

export function rankSpeakers(eligible: readonly string[], audience: readonly string[], history: readonly RoomTurn[] | RoomReplyWindow,
    interactions: readonly OpenInteraction[], activity: ReadonlyMap<string, SpeakerActivity>): SpeakerCandidate[] {
  const window = "replyable" in history ? history : buildReplyWindow(history, audience);
  const shared = window.replyable;
  const latest = latestShared(window);
  const repeat = repeatedBehavior(shared);
  const links = topicLinks(shared, latest);
  const spoken = shared.filter(turn => turn.speakerRoleId).length;
  const speaking = new Set(shared.flatMap(t => t.speakerRoleId ? [t.speakerRoleId] : []));
  const visible = interactions.filter(item => item.status === "open" &&
    sharedWith(item.witnessIds, audience) &&
    shared.some(turn => turn.turnId === item.sourceTurnId && turn.revision === item.sourceRevision));
  return eligible.map(roleId => {
    const cached = activity.get(roleId);
    const stats = (shared.length === window.rawTail.length && cached && shared.some(t => t.seq === cached.lastSpokeSequence &&
      t.speakerRoleId === roleId)) ? cached : speakerActivity(roleId, shared);
    const { lastSpokeSequence, recentTurnsCount, ...profile } = stats;
    const pending = visible.filter(item => item.targetIds.includes(roleId) && item.witnessIds.includes(roleId));
    const current = pending.find(item => item.sourceTurnId === latest?.turnId);
    const named = !!latest?.addressedTo?.includes(roleId);
    const addressed = !!current || (named && latest?.explicitHandoff !== false);
    const handoff = current?.kind === "handoff" || (named && !!latest?.explicitHandoff);
    const recentSpeakingShare = recentTurnsCount / Math.max(1, spoken);
    const gap = lastSpokeSequence && latest ? Math.min(6, Math.max(0, latest.seq - lastSpokeSequence)) : 0;
    const tendency = { quiet: -2, normal: 0, active: 2 }[profile.activityBand];
    const topicLink = links.get(roleId);
    const involvement = topicLink === "exchanged" ? 7 : topicLink ? 5 : 0;
    // 两人已经有来有往时，让还没说过话的同伴更容易插上话。点名和待回应的问题仍优先。
    const invitation = speaking.size >= 2 && !speaking.has(roleId) ? 6 : 0;
    // 已有同向重复时优先让有问题、交接或具体话题关联的成员接话。
    const repetition = repeat && !addressed && !topicLink && !pending.length ? 6 : 0;
    const score = -repetition + (addressed ? 30 : 0) + (current?.kind === "question" ? 8 : 0) + (handoff ? 16 : 0) +
      Math.min(4, pending.length) * 8 + tendency + involvement +
      invitation + gap - 10 * recentSpeakingShare - 5 * profile.consecutiveTurns;
    const source = current ?? (latest?.kind === "user" || addressed ? undefined : pending[0]);
    return { ...profile, ...(lastSpokeSequence && { lastSpokeSequence }), addressed, handoff,
      openInteractionCount: pending.length, recentSpeakingShare, score, ...(topicLink && { topicLink }),
      ...(source && { replyToTurnId: source.sourceTurnId }) };
  }).sort((left, right) => right.score - left.score);
}

export function localDecision(candidates: readonly SpeakerCandidate[], allowSilence: boolean): DirectorDecision {
  const first = candidates[0];
  if (!first || (allowSilence && !first.addressed && !first.openInteractionCount)) return { kind: "yield" };
  return { kind: "speak", roleId: first.roleId, ...(first.replyToTurnId && { replyToTurnId: first.replyToTurnId }) };
}
