import { randomUUID } from "node:crypto";
import type { ExchangeBudget } from "../../domain/room-turn.js";
import { roomStoryProgress } from "./room-story.js";
import { roomInteractionSignals } from "./room-interactions.js";
import { inFocus } from "../../domain/room-audience.js";
import type { DirectorDecision, RoomSeat, RoomState, RoomTurn } from "../../domain/room-turn.js";
import { latestShared, type RoomReplyWindow, type SpeakerCandidate } from "../../domain/room-speaker.js";
import { roomOwnSpeech } from "../../domain/room-interaction.js";
import { playerAddress, playerSpeech } from "./room-address.js";

export function newExchange(count: number, ordered = false): ExchangeBudget {
  return { exchangeId: randomUUID(), actorUsed: 0, actorLimit: ordered ? count : Math.min(count,4),
    cueUsed: 0, returnUsed: 0, orderedCursor: 0, firstSatisfied: false, lastSpeakerId: null, speakers: [] };
}

/** 记录领取前的预算。中断、重演、撤回只补偿同一轮的这一次领取。 */
export function spendBeat(state: RoomState, turn: RoomTurn, type: NonNullable<RoomTurn["budgetEvent"]>["type"], ordered: boolean, direct = false) {
  const b = state.exchange!;
  turn.budgetEvent = { before: structuredClone(b), used:state.used, type, ordered, direct };
  if (type === "cue") b.cueUsed++;
  else {
    if (type === "manual") b.endedBy = "takeover";
    else if (type === "return") b.returnUsed++;
    else b.actorUsed++;
    b.speakers.push(turn.speakerRoleId!);
    b.lastSpeakerId = turn.speakerRoleId;
    if (type !== "manual") b.firstSatisfied = true;
    if (ordered) b.orderedCursor++;
  }
  // 普通呼语沿用旧客户端的点名计数展示，预算和触发来源仍由宿主管理。
  if (type !== "manual") state.used = direct ? 0 : b.actorUsed + b.cueUsed + b.returnUsed;
}

export function refundBeat(state: RoomState, turn: RoomTurn) {
  const before = turn.budgetEvent?.before;
  if (before && before.exchangeId === state.exchange?.exchangeId) {
    state.exchange = structuredClone(before);
    state.used = turn.budgetEvent!.used;
  } else if (!before && turn.trigger === "director") state.used = Math.max(0,state.used - 1);
}

/** 只允许实际发表的 B 对上一位 A 进行可追溯的交接。 */
export function returnSpeaker(state: RoomState, window: RoomReplyWindow, player?: RoomTurn) {
  const b = state.exchange, last = latestShared(window), prior = window.replyable.at(-2);
  if (!b || b.returnUsed || b.endedBy || state.pending || !last || !prior || !prior.speakerRoleId || !last.speakerRoleId ||
      last.status !== "completed" || prior.status !== "completed" || prior.speakerRoleId === last.speakerRoleId ||
      last.budgetEvent?.before.exchangeId !== b.exchangeId || prior.budgetEvent?.before.exchangeId !== b.exchangeId ||
      last.replyToTurnId !== prior.turnId || last.replyToRevision !== prior.revision ||
      last.addressedTo?.length !== 1 || last.addressedTo[0] !== prior.speakerRoleId ||
      !last.witnesses.includes(prior.speakerRoleId) || !prior.witnesses.includes(last.speakerRoleId) ||
      last.channel !== prior.channel || state.activePlayerTurnId && !player) return;
  const address = player && playerAddress(player.content,player.before?.cast ?? []);
  if (address && (address.silent.has(prior.speakerRoleId) || ["direct","exclusive","ordered"].includes(address.kind))) return;
  const reply = roomOwnSpeech(last);
  if (/别再问|不想(?:回答|说|答)|拒绝|不回答|请跳过我|不方便说|别替我|不愿回答/.test(roomOwnSpeech(prior) + reply) ||
      /(?:玩家|你来)(?:决定|选)|等你决定/.test(reply) ||
      roomStoryProgress("",window.sharedTail,last.before?.boundary?.generation ?? 0).pendingPlayerChoices.length) return;
  if (!roomInteractionSignals(last).requests.some(r => r.targetId === prior.speakerRoleId) &&
      !/(?:你说错了|不对[，。]|更正|纠正|你确定|我质疑)/.test(reply)) return;
  return prior.speakerRoleId;
}

export function speakerEligibility(state: RoomState, last: RoomTurn | undefined, player: RoomTurn | undefined,
    reserved: string | null, seats: RoomSeat[], canSpeak: (roleId: string) => boolean,
    tookCall?: (player: RoomTurn, roleId: string) => boolean, returning?: string) {
  const address = !reserved && player ? playerAddress(player.content, player.before?.cast ?? []) : undefined;
  const b = state.exchange;
  const afterFirst = address?.kind === "first" && !!b?.firstSatisfied;
  const requested = reserved ?? returning ?? (address?.ordered ? address.targets[b?.orderedCursor ?? state.used] :
    afterFirst ? undefined : address?.called);
  const manual = !!reserved || (!b && !!address?.called);
  const candidates = seats.filter(({ roleId }) => {
    if (!state.mobile && (state.pendingChannel ?? state.channel ?? "scene") === "scene" && !inFocus(state, roleId)) return false;
    if (reserved) return roleId === reserved && canSpeak(roleId);
    if (address?.silent.has(roleId)) return false;
    if (roleId === last?.speakerRoleId && !(state.advance && !state.used &&
        seats.every(s => s.roleId === roleId || !canSpeak(s.roleId)))) return false;
    if ((requested || address?.ordered) && requested !== roleId) return false;
    if (address?.targets.length && !afterFirst && !address.targets.includes(roleId)) return false;
    if (!returning && b?.speakers.includes(roleId) &&
        (b.endedBy !== "takeover" || b.speakers.slice(-2).includes(roleId))) return false;
    // 插话只占自己的席位。单独叫到的人如果接过话，不能在插话结束后再把同一句派给他。
    if (!returning && address?.called && player && last && last.seq > player.seq && tookCall?.(player, roleId)) return false;
    return canSpeak(roleId);
  });
  return { candidates, manual, requested, address };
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
