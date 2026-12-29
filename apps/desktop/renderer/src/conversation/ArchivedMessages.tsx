import { WindowedList } from './WindowedList';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useHistorySearch, messageSearchPath } from './history-search';
import { termsFor } from './history';
import { Button, Modal, Select, SearchInput } from '../ui';
import { LIMIT } from './session-types';
import type { MessagePageView, MessageView, WindowView } from './api-types';
import './archived-messages.css';

function archiveName(item: WindowView) {
  return (item.source === 'nowadays' ? '本地记录' : item.source) + ' · ' + new Date(item.createdAt).toLocaleString('zh-CN');
}

/** 只读旧窗口。按页读取，不挂载会话、订阅流、确认已读或改变默认收件窗口。 */
function Archive({ roleId, roleName, item }: { roleId: string; roleName: string; item: WindowView }) {
  const scroller = useRef<HTMLDivElement>(null);
  const distance = useRef(0);
  const previousTop = useRef(0);
  const [query, setQuery] = useState('');
  const [before, setBefore] = useState<number>();
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [next, setNext] = useState<number | null>(null);
  const [rows, setRows] = useState<MessageView[]>([]);
  useLayoutEffect(() => {
    const host = scroller.current;
    if (!host) return;
    host.scrollTop = host.scrollHeight - distance.current;
    previousTop.current = host.scrollTop;
  }, [rows]);
  const earlier = () => {
    const host = scroller.current;
    if (!host || loading || next == null) return;
    distance.current = host.scrollHeight - host.scrollTop;
    setBefore(next);
  };
  useEffect(() => {
    const controller = new AbortController();
    const path = '/v1/roles/' + encodeURIComponent(roleId) + '/windows/' + encodeURIComponent(item.windowId);
    setFailed(false);
    setLoading(true);
    void api<MessagePageView>(path + '/messages?limit=' + LIMIT + (before == null ? '' : '&before=' + before), { signal: controller.signal })
      .then(page => {
        if (controller.signal.aborted) return;
        if (before != null && page.nextBefore != null && page.nextBefore >= before) throw new Error('历史分页游标没有向前推进');
        setRows(previous => [...page.items.filter(row => row.windowId === item.windowId), ...previous]);
        setNext(page.nextBefore);
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [roleId, item.windowId, before, retry]);
  const lookup = useHistorySearch<Pick<MessagePageView, 'items' | 'nextBefore'>>(messageSearchPath(roleId, item.windowId), next, { query });
  const terms = termsFor(query);
  const matches = terms.length ? [...lookup.pages.flatMap(page => page.items), ...rows].filter(row => {
    const text = [row.content, ...row.attachments?.map(file => file.fileName) ?? [],
      ...row.references?.map(ref => [ref.fileName, ref.excerpt].join(' ')) ?? []].join('\n').toLocaleLowerCase();
    return row.windowId === item.windowId && terms.every(term => text.includes(term));
  }) : rows;
  if (!rows.length && !loading && !failed && next == null) return null;
  return <section className="dialogue-archive">
    <SearchInput label="搜索旧记录" placeholder="查找本窗口的全部记录" value={query}
      onChange={event => setQuery(event.target.value)} clear={{ label: '清除搜索', onClear: () => setQuery('') }}/>
    <div className="dialogue-archive-stream" ref={scroller} aria-label={archiveName(item)}
      onScroll={event => {
        const host = event.currentTarget;
        if (loading && before != null) distance.current = host.scrollHeight - host.scrollTop;
        if (!terms.length && !failed && host.scrollTop < previousTop.current && host.scrollTop <= 32) earlier();
        previousTop.current = host.scrollTop;
      }}>
    {failed ? <Button size="sm" onClick={() => setRetry(n => n + 1)}>重试读取</Button>
      : loading ? <span role="status">正在读取…</span>
      : lookup.active ? <div role="status">{lookup.status}{lookup.more && <Button size="sm" busy={lookup.busy}
        onClick={lookup.load}>{lookup.failed ? '重新查找' : '更早的匹配记录'}</Button>}</div>
      : next != null && <Button size="sm" onClick={earlier}>查看更早的内容</Button>}
    {!matches.length && !lookup.busy && !failed && !loading && <p>没有匹配的记录。</p>}
    <WindowedList items={matches} identity={row => row.messageId}>{row => <article key={row.messageId}>
      <small>{row.sender === 'user' ? '我' : roleName} · {row.channel === 'phone' ? '手机' : '现场'} · {new Date(row.createdAt).toLocaleString()}</small>
      {row.content && <p>{row.content}</p>}
      {row.references?.map(ref => <div key={ref.referenceId}>引用 · {ref.fileName} {ref.excerpt}</div>)}
      {row.attachments?.map(attachment => <div key={attachment.attachmentId}>{attachment.fileName}</div>)}
    </article>}</WindowedList>
    </div>
  </section>;
}

export function ArchivedMessages({ roleId, roleName, items }: {
  roleId: string; roleName: string; items: WindowView[];
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const current = items.find(item => item.windowId === selected) ?? items[0];
  if (!current) return null;
  return <>
    <Button size="sm" variant="ghost" icon="history" onClick={() => setOpen(true)}>查看旧记录</Button>
    <Modal open={open} title="旧记录" onClose={() => setOpen(false)}>
      <div className="dialogue-archives">
        <p>此处只供回看，不会切换当前对话。</p>
        {items.length > 1 ? <Select aria-label="选择旧记录" value={current.windowId} onChange={event => setSelected(event.target.value)}>
          {items.map(item => <option key={item.windowId} value={item.windowId}>{archiveName(item)}</option>)}
        </Select> : <h3>{archiveName(current)}</h3>}
        {open && <Archive key={current.windowId} roleId={roleId} roleName={roleName} item={current}/>}
        <p className="dialogue-no-archives">没有可回看的旧记录。</p>
      </div>
    </Modal>
  </>;
}
