import { WindowedList } from './WindowedList';
import { clipboardFiles, sendOnEnter } from './composer-keys';
import { attachmentUrl, formatReferenceLabel, MAX_ATTACHMENT_BYTES, MAX_DRAFT_ATTACHMENTS } from './attachments';
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, apiUpload } from '../api';
import { errorText } from '../lib/error-text';
import { Button, Icon, IconButton, Modal, SearchInput, Textarea } from '../ui';
import type { MessageAttachmentView, MessageReferenceInput } from './api-types';
import { dateLabel, dayKey, type PerfRow } from './history';
import { useMessageSearch } from './history-search';
import { findHits } from './history';
import { MessageAttachments } from './MessageAttachments';

export interface PhoneMemory {
  draft: string;
  attachments: MessageAttachmentView[];
  quoted: { reference: MessageReferenceInput; label: string } | null;
  query: string;
  scrollPosition: number | null;
  anchor?: string;
  discard: () => void;
}

interface PhoneChatProps {
  recovery?: React.ReactNode;
  initial?: PhoneMemory;
  capture?: React.RefObject<(() => PhoneMemory) | null>;
  open: boolean;
  roleId: string;
  windowId: string;
  before?: number | null;
  roleName: string;
  rows: readonly PerfRow[];
  pending: boolean;
  submissionBlocked?: boolean;
  failed: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  historyError?: string | null;
  liveText?: string;
  errorText?: string;
  onTyping: () => void;
  targetMessageId: string | null;
  onTargetHandled: () => void;
  onLocate: (messageId: string) => void;
  onClose: () => void;
  onOlder: () => void;
  onRetry: () => void;
  onRead: (sequence: number) => void;
  onSend: (text: string, attachmentIds: string[], references: MessageReferenceInput[], receipt: (accepted: boolean) => void) => boolean;
}

