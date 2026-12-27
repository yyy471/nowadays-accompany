import { useEffect, useState } from 'react';
import { api } from '../api';
import { Button, Modal } from '../ui';
import type { MessagePageView, MessageView, WindowView } from './api-types';
import './archived-messages.css';

/** 只读旧窗口。按页读取，不挂载会话、订阅流、确认已读或改变默认收件窗口。 */
function Archive({ roleId, roleName, item }: { roleId: string; roleName: string; item: WindowView }) {
  const [before, setBefore] = useState<number>();
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [next, setNext] = useState<number | null>(null);
  const [rows, setRows] = useState<MessageView[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    const path = '/v1/roles/' + encodeURIComponent(roleId) + '/windows/' + encodeURIComponent(item.windowId);
    setFailed(false);
    setLoading(true);
    void api<MessagePageView>(path + '/messages?limit=50' + (before == null ? '' : '&before=' + before), { signal: controller.signal })
      .then(page => {
        if (controller.signal.aborted) return;
        setRows(previous => [...page.items.filter(row => row.windowId === item.windowId), ...previous]);
        setNext(page.nextBefore);
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [roleId, item.windowId, before, retry]);
  if (!rows.length && !loading && !failed && next == null) return null;
  return <section className="dialogue-archive">
    <h3>{item.source === 'nowadays' ? '本地记录' : item.source} · {new Date(item.createdAt).toLocaleDateString()}</h3>
    {failed ? <Button size="sm" onClick={() => setRetry(n => n + 1)}>重试读取</Button>
      : loading ? <span role="status">正在读取…</span>
      : next != null && <Button size="sm" onClick={() => setBefore(next)}>查看更早的内容</Button>}
    {rows.map(row => <article key={row.messageId}>
      <small>{row.sender === 'user' ? '我' : roleName} · {row.channel === 'phone' ? '手机' : '现场'} · {new Date(row.createdAt).toLocaleString()}</small>
      <p>{row.content}</p>
      {row.attachments?.map(attachment => <div key={attachment.attachmentId}>{attachment.fileName}</div>)}
    </article>)}
  </section>;
}

export function ArchivedMessages({ roleId, roleName, items }: {
  roleId: string; roleName: string; items: WindowView[];
}) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return <>
    <Button size="sm" variant="ghost" icon="history" onClick={() => setOpen(true)}>查看旧记录</Button>
    <Modal open={open} title="旧记录" onClose={() => setOpen(false)}>
      <div className="dialogue-archives">
        <p>此处只供回看，不会切换当前对话。</p>
        {open && items.map(item => <Archive key={item.windowId} roleId={roleId} roleName={roleName} item={item}/>)}
        <p className="dialogue-no-archives">没有可回看的旧记录。</p>
      </div>
    </Modal>
  </>;
}
