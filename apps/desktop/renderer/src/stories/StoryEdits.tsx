import { createContext, useContext, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Button, Modal } from '../ui';

interface PendingEdit {
  label: string;
  busy?: boolean;
  valid?: boolean;
  save: () => Promise<boolean> | boolean;
  temporary?: boolean;
}

// 每个阅读抽屉或企划同一时间只有一份待提交表单。保存走表单本身的校验、确认和错误提示。
export const StoryEdits = createContext<RefObject<PendingEdit | null> | null>(null);

export function usePendingEdit(edit: PendingEdit | null) {
  const slot = useContext(StoryEdits);
  useLayoutEffect(() => {
    if (!slot || !edit) return;
    slot.current = edit;
    return () => { if (slot.current === edit) slot.current = null; };
  }, [slot, edit]);
}

export function useEditGate() {
  const slot = useRef<PendingEdit | null>(null);
  const pending = useRef<((allow: boolean) => void) | null>(null);
  const [question, ask] = useState<PendingEdit | null>(null);
  const [saving, wait] = useState(false);
  useLayoutEffect(() => () => { pending.current?.(false); pending.current = null; }, []);
  function check() {
    if (pending.current || slot.current?.busy) return false;
    if (!slot.current) return true;
    ask(slot.current);
    return new Promise<boolean>(resolve => { pending.current = resolve; });
  }
  function settle(allow: boolean) {
    ask(null);
    pending.current?.(allow);
    pending.current = null;
  }
  async function save() {
    const edit = slot.current;
    if (!edit || saving || edit.busy || edit.valid === false) return;
    wait(true);
    try { settle(await edit.save()); }
    finally { wait(false); }
  }
  const dialog = question && <Modal open title={question.label + '有未保存的修改'} onClose={() => { if (!saving) settle(false); }}>
    <div className="ui-modal-content story-stack">
      <p>{question.temporary ? '可暂存在本次阅读中。暂存不会开新卷或完结故事，退出阅读后草稿会清除。'
        : question.valid === false ? '请返回补全或修正内容后再保存。' : '离开前要保存这次修改吗？'}</p>
      <div className="story-row story-wrap">
        <Button disabled={saving} onClick={() => settle(false)}>继续编辑</Button>
        <Button disabled={saving} className="story-danger-button" onClick={() => settle(true)}>放弃修改</Button>
        <Button variant="primary" busy={saving} disabled={question.valid === false} onClick={save}>
          {question.temporary ? '暂存草稿' : '保存并离开'}
        </Button>
      </div>
    </div>
  </Modal>;
  return { slot, check, dialog };
}
