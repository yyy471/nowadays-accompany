import type { Snapshot, Turn } from './room-sync';

export function roomHistoryLine(turn: Turn) {
  return !turn.deleted && (turn.status === 'completed' || (turn.status === 'interrupted' && turn.segments.length > 0));
}

/** 阅读锚点属于棒次和修订。后台图片只影响本棒图层，不参与揭示、语音和末段确认。 */
export function roomPerformance(room: Snapshot | null, read: {key: string; index: number; chars: number}) {
  const current = room?.turns.at(-1);
  const newest = room?.turns.filter(t => !t.deleted).reverse();
  const display = current && !current.deleted && current.status === 'generating' && current.segments.length
    ? current : newest?.find(roomHistoryLine);
  const key = display ? display.turnId + '/' + display.revision : '';
  const live = !!display && current === display && display.status !== 'interrupted' && room?.presented !== key;
  const index = live ? (key === read.key ? read.index : 0) : Math.max(0, (display?.segments.length ?? 1) - 1);
  const chars = key === read.key ? read.chars : 0;
  const segment = display?.segments[index];
  const charsTotal = segment ? Array.from(segment.text).length : 0;
  const progress = live && segment && chars >= charsTotal && room ? {
    turnId: display.turnId, revision: display.revision, throughOrdinal: index, expectedVersion: room.version,
    ...(display.status === 'completed' && index === display.segments.length - 1 && { finalSegmentId: segment.segmentId }),
  } : null;
  // 已读回执可能早于语音防抖结束。保持同一段的请求身份，是否首次领取由 live 判断。
  const speech = room && display?.speakerRoleId && display.status !== 'interrupted' && segment && !segment.otherSpeaker && segment.kind !== 'narration'
    ? { roleId: display.speakerRoleId, windowId: room.roomId, segmentId: segment.segmentId,
        text: segment.text, emotion: segment.voice, voiceRevision: key } : null;
  const scene = current === display && current?.status === 'completed' ? current.scene : null;
  return { current, newest, display, key, live, index, chars, segment, charsTotal, progress, speech, scene };
}
