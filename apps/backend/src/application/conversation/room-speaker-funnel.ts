import { inFocus } from "../../domain/room-audience.js";
import type { DirectorDecision, RoomSeat, RoomState, RoomTurn } from "../../domain/room-turn.js";
import { latestShared, type RoomReplyWindow, type SpeakerCandidate } from "../../domain/room-speaker.js";
import { roomOwnSpeech } from "../../domain/room-interaction.js";
import { playerAddress, playerSpeech } from "./room-address.js";

export function speakerEligibility(state: RoomState, last: RoomTurn | undefined, player: RoomTurn | undefined,
    reserved: string | null, seats: RoomSeat[], canSpeak: (roleId: string) => boolean,
    tookCall?: (player: RoomTurn, roleId: string) => boolean) {
  const address = !reserved && player ? playerAddress(player.content, player.before?.cast ?? []) : undefined;
  const requested = reserved ?? (address?.ordered ? address.targets[state.used] : address?.called);
  const manual = !!reserved || !!address?.called;
  const candidates = seats.filter(({ roleId }) => {
    if (!state.mobile && (state.pendingChannel ?? state.channel ?? "scene") === "scene" && !inFocus(state, roleId)) return false;
    if (reserved) return roleId === reserved && canSpeak(roleId);
    if (address?.silent.has(roleId)) return false;
    if (roleId === last?.speakerRoleId && !(state.advance && !state.used &&
        seats.every(s => s.roleId === roleId || !canSpeak(s.roleId)))) return false;
    if ((requested || address?.ordered) && requested !== roleId) return false;
    if (address?.targets.length && !address.targets.includes(roleId)) return false;
    // 插话只占自己的席位。单独叫到的人如果接过话，不能在插话结束后再把同一句派给他。
    if (address?.called && player && last && last.seq > player.seq && tookCall?.(player, roleId)) return false;
    return canSpeak(roleId);
  });
  return { candidates, manual, requested };
}

export function fastDecision(requested: string | undefined, player: RoomTurn | undefined,
    ranked: readonly SpeakerCandidate[], source: RoomReplyWindow | RoomTurn | undefined, used: number): DirectorDecision | undefined {
  // 手机授权域只传已核验的上一条消息，桌面现场与导演共用同一份回复窗口。
  const last = source && "replyable" in source ? latestShared(source) : source;
  if (requested) return { kind: "speak", roleId: requested,
    ...(player && { replyToTurnId: player.turnId, addressedTo: ["player"] }) };
  const only = ranked[0];
  if (!only) return { kind: "yield" };
  // 明确叫到一位同伴的问话，不被第三人抢答。已核过来源版本的互动、受话席位和本人台词必须指向同一人。
  // 玩家本轮也提过问题时，由导演判断在回答谁，允许接续更早的玩家原话。
  if (used > 0 && last?.kind === "role" && (!player || !/[?？]|吗|呢|请问|想问/u.test(playerSpeech(player.content))) &&
      only.addressed && only.replyToTurnId === last.turnId &&
      last.addressedTo?.length === 1 && last.addressedTo[0] === only.roleId) {
    const speech = roomOwnSpeech(last);
    if ((only.handoff || /[?？]/u.test(speech)) && playerAddress(speech, last.before?.cast ?? []).called === only.roleId)
      return { kind: "speak", roleId: only.roleId, replyToTurnId: last.turnId };
  }
  if (last && ranked.length > 1) return;
  const openHandoff = last?.kind === "role" && used > 0 && !only.addressed && !only.openInteractionCount;
  if (openHandoff) return;
  return { kind: "speak", roleId: only.roleId, ...(only.replyToTurnId && { replyToTurnId: only.replyToTurnId }) };
}