function discard(roleId: string, id: string) {
  void api(`/v1/roles/${encodeURIComponent(roleId)}/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
}

export function PhoneChat({ recovery, initial, capture, open, roleId, windowId, before, roleName, rows, pending, submissionBlocked, failed, hasOlder, loadingOlder, historyError, liveText, errorText: replyError, targetMessageId, onTargetHandled, onLocate, onTyping, onClose, onOlder, onRetry, onRead, onSend }: PhoneChatProps) {
  const [draft, setDraft] = useState(initial?.draft ?? '');
  const [attachments, setAttachments] = useState<MessageAttachmentView[]>(initial?.attachments ?? []);
  const [quoted, setQuoted] = useState<PhoneMemory['quoted']>(initial?.quoted ?? null);
  const composing = useRef(false);
  const uploadingNow = useRef(false);
  useEffect(() => { if (!open) composing.current = false; }, [open]);
  const [query, setQuery] = useState(initial?.query ?? '');
  const [previousQuery, setPreviousQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const editQuery = (value: string) => { setQuery(value); setPreviousQuery(''); };
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [submission, setSubmission] = useState(false);
  const staged = useRef(new Set(initial?.attachments.map(file => file.attachmentId)));
  const suspended = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    const ids = staged.current;
    return () => {
      mounted.current = false;
      if (suspended.current) return;
      for (const id of ids) discard(roleId, id);
      ids.clear();
    };
  }, [roleId]);
  const scrollPosition = useRef<number | null>(initial?.scrollPosition ?? null);
  const olderAnchor = useRef<number | null>(null);
  const previousTop = useRef(0);
  const [log, setLog] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!capture) return;
    capture.current = () => {
      suspended.current = true;
      const top = log?.getBoundingClientRect().top ?? 0;
      const first = log && scrollPosition.current !== null
        ? [...log.querySelectorAll('article[id]')].find(node => node.getBoundingClientRect().bottom >= top) : null;
      return { draft, query, quoted, attachments, scrollPosition: scrollPosition.current,
        anchor: first?.id.slice('phone-message-'.length),
        discard: () => { for (const file of attachments) discard(roleId, file.attachmentId); } };
    };
    return () => { capture.current = null; };
  }, [capture, draft, attachments, quoted, query, log, roleId]);

  // 流重建时原有短信页会失效，已打开的手机也需要重新读取。尾部状态不能替代已读凭据。
  useEffect(() => {
    if (open && windowId && before === undefined && hasOlder && !loadingOlder && !historyError) onOlder();
  }, [open, windowId, before, hasOlder, loadingOlder, historyError, onOlder]);

  function loadEarlier() {
    if (!log || !hasOlder || loadingOlder || olderAnchor.current !== null) return;
    olderAnchor.current = log.scrollHeight - log.scrollTop;
    onOlder();
  }
  useLayoutEffect(() => {
    if (!loadingOlder && log && olderAnchor.current !== null) {
      log.scrollTop = log.scrollHeight - olderAnchor.current;
      previousTop.current = log.scrollTop;
      olderAnchor.current = null;
    }
  }, [loadingOlder, log, rows]);
  const picker = useRef<HTMLInputElement>(null);
  const latest = rows.at(-1)?.messageId;
  const lookup = useMessageSearch(roleId, windowId, open && !targetMessageId ? before : null, query, 'phone', rows);
  const matchingRows = !targetMessageId && query.trim() ? findHits([...lookup.rows], query) : rows;

  useEffect(() => {
    if (!open || !log || targetMessageId === null) return;
    if (query.trim()) { setPreviousQuery(query); setQuery(''); }
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(`phone-message-${targetMessageId}`);
      if (!target || !log.contains(target)) return;
      target.scrollIntoView({ block: 'nearest' });
      previousTop.current = log.scrollTop;
      target.focus({ preventScroll: true });
      onTargetHandled();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, log, targetMessageId, onTargetHandled, rows, query]);
  useLayoutEffect(() => {
    if (!open || !log) return;
    log.scrollTop = scrollPosition.current ?? log.scrollHeight;
    previousTop.current = log.scrollTop;
  }, [open, log]);
  useLayoutEffect(() => {
    const list = log;
    if (open && list && scrollPosition.current === null) list.scrollTop = list.scrollHeight;
  }, [open, log, latest, query]);
  useLayoutEffect(() => {
    if (!open || !log) return;
    const observer = new ResizeObserver(() => {
      if (scrollPosition.current === null && olderAnchor.current === null && !targetMessageId) log.scrollTop = log.scrollHeight;
    });
    observer.observe(log);
    return () => observer.disconnect();
  }, [open, log, targetMessageId]);
  // 只有手机可见、未筛选且实际停在末尾，才推进已读。定位历史时等滚动完成。
  const newest = rows.reduce((max, row) => row.role === 'assistant' ? Math.max(max, row.sequence ?? 0) : max, 0);
  useEffect(() => {
    const list = log;
    if (!open || !list || before === undefined || query.trim() || targetMessageId || !newest) return;
    const check = () => {
      if (!document.hidden && list.clientHeight > 0 && list.scrollHeight - list.clientHeight - list.scrollTop < 24) {
        onRead(newest);
      }
    };
    const frame = requestAnimationFrame(check);
    list.addEventListener('scroll', check);
    document.addEventListener('visibilitychange', check);
    const observer = new ResizeObserver(check);
    observer.observe(list);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      list.removeEventListener('scroll', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [open, log, before, newest, query, targetMessageId, onRead]);

  const upload = async (files: FileList | File[] | null) => {
    if (!files?.length || uploadingNow.current || submission) return;
    const oversized = Array.from(files).find(file => file.size > MAX_ATTACHMENT_BYTES);
    if (oversized) {
      setError((oversized.name || '附件') + ' 超过单文件 32 MiB 上限。');
      return;
    }
    const remaining = MAX_DRAFT_ATTACHMENTS - attachments.length;
    if (files.length > remaining) {
      setError('一条短信最多可以添加 9 份附件。');
      return;
    }
    const body = new FormData();
    Array.from(files).forEach((file, i) => body.append('files', file, file.name || '剪贴板图片-' + (i + 1) + '.png'));
    uploadingNow.current = true;
    setUploading(true);
    setError('');
    try {
      const result = await apiUpload<{ items: MessageAttachmentView[] }>(`/v1/roles/${encodeURIComponent(roleId)}/attachments`, body);
      if (!mounted.current) {
        for (const item of result.items) discard(roleId, item.attachmentId);
        return;
      }
      for (const item of result.items) staged.current.add(item.attachmentId);
      setAttachments(current => [...current, ...result.items]);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      uploadingNow.current = false;
      setUploading(false);
    }
  };

  const remove = (id: string) => {
    setAttachments(items => items.filter(item => item.attachmentId !== id));
    if (staged.current.delete(id)) discard(roleId, id);
  };

  return <Modal open={open} title={<span className="dialogue-phone-title"><Icon name="phone" size={21} /><span title={roleName}>{roleName}</span> · 短信</span>}
    onClose={onClose} className="dialogue-phone" backdropClassName="dialogue-phone-backdrop">
    <div className="dialogue-phone-find">
    <SearchInput ref={search} className="dialogue-phone-search" label="查找短信" placeholder="查找全部短信及附件"
      value={query} onChange={event => editQuery(event.target.value)}
      clear={{ label: '清除短信搜索', onClear: () => editQuery('') }} />
    {previousQuery && <Button size="sm" variant="ghost" title={previousQuery} onClick={() => {
      editQuery(previousQuery); search.current?.focus();
    }}>恢复搜索</Button>}
    </div>
    {query.trim() && <span className="dialogue-phone-scope">{before === undefined ? (historyError ? '短信读取失败' : '正在读取短信…') : lookup.status || '已检索全部短信'}</span>}
    <div ref={setLog} className="dialogue-phone-log" role="log" aria-label="短信消息" onScroll={event => {
      const list = event.currentTarget;
      if (loadingOlder && olderAnchor.current !== null) olderAnchor.current = list.scrollHeight - list.scrollTop;
      if (list.scrollTop < previousTop.current && list.scrollTop <= 24 && !historyError && !query.trim() && !targetMessageId) loadEarlier();
      previousTop.current = list.scrollTop;
      scrollPosition.current = list.scrollHeight - list.clientHeight - list.scrollTop < 24 ? null : list.scrollTop;
    }}>
      {lookup.more && <Button size="sm" variant="ghost" disabled={lookup.busy} onClick={lookup.load}>
        {lookup.busy ? '正在查找…' : lookup.failed ? '重新查找' : '更早的匹配短信'}</Button>}
      {!lookup.active && hasOlder && <Button className="dialogue-phone-older" size="sm" variant="ghost" disabled={loadingOlder} onClick={loadEarlier}>{loadingOlder ? '正在读取…' : historyError ? '重试读取' : '读取更早短信'}</Button>}
      {historyError && <p role="alert">{historyError}</p>}
      {matchingRows.length === 0 && !lookup.busy && !lookup.failed && !historyError && !loadingOlder && !pending && <div className="dialogue-phone-note dialogue-phone-welcome">
        <Icon name={query.trim() ? 'search' : 'phone'} size={24}/>
        <strong>{query.trim() ? '没有匹配的短信。' : '还没有短信。'}</strong>
        <span>{query.trim() ? '换个关键词，或清除搜索查看全部。' : '在下方写短信，也可以发送附件。'}</span>
      </div>}
      <WindowedList items={matchingRows} identity={row => row.messageId} target={targetMessageId}>{(row, index) => {
        const day = Number.isFinite(row.createdAt) ? dayKey(row.createdAt) : null;
        return <Fragment key={row.messageId}>
          {day && (!index || day !== dayKey(matchingRows[index - 1].createdAt)) &&
            <time className="dialogue-phone-day" dateTime={day}>{dateLabel(day)}</time>}
          <article id={`phone-message-${row.messageId}`} data-autofocus={row.messageId === targetMessageId || undefined} tabIndex={-1} className="dialogue-phone-message" data-sender={row.role}>
            <span className="sr-only">{row.role === 'user' ? '你' : roleName}</span>
            <div className="dialogue-phone-content">
              {!!row.references?.length && <blockquote>{row.references.map(reference => <Button key={reference.referenceId} size="sm" variant="ghost" onClick={() => onLocate(reference.messageId)}>{reference.targetKind === 'attachment' ? formatReferenceLabel(reference) : reference.excerpt ?? '引用消息'}</Button>)}</blockquote>}
              {row.text && <div className="dialogue-phone-text">{row.text}</div>}
              {!!row.attachments?.length && <MessageAttachments roleId={roleId} messageId={row.messageId} attachments={row.attachments}
                onQuoteAttachment={({ targetKind, messageId, attachmentId, locator, fileName, excerpt }) => {
                  if (submission) return;
                  setQuoted({ reference: { targetKind, messageId, attachmentId, locator, excerpt },
                    label: formatReferenceLabel({ targetKind, locator: locator ?? null, fileName: fileName ?? null, excerpt: excerpt ?? null }) });
                }} />}
            </div>
            <div className="dialogue-phone-message-meta">
              <time dateTime={Number.isFinite(row.createdAt) ? new Date(row.createdAt).toISOString() : undefined}>
                {Number.isFinite(row.createdAt) ? new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(row.createdAt) : ''}
              </time>
              <Button size="sm" variant="ghost" disabled={submission} onClick={() => setQuoted({ reference: { targetKind: 'message', messageId: row.messageId }, label: row.text || row.attachments?.[0]?.fileName || '短信' })} aria-label="引用此短信">引用</Button>
            </div>
          </article>
        </Fragment>;
      }}</WindowedList>
      {liveText ? <article className="dialogue-phone-message"><div className="dialogue-phone-content dialogue-phone-text">{liveText}</div></article>
        : pending && <span className="dialogue-phone-note" role="status">正在等待短信回复…</span>}
      {failed && !recovery && <Button variant="default" onClick={onRetry}>重试短信回复</Button>}
    </div>
    <form className="dialogue-phone-compose"
      onDragOver={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = uploading || submission ? 'none' : 'copy';
      }}
      onDrop={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        void upload(event.dataTransfer.files);
      }}
      onSubmit={event => {
        event.preventDefault();
        const text = draft.trim();
        if (!text && attachments.length === 0) return;
        const references: MessageReferenceInput[] = quoted ? [quoted.reference] : [];
        if (submission || submissionBlocked || uploadingNow.current || composing.current) return;
        setError('');
        const ids = attachments.map(item => item.attachmentId);
        // 在途提交持有附件，切窗不能抢在消息事务前将其删除。
        if (onSend(text, ids, references, accepted => {
          if (!accepted) {
            for (const id of ids) {
              if (mounted.current) staged.current.add(id);
              else discard(roleId, id);
            }
          }
          if (!mounted.current) return;
          setSubmission(false);
          if (!accepted) return;
          scrollPosition.current = null;
          if (query.trim()) { setPreviousQuery(query); setQuery(''); }
          setDraft('');
          setAttachments([]);
          setQuoted(null);
        })) {
          for (const id of ids) staged.current.delete(id);
          setSubmission(true);
        } else setError('当前无法发送短信，草稿已保留。');
      }}>
      {!submission && !uploading && recovery}
      {quoted && <div className="dialogue-phone-quote"><span>{quoted.label}</span><IconButton icon="close" disabled={submission} onClick={() => setQuoted(null)} label="取消引用" /></div>}
      {!!attachments.length && <ul>{attachments.map(item => <li key={item.attachmentId}>
        {item.kind === 'image' && <img src={attachmentUrl(roleId, item.attachmentId)} alt={item.fileName} draggable={false}/>}
        <span>{item.fileName}</span> <IconButton icon="close" disabled={submission} onClick={() => remove(item.attachmentId)} label={`移除附件 ${item.fileName}`} /></li>)}</ul>}
      {(error || replyError) && <p role="status">{error || replyError}</p>}
      <Textarea aria-label="短信" placeholder="写一条短信…" rows={2}
        onCompositionStart={() => { composing.current = true; onTyping(); }}
        onCompositionEnd={() => { composing.current = false; onTyping(); }}
        onBlur={() => { composing.current = false; }}
        onKeyDown={event => sendOnEnter(event, composing.current, () => event.currentTarget.form?.requestSubmit())}
        onPaste={event => {
          const files = clipboardFiles(event.clipboardData);
          if (!files.length) return;
          event.preventDefault();
          void upload(files);
        }}
        value={draft} disabled={submission} onChange={event => {setDraft(event.target.value); setError(''); onTyping();}} />
      <input ref={picker} type="file" multiple hidden onChange={event => { void upload(event.target.files); event.target.value = ''; }} />
      <div className="dialogue-phone-actions">
        <Button size="sm" variant="ghost" icon="plus" onClick={() => picker.current?.click()} disabled={uploading || submission}>{uploading ? '正在添加…' : '附件'}</Button>
        <Button size="sm" variant="primary" icon="send" type="submit" aria-busy={submissionBlocked} disabled={uploading || submission || submissionBlocked || (!draft.trim() && attachments.length === 0)}>发送短信</Button>
      </div>
    </form>
  </Modal>;
}
