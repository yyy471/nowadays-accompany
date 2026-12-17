import type { PerfRow } from './history';

export interface SegmentSpeechIdentity {
  roleId: string;
  windowId: string;
  segmentId: string;
  text: string;
  emotion?: string | null;
  voiceRevision: string | number;
}

export function normalizeVoiceEmotion(value?: string | null): string | null {
  return value?.trim() || null;
}

function segmentParts(segmentId: string, text: string, emotion?: string | null) {
  return [segmentId, text, normalizeVoiceEmotion(emotion)] as const;
}

export function segmentSpeechKey(identity: SegmentSpeechIdentity): string {
  const { roleId, windowId, voiceRevision, segmentId, text, emotion } = identity;
  return JSON.stringify([roleId, windowId, voiceRevision, ...segmentParts(segmentId, text, emotion)]);
}

export function isSpeakable(row: PerfRow): boolean {
  return row.role === 'assistant' && !row.otherSpeaker && !row.format && !!row.segmentId && !row.action && !!row.text;
}

/** 角色和窗口由页面单独订阅。相同演出行也可能补齐情绪、修订正文或改为旁白。 */
export function voicePrefetchSignature(rows: readonly PerfRow[], voiceRevision: string | number): string {
  return JSON.stringify([voiceRevision, ...rows.map(row =>
    [row.id, isSpeakable(row), ...segmentParts(row.segmentId, row.text, row.voiceEmotion)])]);
}
