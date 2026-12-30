import { roomSourceHash } from "./room-observation.js";
import type { AudienceSnapshot, AudienceView, RoomSeat, RoomSpatialState, RoomState, RoomTurn } from "./room-turn.js";

export type { AudienceSnapshot, RoomSpatialState } from "./room-turn.js";
export interface RoomMove {
  members: string[];
  destination: { zoneId: string } | { name: string };
  links?: RoomSpatialState["links"];
}

export function initialSpace(state: Pick<RoomState, "seats" | "boundary">): RoomSpatialState {
  const generation = state.boundary?.generation ?? 0;
  const zoneId = "scene-" + generation;
  return { generation, revision: 0, zones: [{ zoneId, name: "现场" }], focusZoneId: zoneId, links: [],
    assignments: Object.fromEntries(["player", ...state.seats.map(s => s.roleId)].map(id => [id, zoneId])) };
}

export function moveMembers(space: RoomSpatialState, move: RoomMove, newId: string): RoomSpatialState | undefined {
  if (!move.members.length || new Set(move.members).size !== move.members.length ||
      move.members.some(id => !Object.hasOwn(space.assignments, id))) return;
  const zoneId = "zoneId" in move.destination ? move.destination.zoneId : newId;
  const zones = [...space.zones];
  if ("name" in move.destination) {
    if (!move.destination.name.trim() || zones.some(z => z.zoneId === zoneId)) return;
    zones.push({ zoneId, name: move.destination.name.trim() });
  } else if (!zones.some(z => z.zoneId === zoneId)) return;
  const assignments = { ...space.assignments };
  for (const id of move.members) assignments[id] = zoneId;
  const links = move.links ?? space.links;
  if (links.some(l => l.from === l.to || ![l.from, l.to].every(id => zones.some(z => z.zoneId === id)))) return;
  return { generation: space.generation, revision: space.revision + 1, zones, assignments,
    focusZoneId: assignments.player!, links };
}

/** 单棒内兼有声音和动作。仅能看见或仅能听见的相邻区域不自动得到整棒原件。 */
export function inFocus(state: Pick<RoomState, "spatialState">, roleId: string) {
  const space = state.spatialState;
  if (!space) return true;
  const zone = space.assignments[roleId];
  const focus = space.assignments.player;
  return !!focus && !!zone && focus === space.focusZoneId && (zone === focus || space.links.some(l =>
    l.perception === "both" && ((l.from === focus && l.to === zone) || (l.to === focus && l.from === zone))));
}

export function audienceSeats(state: RoomState, channel: "scene" | "phone", available: (id: string) => boolean) {
  return state.seats.filter(s => s.present && (!state.channelOnly?.[s.roleId] || state.channelOnly[s.roleId] === channel) &&
    available(s.roleId) && (channel === "phone" || inFocus(state, s.roleId)));
}

export function freezeAudience(state: RoomState, channel: "scene" | "phone", seats: readonly Pick<RoomSeat, "roleId">[],
    playerWitnessed = true): AudienceSnapshot {
  const witnessIds = seats.map(s => s.roleId);
  const audienceEpoch = state.audienceEpoch ?? 0;
  const space = channel === "scene" ? state.spatialState ?? initialSpace(state) : undefined;
  const scopeKey = roomSourceHash([channel, audienceEpoch, [...witnessIds].sort(), playerWitnessed,
    space?.generation, space?.revision, space?.focusZoneId]);
  return { audienceEpoch, witnessIds, playerWitnessed, scopeKey,
    ...(space && { zoneId: space.focusZoneId, spatialRevision: space.revision }) };
}

export interface ExpectedAudience {
  expectedAudienceEpoch?: number | undefined;
  expectedAudienceKey?: string | undefined;
  zoneId?: string | undefined;
}

/** 发送保护只关注目标渠道。认知隔离仍使用原来的全局 audienceEpoch 和 scopeKey。 */
export function currentAudienceView(state: RoomState, channel: AudienceView["channel"],
    listeners: readonly Pick<RoomSeat, "roleId">[], canSpeak: (id: string) => boolean): AudienceView {
  const listenerIds = listeners.map(s => s.roleId);
  const audienceEpoch = state.audienceEpochs?.[channel] ?? state.audienceEpoch ?? 0;
  const space = channel === "scene" ? state.spatialState ?? initialSpace(state) : undefined;
  const zone = space?.zones.find(z => z.zoneId === space.focusZoneId);
  const zoneLabel = !space ? "手机群聊" : zone?.name && zone.name !== "现场" ? zone.name :
    state.ledger?.timeAndScene.location || state.background?.location || "现场";
  return { channel, zoneLabel, ...(space && { zoneId: space.focusZoneId }), listenerIds,
    addressedIds: [], speakableIds: listenerIds.filter(canSpeak), audienceEpoch,
    audienceKey: roomSourceHash([channel, audienceEpoch, [...listenerIds].sort(), space?.focusZoneId, space?.revision]),
    originKind: "desktop", isHistorical: false };
}

export function historicalAudience(turn: RoomTurn): AudienceView {
  const channel = turn.channel ?? "scene";
  const listenerIds = turn.mobileWitnesses ?? turn.audienceSnapshot?.witnessIds ?? turn.witnesses;
  const details = turn.audienceDetails;
  const zoneId = turn.audienceSnapshot?.zoneId ?? turn.before?.zoneId;
  const location = (turn.afterLedger ?? turn.before?.ledger)?.timeAndScene.location;
  return { channel, ...(channel === "scene" && zoneId && { zoneId }),
    zoneLabel: channel === "phone" ? "手机群聊" : details?.zoneLabel || location || "现场",
    listenerIds, addressedIds: (turn.addressedTo ?? []).filter(id => id === "player" || listenerIds.includes(id)),
    speakableIds: (details?.speakableIds ?? []).filter(id => listenerIds.includes(id)),
    audienceEpoch: details?.audienceEpoch ?? turn.audienceSnapshot?.audienceEpoch ?? 0,
    originKind: turn.mobile ? "restricted_mobile" : "desktop", isHistorical: true };
}

/** 流式断句用同一判据等候对白标记。只有发布后确认是本人的动作，才真正改变受众。 */
export function departureDestination(text: string, roleName?: string) {
  if (/可能|打算|准备|如果|假如|想|要去|还没|没有|未曾|似乎|仿佛|说|[“「『]/u.test(text)) return;
  const raw = text.trim().replace(/^[*（(]+/u, "");
  const action = roleName && raw.startsWith(roleName) ? raw.slice(roleName.length) : raw.replace(/^(?:我|自己|她|他)/u, "");
  const match = /^(?:已经|已)?(?:独自|单独|一个人)(?:走进|走到|去了|进入|前往了|离开了?这里去)(?:了)?([^，。！？\n*）)]{1,30})/u.exec(action);
  if (match) return match[1]!;
  if (/^(?:已经|已)?(?:独自|单独|一个人)?(?:离开了(?:人群|队伍|现场|这里|大家)|走出了(?:房间|店门|大厅)|离开了[。！])/u.test(action))
    return "离场途中";
}

/** 只有本人已完成、明确离开当前人群的动作能越区。口头计划、临时配角和普通换站位都不改权限。 */
export function departedZone(turn: Pick<RoomTurn, "segments" | "name" | "channel" | "speakerRoleId">) {
  if (!turn.speakerRoleId || turn.channel === "phone") return;
  for (const [ordinal, s] of turn.segments.entries()) {
    if (s.otherSpeaker || s.kind !== "narration") continue;
    const name = departureDestination(s.text, turn.name);
    if (name) return { ordinal, name };
  }
}
