import type { RoomChannel } from './room-sync';

interface RoomDraft {
  text: string;
  sending: boolean;
  error?: string;
  submissionId?: string;
}

/** 退房和切页会卸载输入框。草稿、在途状态和重试键随桌面会话保留。 */
export function createRoomDrafts() {
  const entries = new Map<string, RoomDraft>();
  const empty: RoomDraft = { text: '', sending: false };
  const listeners = new Set<() => void>();
  const get = (id: string, channel: RoomChannel = 'scene') => entries.get(channel + '/' + id) ?? empty;
  function update(id: string, channel: RoomChannel, draft: RoomDraft) {
    const key = channel + '/' + id;
    if (draft.text || draft.sending || draft.error) entries.set(key, draft);
    else entries.delete(key);
    listeners.forEach(listener => listener());
  }
  return {
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    edit(id: string, text: string, channel: RoomChannel = 'scene') {
      const current = get(id, channel);
      update(id, channel, { text, sending: current.sending,
        submissionId: current.text.trim() === text.trim() ? current.submissionId : undefined });
    },
    async send(id: string, post: (body: { submissionId: string; text: string; channel: RoomChannel }) => Promise<void>, channel: RoomChannel = 'scene') {
      const current = get(id, channel);
      const text = current.text.trim();
      // 两个输入框分别留稿，同一房间仍串行提交，避免后到的消息意外打断另一边。
      if (!text || get(id, 'scene').sending || get(id, 'phone').sending) return false;
      const submissionId = current.submissionId ?? crypto.randomUUID();
      update(id, channel, { text: current.text, sending: true, submissionId });
      try {
        await post({ submissionId, text, channel });
      } catch (error) {
        const latest = get(id, channel);
        update(id, channel, { ...latest, sending: false, error: error instanceof Error ? error.message : '房间消息发送失败' });
        return false;
      }
      // 回执只清空本次提交的原文，等待期间另写的下一句继续保留。
      const latest = get(id, channel);
      const accepted = latest.submissionId === submissionId;
      update(id, channel, accepted ? empty : { text: latest.text, sending: false });
      return accepted;
    },
  };
}

export type RoomDrafts = ReturnType<typeof createRoomDrafts>;
