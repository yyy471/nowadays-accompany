import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, apiUpload } from '../api';
import { errorText } from '../lib/error-text';
import { Button, Icon, IconButton, Modal, SearchInput, Textarea } from '../ui';
import type { MessageAttachmentView, MessageReferenceInput } from './api-types';
import { dateLabel, dayKey, type PerfRow } from './history';
import { MessageAttachments } from './MessageAttachments';

interface PhoneChatProps {
  open: boolean;
  roleId: string;
  roleName: string;
  rows: readonly PerfRow[];
  pending: boolean;
  failed: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  liveText?: string;
  errorText?: string;
  onTyping: () => void;
  targetMessageId: string | null;
  onTargetHandled: () => void;
  onLocate: (messageId: string) => void;
  onClose: () => void;
  onOlder: () => void;
  onRetry: () => void;
  onSend: (text: string, attachmentIds: string[], references: MessageReferenceInput[]) => boolean;
}

export function PhoneChat({ open, roleId, roleName, rows, pending, failed, hasOlder, loadingOlder, liveText, errorText: replyError, targetMessageId, onTargetHandled, onLocate, onTyping, onClose, onOlder, onRetry, onSend }: PhoneChatProps) {
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<MessageAttachmentView[]>([]);
  const [quoted, setQuoted] = useState<PerfRow | null>(null);
  const [query, setQuery] = useState('');
  const [previousQuery, setPreviousQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const editQuery = (value: string) => { setQuery(value); setPreviousQuery(''); };
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [submission, setSubmission] = useState<{ after: string | undefined; text: string } | null>(null);
  const scrollPosition = useRef<number | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const latest = rows.at(-1)?.messageId;
  const matchingRows = targetMessageId === null && query.trim() ? rows.filter(row => row.text.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    || row.attachments?.some(file => file.fileName.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))) : rows;

  useEffect(() => {
    if (!open || targetMessageId === null) return;
    if (query.trim()) { setPreviousQuery(query); setQuery(''); }
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(`phone-message-${targetMessageId}`);
      if (!target || !log.current?.contains(target)) return;
      target.scrollIntoView({ block: 'nearest' });
      target.focus({ preventScroll: true });
      onTargetHandled();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, targetMessageId, onTargetHandled, rows, query]);
  useLayoutEffect(() => {
    if (open && log.current) log.current.scrollTop = scrollPosition.current ?? log.current.scrollHeight;
  }, [open]);
  useLayoutEffect(() => {
    const list = log.current;
    if (open && list && scrollPosition.current === null) list.scrollTop = list.scrollHeight;
  }, [open, latest, query]);
  useEffect(() => {
    if (!submission) return;
    const latestUser = [...rows].reverse().find(row => row.role === 'user');
    const accepted = latestUser && latestUser.messageId !== submission.after && latestUser.text === submission.text;
    if (accepted) {
      // 只在确认送达后退出过滤，发送被拒绝时保留筛选和原稿。
      scrollPosition.current = null;
      if (query.trim()) { setPreviousQuery(query); setQuery(''); }
      if (log.current) log.current.scrollTop = log.current.scrollHeight;
      setDraft(current => current.trim() === submission.text ? '' : current);
      setAttachments([]);
      setQuoted(null);
    }
    if (accepted || !pending) setSubmission(null);
  }, [pending, rows, submission, query]);

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const remaining = 9 - attachments.length;
    if (files.length > remaining) {
      setError('一条短信最多可以添加 9 份附件。');
      return;
    }
    const body = new FormData();
    for (const file of files) body.append('files', file, file.name);
    setUploading(true);
    setError('');
    try {
      const result = await apiUpload<{ items: MessageAttachmentView[] }>(`/v1/roles/${encodeURIComponent(roleId)}/attachments`, body);
      setAttachments(current => [...current, ...result.items]);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setUploading(false);
    }
  };

  const remove = (id: string) => {
    setAttachments(items => items.filter(item => item.attachmentId !== id));
    void api(`/v1/roles/${encodeURIComponent(roleId)}/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
  };

  return <Modal open={open} title={<span className="dialogue-phone-title"><Icon name="phone" size={21} /><span title={roleName}>{roleName}</span> · 短信</span>}
    onClose={onClose} className="dialogue-phone" backdropClassName="dialogue-phone-backdrop">
    <div className="dialogue-phone-find">
    <SearchInput ref={search} className="dialogue-phone-search" label="查找短信" placeholder="查找短信或附件"
      value={query} onChange={event => editQuery(event.target.value)}
      clear={{ label: '清除短信搜索', onClear: () => editQuery('') }} />
    {previousQuery && <Button size="sm" variant="ghost" title={previousQuery} onClick={() => {
      editQuery(previousQuery); search.current?.focus();
    }}>恢复搜索</Button>}
    </div>
    <div ref={log} className="dialogue-phone-log" role="log" aria-label="短信消息" onScroll={event => {
      const list = event.currentTarget;
      scrollPosition.current = list.scrollHeight - list.clientHeight - list.scrollTop < 24 ? null : list.scrollTop;
    }}>
      {hasOlder && <Button className="dialogue-phone-older" size="sm" variant="ghost" disabled={loadingOlder} onClick={onOlder}>{loadingOlder ? '正在读取…' : '读取更早短信'}</Button>}
      {matchingRows.length === 0 && !loadingOlder && !pending && <div className="dialogue-phone-note dialogue-phone-welcome">
        <Icon name={query.trim() ? 'search' : 'phone'} size={24}/>
        <strong>{query.trim() ? '没有匹配的短信。' : '还没有短信。'}</strong>
        <span>{query.trim() ? '换个关键词，或清除搜索查看全部。' : '在下方写短信，也可以发送附件。'}</span>
      </div>}
      {matchingRows.map((row, index) => {
        const day = Number.isFinite(row.createdAt) ? dayKey(row.createdAt) : null;
        return <Fragment key={row.messageId}>
          {day && (!index || day !== dayKey(matchingRows[index - 1].createdAt)) &&
            <time className="dialogue-phone-day" dateTime={day}>{dateLabel(day)}</time>}
          <article id={`phone-message-${row.messageId}`} tabIndex={-1} className="dialogue-phone-message" data-sender={row.role}>
            <span className="sr-only">{row.role === 'user' ? '你' : roleName}</span>
            <div className="dialogue-phone-content">
              {!!row.references?.length && <blockquote>{row.references.map(reference => <Button key={reference.referenceId} size="sm" variant="ghost" onClick={() => onLocate(reference.messageId)}>{reference.excerpt ?? '引用消息'}</Button>)}</blockquote>}
              {row.text && <div className="dialogue-phone-text">{row.text}</div>}
              {!!row.attachments?.length && <MessageAttachments roleId={roleId} messageId={row.messageId} attachments={row.attachments} />}
            </div>
            <div className="dialogue-phone-message-meta">
              <time dateTime={Number.isFinite(row.createdAt) ? new Date(row.createdAt).toISOString() : undefined}>
                {Number.isFinite(row.createdAt) ? new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(row.createdAt) : ''}
              </time>
              <Button size="sm" variant="ghost" onClick={() => setQuoted(row)} aria-label="引用此短信">引用</Button>
            </div>
          </article>
        </Fragment>;
      })}
      {liveText ? <article className="dialogue-phone-message"><div className="dialogue-phone-content dialogue-phone-text">{liveText}</div></article>
        : pending && <span className="dialogue-phone-note" role="status">正在等待短信回复…</span>}
      {failed && <Button variant="default" onClick={onRetry}>重试短信回复</Button>}
    </div>
    <form className="dialogue-phone-compose" onSubmit={event => {
      event.preventDefault();
      const text = draft.trim();
      if (!text && attachments.length === 0) return;
      const references: MessageReferenceInput[] = quoted ? [{ targetKind: 'message', messageId: quoted.messageId }] : [];
      if (onSend(text, attachments.map(item => item.attachmentId), references)) {
        setSubmission({ after: [...rows].reverse().find(row => row.role === 'user')?.messageId, text });
      } else setError('当前无法发送短信，草稿已保留。');
    }}>
      {quoted && <div className="dialogue-phone-quote"><span>{quoted.text || quoted.attachments?.[0]?.fileName || '短信'}</span><IconButton icon="close" onClick={() => setQuoted(null)} label="取消引用" /></div>}
      {!!attachments.length && <ul>{attachments.map(item => <li key={item.attachmentId}>{item.fileName} <IconButton icon="close" onClick={() => remove(item.attachmentId)} label={`移除附件 ${item.fileName}`} /></li>)}</ul>}
      {(error || replyError) && <p role="status">{error || replyError}</p>}
      <Textarea aria-label="短信" placeholder="写一条短信…" rows={2} value={draft} disabled={submission !== null} onChange={event => {setDraft(event.target.value); setError(''); onTyping();}} />
      <input ref={picker} type="file" multiple hidden onChange={event => { void upload(event.target.files); event.target.value = ''; }} />
      <div className="dialogue-phone-actions">
        <Button size="sm" variant="ghost" icon="plus" onClick={() => picker.current?.click()} disabled={uploading || submission !== null}>{uploading ? '正在添加…' : '附件'}</Button>
        <Button size="sm" variant="primary" icon="send" type="submit" disabled={uploading || submission !== null || (!draft.trim() && attachments.length === 0)}>发送短信</Button>
      </div>
    </form>
  </Modal>;
}
