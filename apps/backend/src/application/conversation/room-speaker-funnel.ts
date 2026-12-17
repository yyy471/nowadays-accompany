import type { DirectorDecision, RoomSeat, RoomState, RoomTurn } from "../../domain/room-turn.js";
import type { SpeakerCandidate } from "../../domain/room-speaker.js";
import { playerAddress } from "./room-address.js";

export function speakerEligibility(state: RoomState, last: RoomTurn | undefined, player: RoomTurn | undefined,
    reserved: string | null, seats: RoomSeat[], canSpeak: (roleId: string) => boolean) {
  const address = !reserved && player ? playerAddress(player.content, player.before?.cast ?? []) : undefined;
  const requested = reserved ?? (address?.ordered ? address.targets[state.used] : address?.called);
  const manual = !!reserved || !!address?.called;
  const candidates = seats.filter(({ roleId }) => {
    if (reserved) return roleId === reserved && canSpeak(roleId);
    if (roleId === last?.speakerRoleId || address?.silent.has(roleId)) return false;
    if ((requested || address?.ordered) && requested !== roleId) return false;
    if (address?.targets.length && !address.targets.includes(roleId)) return false;
    return canSpeak(roleId);
  });
  return { candidates, manual, requested };
}

export function fastDecision(requested: string | undefined, player: RoomTurn | undefined,
    ranked: readonly SpeakerCandidate[], last: RoomTurn | undefined, used: number): DirectorDecision | undefined {
  if (requested) return { kind: "speak", roleId: requested,
    ...(player && { replyToTurnId: player.turnId, addressedTo: ["player"] }) };
  const only = ranked[0];
  if (!only) return { kind: "yield" };
  if (last && ranked.length > 1) return;
  const openHandoff = last?.kind === "role" && used > 0 && !only.addressed && !only.openInteractionCount;
  if (openHandoff) return;
  return { kind: "speak", roleId: only.roleId, ...(only.replyToTurnId && { replyToTurnId: only.replyToTurnId }) };
}
