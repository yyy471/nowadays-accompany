import { sharedWith } from "./experience-visibility.js";
import { speakerActivity, type OpenInteraction, type SpeakerActivity } from "./room-interaction.js";
import type { DirectorDecision, RoomTurn } from "./room-turn.js";

export interface SpeakerCandidate extends Omit<SpeakerActivity, "recentTurnsCount"> {
  addressed: boolean;
  handoff: boolean;
  openInteractionCount: number;
  recentSpeakingShare: number;
  score: number;
  replyToTurnId?: string;
}

export function rankSpeakers(eligible: readonly string[], audience: readonly string[], history: readonly RoomTurn[],
    interactions: readonly OpenInteraction[], activity: ReadonlyMap<string, SpeakerActivity>): SpeakerCandidate[] {
  const shared = history.filter(turn => turn.status === "completed" && !turn.deleted && sharedWith(turn.witnesses, audience));
  const latest = shared.at(-1) === history.at(-1) ? shared.at(-1) : undefined;
  const spoken = shared.filter(turn => turn.speakerRoleId).length;
  const visible = interactions.filter(item => item.status === "open" && item.expiresAfterSequence >= (history.at(-1)?.seq ?? 0) &&
    sharedWith(item.witnessIds, audience) &&
    shared.some(turn => turn.turnId === item.sourceTurnId && turn.revision === item.sourceRevision));
  return eligible.map(roleId => {
    const stats = (shared.length === history.length && activity.get(roleId)) || speakerActivity(roleId, shared);
    const { lastSpokeSequence, recentTurnsCount, ...profile } = stats;
    const pending = visible.filter(item => item.targetIds.includes(roleId) && item.witnessIds.includes(roleId));
    const current = pending.find(item => item.sourceTurnId === latest?.turnId);
    const named = !!latest?.addressedTo?.includes(roleId);
    const addressed = !!current || (named && latest?.explicitHandoff !== false);
    const handoff = current?.kind === "handoff" || (named && !!latest?.explicitHandoff);
    const recentSpeakingShare = recentTurnsCount / Math.max(1, spoken);
    const gap = lastSpokeSequence && latest ? Math.min(6, Math.max(0, latest.seq - lastSpokeSequence)) : 0;
    const tendency = { quiet: -2, normal: 0, active: 2 }[profile.activityBand];
    const score = (addressed ? 30 : 0) + (current?.kind === "question" ? 8 : 0) + (handoff ? 16 : 0) +
      Math.min(4, pending.length) * 8 + tendency +
      gap - 10 * recentSpeakingShare - 5 * profile.consecutiveTurns;
    const source = current ?? (latest?.kind === "user" || addressed ? undefined : pending[0]);
    return { ...profile, ...(lastSpokeSequence && { lastSpokeSequence }), addressed, handoff,
      openInteractionCount: pending.length, recentSpeakingShare, score,
      ...(source && { replyToTurnId: source.sourceTurnId }) };
  }).sort((left, right) => right.score - left.score);
}

export function localDecision(candidates: readonly SpeakerCandidate[], allowSilence: boolean): DirectorDecision {
  const first = candidates[0];
  if (!first || (allowSilence && !first.addressed && !first.openInteractionCount)) return { kind: "yield" };
  return { kind: "speak", roleId: first.roleId, ...(first.replyToTurnId && { replyToTurnId: first.replyToTurnId }) };
}
