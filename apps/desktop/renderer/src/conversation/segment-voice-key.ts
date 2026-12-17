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
  // 只有已发布句段和落库台词有真实 segmentId。手机、草稿、旧版展示拆行均不能合成。
  return row.role === 'assistant' && row.channel !== 'phone' && !row.otherSpeaker && !row.format &&
    !!row.segmentId?.trim() && !row.action && !row.actionVisible && /[\p{L}\p{N}]/u.test(row.text);
}

/** 极短的语气声和拟声不自动合成，仍保留点播。单字答复或指令（如“好”“走”）有实际语义。 */
export function canAutoSpeak(row: PerfRow): boolean {
  if (!isSpeakable(row)) return false;
  const spoken = row.text.replace(/[^\p{L}\p{N}]/gu, '');
  return !/^(?:[嗯唔哦噢啊呀哎唉诶欸呃嗨哼哈嘿呵哇咦啦嘛喔]{1,3}|[砰嘭啪咚咔嚓哗叮铃咣嘟嗒滴哒喵汪]{1,3})$/u.test(spoken);
}

/** 角色和窗口由页面单独订阅。相同演出行也可能补齐情绪、修订正文或改为旁白。 */
export function voicePrefetchSignature(rows: readonly PerfRow[], voiceRevision: string | number): string {
  return JSON.stringify([voiceRevision, ...rows.map(row =>
    [row.id, isSpeakable(row), ...segmentParts(row.segmentId, row.text, row.voiceEmotion)])]);
}
