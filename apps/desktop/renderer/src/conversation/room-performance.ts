import type { RoomChannel, Seat, Snapshot, Turn } from './room-sync';

export const roomChannelLabels = { scene: '同场对话', phone: '手机群聊' };

/** 旧房间只有统一到场标记。新房间的 present 表示仍在任一边，不能据此推断两边都在。 */
export function seatPresent(seat: Seat, channel: RoomChannel) {
  return (channel === 'scene' ? seat.scenePresent : seat.phonePresent) ?? seat.present;
}

export function roomZone(room: Snapshot, id: string) {
  const space = room.spatialState;
  return space?.zones.find(z => z.zoneId === space.assignments[id])?.name;
}

export function audienceNames(room: Snapshot, ids: string[], turn?: Turn) {
  return ids.map(id => id === 'player' ? '我' : turn?.before?.cast?.find(s => s.roleId === id)?.name ??
    room.seats.find(s => s.roleId === id)?.name ?? '已离开的成员').join('、');
}

export function audienceLabel(room: Snapshot, channel: RoomChannel, full = false) {
  const view = room.audiences?.[channel];
  const ids = view?.listenerIds ?? room.seats.filter(s => s.available && seatPresent(s, channel)).map(s => s.roleId);
  const names = audienceNames(room, ids);
  if (channel === 'phone') return '手机群聊 · ' + ids.length + ' 位成员可见' + (full && names ? ' · ' + names : '');
  const people = ids.length > 3 && !full ? audienceNames(room, ids.slice(0, 2)) + ' 等 ' + ids.length + ' 位' : names;
  return ['同场对话', view?.zoneLabel || room.ledger?.timeAndScene.location, people ? people + ' 在场' : '暂无听众'].filter(Boolean).join(' · ');
}

export function roomListeners(room: Snapshot, channel: RoomChannel) {
  const view = room.audiences?.[channel];
  if (!view) return room.seats.filter(seat => seatPresent(seat, channel));
  return room.seats.filter(seat => view.listenerIds.includes(seat.roleId)).map(seat =>
    view.speakableIds.includes(seat.roleId) ? seat : { ...seat, canSpeak: false });
}

export function audienceHint(room: Snapshot, channel: RoomChannel) {
  const view = room.audiences?.[channel];
  if (!view) return '';
  const away = channel === 'scene' && room.seats.find(s => s.sceneJoined && !s.scenePresent);
  const unavailable = room.seats.filter(s => seatPresent(s, channel) && !s.available && !view.listenerIds.includes(s.roleId));
  const quiet = view.listenerIds.filter(id => !view.speakableIds.includes(id));
  const pending = room.pendingAudience;
  return [
    pending && pending.channel !== channel && '下一棒已点名' + audienceNames(room, pending.addressedIds) + '在' + roomChannelLabels[pending.channel] + '接话',
    away && away.name + '在' + (roomZone(room, away.roleId) || '其他区域') + '，听不到这里的对话',
    unavailable.length && unavailable.map(s => s.name).join('、') + '暂不可用，收不到这条消息',
    quiet.length && audienceNames(room, quiet) + '仅旁听，暂无可用对话模型',
  ].filter(Boolean).join(' · ');
}

export function nominationIssue(seat: Seat) {
  if (!seat.available) return '角色暂不可用';
  return seat.canSpeak === false ? '对话模型不可用' : '';
}

export function channelOf(turn: Turn): RoomChannel {
  return turn.channel ?? 'scene';
}

export function roomHistoryLine(turn: Turn) {
  return !turn.deleted && (turn.status === 'completed' || (turn.status === 'interrupted' && turn.segments.length > 0));
}

/** 只有本句演员可以使用分段立绘。其他人在场外观以房间席位为准，不倒查过往台词。 */
export function roomPortrait(seat: Seat, turn: Turn | undefined, segment: Turn['segments'][number] | undefined) {
  const acting = turn?.kind === 'role' && turn.speakerRoleId === seat.roleId;
  const row = acting ? segment : undefined;
  const snapshot = acting && turn.seatSnapshot?.roleId === seat.roleId ? turn.seatSnapshot : undefined;
  // 一次回复可能换装多次，最终快照不能提前用到更早的句子。
  const matches = (source: Seat) => (!row?.outfitId || row.outfitId === source.outfitId) &&
    (!row?.homeAssetId || row.homeAssetId === source.homeAssetId);
  const base = snapshot && matches(snapshot) ? snapshot : matches(seat) ? seat : undefined;
  const home = row?.homeAssetId || base?.homeAssetId || null;
  const asset = row?.assetId || (row?.homeAssetId ? home : base?.assetId) || home;
  return { roleId: seat.roleId, asset, home };
}

/** 书页保留一到两位，按画布本身而非窗口大小安排。换人时不挪动仍在场的另一位。 */
export function bookCast(seats: Seat[], speaker: string | undefined, partners: string[], previous: string[],
  standing: readonly string[], width: number) {
  const people = new Map(seats.map(seat => [seat.roleId, seat]));
  // 两人各有一张半身像的宽度，较小的左页只留一位。
  const capacity = width >= 384 ? 2 : 1;
  const focus = speaker && people.has(speaker) ? [speaker, ...partners] : [];
  const chosen = [...new Set([...focus, ...(focus.length ? previous : standing), ...standing, ...previous, ...people.keys()])]
    .filter(id => people.has(id)).slice(0, capacity);
  const order = chosen.map((_, index) => standing[index] && chosen.includes(standing[index]) ? standing[index] : null);
  const replacements = chosen.filter(id => !order.includes(id));
  return order.map(id => people.get(id ?? replacements.shift()!)!);
}

