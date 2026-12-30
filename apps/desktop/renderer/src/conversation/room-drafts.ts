import type { AudienceView, RoomChannel } from './room-sync';

type AudienceGuard = { expectedAudienceEpoch?: number; expectedAudienceKey?: string; zoneId?: string };
type Submission = AudienceGuard & { submissionId: string; text: string; channel: RoomChannel };

function freeze(view?: AudienceView): AudienceGuard | undefined {
  if (!view || view.isHistorical || view.originKind !== 'desktop') return;
  return { expectedAudienceEpoch: view.audienceEpoch, ...(view.audienceKey && { expectedAudienceKey: view.audienceKey }),
    ...(view.zoneId && { zoneId: view.zoneId }) };
}

interface RoomDraft {
  text: string;
  sending: boolean;
  error?: string;
  submissionId?: string;
  guard?: AudienceGuard;
  audienceChanged?: boolean;
}

export function needsAudienceConfirmation(draft: RoomDraft, view?: AudienceView) {
  const prior = draft.guard;
  return !!draft.audienceChanged || !!prior && (view?.audienceKey !== prior.expectedAudienceKey ||
    view?.audienceEpoch !== prior.expectedAudienceEpoch || view?.zoneId !== prior.zoneId);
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
    edit(id: string, text: string, channel: RoomChannel = 'scene', view?: AudienceView) {
      const current = get(id, channel);
      const guard = current.text.trim() && !current.sending ? current.guard : freeze(view);
      update(id, channel, { text, sending: current.sending,
        ...(guard && { guard }), ...(current.audienceChanged && { audienceChanged: true }),
        submissionId: current.text.trim() === text.trim() ? current.submissionId : undefined });
    },
    async send(id: string, post: (body: Submission) => Promise<void>, channel: RoomChannel = 'scene',
      options: { view?: AudienceView; confirmed?: boolean; refresh?: () => void } = {}) {
      const current = get(id, channel);
      const text = current.text.trim();
      // 两个输入框分别留稿，同一房间仍串行提交，避免后到的消息意外打断另一边。
      if (!text || get(id, 'scene').sending || get(id, 'phone').sending) return false;
      if (options.view && (options.view.channel !== channel || !freeze(options.view))) return false;
      if (needsAudienceConfirmation(current, options.view) && (!options.confirmed || !options.view)) return false;
      const guard = options.confirmed ? freeze(options.view) : current.guard ?? freeze(options.view);
      const submissionId = current.submissionId ?? crypto.randomUUID();
      update(id, channel, { text: current.text, sending: true, submissionId, ...(guard && { guard }) });
      try {
        await post({ submissionId, text, channel, ...guard });
      } catch (error) {
        const latest = get(id, channel);
        if (typeof error === 'object' && error && 'code' in error && error.code === 'ROOM_AUDIENCE_CHANGED') {
          update(id, channel, { ...latest, sending: false, audienceChanged: true, submissionId: undefined,
            error: '听众已变化，草稿已保留。请核对发送范围后重发。' });
          options.refresh?.();
          return false;
        }
        update(id, channel, { ...latest, sending: false, error: error instanceof Error ? error.message : '房间消息发送失败' });
        return false;
      }
      // 回执只清空本次提交的原文，等待期间另写的下一句继续保留。
      const latest = get(id, channel);
      const accepted = latest.submissionId === submissionId;
      update(id, channel, accepted ? empty : { text: latest.text, sending: false, ...(latest.guard && { guard: latest.guard }) });
      return accepted;
    },
  };
}

export type RoomDrafts = ReturnType<typeof createRoomDrafts>;
