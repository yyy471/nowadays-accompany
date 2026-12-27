import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Button } from '../../ui';
import type { LiveChange } from './MobileLiveSettings';

type Note = {
  callId: string; roleId: string; registered: number;
  segments: { id: string; speaker: 'user' | 'role'; text: string }[];
};

export function MobileLiveNotes({ count, roles, blocked, submit }: {
  count: number; roles: { roleId: string; name: string }[]; blocked: boolean;
  submit: (change: LiveChange) => Promise<boolean | void>;
}) {
  const [open, setOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const [page, setPage] = useState(1);
  type Result = { page: number; pages: number; notes: Note[] };
  const [notes, setNotes] = useState<Result | 'failed'>();
  // 仅在主动展开时读取片段。收起、离开或删除后废弃旧请求，避免已删除内容重新出现。
  useEffect(() => {
    setNotes(undefined);
    if (!open) return;
    const request = new AbortController();
    api<Result>('/v1/mobile/live-notes?page=' + page, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
    }).then(result => {
      if (!request.signal.aborted) setNotes(result);
    }).catch(() => {
      if (!request.signal.aborted) setNotes('failed');
    });
    return () => request.abort();
  }, [open, count, reload, page]);
  const forget = async (callId: string) => {
    if (await submit({ action: 'live-forget', body: { callId } })) {
      setNotes(undefined);
      setReload(n => n + 1);
    }
  };
  return <div className="config-mobile-grant config-mobile-notes">
    <div className="config-mobile-row">
      <Button size="sm" disabled={blocked} aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? '收起保留片段' : '查看保留片段'}（{count} 通）
      </Button>
    </div>
    {open && <>
      <p className="nd-usage-caption">这里是你选择保留的片段，供同一授权下的手机单聊和语音续聊使用。</p>
      {!notes ? <p className="nd-usage-caption" role="status">正在读取保留片段…</p>
        : notes === 'failed' ? <div className="config-mobile-row">
          <p role="alert">未能读取保留片段。</p>
          <Button size="sm" disabled={blocked} onClick={() => setReload(n => n + 1)}>重试</Button>
        </div>
        : !notes.notes.length ? <p role="status">暂无可读取的保留片段。</p>
        : <div className="config-mobile-note-list">
          {notes.pages > 1 && <div className="config-mobile-row">
            <Button size="sm" disabled={blocked || notes.page <= 1} onClick={() => setPage(notes.page - 1)}>上一页</Button>
            <span className="nd-usage-caption" role="status">第 {notes.page} / {notes.pages} 页</span>
            <Button size="sm" disabled={blocked || notes.page >= notes.pages} onClick={() => setPage(notes.page + 1)}>下一页</Button>
          </div>}
          {notes.notes.map(note => {
            const name = roles.find(role => role.roleId === note.roleId)?.name ?? '已不可用角色';
            const date = new Date(note.registered).toLocaleString();
            return <article key={note.callId} className="config-mobile-grant">
              <div className="config-mobile-row">
                <b>{name}</b><span className="nd-usage-caption">{date}</span>
                <Button size="sm" variant="ghost" aria-label={'删除' + name + '于' + date + '的保留片段'}
                  disabled={blocked} onClick={() => forget(note.callId)}>删除本次片段</Button>
              </div>
              {!note.segments.length && <p className="nd-usage-caption">片段已无法读取，仍可删除这条记录。</p>}
              {note.segments.map(segment => <p key={segment.id}>
                <b>{segment.speaker === 'user' ? '我' : name}</b>　{segment.text}
              </p>)}
            </article>;
          })}
        </div>}
    </>}
  </div>;
}
