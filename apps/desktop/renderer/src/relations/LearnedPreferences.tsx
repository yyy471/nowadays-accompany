import { useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../api';
import { errorText } from '../lib/error-text';
import { Button, CancelButton, ConfirmButton, Disclosure, Empty, ErrorNote, Modal } from '../ui';
import { EvidenceList } from './EvidenceRecord';
import { changePreference, getPreferences, type PreferenceAction, type PreferenceItem } from './learned-preference-api';
import '../styles/learned-preferences.css';

export function PreferenceRow({ item, roleId, roleName, busy, onChange }: {
  item: PreferenceItem; roleId: string; roleName: string; busy: string;
  onChange: (item: PreferenceItem, action: PreferenceAction) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const label = item.subjectId === 'player' ? '你的偏好' : item.subjectId === 'shared' ? '共同习惯' : roleName + '的偏好';
  const action = item.locked ? 'unlock' : 'lock';
  return <li className="preference-row" aria-labelledby={id}>
    <div className="preference-line">
      <div>
        <span className="preference-meta">{label}{item.locked && ' · 已锁定'}</span>
        <p id={id}>{item.description}</p>
        {!item.effective && <p className="preference-meta">依据或角色设定已变化，当前不用于对话。</p>}
      </div>
      <div className="moment-actions">
        <Button size="sm" busy={busy === action} disabled={!!busy && busy !== action}
          aria-describedby={id} onClick={() => onChange(item, action)}>{item.locked ? '取消锁定' : '锁定'}</Button>
        <Button size="sm" variant="danger" busy={busy === 'delete'} disabled={!!busy && busy !== 'delete'}
          aria-describedby={id} onClick={() => onChange(item, 'delete')}>删除</Button>
      </div>
    </div>
    {item.sources.length > 0 && <Disclosure title={'原始记录（' + item.sources.length + '）'} open={expanded} onOpenChange={setExpanded}>
      {expanded && <EvidenceList id={id + '-sources'} roleId={roleId} evidenceIds={item.sources.map(source => source.evidenceId)} />}
    </Disclosure>}
  </li>;
}

export function LearnedPreferences({ roleId, roleName, revision }: { roleId: string; roleName: string; revision: number }) {
  const [deletion, setDeletion] = useState<{ item: PreferenceItem; stage: 'confirm' | 'submit' | 'cancel' }>();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<PreferenceItem[]>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState<{ id: string; action: PreferenceAction }>();
  const [retry, setRetry] = useState(0);
  const write = useRef<AbortController | null>(null);
  const read = useRef<AbortController | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  useEffect(() => () => { write.current?.abort(); }, []);
  useEffect(() => {
    if (!open) {
      setItems(undefined);
      setNotice('');
      return;
    }
    if (write.current) return;
    const controller = new AbortController();
    read.current = controller;
    setError('');
    void getPreferences(roleId, controller.signal).then(result => {
      if (!controller.signal.aborted) setItems(result.items);
    }).catch(reason => { if (!controller.signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, [roleId, open, revision, retry]);

  function requestChange(item: PreferenceItem, action: PreferenceAction) {
    if (deletion || write.current) return;
    if (action === 'delete') setDeletion({ item, stage: 'confirm' });
    else void change(item, action);
  }

  async function change(item: PreferenceItem, action: PreferenceAction) {
    if (write.current) return;
    const controller = new AbortController();
    write.current = controller;
    const signal = controller.signal;
    try {
      read.current?.abort();
      setBusy({ id: item.preferenceId, action });
      setNotice('');
      setError('');
      const result = await changePreference(roleId, item, action, signal);
      if (signal.aborted) return;
      const removed = result.status === 'deleted' || result.status === 'candidate';
      setItems(current => current?.flatMap(row => {
        if (row.preferenceId !== item.preferenceId) return [row];
        if (result.status !== 'locked' && result.status !== 'active') return [];
        return [{ ...row, status: result.status, locked: result.status === 'locked', revision: result.revision }];
      }));
      setNotice(action === 'delete' ? '偏好已删除，不会再根据这些经历生成。' : action === 'lock' ? '已锁定，后台不会改写。' : '已取消锁定。');
      if (removed) status.current?.focus();
    } catch (reason) {
      if (signal.aborted) return;
      if (reason instanceof ApiError && (reason.status === 409 || reason.status === 404)) {
        setItems(undefined);
        setNotice('偏好已变化，已请求最新记录。请核对后再操作。');
        status.current?.focus();
        setRetry(n => n + 1);
      } else setError(errorText(reason));
    } finally {
      write.current = null;
      if (!signal.aborted) setBusy(undefined);
    }
  }

  return <div className="learned-preferences">
    <Disclosure title="相处偏好" open={open} onOpenChange={setOpen}>
      <p className="preference-meta">从共同经历中记下的习惯。锁定后不再自动更新，不影响角色设定原稿。</p>
      <p role="status" tabIndex={-1} ref={status}>{notice}</p>
      {error && <ErrorNote message={error} onRetry={() => setRetry(n => n + 1)} />}
      {!items && !error && open && <p role="status">正在读取相处偏好…</p>}
      {items?.length === 0 && <Empty title="还没有记下相处偏好" />}
      {open && !!items?.length && <ul>{items.map(item => <PreferenceRow key={item.preferenceId} item={item}
        roleId={roleId} roleName={roleName} onChange={requestChange}
        busy={busy ? busy.id === item.preferenceId ? busy.action : 'other' : ''} />)}</ul>}
    </Disclosure>
    {deletion && <Modal open={deletion.stage === 'confirm'} role="alertdialog" title="删除这条相处偏好？"
      description={'「' + deletion.item.description + '」删除后会记住你的选择，不再根据这些经历重新生成。原始记录和角色设定原稿都会保留。'}
      onClose={() => setDeletion({ ...deletion, stage: 'cancel' })}
      onExited={() => {
        // 先由共享弹窗解除页面隔离，再提交删除，便于把焦点留在结果提示上。
        if (deletion.stage === 'submit') void change(deletion.item, 'delete');
        setDeletion(undefined);
      }}>
      <footer className="ui-dialog-actions">
        <CancelButton data-autofocus onClick={() => setDeletion({ ...deletion, stage: 'cancel' })} />
        <ConfirmButton variant="danger" onClick={() => setDeletion({ ...deletion, stage: 'submit' })}>删除偏好</ConfirmButton>
      </footer>
    </Modal>}
  </div>;
}
