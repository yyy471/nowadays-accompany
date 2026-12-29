import type { InteractionKind, InteractionPart } from "./room-exchange.js";
import type { RoomTurn } from "./room-turn.js";

/** 旁白和临时配角的话不能用来推断席位本人的打算。 */
export function roomOwnSpeech(turn: RoomTurn) {
  return turn.segments.filter(segment => segment.kind !== "narration" && !segment.otherSpeaker)
    .map(segment => segment.text).join("\n");
}

export const ROOM_INTERACTION_WINDOW = 8;

export interface OpenInteraction {
  interactionId: string;
  roomId: string;
  sourceTurnId: string;
  sourceRevision: number;
  kind: InteractionKind;
  initiatorId: string;
  targetIds: readonly string[];
  witnessIds: readonly string[];
  createdAtSequence: number;
  expiresAfterSequence: number;
  status: "open" | "answered" | "declined" | "expired" | "revoked";
}

export interface RoomInteractionSignals {
  requests: { kind: OpenInteraction["kind"]; targetId: string }[];
  parts: InteractionPart[];
}

export interface SpeakerActivity {
  roleId: string;
  lastSpokeSequence?: number;
  recentTurnsCount: number;
  consecutiveTurns: number;
  activityBand: "quiet" | "normal" | "active";
}

export function speakerActivity(roleId: string, history: readonly { seq: number; speakerRoleId: string | null }[],
    previousSequence?: number): SpeakerActivity {
  let lastSpokeSequence = previousSequence, recentTurnsCount = 0, consecutiveTurns = 0, spoken = 0;
  for (const turn of history) {
    if (turn.speakerRoleId) spoken++;
    if (turn.speakerRoleId !== roleId) {
      consecutiveTurns = 0;
      continue;
    }
    lastSpokeSequence = turn.seq;
    recentTurnsCount++;
    consecutiveTurns++;
  }
  const activityBand = spoken >= 4 && !recentTurnsCount ? "quiet" :
    recentTurnsCount >= 3 && recentTurnsCount * 2 >= spoken ? "active" : "normal";
  return { roleId, ...(lastSpokeSequence && { lastSpokeSequence }), recentTurnsCount, consecutiveTurns, activityBand };
}
