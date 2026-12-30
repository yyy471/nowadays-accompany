import { AppError } from "../../domain/errors.js";
import { ROOM_INTERACTION_WINDOW } from "../../domain/room-interaction.js";
import { localDecision, rankSpeakers } from "../../domain/room-speaker.js";
import type { MobileRoomScope, RoomSeat, RoomState, RoomTurn } from "../../domain/room-turn.js";
import type { RoomStore } from "../../storage/conversation/room-store.js";
import { mobileInteractionState } from "../../storage/conversation/mobile-room-interactions.js";
import { roomPhoneRows } from "../../storage/conversation/mobile-room-data.js";
import { playerAddress } from "./room-address.js";
import { mobileRoomVisible } from "./room-mobile-scope.js";
import { fastDecision, speakerEligibility } from "./room-speaker-funnel.js";

type Reference = Pick<RoomTurn, "turnId" | "revision">;
export type MobileRoomCommand = { expectedVersion: number } & (
  | { kind: "send"; text: string; mentions?: readonly string[]; replyTo?: Reference }
  | { kind: "nominate"; roleId: string; expected: Reference | null }
  | { kind: "continue"; expected: Reference | null }
);

export interface MobileRoomCallbacks<T> {
  replay(room: RoomStore): T | undefined;
  validate?(room: RoomStore): void;
  record(room: RoomStore, sent: RoomTurn | undefined): T;
}

type Cast = readonly Pick<RoomSeat, "roleId" | "name">[];

/** 编辑正文后附件中的成员编号可能已过期。只认每个 @ 后最长且唯一的当前群名。 */
function namedMentions(text: string, cast: Cast) {
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
  const ids = new Map<string, string | null>();
  for (const seat of cast) {
    const name = normalize(seat.name).trim();
    if (name) ids.set(name, ids.has(name) ? null : seat.roleId);
  }
  const names = [...ids.keys()].sort((a, b) => b.length - a.length);
  const mentions = new Set<string>();
  for (const part of normalize(text).split("@").slice(1)) {
    const name = names.find(candidate => part.startsWith(candidate));
    if (!name || (/[a-z0-9_]$/u.test(name) && /^[a-z0-9_]/u.test(part.slice(name.length)))) continue;
    const roleId = ids.get(name);
    if (roleId) mentions.add(roleId);
  }
  return mentions;
}

export function validateMobileCommand(room: RoomStore, state: RoomState, last: RoomTurn | undefined,
    scope: MobileRoomScope, command: MobileRoomCommand, cast: Cast, canSpeak: (roleId: string) => boolean) {
  const audience = cast.map(s => s.roleId);
  if (state.version !== command.expectedVersion)
    throw new AppError(409, "MOBILE_ROOM_CHANGED", "群聊已更新，请刷新后重试");
  if (!audience.length || !audience.some(canSpeak))
    throw new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "群里暂时没有能接话的成员");
  if (command.kind !== "send") {
    const expected = command.expected;
    const current = last && mobileRoomVisible(last, scope, audience) ? last : undefined;
    if (expected?.turnId !== current?.turnId || expected?.revision !== current?.revision)
      throw new AppError(409, "MOBILE_ROOM_CHANGED", "发言已更新，请刷新后重试");
    if (command.kind === "nominate" && (!audience.includes(command.roleId) || !canSpeak(command.roleId)))
      throw new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "该成员当前不能接话");
    return;
  }
  const { text, mentions = [], replyTo } = command;
  const named = namedMentions(text, cast);
  if (!text.trim() || text.length > 2000 || text.includes("\0") ||
      new Set(mentions).size !== mentions.length || mentions.some(id => !named.has(id)))
    throw new AppError(400, "MOBILE_INVALID_REQUEST", "请核对消息和提及成员");
  if (replyTo) {
    const source = roomPhoneRows(room, scope, { turnId: replyTo.turnId })[0]?.turn;
    if (!source || source.revision !== replyTo.revision || !mobileRoomVisible(source, scope, audience))
      throw new AppError(409, "MOBILE_ROOM_CHANGED", "引用已失效，请刷新后重试");
  }
  return mentions.length ? [...mentions] : playerAddress(text, cast).targets;
}