/** 账本按稳定编号区分同名成员，手记只显示玩家认识的名字。 */
export function roomPersonName(name: string, seats: readonly Seat[]) {
  if (name === 'player') return '我';
  if (name.startsWith('role:')) return seats.find(seat => seat.roleId === name.slice(5))?.name ?? '已离开的成员';
  return name.replace(/^npc:/u, '');
}

/** 阅读锚点属于棒次和修订。后台图片只影响本棒图层，不参与揭示、语音和末段确认。 */
export function roomPerformance(room: Snapshot | null, read: {key: string; index: number; chars: number}, channel: RoomChannel = 'scene') {
  const current = room?.turns.at(-1);
  const listeners = room ? roomListeners(room, channel) : [];
  // 暂停的角色仍可留在原来的舞台上，但不能被点名，也不计入本条消息的听众。
  const seats = room?.audiences && channel === 'scene'
    ? room.seats.filter(seat => seatPresent(seat, channel)).map(seat =>
      listeners.find(listener => listener.roleId === seat.roleId) ?? { ...seat, available: false, canSpeak: false })
    : listeners;
  const hasAudience = listeners.some(seat => seat.available);
  const pendingChannel = room?.pendingAudience?.channel ?? room?.pendingChannel;
  const nextSpeaker = (!pendingChannel || pendingChannel === channel)
    ? seats.find(seat => seat.roleId === room?.pending && !nominationIssue(seat)) : undefined;
  const phone = channel === 'phone';
  const newest = room?.turns.filter(t => !t.deleted && channelOf(t) === channel).reverse();
  const display = current && channelOf(current) === channel && !current.deleted && current.status === 'generating' && current.segments.length
    ? current : newest?.find(roomHistoryLine);
  const key = display ? display.turnId + '/' + display.revision : '';
  const unread = !!current && !current.deleted && !current.sealed && current.kind !== 'user' &&
    (current.status === 'generating' || (current.status === 'completed' && room?.presented !== current.turnId + '/' + current.revision));
  const live = unread && current === display;
  // 手机整条展示已公开的消息，现场仍按句阅读。切到另一个视图不能替原渠道交棒。
  const lastIndex = Math.max(0, (display?.segments.length ?? 1) - 1);
  const index = live && !phone ? (key === read.key ? Math.min(read.index, lastIndex) : 0) : lastIndex;
  const segment = display?.segments[index];
  const charsTotal = segment ? Array.from(segment.text).length : 0;
  const chars = phone ? charsTotal : key === read.key ? read.chars : 0;
  const progress = live && segment && chars >= charsTotal && room ? {
    turnId: display.turnId, revision: display.revision, throughOrdinal: index, expectedVersion: room.version,
    ...(display.status === 'completed' && index === display.segments.length - 1 && { finalSegmentId: segment.segmentId }),
  } : null;
  // 已读回执可能早于语音防抖结束。保持同一段的请求身份，是否首次领取由 live 判断。
  const speech = !phone && room && display?.speakerRoleId && display.status !== 'interrupted' && segment && !segment.otherSpeaker && segment.kind !== 'narration'
    ? { roleId: display.speakerRoleId, windowId: room.roomId, segmentId: segment.segmentId,
        text: segment.text, emotion: segment.voice, voiceRevision: key } : null;
  const scene = !phone && current === display && current?.status === 'completed' ? current.scene : null;
  // 玩家已经点明下一幕的地点时，不在第一位成员开口前继续显示上一处的背景。
  const prior = display?.before?.background;
  const moved = display?.boundary?.declaredPlace && display.afterLedger?.timeAndScene.location !== prior?.location;
  const place = phone ? null : segment?.background ?? (moved ? null : prior);
  return { current, seats, hasAudience, nextSpeaker, newest, display, key, live, unread, index, chars, segment, charsTotal, progress, speech, scene, place };
}

/** 只从已公开且仍有效的发言读取称呼。旧修订、撤回的原文或角色内心不作人物关系依据。 */
export function replyTarget(turn: Turn, room: Snapshot) {
  const to = turn.addressedTo?.flatMap(id => {
    if (id === 'player') return turn.kind === 'role' ? ['我'] : [];
    const seat = room.seats.find(member => member.roleId === id);
    return seat && seat.roleId !== turn.speakerRoleId ? [seat.name] : [];
  });
  if (to?.length) return to.join('、');
  if (!turn.replyToTurnId || turn.kind !== 'role') return '';
  const parent = room.turns.find(row => row.turnId === turn.replyToTurnId);
  if (!parent || !roomHistoryLine(parent) || parent.kind === 'narrator' || parent.speakerRoleId === turn.speakerRoleId ||
      (turn.replyToRevision !== undefined && turn.replyToRevision !== parent.revision)) return '';
  return parent.name;
}
