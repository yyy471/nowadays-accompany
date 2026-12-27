import { useEffect, useState } from 'react';
import { api } from '../api';
import { Button, Checkbox, Icon, Modal, useConfirm } from '../ui';
import type { RoomChannel, Seat, Snapshot } from './room-sync';

type Memory = {
  evidenceId: string; sourceRevision: number; channel: RoomChannel; sender: 'user' | 'assistant';
  createdAt: string; text: string; selected: boolean;
};
type MemoryOptions = { version: number; items: Memory[] };
type Props = { room: Snapshot; path: string; apply: (snapshot: Snapshot) => void };
const limit = 3;
const date = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const reason = (error: unknown) => error instanceof Error ? error.message : '单聊记忆暂时不可用，请重试。';

/** 手记只显示授权数量。明确选中一位成员后才挂载选择器，关掉就丢弃读到的单聊内容。 */
export function RoomMemories({ room, path, apply, disabled }: Props & { disabled: boolean }) {
  const [member, setMember] = useState<Seat>();
  return <section className="room-memories">
    <h3><Icon name="lock" size={17}/>单聊记忆</h3>
    <p>点一位成员，选出你允许这位成员在群里提起的往事。每人最多 3 条。</p>
    <div className="room-memory-members">
      {room.seats.map(seat => {
        const count = room.memoryCounts?.[seat.roleId] ?? 0;
        return <Button size="sm" key={seat.roleId} aria-label={'选择' + seat.name + '的单聊记忆，已选' + count + '条'}
          onClick={() => setMember(seat)} disabled={disabled}>
          <span>{seat.name}</span>{count ? '已选 ' + count + ' 条' : '未选'}<Icon name="chev-right" size={15}/>
        </Button>;
      })}
    </div>
    {member && <MemoryEditor key={member.roleId} room={room} path={path} member={member} apply={apply} close={() => setMember(undefined)}/>}
  </section>;
}

function MemoryEditor({ member, path, room, apply, close }: Props & { member: Seat; close: () => void }) {
  const confirm = useConfirm();
  const url = path + '/memories/' + encodeURIComponent(member.roleId);
  const [open, setOpen] = useState(true);
  const [data, setData] = useState<MemoryOptions>();
  const [selected, setSelected] = useState<string[]>([]);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const changed = data && data.version !== room.version;
  const dirty = data?.items.some(item => selected.includes(item.evidenceId) !== item.selected);
  const blocked = room.ready || room.pending || room.turns.at(-1)?.status === 'generating';
  const audience = room.seats.map(seat => seat.name + (seat.present ? '' : '（暂离）')).join('、');
  useEffect(() => {
    const request = new AbortController();
    void api<MemoryOptions>(url, { signal: request.signal }).then(result => {
      if (request.signal.aborted) return;
      setData(result);
      setSelected(result.items.filter(item => item.selected).map(item => item.evidenceId));
    }).catch(error => { if (!request.signal.aborted) setError(reason(error)); });
    return () => request.abort();
  }, [url, retry]);

  async function discard(refresh: boolean) {
    if (saving || (dirty && !await confirm({
      title: '放弃更改？', description: '这次选择的单聊记忆还未保存。', confirmLabel: '放弃更改', cancelLabel: '继续编辑',
    }))) return;
    if (!refresh) return setOpen(false);
    setData(undefined);
    setSelected([]);
    setError('');
    setRetry(value => value + 1);
  }
  async function save() {
    if (!data || !dirty || blocked || changed || saving || selected.length > limit) return;
    const items = data.items.filter(item => selected.includes(item.evidenceId))
      .map(({ evidenceId, sourceRevision }) => ({ evidenceId, sourceRevision }));
    setSaving(true);
    try {
      const approved = await confirm(items.length ? {
        title: '允许' + member.name + '在群里提起这' + items.length + '条往事？',
        description: '只有' + member.name + '发言时会参考所选消息。群成员有' + audience + '，说出口的内容会留在群聊中。参考期间，该成员不能调用外部工具或新建后台任务。',
        confirmLabel: '允许提起', cancelLabel: '返回检查',
      } : {
        title: '清空' + member.name + '的群聊授权？',
        description: '今后不再参考这些消息。原单聊和已发出的群聊内容会保留。',
        confirmLabel: '确认清空', cancelLabel: '返回检查',
      });
      if (!approved) return;
      const result = await api<Snapshot>(url, { method: 'PUT', body: { expectedVersion: data.version, items } });
      apply(result);
      setOpen(false);
    } catch (error) { setError(reason(error)); }
    finally { setSaving(false); }
  }
  return <Modal open={open} title={member.name + '的单聊记忆'} onClose={() => void discard(false)}
    onExited={close} closeDisabled={saving} className="room-memory-modal">
    <div className="room-memory-editor room-modal-content">
      <div className="room-memory-scope">
        <p>仅列出最近可用的单聊短消息。选中的原文只供{member.name}参考，不会直接交给其他成员或导演。</p>
        <p>本群成员　{audience}</p>
        <p>原消息编辑或删除后失效。新成员加入会清空授权，已在群里提起的内容仍会保留。</p>
      </div>
      {!data && !error && <p role="status">正在读取单聊消息…</p>}
      {data && !data.items.length && <p>最近没有可选的短消息。</p>}
      {!!data?.items.length && <div className="room-memory-list" role="group" aria-label="允许提起的往事">
        {data.items.map(item => {
          const checked = selected.includes(item.evidenceId);
          const when = Date.parse(item.createdAt);
          return <label key={item.evidenceId}>
            <Checkbox checked={checked} disabled={saving || changed || (!checked && selected.length >= limit)}
              onChange={() => setSelected(previous => checked ? previous.filter(id => id !== item.evidenceId) : [...previous, item.evidenceId])}/>
            <span><small>{item.sender === 'user' ? '我' : member.name} · {item.channel === 'phone' ? '短信' : '现场'}
              {Number.isFinite(when) && <time dateTime={item.createdAt}>{date.format(when)}</time>}</small>{item.text}</span>
          </label>;
        })}
      </div>}
      {(error || changed) && <div className="room-setting">
        <span role="alert">{error || '房间已更新，请重新读取后确认。'}</span>
        <Button size="sm" disabled={saving} onClick={() => void discard(true)}>重新读取</Button>
      </div>}
      {blocked && <p role="status">等这一轮结束后可以保存。</p>}
      {!!data?.items.length && <div className="room-memory-actions">
        <span role="status">已选 {selected.length} / {limit}</span>
        <Button size="sm" variant="ghost" disabled={!selected.length || saving || changed} onClick={() => setSelected([])}>清空选择</Button>
        <Button size="sm" variant="primary" busy={saving} disabled={!dirty || !!blocked || changed} onClick={() => void save()}>保存选择</Button>
      </div>}
    </div>
  </Modal>;
}