/** 局部排序只使用同一授权下的手机公开稿，不查询现场互动、私人席位或导演。 */
export function mobileRoomPlan(room: RoomStore, state: RoomState, scope: MobileRoomScope, cast: RoomSeat[],
    redo: RoomTurn | null, canSpeak: (roleId: string) => boolean) {
  const audience = cast.map(s => s.roleId);
  const visible = (turn: RoomTurn) => mobileRoomVisible(turn, scope, audience) &&
    (!turn.mobile || turn.mobile.audienceVersion === scope.audienceVersion);
  const recent = roomPhoneRows(room, scope, { limit: ROOM_INTERACTION_WINDOW * 2 }).map(row => row.turn).filter(visible);
  const previous = recent.at(-1);
  const player = recent.find(t => t.kind === "user" && t.turnId === state.activePlayerTurnId);
  // 缺少手机提交回执时不能改用前一条可见原话触发回复。
  if (scope.action === "send" && !player) return;
  const reserved = redo?.speakerRoleId ?? state.pending;
  if (scope.action === "nominate" && !reserved) return;
  const { manual, requested, candidates } = speakerEligibility(state, previous, player, reserved, cast, canSpeak,
    (source, roleId) => recent.some(t => t.speakerRoleId === roleId && t.replyToTurnId === source.turnId &&
      t.replyToRevision === source.revision));
  if (!candidates.length || (!manual && state.used >= cast.length)) return;
  // 只给无副作用的本地排序还原本次见证名单。房间入库和特权入口仍不授予这些见证。
  const shared = recent.map(turn => ({ ...turn, witnesses: turn.mobileWitnesses ?? turn.witnesses }));
  const { interactions, activity } = mobileInteractionState(room, scope, recent, audience);
  const ranked = rankSpeakers(candidates.map(s => s.roleId), audience, shared, interactions, activity);
  const direction = fastDecision(requested, player, ranked, previous, state.used) ??
    localDecision(ranked, previous?.kind === "role" && state.used > 0);
  if (direction.kind !== "speak") return;
  const seat = candidates.find(s => s.roleId === direction.roleId);
  if (!seat) return;
  const replyTo = recent.find(t => t.turnId === (redo?.replyToTurnId ?? direction.replyToTurnId)) ?? previous;
  // 仅补充用户实际引用的一条可见原文，不能借引用扩大历史窗口。
  if (player?.replyToTurnId && !recent.some(t => t.turnId === player.replyToTurnId)) {
    const source = roomPhoneRows(room, scope, { turnId: player.replyToTurnId })[0]?.turn;
    if (source && source.revision === player.replyToRevision && source.seq < player.seq && visible(source)) recent.unshift(source);
  }
  // 引用上一棒是排序时的回退。只有明确指定了同一受话人的决策才构成提及。
  const inferredAudience = !direction.addressedTo?.includes(replyTo?.speakerRoleId ?? "player");
  return { seat, manual, recent, inferredAudience, replyTo: replyTo?.speakerRoleId === seat.roleId ? undefined : replyTo };
}

export interface MobileRoomActorInput {
  roleId: string;
  stageId: string | null;
  members: string[];
  history: { name: string; sender: "user" | "self" | "peer"; text: string; replyTo?: number }[];
  signal: AbortSignal;
}

/** 传给模型的引用仅使用这次数组内的序号，避免传入任何绑定、窗口或房间内部编号。 */
export function mobileActorInput(seat: RoomSeat, cast: Cast, recent: readonly RoomTurn[], signal: AbortSignal): MobileRoomActorInput {
  return {
    roleId: seat.roleId, stageId: seat.stageId ?? null, members: cast.map(s => s.name), signal,
    history: recent.map((turn, index) => {
      const source = recent.findIndex(t => t.turnId === turn.replyToTurnId && t.revision === turn.replyToRevision);
      return {
        name: turn.kind === "user" ? "用户" : cast.find(s => s.roleId === turn.speakerRoleId)!.name,
        sender: turn.kind === "user" ? "user" : turn.speakerRoleId === seat.roleId ? "self" : "peer",
        text: turn.content, ...(source >= 0 && source < index && { replyTo: source + 1 }),
      };
    }),
  };
}
