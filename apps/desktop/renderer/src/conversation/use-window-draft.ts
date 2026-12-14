import { useEffect, useRef, useState } from 'react';
import type { ConversationSnapshot, SessionEvent } from './session-types';
import { shouldClearRecoveredDraft } from './window-model';

type OpeningDraft = { text: string; stageId: string };

// 以角色和窗口为单位消费提交回执。快照只允许清空原样恢复且未被用户编辑的文本。
export function useWindowDraft(currentId: string, windowId: string | null, snapshot: ConversationSnapshot | null,
  messageDrafts: Map<string, string>, openingDrafts: Map<string, OpeningDraft>) {
  const key = `${currentId}:${windowId}`;
  const [requestDraftFocus, setRequestDraftFocus] = useState(0);
  const [recoveredDraft, setRecoveredDraft] = useState<{ key: string; value: string; sequence: number } | null>(null);
  const recoverySequence = useRef(0);
  // 每次恢复草稿记下来源文本与是否被用户编辑；快照确认时据此决定是否清空（283 §9 R02）。
  const draftRecovery = useRef(new Map<string, { value: string; edited: boolean }>());
  const [clearDraft, setClearDraft] = useState<{ key: string; sequence: number } | null>(null);
  const clearDraftSequence = useRef(0);
  const [settledAttachments, setSettledAttachments] = useState<{ key: string; sequence: number } | null>(null);
  const settledAttachmentsSequence = useRef(0);

  useEffect(() => {
    if (!snapshot || snapshot.loading || snapshot.roleId !== currentId || snapshot.windowId !== windowId) return;
    if (snapshot.openingLocked) openingDrafts.delete(key);
  }, [currentId, key, windowId, snapshot, openingDrafts]);

  const confirmed = snapshot?.roleId === currentId && snapshot.windowId === windowId ? snapshot.confirmedDraft : null;
  useEffect(() => {
    if (!windowId || !confirmed || confirmed.sequence <= 0) return;
    if (!shouldClearRecoveredDraft(draftRecovery.current.get(key), confirmed.content)) return;
    draftRecovery.current.delete(key);
    messageDrafts.set(key, '');
    setClearDraft({ key, sequence: ++clearDraftSequence.current });
  }, [confirmed?.sequence, key, windowId, messageDrafts]);

  function receive(event: SessionEvent) {
    if (!windowId) return;
    if (event.reason === 'send') draftRecovery.current.delete(key);
    if (event.reason === 'error' && event.draft !== undefined) {
      messageDrafts.set(key, event.draft);
      draftRecovery.current.set(key, { value: event.draft, edited: false });
      setRecoveredDraft({ key, value: event.draft, sequence: ++recoverySequence.current });
    }
    if (event.reason === 'ready' && event.submissionAccepted) {
      setSettledAttachments({ key, sequence: ++settledAttachmentsSequence.current });
    }
  }
  return {
    receive,
    focus: () => setRequestDraftFocus(value => value + 1),
    resetFocus: () => setRequestDraftFocus(0),
    input: {
      requestDraftFocus,
      onDraftFocusHandled: () => setRequestDraftFocus(0),
      initialDraft: messageDrafts.get(key) ?? '',
      openingDraft: openingDrafts.get(key),
      onOpeningDraft(value?: OpeningDraft) {
        if (value) openingDrafts.set(key, value);
        else openingDrafts.delete(key);
      },
      onDraftChange(value: string) {
        const record = draftRecovery.current.get(key);
        if (record && value !== record.value) record.edited = true;
        messageDrafts.set(key, value);
      },
      recoveredDraft: recoveredDraft?.key === key ? recoveredDraft : null,
      onRecoveredDraftApplied: () => setRecoveredDraft(null),
      clearDraft: clearDraft?.key === key ? clearDraft.sequence : null,
      onClearDraftApplied: () => setClearDraft(null),
      settledAttachments: settledAttachments?.key === key ? settledAttachments.sequence : null,
      onSettledAttachmentsApplied: () => setSettledAttachments(null),
    },
  };
}

export type DraftInput = ReturnType<typeof useWindowDraft>['input'];
