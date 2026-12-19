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
  const get = (id: string) => entries.get(id) ?? empty;
  function update(id: string, draft: RoomDraft) {
    if (draft.text || draft.sending || draft.error) entries.set(id, draft);
    else entries.delete(id);
    listeners.forEach(listener => listener());
  }
  return {
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    edit(id: string, text: string) {
      const current = get(id);
      update(id, { text, sending: current.sending,
        submissionId: current.text.trim() === text.trim() ? current.submissionId : undefined });
    },
    async send(id: string, post: (body: { submissionId: string; text: string }) => Promise<void>) {
      const current = get(id);
      const text = current.text.trim();
      if (!text || current.sending) return false;
      const submissionId = current.submissionId ?? crypto.randomUUID();
      update(id, { text: current.text, sending: true, submissionId });
      try {
        await post({ submissionId, text });
      } catch (error) {
        update(id, { ...get(id), sending: false, error: error instanceof Error ? error.message : '房间消息发送失败' });
        return false;
      }
      // 回执只清空本次提交的原文，等待期间另写的下一句继续保留。
      const latest = get(id);
      const accepted = latest.submissionId === submissionId;
      update(id, accepted ? empty : { text: latest.text, sending: false });
      return accepted;
    },
  };
}

export type RoomDrafts = ReturnType<typeof createRoomDrafts>;
